import type { EventProps } from "@cycle/analytics/events";
import type { AgentInfo, SessionOrigin } from "../api.ts";
import { promptBlocks } from "../draft.ts";
import { environmentProblem } from "../environments.ts";
import { messageOf, RequestGate, type StoreKit } from "./core.ts";
import { blankEnvironmentOf, environmentDefaultOf } from "./environments.ts";
import type { PromoteOptions } from "./sessions.ts";
import { BLANK_KEY, type BlankConversation, viewKey } from "./state.ts";
import { blankWorktreeOf } from "./worktrees.ts";

const waitedOf = (ms: number): EventProps<"blank_sent">["waited"] =>
  ms < 10_000 ? "under_10s" : ms < 60_000 ? "under_1m" : ms < 300_000 ? "under_5m" : "longer";

export const sameOrigin = (a: SessionOrigin | undefined, b: SessionOrigin | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.kind !== b.kind) return false;
  if (a.kind === "project_chat" && b.kind === "project_chat") return a.project === b.project;
  if (a.kind === "ticket_chat" && b.kind === "ticket_chat")
    return a.project === b.project && a.ticket === b.ticket;
  if (a.kind === "loop" && b.kind === "loop")
    return a.project === b.project && a.run === b.run && a.role === b.role;
  return false;
};

export class BlankSlice {
  readonly #kit: StoreKit;
  readonly #promote: (loc: string, sid: string, options: PromoteOptions) => Promise<boolean>;
  readonly #setDefault: (loc: string, cwd: string, environmentId: string | null) => Promise<void>;
  readonly #gate = new RequestGate<"trust" | "branches">();
  #checkingTrust = false;
  #openedAt = 0;
  #prewarmed: { key: string; at: number } | undefined;

  constructor(
    kit: StoreKit,
    promote: (loc: string, sid: string, options: PromoteOptions) => Promise<boolean>,
    setDefault: (loc: string, cwd: string, environmentId: string | null) => Promise<void>,
  ) {
    this.#kit = kit;
    this.#promote = promote;
    this.#setDefault = setDefault;
  }

