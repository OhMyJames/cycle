import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  type AgentApp,
  methods,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { cycleOn } from "../acp.ts";
import { mapBounded } from "../bounded.ts";
import * as env from "../environment.ts";
import * as err from "../errors.ts";
import { type SessionEntry, sessionPage } from "../index-file.ts";
import { isGoneOwnModel } from "../providers.ts";
import { missingSecrets } from "../secrets.ts";
import * as sess from "../session.ts";
import { isUserMessage } from "../turns.ts";
import * as wt from "../worktree.ts";
import type { Core } from "./index.ts";

const M = P.META;
const C = P.CycleErrorCode;
const bad = (msg: string, data?: Record<string, unknown>) =>
  new err.RpcError(err.INVALID_PARAMS, msg, data);

const baseMeta = (core: Core, entry: SessionEntry, live = entry) => {
  const dir = core.agents.get(live.agent)?.sessionArtifactDir?.(live.agentSessionId);
  return {
    [M.archived]: entry.archived === true,
    [M.agent]: entry.agent,
    ...(entry.config !== undefined ? { [M.config]: entry.config } : {}),
    ...(entry.origin !== undefined ? { [M.origin]: entry.origin } : {}),
    ...env.environmentRowMeta(entry),
    ...(dir !== undefined ? { [M.artifactDir]: dir } : {}),
    ...(entry.usage !== undefined ? { [M.usage]: entry.usage } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
  };
};

const cachedRow = async (core: Core, id: string, entry: SessionEntry, onlyPrompted: boolean) => {
  if (
    core.sessions.has(id) ||
    core.isLoading(id) ||
    entry.turnOpen !== false ||
    entry.queued === true ||
    entry.prompted === undefined
  )
    return undefined;
  let lastSeq: number | undefined;
  let updatedAt: string | undefined;
  if (!core.customStore) {
    const meta = core.index.db.logMeta(id);
    if (!meta || meta.historyFailed) return undefined;
    ({ lastSeq, updatedAt } = meta);
  } else {
    if (entry.lastSeq === undefined || entry.logStamp === undefined || !core.store.stamp)
      return undefined;
    if (
      (await core.store.stamp(id)) !== entry.logStamp ||
      core.sessions.has(id) ||
      core.isLoading(id)
    )
      return undefined;
    ({ lastSeq, updatedAt } = entry);
  }
  const fresh = core.index.get(id);
  if (!fresh) return undefined;
  if (onlyPrompted && !fresh.prompted) return { row: undefined };
  const _meta = {
    ...baseMeta(core, fresh),
    [M.state]: "stopped" as const,
    [M.lastSeq]: lastSeq,
    [M.unread]: (fresh.attentionSeq ?? 0) > (fresh.readSeq ?? 0),
  };
  return {
    row: {
      sessionId: id,
      cwd: fresh.cwd,
      updatedAt: updatedAt ?? fresh.updatedAt ?? fresh.createdAt,
      _meta,
    },
  };
};

const row = async (core: Core, id: string, entry: SessionEntry, onlyPrompted: boolean) => {
  const cached = await cachedRow(core, id, entry, onlyPrompted);
  if (cached !== undefined) return cached.row;
  const s = await core.session(id);
  if (onlyPrompted && s.historyError === undefined) {
    if (s.entry.prompted === undefined) {
      const p = (await s.log.read(undefined, { stored: true })).some(isUserMessage);
      if (s.entry.prompted === undefined) core.remember(s, { prompted: p }, false);
    }
    if (!s.entry.prompted) return undefined;
  }
  const [bg, unk] = [s.backgroundCount(), s.unknownBackground];
  const _meta = {
    ...baseMeta(core, entry, s.entry),
    [M.state]: s.status(),
    [M.lastSeq]: s.log.lastSeq(),
    [M.unread]: s.unread(),
    ...(unk.size ? { [M.backgroundUnknown]: [...unk.keys()] } : {}),
    ...(bg > 0 ? { [M.background]: bg } : {}),
    ...(s.historyError !== undefined ? { [M.historyFailed]: true } : {}),
  };
  return { sessionId: id, cwd: entry.cwd, updatedAt: s.updatedAt(), _meta };
};

type NewInput = {
  cwd: string;
  additionalDirectories?: string[] | undefined;
  origin: SessionEntry["origin"];
  hasEnvironment: boolean;
  mcpServers?: unknown[] | undefined;
  plugins?: unknown;
  systemPrompt?: unknown;
  configOverrides: Record<string, string>;
};

export type SessionGuard = {
  executorOnly?: boolean;
  checkSession?: (sessionId: string) => void;
  checkConfigKey?: (configId: string) => void;
  allowListed?: (entry: SessionEntry) => boolean;
  checkNew?: (
    input: NewInput,
  ) => Promise<{ cwd: string; additionalDirectories?: string[] | undefined }>;
};

export const registerSessions = (app: AgentApp, core: Core, guard: SessionGuard = {}): void => {
  const cycle = cycleOn(app, core.log);
  app.onRequest(methods.agent.session.new, async ({ params }) => {
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const agentId =
      typeof meta[M.agent] === "string" ? (meta[M.agent] as string) : [...core.agents.keys()][0];
    if (agentId === undefined) throw new err.RpcError(C.AgentUnavailable, "No agent is configured");
    const def = core.definition(agentId);
    const overrides = sess.checkedConfig(def, meta[M.config] === undefined ? {} : meta[M.config]);
    let origin: SessionEntry["origin"];
    if (meta[M.origin] != null) {
      const parsed = P.SessionOriginSchema.safeParse(meta[M.origin]);
      if (!parsed.success) throw bad("The session origin is not one this daemon can read");
      origin = parsed.data;
    }
    if (guard.checkNew) {
      const checked = await guard.checkNew({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        origin,
        hasEnvironment: meta[M.environment] != null,
        mcpServers: params.mcpServers,
        plugins: meta[M.plugins],
        systemPrompt: params.systemPrompt,
        configOverrides: overrides,
      });
      const dirs = checked.additionalDirectories;
      params = {
        ...params,
        cwd: checked.cwd,
        ...(dirs !== undefined ? { additionalDirectories: dirs } : {}),
      };
    }
    let plugins: string[] | undefined;
    if (meta[M.plugins] != null) {
      const asked = P.SessionPluginsSchema.safeParse(meta[M.plugins]);
      if (!asked.success) throw bad("The session plugins are not ones this daemon can read");
      if (def.sessionPlugins !== true)
        throw bad(`The agent ${agentId} cannot load session plugins`, { reason: "unsupported" });
      core.plugins.sessionPlugins(asked.data);
      await core.plugins.prepareSession(agentId).catch((e: unknown) => {
        throw new err.RpcError(C.AgentUnavailable, "The session plugins could not be made ready", {
          detail: e instanceof Error ? e.message : String(e),
        });
      });
      plugins = asked.data;
    }
    let environment: P.SessionEnvironment | undefined;
    if (meta[M.environment] !== undefined) {
      const checked = P.checkEnvironment(meta[M.environment]);
      if (!checked.ok) {
        const { problem: p } = checked;
        const msg =
          p.reason === "reserved_variable"
            ? `The environment may not set ${p.name}: it is the daemon's`
            : p.reason === "invalid_variable"
              ? `The environment's variable ${JSON.stringify(p.name)} is not one a shell can take, or is there twice`
              : p.reason === "too_large"
                ? `The environment is larger than ${p.limit} bytes`
                : `The environment is not one this daemon can read: ${p.detail}`;
        throw bad(msg, p);
      }
      environment = checked.environment;
      const [miss] = await missingSecrets(core.dataDir, environment.secrets.map(P.secretKey));
      if (miss !== undefined)
        throw bad(
          `The environment names the secret ${miss}, and this machine's secrets.env has no value for it`,
          { reason: "missing_secret", name: miss },
        );
    }
    for (const [idx, dir] of [params.cwd, ...(params.additionalDirectories ?? [])].entries()) {
      const kind = idx === 0 ? "working directory" : "directory";
      if (!isAbsolute(dir)) throw bad(`The ${kind} ${dir} is not an absolute path`);
      if (
        !(await stat(dir).then(
          (s) => s.isDirectory(),
          () => false,
        ))
      )
        throw bad(`The ${kind} ${dir} does not exist on the machine the daemon runs on`);
    }
    let worktree: SessionEntry["worktree"];
    let madeHere: wt.Worktree | undefined;
    if (meta[M.worktree] != null) {
      const asked = P.WorktreeRequestSchema.safeParse(meta[M.worktree]);
      if (!asked.success)
        throw bad("The worktree request is not one this daemon can read", {
          reason: "invalid_name",
        });
      try {
        const made = await wt.createWorktree(params.cwd, asked.data);
        if (made.created) madeHere = made;
        worktree = {
          root: made.root,
          path: made.path,
          managed: made.created,
          ...(made.branch !== undefined ? { branch: made.branch } : {}),
        };
        const setup = made.created ? env.scriptFor(environment?.setup) : undefined;
        if (setup !== undefined) {
          const { variables, scrub } = await env.shellVariablesOf(environment, core.dataDir);
          const ran = await env.runScript(setup, {
            cwd: made.path,
            variables,
            timeoutMs: env.SETUP_TIMEOUT_MS,
          });
          if (!ran.ok)
            worktree = { ...worktree, setupFailed: scrub(ran.output) || "The setup script failed" };
        }
      } catch (e) {
        if (madeHere) await wt.removeWorktree(madeHere).catch(() => undefined);
        if (e instanceof wt.WorktreeError) throw bad(e.message, { reason: e.reason, ...e.detail });
        throw e;
      }
      params = { ...params, cwd: worktree.path };
    }
    const id = randomUUID();
    const dirs = params.additionalDirectories;
    const baseEntry = {
      agent: agentId,
      agentSessionId: id,
      cwd: params.cwd,
      createdAt: new Date().toISOString(),
      prompted: false,
      turnOpen: false,
    };
    const entry: SessionEntry = {
      ...baseEntry,
      ...(origin !== undefined ? { origin } : {}),
      ...(plugins !== undefined ? { plugins } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(dirs?.length ? { additionalDirectories: dirs } : {}),
      ...(params.mcpServers?.length ? { mcpServers: params.mcpServers } : {}),
      ...(params.systemPrompt != null ? { systemPrompt: params.systemPrompt } : {}),
      ...(environment !== undefined ? { environment } : {}),
    };
    const log = await core.store.open(id).catch(async (e) => {
      if (madeHere) await wt.removeWorktree(madeHere).catch(() => undefined);
      throw e;
    });
    const s = new sess.Session(id, entry, log);
    core.watch(s);
    try {
      await log.append({
        kind: "meta",
        data: { event: "created", agent: agentId, cwd: params.cwd },
      });
      const { _meta: _cm, ...rest } = params;
      const [offered, saved] = [def.providerModels?.(), { ...core.defaults.get(agentId) }];
      if (offered !== undefined && isGoneOwnModel(saved.model, offered)) delete saved.model;
      const startModel = { ...def.newSession, ...saved, ...overrides }.model;
      const {
        link,
        created: ans,
        generation,
      } = await core.startAgent(
        s,
        startModel !== undefined ? { ...rest, _meta: { [M.model]: startModel } } : rest,
      );
      if (!ans) throw new Error("The agent did not answer session/new");
      s.entry = { ...s.entry, agentSessionId: ans.sessionId };
      const chosen = { ...saved, ...overrides };
      const config = { ...def.newSession, ...chosen };
      let options: SessionConfigOption[] = ans.configOptions ?? [];
      for (const [configId, value] of sess.orderedConfigEntries(config)) {
        try {
          const changed = await link.agent.request(methods.agent.session.setConfigOption, {
            sessionId: s.entry.agentSessionId,
            configId,
            type: "id",
            value,
          });
          if (changed.configOptions.length > 0) options = changed.configOptions;
        } catch (e) {
          if (chosen[configId] === undefined) {
            delete config[configId];
            continue;
          }
          throw new err.RpcError(C.InvalidConfig, "The agent refused the configuration", {
            configId,
            detail: e instanceof Error ? e.message : String(e),
          });
        }
      }
      const recorded = { ...sess.currentValues(options), ...(s.entry.config ?? {}), ...config };
      if (Object.keys(recorded).length > 0) s.entry = { ...s.entry, config: recorded };
      core.publishSession(s, generation);
      s.lastActive = core.now();
      await core.index.put(id, s.entry);
      core.changed();
      core.letGoOfOldestAhead(s);
      core.restartIfStale(s);
      const wtInfo = worktree
        ? { path: worktree.path, ...(worktree.branch ? { branch: worktree.branch } : {}) }
        : undefined;
      return {
        sessionId: id,
        configOptions: options,
        ...(wtInfo ? { _meta: { [M.worktree]: wtInfo } } : {}),
      };
    } catch (e) {
      s.closed = true;
      s.link?.kill();
      core.sessions.delete(id);
      await log.close();
      await core.index.delete(id).catch(() => undefined);
      await core.store.remove(id).catch(() => undefined);
      if (madeHere) await wt.removeWorktree(madeHere).catch(() => undefined);
      throw e;
    }
  });

  if (!guard.executorOnly) {
    cycle(P.gitBranches, ({ cwd }) =>
      wt.listBranches(cwd).catch((e) => {
        throw e instanceof wt.WorktreeError ? bad(e.message, { reason: e.reason }) : e;
      }),
    );
  }

  app.onRequest(methods.agent.session.list, async ({ params }) => {
    const said =
      (params?._meta as Record<string, unknown> | null | undefined)?.[M.onlyPrompted] === true;
    const page = sessionPage(core.index, params ?? {}, guard.allowListed);
    const rows = await mapBounded(page.entries, 4, async ([id, entry]) => {
      try {
        return await row(core, id, entry, said);
      } catch (e) {
        if (e instanceof err.RpcError && e.code === err.RESOURCE_NOT_FOUND) return undefined;
        if (!(e instanceof err.RpcError) || e.code !== C.LogUnavailable) throw e;
        return {
          sessionId: id,
          cwd: entry.cwd,
          updatedAt: entry.createdAt,
          _meta: { ...baseMeta(core, entry), [M.state]: "stopped", [M.historyFailed]: true },
        };
      }
    });
    const sessions = rows.filter(
      (r): r is NonNullable<typeof r> =>
        r !== undefined &&
        core.index.get(r.sessionId) !== undefined &&
        core.sessions.get(r.sessionId)?.closed !== true,
    );
    return { sessions, ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}) };
  });

  app.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    guard.checkConfigKey?.(params.configId);
    const s = await core.session(params.sessionId);
    const link = await core.ensureAgent(s);
    const ans = await link.agent.request(methods.agent.session.setConfigOption, {
      ...params,
      sessionId: s.entry.agentSessionId,
    });
    const value = "value" in params ? params.value : undefined;
    if (typeof value === "string") {
      const config = { ...(s.entry.config ?? {}), [params.configId]: value };
      s.entry = { ...s.entry, config };
      await core.index.update(s.id, { config });
      core.changed();
    }
    core.restartIfStale(s);
    return ans;
  });

  app.onRequest(methods.agent.session.close, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    const s = core.sessions.get(params.sessionId);
    if (s) core.returnQueue(s, "closed");
    s?.link?.kill();
    return {};
  });

  app.onRequest(methods.agent.session.delete, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    let s: sess.Session;
    try {
      s = await core.session(params.sessionId);
    } catch (e) {
      if (!(e instanceof err.RpcError) || e.code !== C.LogUnavailable) throw e;
      try {
        await core.index.delete(params.sessionId);
        await core.store.remove(params.sessionId);
      } finally {
        core.changed();
      }
      return {};
    }
    if (s.busy()) throw err.sessionBusy(s.id);
    const sw = s.entry.worktree;
    const tree: wt.Worktree | undefined = sw?.managed
      ? { root: sw.root, path: sw.path, ...(sw.branch !== undefined ? { branch: sw.branch } : {}) }
      : undefined;
    const discard =
      (params._meta as Record<string, { discard?: unknown }> | null | undefined)?.[M.worktree]
        ?.discard === true;
    let unsaved: Awaited<ReturnType<typeof wt.unsavedIn>> | undefined;
    if (tree) {
      try {
        unsaved = await wt.unsavedIn(tree);
      } catch (e) {
        if (!discard)
          throw bad("The worktree could not be checked for unsaved work", {
            reason: "unsaved_changes",
            files: [],
            commits: [],
            detail: e instanceof Error ? e.message : String(e),
          });
      }
      if (unsaved && (unsaved.files.length > 0 || unsaved.commits.length > 0) && !discard)
        throw bad("The worktree holds work that is not saved elsewhere", {
          reason: "unsaved_changes",
          files: unsaved.files.slice(0, 50),
          commits: unsaved.commits.slice(0, 50),
        });
    }
    s.closed = true;
    s.link?.kill();
    for (const a of s.attachments) s.detach(a);
    void core.terminals.closeSession(s.id);
    try {
      await core.index.delete(s.id);
      core.sessions.delete(s.id);
      await s.log.close();
      await core.store.remove(s.id);
      if (tree) {
        const cleanup = env.scriptFor(env.environmentOf(s.entry)?.cleanup);
        if (cleanup) {
          const { variables } = await env.shellVariables(s.entry, core.dataDir);
          if (
            !(
              await env.runScript(cleanup, {
                cwd: tree.path,
                variables,
                timeoutMs: env.CLEANUP_TIMEOUT_MS,
              })
            ).ok
          )
            core.log.warn("worktree_cleanup_failed", {});
        }
        await wt
          .removeWorktree(tree, unsaved === undefined ? discard : unsaved.commits.length > 0)
          .catch(() => core.log.warn("worktree_remove_failed", {}));
      }
    } finally {
      core.changed();
    }
    return {};
  });

  const patchSession =
    (apply: (s: sess.Session) => Promise<Partial<SessionEntry>>) =>
    async (p: { sessionId: string }) => {
      guard.checkSession?.(p.sessionId);
      const s = await core.session(p.sessionId);
      const patch = await apply(s);
      s.entry = { ...s.entry, ...patch };
      await core.index.update(s.id, patch);
      core.changed();
      return {};
    };
  cycle(P.sessionSetTitle, (p) =>
    patchSession(async () => ({ title: p.title, titleFromAgent: false }))(p),
  );
  if (guard.executorOnly) return;

  cycle(P.sessionDismissBackground, async ({ sessionId, taskIds }) => {
    const s = await core.session(sessionId);
    let dismissed = 0;
    for (const id of new Set(taskIds)) {
      const t = s.unknownBackground.get(id);
      if (!t || t.dismissing) continue;
      t.dismissing = true;
      const data = t.task
        ? { sessionUpdate: "_cycle/task_update", taskId: id, state: "stopped" }
        : {
            sessionUpdate: "subagent_update",
            sessionId: id,
            _meta: { [M.subagent]: { toolCallId: t.toolCallId, status: "dismissed" } },
          };
      if (!(await core.write(s, { kind: "update", data } as never))) {
        t.dismissing = false;
        throw err.logUnavailable(sessionId, s.historyError ?? sess.HISTORY_NOT_SAVED);
      }
      if (s.unknownBackground.get(id) === t) s.unknownBackground.delete(id);
      dismissed++;
    }
    if (dismissed) core.changed();
    return { dismissed };
  });
  cycle(P.sessionStopSubagent, async ({ sessionId, childId }) => {
    const s = await core.session(sessionId);
    if (!s.link || childId === s.entry.agentSessionId || !s.canStop(childId))
      return { stopping: false };
    await s.link.agent
      .notify(methods.agent.session.cancel, { sessionId: childId })
      .catch(() => undefined);
    core.log.info("subagent_stop_asked", { session: s.id });
    return { stopping: true };
  });
  cycle(P.sessionArchive, async (p) => {
    const done = await patchSession(async (s) => {
      if (s.busy()) throw err.sessionBusy(s.id);
      return { archived: true };
    })(p);
    void core.terminals.closeSession(p.sessionId);
    return done;
  });
  cycle(P.sessionUnarchive, (p) => patchSession(async () => ({ archived: false }))(p));
  cycle(P.sessionMarkRead, async (p) => {
    const s = await core.session(p.sessionId);
    const lastSeq = s.log.lastSeq();
    if (p.seq > lastSeq)
      throw bad("seq is past the session's last record", { sessionId: s.id, seq: p.seq, lastSeq });
    if (p.seq <= (s.entry.readSeq ?? 0)) return {};
    const unread = s.unread();
    await core.index.update(s.id, (e) => ({ readSeq: Math.max(e.readSeq ?? 0, p.seq) }));
    s.entry = { ...s.entry, readSeq: core.index.get(s.id)?.readSeq ?? p.seq };
    if (s.unread() !== unread) core.changed();
    return {};
  });
};
