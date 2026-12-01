// Sessions (docs/protocol.md §6, §8): making one, the list, its settings, closing and deleting it, and what a person
// changes of it (archived, read, its title, background work it no longer wants to see or wants stopped).
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  type AgentApp,
  methods,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk/experimental/v2";
import {
  CycleErrorCode,
  checkEnvironment,
  gitBranches,
  META,
  type SessionEnvironment,
  SessionOriginSchema,
  SessionPluginsSchema,
  secretKey,
  sessionArchive,
  sessionDismissBackground,
  sessionMarkRead,
  sessionSetTitle,
  sessionStopSubagent,
  sessionUnarchive,
  WorktreeRequestSchema,
} from "@cycle/protocol";
import { mapBounded } from "../bounded.ts";
import {
  environmentOf,
  environmentRowMeta,
  scriptFor,
  shellVariables,
  shellVariablesOf,
} from "../environment.ts";
import {
  INVALID_PARAMS,
  logUnavailable,
  RESOURCE_NOT_FOUND,
  RpcError,
  sessionBusy,
} from "../errors.ts";
import type { SessionEntry } from "../index-file.ts";
import { isGoneOwnModel } from "../providers.ts";
import { CLEANUP_TIMEOUT_MS, runScript, SETUP_TIMEOUT_MS } from "../scripts.ts";
import { missingSecrets } from "../secrets.ts";
import { HISTORY_NOT_SAVED, Session } from "../session.ts";
import { checkedConfig, currentValues, orderedConfigEntries } from "../session-config.ts";
import { sessionPage } from "../session-page.ts";
import { isUserMessage } from "../turns.ts";
import {
  createWorktree,
  listBranches,
  removeWorktree,
  unsavedIn,
  type Worktree,
  WorktreeError,
} from "../worktree.ts";
import { type Core, cycleOn } from "./core.ts";

/** How many sessions a list loads at once. */
const LIST_LOADS = 4;

/** The session's read-only artifact directory `_meta` entry, omitted when its agent defines none (docs/protocol.md §6). */
const artifactDirMeta = (core: Core, entry: SessionEntry): Record<string, string> => {
  const dir = core.agents.get(entry.agent)?.sessionArtifactDir?.(entry.agentSessionId);
  return dir !== undefined ? { [META.artifactDir]: dir } : {};
};

/**
 * Answers a list row straight from the index when the session is cold, settled (`turnOpen === false`, nothing queued)
 * and its file on disk still matches `entry.logStamp`. Missing, touched or damaged files miss and go through `core.session`.
 */
const cachedRow = async (
  core: Core,
  sessionId: string,
  entry: SessionEntry,
  onlyPrompted: boolean,
) => {
  if (
    core.sessions.has(sessionId) ||
    core.isLoading(sessionId) ||
    entry.turnOpen !== false ||
    entry.queued === true ||
    entry.prompted === undefined ||
    entry.lastSeq === undefined ||
    entry.logStamp === undefined ||
    core.store.stamp === undefined
  ) {
    return undefined;
  }
  const stamp = await core.store.stamp(sessionId);
  if (stamp !== entry.logStamp || core.sessions.has(sessionId) || core.isLoading(sessionId))
    return undefined;
  const fresh = core.index.get(sessionId);
  if (fresh === undefined) return undefined;
  if (onlyPrompted && !fresh.prompted) return { row: undefined };
  return {
    row: {
      sessionId,
      cwd: fresh.cwd,
      updatedAt: fresh.updatedAt ?? fresh.createdAt,
      _meta: {
        [META.archived]: fresh.archived === true,
        [META.agent]: fresh.agent,
        [META.state]: "stopped" as const,
        [META.lastSeq]: fresh.lastSeq ?? entry.lastSeq,
        [META.unread]: (fresh.attentionSeq ?? 0) > (fresh.readSeq ?? 0),
        ...(fresh.config !== undefined ? { [META.config]: fresh.config } : {}),
        ...(fresh.origin !== undefined ? { [META.origin]: fresh.origin } : {}),
        ...environmentRowMeta(fresh),
        ...artifactDirMeta(core, fresh),
        ...(fresh.usage !== undefined ? { [META.usage]: fresh.usage } : {}),
        ...(fresh.title !== undefined ? { title: fresh.title } : {}),
      },
    },
  };
};