  #editable(): BlankConversation | undefined {
    const b = this.#kit.state().blank;
    return b !== undefined && b.starting === undefined ? b : undefined;
  }

  chooseEnvironment = (environmentId: string | null): void => {
    const blank = this.#editable();
    if (!blank) return;
    this.#kit.set({ blank: { ...blank, environment: environmentId } });
    const cwd = blank.cwd.trim();
    if (cwd !== "") void this.#setDefault(blank.locationId, cwd, environmentId);
  };

  chooseWorktree = (choice: { on?: boolean; base?: string }): void => {
    const blank = this.#editable();
    if (blank)
      this.#kit.set({
        blank: { ...blank, worktreeChoice: { ...blank.worktreeChoice, ...choice } },
      });
  };

  async #readBranches(): Promise<void> {
    const { bridge, set, state } = this.#kit;
    const blank = state().blank;
    if (!blank) return;
    const cwd = blank.cwd.trim();
    if (cwd === "" || state().status[blank.locationId]?.capabilities?.worktrees !== true) {
      if (blank.branches !== undefined) {
        const { branches: _gone, ...rest } = blank;
        set({ blank: rest });
      }
      return;
    }
    const asked = this.#gate.bump("branches");
    const value = await bridge.gitBranches(blank.locationId, cwd).catch(() => null);
    const now = state().blank;
    if (!now || !this.#gate.current("branches", asked)) return;
    if (now.locationId === blank.locationId && now.cwd.trim() === cwd)
      set({ blank: { ...now, branches: { locationId: blank.locationId, cwd, value } } });
  }

  #prewarm(): void {
    const { bridge, state } = this.#kit;
    const blank = this.#editable();
    if (!blank) return;
    const agent = this.agentOf(blank);
    if (!agent?.available || state().status[blank.locationId]?.capabilities?.agentPrewarm !== true)
      return;
    const key = `${blank.locationId}:${agent.id}`;
    const now = Date.now();
    if (this.#prewarmed?.key === key && now - this.#prewarmed.at < 60_000) return;
    this.#prewarmed = { key, at: now };
    void bridge.prewarmAgent(blank.locationId, agent.id).catch(() => undefined);
  }

  #on = (loc: string): boolean => this.#kit.state().blank?.locationId === loc;

  connected(loc: string): void {
    if (this.#on(loc)) {
      void this.#readTrust();
      void this.#readBranches();
    }
  }

  agentsRead(loc: string): void {
    if (this.#on(loc)) {
      void this.#readDefaults();
      this.#prewarm();
    }
  }

  defaultsChanged(loc: string): void {
    if (this.#on(loc)) void this.#readDefaults(true);
  }

  agentOf = (blank: BlankConversation): AgentInfo | undefined => {
    const all = this.#kit.state().agents[blank.locationId] ?? [];
    return (
      (blank.agent ? all.find((a) => a.id === blank.agent) : undefined) ??
      all.find((a) => a.available)
    );
  };

  open = (where: {
    locationId: string;
    cwd?: string | undefined;
    origin?: SessionOrigin | undefined;
  }): void => {
    const open = this.#kit.state().blank;
    const same =
      open !== undefined &&
      open.locationId === where.locationId &&
      (where.cwd === undefined || where.cwd === open.cwd) &&
      sameOrigin(open.origin, where.origin);
    const blank: BlankConversation =
      same || open?.starting !== undefined
        ? open
        : {
            locationId: where.locationId,
            cwd: where.cwd ?? "",
            agent: undefined,
            config: undefined,
            ...(where.origin !== undefined ? { origin: where.origin } : {}),
          };
    if (blank !== open) this.#openedAt = Date.now();
    this.#kit.set({ blank, selectedLocation: blank.locationId, selectedSession: undefined });
    if (blank.config === undefined && blank.unreadable === undefined) void this.#readDefaults();
    if (blank !== open) {
      void this.#readTrust();
      void this.#readBranches();
    }
    this.#prewarm();
  };

  change = (change: {
    locationId?: string;
    cwd?: string;
    agent?: string;
    setting?: { key: string; value: string };
    config?: Record<string, string>;
  }): void => {
    const blank = this.#editable();
    if (!blank) return;
    let next: BlankConversation = { ...blank };
    if (change.locationId !== undefined && change.locationId !== blank.locationId) {
      next = {
        locationId: change.locationId,
        cwd: "",
        agent: undefined,
        config: undefined,
        ...(blank.environment !== undefined ? { environment: blank.environment } : {}),
        ...(blank.worktreeChoice?.on !== undefined
          ? { worktreeChoice: { on: blank.worktreeChoice.on } }
          : {}),
      };
    }
    if (change.cwd !== undefined && change.cwd !== next.cwd) {
      next.cwd = change.cwd;
      delete next.trust;
      delete next.branches;
      if (next.worktreeChoice?.base !== undefined) {
        const { base: _base, ...kept } = next.worktreeChoice;
        next.worktreeChoice = kept;
      }
    }
    if (change.agent !== undefined && change.agent !== next.agent) {
      next = { ...next, agent: change.agent, config: undefined };
      delete next.unreadable;
      delete next.chosen;
      delete next.authRequired;
    }
    if (change.setting !== undefined && next.config !== undefined) {
      const { key, value } = change.setting;
      next.config = { ...next.config, [key]: value };
      next.chosen = { ...next.chosen, [key]: value };
    }
    if (change.config !== undefined && next.config !== undefined) {
      const before = next.config;
      next.config = change.config;
      next.chosen = {
        ...next.chosen,
        ...Object.fromEntries(Object.entries(change.config).filter(([k, v]) => before[k] !== v)),
      };
    }
    this.#kit.set({ blank: next, selectedLocation: next.locationId });
    if (next.config === undefined && next.unreadable === undefined) void this.#readDefaults();
    if (next.cwd !== blank.cwd || next.locationId !== blank.locationId) {
      void this.#readTrust();
      void this.#readBranches();
    }
    if (next.agent !== blank.agent || next.locationId !== blank.locationId) this.#prewarm();
  };

  async #readTrust(): Promise<void> {
    const { bridge, set, state } = this.#kit;
    const blank = state().blank;
    const cwd = blank?.cwd.trim() ?? "";
    if (!blank || cwd === "" || state().status[blank.locationId]?.capabilities?.trust !== true)
      return;
    const asked = this.#gate.bump("trust");
    const read = await bridge.readTrust(blank.locationId, cwd).catch(() => undefined);
    const now = state().blank;
    if (!read || !now || !this.#gate.current("trust", asked)) return;
    if (now.locationId !== blank.locationId || now.cwd.trim() !== cwd) return;
    const trust = read.trusted === null ? "undecided" : read.trusted ? "trusted" : "untrusted";
    if (now.trust !== trust) set({ blank: { ...now, trust } });
  }

  answerTrust = async (trusted: boolean | undefined): Promise<void> => {
    const { bridge, set, state } = this.#kit;
    const blank = state().blank;
    if (!blank?.asking) return;
    const { asking, ...rest } = blank;
    if (trusted === undefined) return set({ blank: rest });
    try {
      await bridge.setTrust(blank.locationId, asking.path, trusted);
    } catch (error) {
      if (state().blank === blank)
        set({ blank: { ...blank, asking: { path: asking.path, failed: messageOf(error) } } });
      return;
    }
    if (state().blank !== blank) return;
    this.#gate.bump("trust");
    const decided: BlankConversation = { ...rest, trust: trusted ? "trusted" : "untrusted" };
    set({ blank: decided });
    await this.send(decided, true);
  };

  retry = (): void => {
    const blank = this.#kit.state().blank;
    if (!blank?.unreadable) return;
    const { unreadable: _failed, ...rest } = blank;
    this.#kit.set({ blank: rest });
    void this.#readDefaults();
  };

  async #readDefaults(again = false): Promise<void> {
    const { bridge, set } = this.#kit;
    const blank = this.#editable();
    if (!blank || (blank.config !== undefined && !again)) return;
    const agent = this.agentOf(blank);
    if (!agent) return;
    const config = await bridge.agentDefaults(blank.locationId, agent.id).then(
      (c) => c ?? {},
      () => undefined,
    );
    const now = this.#editable();
    if (!now || now.locationId !== blank.locationId || (now.config !== undefined && !again)) return;
    if (this.agentOf(now)?.id !== agent.id) return;
    if (config === undefined) {
      if (now.config === undefined) set({ blank: { ...now, unreadable: true } });
    } else set({ blank: { ...now, config: { ...config, ...now.chosen } } });
  }

  async send(blank: BlankConversation, trustAnswered = false): Promise<void> {
    const { bridge, set, state, attempt, track, drafts } = this.#kit;
    const agent = this.agentOf(blank);
    const cwd = blank.cwd.trim();
    if (
      blank.starting !== undefined ||
      blank.asking !== undefined ||
      this.#checkingTrust ||
      !agent?.available ||
      blank.config === undefined ||
      cwd === "" ||
      promptBlocks(drafts.get(BLANK_KEY)) === undefined
    )
      return;
    const { locationId } = blank;
    if (!trustAnswered && state().status[locationId]?.capabilities?.trust === true) {
      this.#checkingTrust = true;
      const trust = await bridge.readTrust(locationId, cwd).catch(() => undefined);
      this.#checkingTrust = false;
      const now = state().blank;
      if (!now || now.locationId !== locationId || now.cwd.trim() !== cwd) return;
      if (trust?.trusted === null) return set({ blank: { ...now, asking: { path: trust.path } } });
      blank = now;
    }
    const content = promptBlocks(drafts.get(BLANK_KEY));
    if (content === undefined) return;
    const env =
      state().status[locationId]?.capabilities?.environments === true
        ? blankEnvironmentOf(state(), { ...blank, cwd })
        : undefined;
    if (env && environmentProblem(env) !== undefined)
      return set({ error: { key: "blank.environment.needsFix", params: { name: env.name } } });
    const offered = blankWorktreeOf(state(), { ...blank, cwd }, agent.id);
    const worktree = offered?.on
      ? offered.base !== undefined
        ? { base: offered.base }
        : {}
      : undefined;
    drafts.clear(BLANK_KEY);
    const { authRequired: _cleared, ...baseBlank } = blank;
    const starting: BlankConversation = { ...baseBlank, cwd, starting: content };
    set({ blank: starting });
    let sessionId: string | undefined;
    let needsAuth = false;
    const keepDefault =
      env !== undefined && environmentDefaultOf(state(), locationId, cwd) === undefined;
    try {
      const made = await bridge.createSession(locationId, {
        cwd,
        agent: agent.id,
        config: blank.config ?? {},
        ...(env ? { environmentId: env.id } : {}),
        ...(worktree ? { worktree } : {}),
        ...(blank.origin !== undefined ? { origin: blank.origin } : {}),
      });
      if (typeof made === "string") sessionId = made;
      else
        set({
          error: {
            key:
              made.problem.reason === "needs_fix"
                ? "blank.environment.needsFix"
                : `blank.environment.refused.${made.problem.reason}`,
            params: { name: made.problem.name ?? "" },
          },
        });
    } catch (error) {
      const msg = messageOf(error);
      if (
        (error as { code?: unknown })?.code === -32000 ||
        /(^|[^0-9])-32000(?![0-9])|authentication required/i.test(msg)
      )
        needsAuth = true;
      else set({ error: msg });
    }
    if (sessionId !== undefined) {
      if (keepDefault && env) void this.#setDefault(locationId, cwd, env.id);
      track("blank_sent", { waited: waitedOf(Date.now() - this.#openedAt) });
    } else {
      drafts.restore(BLANK_KEY, [content]);
      if (state().blank === starting)
        set({
          blank: {
            ...baseBlank,
            cwd,
            ...(needsAuth ? { authRequired: { agentId: agent.id, agentName: agent.name } } : {}),
          },
        });
      return;
    }
    const sent = await attempt(async () => {
      await bridge.prompt(locationId, sessionId, content);
      return true;
    });
    if (state().blank !== starting) {
      if (sent !== true) drafts.restore(BLANK_KEY, [content]);
      return;
    }
    const opened = await this.#promote(locationId, sessionId, {
      stillActive: () => state().blank === starting,
      ...(sent === true
        ? { seed: content }
        : { beforeCommit: () => drafts.restore(viewKey(locationId, sessionId), [content]) }),
    });
    if (!opened && sent !== true) drafts.restore(BLANK_KEY, [content]);
  }
}
