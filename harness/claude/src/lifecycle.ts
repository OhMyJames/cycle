import {
  type AgentContext,
  RequestError,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { ModelInfo, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { effortOptions, sanitizeModels } from "./config-options.ts";
import type { SdkContent } from "./content.ts";
import { askContext } from "./context.ts";
import { announceCommands, announceConfigOptions, aside } from "./events.ts";
import { loopGuardHooks } from "./loop-guard.ts";
import { askingOptions } from "./permissions.ts";
import { spawn } from "./process.ts";
import { scheduledBy, scheduleHooks } from "./schedules.ts";
import {
  type AdapterConfig,
  type Live,
  newTurn,
  notify,
  type QueryFn,
  type SessionState,
  type Turn,
  tell,
} from "./session.ts";
import { type StopReason, stopReasonOf } from "./translate.ts";
import { PlanUsage, withContext } from "./usage.ts";
import { worktreeHooks } from "./worktree-hooks.ts";

const speaksAloneOf = (message: SDKMessage): boolean =>
  message.type === "stream_event" &&
  (message.event as { type?: string }).type === "message_start" &&
  !(message as { parent_tool_use_id?: string | null }).parent_tool_use_id;

export class Lifecycle {
  readonly sessions = new Map<string, SessionState>();
  models: ModelInfo[] | undefined;
  canElicit = false;
  readonly planUsage = new PlanUsage();
  readonly cancelGraceMs: number;
  readonly #warm = new Set<SessionState>();
  readonly #idleMs: number;
  readonly #config: AdapterConfig;
  readonly #runQuery: QueryFn;

  constructor(config: AdapterConfig, runQuery: QueryFn) {
    this.#config = config;
    this.#runQuery = runQuery;
    this.#idleMs = config.idleMs ?? 300_000;
    this.cancelGraceMs = config.cancelGraceMs ?? 3_000;
  }

  require(sessionId: string): SessionState {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new RequestError(-32002, "Session not found", { sessionId });
    }
    return session;
  }

  #endCompaction(session: SessionState) {
    const compactionId = session.compaction;
    if (compactionId === undefined) return;
    session.compaction = undefined;
    session.compacted = undefined;
    tell(session, {
      sessionUpdate: "compaction_update",
      compactionId,
      status: "cancelled",
    } as SessionUpdate);
  }

  #endSubagents(session: SessionState) {
    const calls = session.transcripts.endAll();
    const ended = [...session.subagents.endAll(), ...session.tasks.endAll()];
    for (const { childId, updates } of calls)
      for (const update of updates) tell(session, update, childId);
    for (const update of ended) tell(session, update);
  }

  #tellSchedules(session: SessionState) {
    const update = session.schedules.update(Date.now());
    if (update !== undefined) tell(session, update as unknown as SessionUpdate);
  }

  #gone(session: SessionState) {
    this.#endCompaction(session);
    this.#endSubagents(session);
    if (session.schedules.sleeping(true)) this.#tellSchedules(session);
  }

  release(session: SessionState, hard: boolean) {
    const live = session.live;
    if (live === undefined) return;
    this.#gone(session);
    this.#warm.delete(session);
    session.live = undefined;
    clearTimeout(live.idle);
    live.end();
    if (hard) live.abort.abort();
    else setTimeout(() => live.abort.abort(), 2_000).unref?.();
  }

  scheduleIdle(session: SessionState) {
    const live = session.live;
    if (!live || session.turn) return;
    clearTimeout(live.idle);
    if (session.subagents.hasBackground || session.tasks.hasRunning) return;
    live.idle = setTimeout(
      () =>
        session.schedules.dueWithin(Date.now())
          ? this.scheduleIdle(session)
          : this.release(session, false),
      this.#idleMs,
    );
    live.idle.unref?.();
  }

  async recordOf(sessionId: string, cwd: string, hadTurn: boolean): Promise<boolean> {
    const sessionInfo = this.#config.sessionInfo;
    if (sessionInfo === undefined) return true;
    let found: boolean;
    try {
      found = (await sessionInfo(sessionId, cwd)) !== undefined;
    } catch {
      return true;
    }
    if (found) return true;
    if (hadTurn) {
      throw new RequestError(
        -32603,
        "Claude has no record of this session any more: its history can be read, but it cannot be continued",
        { sessionId },
      );
    }
    return false;
  }

  async #announceTitle(client: AgentContext, session: SessionState) {
    const sessionInfo = this.#config.sessionInfo;
    if (sessionInfo === undefined) return;
    try {
      const info = await sessionInfo(session.id, session.cwd);
      if (info === undefined) return;
      const generated = info.summary !== info.firstPrompt ? info.summary : undefined;
      const title = info.customTitle ?? generated;
      if (title === undefined || title === "" || title === session.title) return;
      session.title = title;
      await notify(client, session.id, {
        sessionUpdate: "session_info_update",
        title,
      } as SessionUpdate);
    } catch {}
  }

  async finish(
    client: AgentContext,
    session: SessionState,
    turn: Turn,
    stop: StopReason,
    usage?: SessionUpdate,
  ) {
    if (turn.done) return;
    turn.done = true;
    clearTimeout(turn.killTimer);
    if (session.turn === turn) session.turn = undefined;
    this.scheduleIdle(session);
    try {
      for (const update of turn.translator.unfinished()) await notify(client, session.id, update);
      if (usage !== undefined && !turn.cancelled) {
        const size = (usage as { size?: unknown }).size;
        if (typeof size === "number") session.contextSize = size;
        await notify(client, session.id, usage);
      }
      await notify(client, session.id, {
        sessionUpdate: "state_update",
        state: "idle",
        ...(turn.cancelled ? { stopReason: "cancelled" } : stop),
      } as SessionUpdate);
    } catch {}
    if (!turn.cancelled) void this.#announceTitle(client, session);
  }

  start(client: AgentContext, session: SessionState): Live {
    session.client = client;
    if (session.schedules.sleeping(false)) this.#tellSchedules(session);
    const worktree = worktreeHooks(client, session);
    const loopGuard =
      this.#config.loopRole !== undefined
        ? loopGuardHooks(this.#config.loopRole, this.#config.denyRead)
        : undefined;
    const live = spawn(this.#config, this.#runQuery, session, {
      ...askingOptions({ client, session, canElicit: () => this.canElicit }),
      hooks: {
        ...scheduleHooks(session.schedules, () => this.#tellSchedules(session)),
        ...worktree,
        ...(loopGuard?.PreToolUse !== undefined
          ? { PreToolUse: [...loopGuard.PreToolUse, ...(worktree.PreToolUse ?? [])] }
          : {}),
      },
    });
    session.contextSize = undefined;
    void this.#discover(client, session, live);
    void this.#read(client, session, live);
    return live;
  }

  warmStart(client: AgentContext, session: SessionState, maxWarm: number) {
    session.live = this.start(client, session);
    this.#warm.add(session);
    for (const old of this.#warm) {
      if (this.#warm.size <= maxWarm) break;
      this.release(old, false);
    }
    this.scheduleIdle(session);
  }

  async #discover(client: AgentContext, session: SessionState, live: Live) {
    const query = live.query;
    let init: Awaited<ReturnType<Query["initializationResult"]>> | undefined;
    if (typeof query.initializationResult === "function") {
      try {
        init = await query.initializationResult();
      } catch {}
    }
    if (session.live !== live) return;

    let commands = init?.commands;
    if (commands === undefined) {
      try {
        commands = await query.supportedCommands();
      } catch {
        commands = undefined;
      }
    }
    if (session.live === live && Array.isArray(commands) && commands.length > 0) {
      await announceCommands(client, session, commands).catch(() => undefined);
    }
    if (session.live !== live) return;

    let rawModels = init?.models;
    if (rawModels === undefined && typeof query.supportedModels === "function") {
      try {
        rawModels = await query.supportedModels();
      } catch {
        rawModels = undefined;
      }
    }
    const models = sanitizeModels(rawModels);
    if (session.live === live && models !== undefined) {
      this.models = models;
      this.reconcileEffort(session);
      await announceConfigOptions(client, session, this.models).catch(() => undefined);
    }
  }

  async #read(client: AgentContext, session: SessionState, live: Live) {
    let failure: unknown;
    try {
      for await (const message of live.query as AsyncIterable<SDKMessage>) {
        if (session.live !== live) continue;
        await this.#take(client, session, live, message);
      }
    } catch (error) {
      failure = error;
    }
    if (session.live === live) {
      session.live = undefined;
      this.#gone(session);
    }
    clearTimeout(live.idle);
    const turn = session.turn;
    if (turn !== undefined && !turn.done && turn.process === live) {
      await this.finish(
        client,
        session,
        turn,
        turn.cancelled
          ? { stopReason: "cancelled" }
          : {
              stopReason: "error",
              error: {
                code: -32603,
                message:
                  failure instanceof Error
                    ? failure.message
                    : "The Claude process ended before the turn did",
              },
            },
      );
    }
  }

  async #take(client: AgentContext, session: SessionState, live: Live, message: SDKMessage) {
    if (scheduledBy(session.schedules, message)) this.#tellSchedules(session);
    if (message.type === "result" && (message as { subtype?: string }).subtype === "success") {
      session.started = true;
    }
    if (message.type === "system" && message.subtype === "init" && session.turn !== undefined) {
      session.started = true;
    }
    await aside(this, client, session, message).catch(() => undefined);
    const from = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id;
    if (from) {
      const child = session.subagents.childOf(from);
      if (child === undefined) return;
      const servers = Object.keys(session.setup.mcpServers);
      for (const update of session.transcripts.feed(child, message, servers)) {
        const call = update as { toolCallId?: unknown; name?: unknown };
        if (typeof call.toolCallId === "string" && typeof call.name === "string")
          session.tasks.noteCall(call.toolCallId, call.name);
        await notify(client, child, update).catch(() => undefined);
      }
      return;
    }
    let turn = session.turn;
    if ((turn === undefined || turn.done) && speaksAloneOf(message)) {
      turn = this.#beginOwnTurn(session, live);
      await notify(client, session.id, {
        sessionUpdate: "state_update",
        state: "running",
      } as SessionUpdate).catch(() => undefined);
    }
    if (turn === undefined || turn.done) return;
    for (const update of turn.translator.feed(message)) {
      const call = update as { toolCallId?: unknown; name?: unknown };
      if (typeof call.toolCallId === "string" && typeof call.name === "string")
        session.tasks.noteCall(call.toolCallId, call.name);
      if (turn.done) break;
      await notify(client, session.id, update);
    }
    if (message.type === "result") await this.#result(client, session, live, turn, message);
  }

  async #result(
    client: AgentContext,
    session: SessionState,
    live: Live,
    turn: Turn,
    message: SDKMessage,
  ) {
    const taken = (message as { user_message_uuids?: string[] }).user_message_uuids;
    if (taken !== undefined) for (const id of taken) turn.steers.delete(id);
    if (taken !== undefined && turn.steers.size > 0 && !turn.cancelled) return;
    let usage = turn.translator.usageOf(message);
    if (usage !== undefined && !turn.cancelled && turn.steers.size === 0 && session.live === live) {
      const context = await askContext(live.query);
      if (taken !== undefined && turn.steers.size > 0 && !turn.cancelled) return;
      usage = withContext(usage, context, session.contextSize);
    }
    if (turn.steers.size > 0) this.release(session, true);
    await this.finish(client, session, turn, stopReasonOf(message), usage);
  }

  #beginOwnTurn(session: SessionState, live: Live): Turn {
    clearTimeout(live.idle);
    this.#warm.delete(session);
    const turn = newTurn(session, live);
    session.turn = turn;
    return turn;
  }

  async runTurn(
    client: AgentContext,
    session: SessionState,
    turn: Turn,
    content: string | SdkContent[],
    messageId: string,
  ) {
    if (turn.cancelled) return this.finish(client, session, turn, { stopReason: "cancelled" });
    try {
      this.#warm.delete(session);
      const live = session.live ?? this.start(client, session);
      session.live = live;
      clearTimeout(live.idle);
      turn.process = live;
      live.push(content, messageId);
      turn.pushed = true;
    } catch (error) {
      await this.finish(client, session, turn, {
        stopReason: "error",
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async cancel(client: AgentContext, session: SessionState) {
    const turn = session.turn;
    if (turn === undefined || turn.done) return;
    turn.cancelled = true;
    turn.permissions.abort();
    const live = session.live;
    if (live === undefined) return;
    const kill = () => {
      this.release(session, true);
      void this.finish(client, session, turn, { stopReason: "cancelled" });
    };
    turn.killTimer = setTimeout(kill, this.cancelGraceMs);
    await live.query.interrupt().catch(kill);
  }

  close(session: SessionState) {
    if (session.turn) {
      session.turn.cancelled = true;
      session.turn.permissions.abort();
    }
    this.release(session, true);
    this.sessions.delete(session.id);
  }

  apply(session: SessionState, change: (query: Query) => Promise<unknown>) {
    const live = session.live;
    if (live === undefined) return Promise.resolve();
    return change(live.query).catch(() => this.release(session, true));
  }

  applyEffort(session: SessionState) {
    const effortLevel = session.effort ?? null;
    this.apply(session, (query) =>
      typeof query.applyFlagSettings === "function"
        ? query.applyFlagSettings({ effortLevel })
        : Promise.resolve(),
    );
  }

  applyAdvisor(session: SessionState) {
    const advisorModel = session.advisor ?? null;
    this.apply(session, (query) =>
      typeof query.applyFlagSettings === "function"
        ? query.applyFlagSettings({ advisorModel })
        : Promise.resolve(),
    );
  }

  wantSuggestions(session: SessionState, wanted: boolean) {
    session.suggestions = wanted;
    const live = session.live;
    if (live === undefined || live.suggestions === wanted) return;
    live.suggestions = wanted;
    if (typeof live.query.applyFlagSettings === "function")
      void live.query
        .applyFlagSettings({ promptSuggestionEnabled: wanted ? null : false })
        .catch(() => undefined);
  }

  reconcileEffort(session: SessionState): boolean {
    if (session.effort === undefined) return false;
    const allowed = effortOptions(session, this.models);
    if (allowed.some((option) => option.value === session.effort)) return false;
    session.effort = undefined;
    this.applyEffort(session);
    return true;
  }
}