/**
 * A session's row in the list, or undefined for one the person has not yet written to: a new session is a blank
 * conversation in the client until its first message, and only then is it in the list (docs/protocol.md §6).
 */
const row = async (core: Core, sessionId: string, entry: SessionEntry, onlyPrompted: boolean) => {
  const cached = await cachedRow(core, sessionId, entry, onlyPrompted);
  if (cached !== undefined) return cached.row;
  const session = await core.session(sessionId);
  // One whose history has failed is listed whatever it holds: the list is where it is deleted from.
  if (onlyPrompted && session.historyError === undefined && !(await prompted(core, session)))
    return undefined;
  const background = session.backgroundCount();
  return {
    sessionId,
    cwd: entry.cwd,
    updatedAt: session.updatedAt(),
    _meta: {
      [META.archived]: entry.archived === true,
      [META.agent]: entry.agent,
      [META.state]: session.status(),
      [META.lastSeq]: session.log.lastSeq(),
      [META.unread]: session.unread(),
      ...(session.unknownBackground.size
        ? { [META.backgroundUnknown]: [...session.unknownBackground.keys()] }
        : {}),
      ...(background > 0 ? { [META.background]: background } : {}),
      ...(session.historyError !== undefined ? { [META.historyFailed]: true } : {}),
      ...(entry.config !== undefined ? { [META.config]: entry.config } : {}),
      ...(entry.origin !== undefined ? { [META.origin]: entry.origin } : {}),
      ...environmentRowMeta(entry),
      ...artifactDirMeta(core, session.entry),
      ...(entry.usage !== undefined ? { [META.usage]: entry.usage } : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
    },
  };
};

/**
 * Whether the person has said anything in the session. Known from the index, or for an entry written before the index
 * kept it, from the log as the session loaded (the daemon's `#backfill`). A log that could not be read then is read again here,
 * and if it still cannot be it throws, and the session is listed as unreadable.
 */
const prompted = async (core: Core, session: Session): Promise<boolean> => {
  if (session.entry.prompted !== undefined) return session.entry.prompted;
  // As stored: an image is not read back from its blob to find out whether there is a message.
  const records = await session.log.read(undefined, { stored: true });
  const prompted = records.some(isUserMessage);
  // A message written while the log was being read has set it already.
  if (session.entry.prompted === undefined) core.remember(session, { prompted }, false);
  return session.entry.prompted ?? prompted;
};

/**
 * A session whose history cannot be read, as the list shows it: what the index knows, with no
 * `cycle/lastSeq` (that comes from the log) and no unread mark, and the marker.
 */
const unreadableRow = (core: Core, sessionId: string, entry: SessionEntry) => {
  return {
    sessionId,
    cwd: entry.cwd,
    updatedAt: entry.createdAt,
    _meta: {
      [META.archived]: entry.archived === true,
      [META.agent]: entry.agent,
      [META.state]: "stopped",
      [META.historyFailed]: true,
      ...(entry.config !== undefined ? { [META.config]: entry.config } : {}),
      ...(entry.origin !== undefined ? { [META.origin]: entry.origin } : {}),
      ...environmentRowMeta(entry),
      ...artifactDirMeta(core, entry),
      ...(entry.usage !== undefined ? { [META.usage]: entry.usage } : {}),
      ...(entry.title !== undefined ? { title: entry.title } : {}),
    },
  };
};

export type SessionGuard = {
  /** Executor-only mode: skips desktop-only session methods (archive, unarchive, markRead, dismissBackground, stopSubagent, gitBranches). */
  executorOnly?: boolean;
  /** Checks whether an existing session may be accessed; throws `sessionNotFound` when forbidden. */
  checkSession?: (sessionId: string) => void;
  /** Checks whether a config option key may be changed on this channel. */
  checkConfigKey?: (configId: string) => void;
  /** Filters entries returned by `session/list` before pagination. */
  allowListed?: (entry: SessionEntry) => boolean;
  /** Validates and resolves `session/new` inputs before any directory or worktree is touched. */
  checkNew?: (input: {
    cwd: string;
    additionalDirectories?: string[] | undefined;
    origin: SessionEntry["origin"];
    hasEnvironment: boolean;
    mcpServers?: unknown[] | undefined;
    plugins?: unknown;
    systemPrompt?: unknown;
    configOverrides: Record<string, string>;
  }) => Promise<{ cwd: string; additionalDirectories?: string[] | undefined }>;
};

export const registerSessions = (app: AgentApp, core: Core, guard: SessionGuard = {}): void => {
  const cycle = cycleOn(app, core.log);
  app.onRequest(methods.agent.session.new, async ({ params }) => {
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const agentId =
      typeof meta[META.agent] === "string"
        ? (meta[META.agent] as string)
        : [...core.agents.keys()][0];
    if (agentId === undefined)
      throw new RpcError(CycleErrorCode.AgentUnavailable, "No agent is configured");
    const definition = core.definition(agentId);
    const overrides = checkedConfig(
      definition,
      meta[META.config] === undefined ? {} : meta[META.config],
    );
    let origin: SessionEntry["origin"];
    if (meta[META.origin] !== undefined && meta[META.origin] !== null) {
      const parsedOrigin = SessionOriginSchema.safeParse(meta[META.origin]);
      if (!parsedOrigin.success)
        throw new RpcError(INVALID_PARAMS, "The session origin is not one this daemon can read");
      origin = parsedOrigin.data;
    }
    if (guard.checkNew !== undefined) {
      const checked = await guard.checkNew({
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
        origin,
        hasEnvironment: meta[META.environment] !== undefined && meta[META.environment] !== null,
        mcpServers: params.mcpServers,
        plugins: meta[META.plugins],
        systemPrompt: params.systemPrompt,
        configOverrides: overrides,
      });
      params = {
        ...params,
        cwd: checked.cwd,
        ...(checked.additionalDirectories !== undefined
          ? { additionalDirectories: checked.additionalDirectories }
          : {}),
      };
    }
    // The session plugins (docs/protocol.md §6 "会话插件"): each one shipped here and an agent that loads them, or no
    // session. For an agent that loads them only once installed, they are made installed now.
    let plugins: string[] | undefined;
    if (meta[META.plugins] !== undefined && meta[META.plugins] !== null) {
      const asked = SessionPluginsSchema.safeParse(meta[META.plugins]);
      if (!asked.success)
        throw new RpcError(INVALID_PARAMS, "The session plugins are not ones this daemon can read");
      if (definition.sessionPlugins !== true)
        throw new RpcError(INVALID_PARAMS, `The agent ${agentId} cannot load session plugins`, {
          reason: "unsupported",
        });
      core.plugins.sessionPlugins(asked.data);
      await core.plugins.prepareSession(agentId).catch((error: unknown) => {
        throw new RpcError(
          CycleErrorCode.AgentUnavailable,
          "The session plugins could not be made ready",
          {
            detail: error instanceof Error ? error.message : String(error),
          },
        );
      });
      plugins = asked.data;
    }
    // The session's environment (docs/protocol.md §6 "环境"): checked here, before anything is made.
    let environment: SessionEnvironment | undefined;
    if (meta[META.environment] !== undefined) {
      const checked = checkEnvironment(meta[META.environment]);
      if (!checked.ok) {
        const { problem } = checked;
        throw new RpcError(
          INVALID_PARAMS,
          problem.reason === "reserved_variable"
            ? `The environment may not set ${problem.name}: it is the daemon's`
            : problem.reason === "invalid_variable"
              ? `The environment's variable ${JSON.stringify(problem.name)} is not one a shell can take, or is there twice`
              : problem.reason === "too_large"
                ? `The environment is larger than ${problem.limit} bytes`
                : `The environment is not one this daemon can read: ${problem.detail}`,
          problem,
        );
      }
      environment = checked.environment;
      // A secret this machine has no value for is said now, by name, rather than found missing in a terminal later.
      const missing = await missingSecrets(core.dataDir, environment.secrets.map(secretKey));
      if (missing[0] !== undefined)
        throw new RpcError(
          INVALID_PARAMS,
          `The environment names the secret ${missing[0]}, and this machine's secrets.env has no value for it`,
          { reason: "missing_secret", name: missing[0] },
        );
    }
    // The directories are paths on THIS machine (the daemon's), not the client's. Say so up front.
    const directories = [params.cwd, ...(params.additionalDirectories ?? [])];
    for (const [index, directory] of directories.entries()) {
      if (!isAbsolute(directory)) {
        throw new RpcError(
          INVALID_PARAMS,
          `The ${index === 0 ? "working directory" : "directory"} ${directory} is not an absolute path`,
        );
      }
      if (
        !(await stat(directory).then(
          (s) => s.isDirectory(),
          () => false,
        ))
      )
        throw new RpcError(
          INVALID_PARAMS,
          `The ${index === 0 ? "working directory" : "directory"} ${directory} does not exist on the machine the daemon runs on`,
        );
    }
    // A worktree is made only for a session on this machine's repository, and the session runs in it.
    let worktree: SessionEntry["worktree"];
    let madeHere: Worktree | undefined;
    const requested = meta[META.worktree];
    if (requested !== undefined && requested !== null) {
      const asked = WorktreeRequestSchema.safeParse(requested);
      if (!asked.success)
        throw new RpcError(INVALID_PARAMS, "The worktree request is not one this daemon can read", {
          reason: "invalid_name",
        });
      try {
        const made = await createWorktree(params.cwd, asked.data);
        if (made.created) madeHere = made;
        worktree = {
          root: made.root,
          path: made.path,
          managed: made.created,
          ...(made.branch !== undefined ? { branch: made.branch } : {}),
        };
        // The setup script, once, in the new worktree.
        const setup = made.created ? scriptFor(environment?.setup) : undefined;
        if (setup !== undefined) {
          const { variables, scrub } = await shellVariablesOf(environment, core.dataDir);
          const ran = await runScript(setup, {
            cwd: made.path,
            variables,
            timeoutMs: SETUP_TIMEOUT_MS,
          });
          if (!ran.ok)
            worktree = { ...worktree, setupFailed: scrub(ran.output) || "The setup script failed" };
        }
      } catch (error) {
        if (madeHere !== undefined) await removeWorktree(madeHere).catch(() => undefined);
        if (error instanceof WorktreeError)
          throw new RpcError(INVALID_PARAMS, error.message, {
            reason: error.reason,
            ...error.detail,
          });
        throw error;
      }
      params = { ...params, cwd: worktree.path };
    }
    const id = randomUUID();
    const entry: SessionEntry = {
      agent: agentId,
      agentSessionId: id,
      cwd: params.cwd,
      ...(origin !== undefined ? { origin } : {}),
      ...(plugins !== undefined ? { plugins } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      createdAt: new Date().toISOString(),
      // Not in the list until the person's first message is on record (docs/protocol.md §6).
      prompted: false,
      turnOpen: false,
      // Kept to send again each time the agent starts. Not in the log: that goes to every client.
      ...(params.additionalDirectories?.length
        ? { additionalDirectories: params.additionalDirectories }
        : {}),
      ...(params.mcpServers?.length ? { mcpServers: params.mcpServers } : {}),
      ...(params.systemPrompt != null ? { systemPrompt: params.systemPrompt } : {}),
      // Its variables can be secrets: the index only, like the servers.
      ...(environment !== undefined ? { environment } : {}),
    };
    const log = await core.store.open(id).catch(async (error) => {
      // The worktree this request made goes with it: nothing was done in it.
      if (madeHere !== undefined) await removeWorktree(madeHere).catch(() => undefined);
      throw error;
    });
    const session = new Session(id, entry, log);
    core.watch(session);
    try {
      await log.append({
        kind: "meta",
        data: { event: "created", agent: agentId, cwd: params.cwd },
      });
      // What the agent is given of the request: not the client's `_meta`, which is the daemon's to read.
      const { _meta: _clientMeta, ...rest } = params;
      // The model the session starts with, told to the agent now: one that serves the owner's own models begins its
      // conversation with the right provider, which cannot be changed once it has begun.
      const offered = definition.providerModels?.();
      const saved = { ...core.defaults.get(agentId) };
      // A saved default that names one of the owner's models, gone since, is let go: only a model asked for now is an error.
      if (offered !== undefined && isGoneOwnModel(saved.model, offered)) delete saved.model;
      const startModel = { ...definition.newSession, ...saved, ...overrides }.model;
      const made =
        startModel !== undefined ? { ...rest, _meta: { [META.model]: startModel } } : rest;
      const { link, created: answer, generation } = await core.startAgent(session, made);
      if (answer === undefined) throw new Error("The agent did not answer session/new");
      session.entry = { ...session.entry, agentSessionId: answer.sessionId };
      // Cycle's defaults for the agent, then what the user set as its defaults, then what they asked of this one.
      const chosen = { ...saved, ...overrides };
      const config = { ...definition.newSession, ...chosen };
      // What the agent says its settings are now: each change answers with the whole set.
      let options: SessionConfigOption[] = answer.configOptions ?? [];
      for (const [configId, value] of orderedConfigEntries(config)) {
        try {
          const changed = await link.agent.request(methods.agent.session.setConfigOption, {
            sessionId: session.entry.agentSessionId,
            configId,
            type: "id",
            value,
          });
          if (changed.configOptions.length > 0) options = changed.configOptions;
        } catch (error) {
          // Cycle's own default, which nobody chose, may not fit what was chosen (an effort the chosen model does not
          // take): the agent's own default stands, and the session is made.
          if (chosen[configId] === undefined) {
            delete config[configId];
            continue;
          }
          throw new RpcError(CycleErrorCode.InvalidConfig, "The agent refused the configuration", {
            configId,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // On record with what the agent started in, not only what was set: a resume sends it again,
      // so a session keeps its mode even if the agent's default for new ones changes. What the
      // agent reported meanwhile (a mode it fell back to) is newer than its first answer.
      const recorded = {
        ...currentValues(options),
        ...(session.entry.config ?? {}),
        ...config,
      };
      if (Object.keys(recorded).length > 0) {
        session.entry = { ...session.entry, config: recorded };
      }
      // Publish the session only after every requested setting has been accepted.
      core.publishSession(session, generation);
      session.lastActive = core.now();
      await core.index.put(id, session.entry);
      core.changed();
      core.letGoOfOldestAhead(session);
      // Made stale while inside session/new (a sign-in/out or runtime change it was not yet listed for): it holds a
      // process made with the old state, and nothing has been asked of it yet, so it goes now.
      core.restartIfStale(session);
      return {
        sessionId: id,
        configOptions: options,
        ...(worktree !== undefined
          ? {
              _meta: {
                [META.worktree]: {
                  path: worktree.path,
                  ...(worktree.branch !== undefined ? { branch: worktree.branch } : {}),
                },
              },
            }
          : {}),
      };
    } catch (error) {
      session.closed = true;
      session.link?.kill();
      core.sessions.delete(id);
      await log.close();
      await core.index.delete(id).catch(() => undefined);
      await core.store.remove(id).catch(() => undefined);
      // The worktree this request made goes with it: nothing was done in it.
      if (madeHere !== undefined) await removeWorktree(madeHere).catch(() => undefined);
      throw error;
    }
  });

  // The branches a worktree could start from. Only for a folder on this machine; the folder is read, not trusted.
  if (guard.executorOnly !== true) {
    cycle(gitBranches, async ({ cwd }) => {
      try {
        return await listBranches(cwd);
      } catch (error) {
        if (error instanceof WorktreeError)
          throw new RpcError(INVALID_PARAMS, error.message, { reason: error.reason });
        throw error;
      }
    });
  }

  app.onRequest(methods.agent.session.list, async ({ params }) => {
    // Only a client that asks leaves out the sessions nothing has been said in: an older one opens a session it has
    // just made by finding it in the list (docs/protocol.md §6).
    const said =
      (params?._meta as Record<string, unknown> | null | undefined)?.[META.onlyPrompted] === true;
    const page = sessionPage(core.index, params ?? {}, guard.allowListed);
    // A session not loaded yet is read from disk to be listed: a few at a time, not one after another (CYCL-261), and
    // not all at once (each read holds its whole log in memory).
    const rows = await mapBounded(page.entries, LIST_LOADS, async ([sessionId, entry]) => {
      try {
        return await row(core, sessionId, entry, said);
      } catch (error) {
        // Deleted while the list was being read.
        if (error instanceof RpcError && error.code === RESOURCE_NOT_FOUND) return undefined;
        // One session whose history cannot be read is that session's problem, not the list's: it
        // is listed, marked, and says so when it is opened. Anything else is the list's.
        if (!(error instanceof RpcError) || error.code !== CycleErrorCode.LogUnavailable)
          throw error;
        return unreadableRow(core, sessionId, entry);
      }
    });
    // A session deleted while others were being read is left out, though its own row was read before it went.
    const present = (row: (typeof rows)[number]): row is NonNullable<typeof row> =>
      row !== undefined &&
      core.index.get(row.sessionId) !== undefined &&
      core.sessions.get(row.sessionId)?.closed !== true;
    return {
      sessions: rows.filter(present),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  });

  app.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    guard.checkConfigKey?.(params.configId);
    const session = await core.session(params.sessionId);
    const link = await core.ensureAgent(session);
    const answer = await link.agent.request(methods.agent.session.setConfigOption, {
      ...params,
      sessionId: session.entry.agentSessionId,
    });
    const value = "value" in params ? params.value : undefined;
    if (typeof value === "string") {
      const config = { ...(session.entry.config ?? {}), [params.configId]: value };
      session.entry = { ...session.entry, config };
      await core.index.update(session.id, { config });
      core.changed();
    }
    // An agent started only to take this setting, after its state changed: let go now that it has taken it.
    core.restartIfStale(session);
    return answer;
  });

  app.onRequest(methods.agent.session.close, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    const session = core.sessions.get(params.sessionId);
    if (session !== undefined) core.returnQueue(session, "closed");
    session?.link?.kill();
    return {};
  });

  app.onRequest(methods.agent.session.delete, async ({ params }) => {
    guard.checkSession?.(params.sessionId);
    let session: Session;
    try {
      session = await core.session(params.sessionId);
    } catch (error) {
      // A session whose history cannot be read can still be deleted: it is the way out of it.
      if (!(error instanceof RpcError) || error.code !== CycleErrorCode.LogUnavailable) throw error;
      try {
        await core.index.delete(params.sessionId);
        await core.store.remove(params.sessionId);
      } finally {
        core.changed();
      }
      return {};
    }
    if (session.status() === "running" || session.status() === "requires_action")
      throw sessionBusy(session.id);
    // A worktree Cycle made goes with the session, but not with work in it that nothing else holds.
    const tree = managedWorktree(session.entry);
    const discard =
      (params._meta as Record<string, unknown> | null | undefined)?.[META.worktree] !== undefined &&
      (params._meta as Record<string, { discard?: unknown }>)[META.worktree]?.discard === true;
    let unsaved: Awaited<ReturnType<typeof unsavedIn>> | undefined;
    if (tree !== undefined) {
      // Fails closed: what cannot be checked is not known to be saved.
      try {
        unsaved = await unsavedIn(tree);
      } catch (error) {
        if (!discard)
          throw new RpcError(INVALID_PARAMS, "The worktree could not be checked for unsaved work", {
            reason: "unsaved_changes",
            files: [],
            commits: [],
            detail: error instanceof Error ? error.message : String(error),
          });
      }
      if (
        unsaved !== undefined &&
        (unsaved.files.length > 0 || unsaved.commits.length > 0) &&
        !discard
      )
        throw new RpcError(INVALID_PARAMS, "The worktree holds work that is not saved elsewhere", {
          reason: "unsaved_changes",
          files: unsaved.files.slice(0, 50),
          commits: unsaved.commits.slice(0, 50),
        });
    }
    session.closed = true;
    session.link?.kill();
    for (const attachment of session.attachments) session.detach(attachment);
    // Gone from the list now; their processes end on their own time, not the answer's.
    void core.terminals.closeSession(session.id);
    try {
      // The index first, and the session out of the table at once: from then on nobody can load
      // it again or get hold of it (a list that was being read, a client that was reconnecting),
      // so none comes back from the dead while its log is being removed.
      await core.index.delete(session.id);
      core.sessions.delete(session.id);
      await session.log.close();
      await core.store.remove(session.id);
      if (tree !== undefined) {
        // A check that failed and was waved through by `discard` may hide commits: the branch goes with them.
        const discardCommits = unsaved === undefined ? discard : unsaved.commits.length > 0;
        await endWorktree(core, session.entry, tree, discardCommits);
      }
    } finally {
      core.changed();
    }
    return {};
  });

  const change =
    (apply: (session: Session) => Promise<Partial<SessionEntry>>) =>
    async (params: { sessionId: string }) => {
      guard.checkSession?.(params.sessionId);
      const session = await core.session(params.sessionId);
      const patch = await apply(session);
      session.entry = { ...session.entry, ...patch };
      await core.index.update(session.id, patch);
      core.changed();
      return {};
    };
  cycle(sessionSetTitle, (params) =>
    change(async () => ({ title: params.title, titleFromAgent: false }))(params),
  );
  if (guard.executorOnly === true) return;
  cycle(sessionDismissBackground, async ({ sessionId, taskIds }) => {
    const session = await core.session(sessionId);
    let dismissed = 0;
    for (const id of new Set(taskIds)) {
      const task = session.unknownBackground.get(id);
      if (!task || task.dismissing) continue;
      task.dismissing = true;
      if (
        !(await core.write(session, {
          kind: "update",
          // A task that is not a sub-agent ends with the `stopped` it already has (docs/protocol.md §9).
          data: task.task
            ? {
                sessionUpdate: "_cycle/task_update",
                taskId: id,
                state: "stopped",
              }
            : {
                sessionUpdate: "subagent_update",
                sessionId: id,
                _meta: { [META.subagent]: { toolCallId: task.toolCallId, status: "dismissed" } },
              },
        } as never))
      ) {
        task.dismissing = false;
        throw logUnavailable(sessionId, session.historyError ?? HISTORY_NOT_SAVED);
      }
      if (session.unknownBackground.get(id) === task) session.unknownBackground.delete(id);
      dismissed++;
    }
    if (dismissed) core.changed();
    return { dismissed };
  });
  cycle(sessionStopSubagent, async ({ sessionId, childId }) => {
    const session = await core.session(sessionId);
    // Only a sub-agent the agent said can be stopped, that is running, of an agent that is there (docs/protocol.md §9).
    const link = session.link;
    // Never the session's own id: a cancel in it is the turn's, and a stop must not end the turn.
    if (link === undefined || childId === session.entry.agentSessionId || !session.canStop(childId))
      return { stopping: false };
    // ACP v2: a cancel in the child's own session stops that child, not the turn. Its end comes as its subagent_update.
    await link.agent
      .notify(methods.agent.session.cancel, { sessionId: childId })
      .catch(() => undefined);
    core.log.info("subagent_stop_asked", { session: session.id });
    return { stopping: true };
  });
  cycle(sessionArchive, (params) =>
    change(async (session) => {
      if (session.status() === "running" || session.status() === "requires_action")
        throw sessionBusy(session.id);
      return { archived: true };
    })(params).then((done) => {
      // An archived session's terminals go with it (docs/protocol.md §8 "终端"): off the list now, their
      // processes ended in the background.
      void core.terminals.closeSession(params.sessionId);
      return done;
    }),
  );
  cycle(sessionUnarchive, (params) => change(async () => ({ archived: false }))(params));
  cycle(sessionMarkRead, async (params) => {
    const session = await core.session(params.sessionId);
    const lastSeq = session.log.lastSeq();
    if (params.seq > lastSeq) {
      throw new RpcError(INVALID_PARAMS, "seq is past the session's last record", {
        sessionId: session.id,
        seq: params.seq,
        lastSeq,
      });
    }
    const before = session.entry.readSeq ?? 0;
    if (params.seq <= before) return {};
    const unread = session.unread();
    // On disk first: if that fails, what the list says and what a restart reads stay the same.
    // Decided in the index's queue, so a lower mark that arrives meanwhile cannot undo this one.
    await core.index.update(session.id, (entry) => ({
      readSeq: Math.max(entry.readSeq ?? 0, params.seq),
    }));
    const readSeq = core.index.get(session.id)?.readSeq ?? params.seq;
    session.entry = { ...session.entry, readSeq };
    if (session.unread() !== unread) core.changed();
    return {};
  });
};

/** The worktree of a session when Cycle made it: the only kind Cycle removes. */
const managedWorktree = (entry: SessionEntry): Worktree | undefined =>
  entry.worktree?.managed === true
    ? {
        root: entry.worktree.root,
        path: entry.worktree.path,
        ...(entry.worktree.branch !== undefined ? { branch: entry.worktree.branch } : {}),
      }
    : undefined;

/** Cleanup in the worktree (a failure is logged, not a reason to keep it), then the worktree itself. */
const endWorktree = async (
  core: Core,
  entry: SessionEntry,
  tree: Worktree,
  discardCommits: boolean,
): Promise<void> => {
  const cleanup = scriptFor(environmentOf(entry)?.cleanup);
  if (cleanup !== undefined) {
    const ran = await runScript(cleanup, {
      cwd: tree.path,
      variables: (await shellVariables(entry, core.dataDir)).variables,
      timeoutMs: CLEANUP_TIMEOUT_MS,
    });
    if (!ran.ok) core.log.warn("worktree_cleanup_failed", {});
  }
  await removeWorktree(tree, discardCommits).catch(() =>
    core.log.warn("worktree_remove_failed", {}),
  );
};
