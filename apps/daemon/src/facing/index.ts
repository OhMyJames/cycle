import { rename, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  type AgentApp,
  agent as acpAgent,
  methods,
} from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { cycleOn } from "../acp.ts";
import type { Core } from "../daemon.ts";
import { appVersionPath } from "../data-dir.ts";
import { workspaceFile, workspaceStatus } from "../diff.ts";
import { docPrompt, humanAuthor, materializedDocRelPath } from "../docs.ts";
import { listDocuments, readDocument } from "../documents/methods.ts";
import { environmentOf, scriptFor, shellVariables } from "../environment.ts";
import * as err from "../errors.ts";
import { searchFiles } from "../files.ts";
import { listFolders } from "../folders.ts";
import { listFolder, readArtifactFile, readFile } from "../fs.ts";
import { ignoredNames, worktreeRootsOf } from "../git.ts";
import { attach } from "../log/replay.ts";
import type { LogRecord } from "../log/types.ts";
import { withProviderModels } from "../providers.ts";
import { removeSecret, secretKeys, setSecret } from "../secrets.ts";
import { type ClientConn, checkedConfig, type Session } from "../session.ts";
import { cleanStorage, readStorage } from "../storage.ts";
import type { TerminalSink } from "../terminals.ts";
import { realFolder } from "../trust-file.ts";
import { VERSION_FORMAT } from "../version.ts";
import { runWorktreeContext, runWorktreeGit, runWorktreeVerify } from "../worktree-exec.ts";
import { registerSessions } from "./sessions.ts";

export type { Core };
export type Me = () => ClientConn;
export { cycleOn };

const M = P.META;
const SESSION_UPDATE = methods.client.session.update;
const CAPS = (
  "sessionListPages,queue,steer,files,folders,filesInFolder,fs,diff,docs,documentsRead,trust,connectors," +
  "planUsage,agentSetup,storage,agentPrewarm,sessionMentions,terminal,environments," +
  "worktrees,worktreeExec,worktreeExecPrograms,vault,selfUpdate,selfUpdateDrain"
).split(",");

type InitParams = {
  _meta?: Record<string, unknown> | null;
  capabilities?: { elicitation?: { form?: unknown } } | null;
};

export const bindConnectionInit = (me: Me, params: InitParams): void => {
  const req = params._meta?.[M.protocolVersion];
  me().ackReturns = params._meta?.[M.ackReturns] === true;
  me().updateNotify = params._meta?.[M.updateNotify] === true;
  me().elicitation = params.capabilities?.elicitation?.form != null;
  if (typeof req === "string" && req.split(".")[0] !== P.CYCLE_PROTOCOL_VERSION.split(".")[0]) {
    const data = { supported: [P.CYCLE_PROTOCOL_VERSION], requested: req };
    throw new err.RpcError(err.UNSUPPORTED_VERSION, "Unsupported Cycle protocol version", data);
  }
};

export const registerAttach = (
  app: AgentApp,
  core: Core,
  me: Me,
  opts: { checkSession?: (id: string) => void } = {},
): void => {
  app.onRequest(methods.agent.session.resume, async ({ params }) => {
    opts.checkSession?.(params.sessionId);
    const s = await core.session(params.sessionId);
    const raw = params.replayFrom as { type?: string } | null | undefined;
    let after = s.log.lastSeq();
    if (raw != null) {
      if (raw.type === "start") after = 0;
      else if (raw.type === "_cycle.seq") {
        const parsed = P.ReplayFromSeqSchema.safeParse(raw);
        if (!parsed.success)
          throw new err.RpcError(err.INVALID_PARAMS, "Bad replayFrom", { replayFrom: raw });
        after = parsed.data.after;
      } else throw new err.RpcError(err.INVALID_PARAMS, "Unknown replayFrom", { replayFrom: raw });
    }
    const conn = me();
    const att = s.attach(conn, core.now());
    const live = () => {
      if (!s.attachments.has(att)) throw new err.RpcError(-32800, "Attachment ended");
    };
    const send = async (rec: LogRecord) => {
      live();
      if (rec.kind === "update") {
        const u = rec.data as {
          sessionUpdate: string;
          entries?: P.QueueEntry[];
          returnId?: string;
        };
        const update =
          u.sessionUpdate === P.QUEUE_UPDATE && u.returnId
            ? { sessionUpdate: P.QUEUE_UPDATE, entries: u.entries }
            : rec.data;
        await att.conn.notify(SESSION_UPDATE, {
          sessionId: s.id,
          update,
          _meta: { [M.seq]: rec.seq, [M.ts]: rec.ts },
        });
      } else if (rec.kind === "request") {
        const p = s.pending.get((rec.data as { requestId: string }).requestId);
        if (p !== undefined) core.offer(s, p, att);
      }
    };
    try {
      const { detach, flush } = await attach(s.log, after, send, async (replayedTo) => {
        if (raw != null) {
          live();
          await conn.notify(SESSION_UPDATE, {
            sessionId: s.id,
            update: { sessionUpdate: "replay_complete" },
            _meta: { [M.seq]: replayedTo },
          });
        }
        live();
        await conn.notify(SESSION_UPDATE, { sessionId: s.id, update: s.snapshot() });
      });
      att.detach = detach;
      att.flush = flush;
      if (!s.attachments.has(att)) detach();
      live();
    } catch (e) {
      s.detach(att);
      throw e;
    }
    for (const p of s.pending.values()) core.offer(s, p, att);
    att.ready = true;
    core.returnStale(s);
    core.offerReturn(s);
    const pending = [...s.pending.values()].filter((p) => p.asked.has(att)).map((p) => p.requestId);
    return { configOptions: [], _meta: { [M.pending]: pending } };
  });
};

export const registerPrompts = (
  app: AgentApp,
  core: Core,
  me: Me,
  opts: { checkSession?: (id: string) => void } = {},
): void => {
  const cycle = cycleOn(app, core.log);
  app.onRequest(methods.agent.session.prompt, async ({ params }) => {
    opts.checkSession?.(params.sessionId);
    const s = await core.session(params.sessionId);
    if (s.historyError !== undefined) throw err.logUnavailable(s.id, s.historyError);
    const prob = P.checkPrompt(params.prompt, core.definition(s.entry.agent).promptCapabilities);
    if (prob !== undefined)
      throw new err.RpcError(
        err.INVALID_PARAMS,
        `The prompt cannot be sent: ${P.describePromptProblem(prob)}`,
        { sessionId: s.id, ...prob },
      );
    return core.turns.submit(s, { prompt: params.prompt, meta: params._meta });
  });
  app.onNotification(methods.agent.session.cancel, async ({ params }) => {
    if (opts.checkSession) {
      try {
        opts.checkSession(params.sessionId);
      } catch {
        return;
      }
    }
    const s = core.sessions.get(params.sessionId);
    if (!s) return;
    for (const p of [...s.pending.values()]) core.settle(s, p, p.cancelled);
    core.returnQueue(s, "cancelled");
    s.startingCancels++;
    await s.link?.agent
      .notify(methods.agent.session.cancel, { sessionId: s.entry.agentSessionId })
      .catch(() => undefined);
  });
  cycle(P.promptAckReturn, async ({ sessionId, returnId }) => {
    opts.checkSession?.(sessionId);
    return { acknowledged: await core.ackReturn(await core.session(sessionId), me(), returnId) };
  });
  cycle(P.promptDequeue, async (p) => {
    opts.checkSession?.(p.sessionId);
    return core.turns.dequeue(await core.session(p.sessionId), p.queueId);
  });
};

export const registerAgents = (
  app: AgentApp,
  core: Core,
  opts: { readOnly?: boolean } = {},
): void => {
  const cycle = cycleOn(app, core.log);
  cycle(P.agentsList, async () => ({
    agents: await Promise.all(
      [...core.agents.values()].map(async (a) => {
        const configSchema = withProviderModels(
          core.optionsCache.apply(a.id, a.configSchema),
          a.providerModels?.() ?? [],
        );
        const caps = a.promptCapabilities ? { promptCapabilities: a.promptCapabilities } : {};
        return {
          id: a.id,
          name: a.name,
          available: (await a.available?.()) ?? true,
          configSchema,
          ...caps,
          ...(a.steer ? { steer: true } : {}),
        };
      }),
    ),
  }));
  cycle(P.daemonUpdateRead, () => core.updateState());
  if (opts.readOnly) return;
  cycle(P.planUsageRead, () => ({ agents: Object.fromEntries(core.planUsage) }));
  cycle(P.agentDefaultsRead, (p) => {
    core.definition(p.agent);
    return { config: core.defaults.get(p.agent) };
  });
  cycle(P.agentDefaultsSet, async (p) => {
    await core.defaults.set(p.agent, checkedConfig(core.definition(p.agent), p.config));
    core.clients.broadcast(P.NOTIFICATIONS.agentDefaultsChanged, { agent: p.agent });
    return {};
  });
};

type ExecGuard = {
  programs?: readonly string[] | undefined;
  programEnv?: Readonly<Record<string, string>> | undefined;
  resolveRepoRoot?: (raw: string) => Promise<string>;
  checkWorktreeCwd?: (raw: string) => Promise<string>;
};

export const registerWorktreeExec = (
  app: AgentApp,
  core: Core,
  me: Me,
  guard: ExecGuard = {},
): void => {
  const cycle = cycleOn(app, core.log);
  const ctx = () => ({
    tracker: core.worktreeExec,
    connectionId: me().id,
    programs: guard.programs,
    programEnv: guard.programEnv,
  });
  cycle(P.worktreeVerify, async (p) =>
    runWorktreeVerify(
      core.dataDir,
      { ...p, cwd: guard.checkWorktreeCwd ? await guard.checkWorktreeCwd(p.cwd) : p.cwd },
      ctx(),
    ),
  );
  cycle(P.worktreeGit, async (p) => {
    const res =
      "repoRoot" in p && guard.resolveRepoRoot
        ? { ...p, repoRoot: await guard.resolveRepoRoot(p.repoRoot) }
        : "cwd" in p && guard.checkWorktreeCwd
          ? { ...p, cwd: await guard.checkWorktreeCwd(p.cwd) }
          : p;
    return runWorktreeGit(core.dataDir, res, ctx());
  });
  cycle(P.worktreeContext, async (p) =>
    (p.op === "read_text" || p.op === "check_paths") && guard.checkWorktreeCwd
      ? runWorktreeContext(core.dataDir, { ...p, cwd: await guard.checkWorktreeCwd(p.cwd) })
      : runWorktreeContext(core.dataDir, p),
  );
};

export const facing = (core: Core, holder: { value?: ClientConn }): AgentApp => {
  const me: Me = () => {
    if (!holder.value) throw new Error("connection not ready");
    return holder.value;
  };
  const app = acpAgent({ name: "cycle" });
  const cycle = cycleOn(app, core.log);
  const ok = async (w: unknown) => {
    await w;
    return {};
  };

  app.onRequest(methods.agent.initialize, async ({ params }) => {
    bindConnectionInit(me, params as never);
    const appVer = params._meta?.[M.appVersion];
    if (typeof appVer === "string" && VERSION_FORMAT.test(appVer)) {
      const path = appVersionPath(core.dataDir);
      const aside = `${path}.${process.pid}.tmp`;
      writeFile(aside, `${appVer}\n`, { mode: 0o600 })
        .then(() => rename(aside, path))
        .catch((e: unknown) => core.log.warn("app_version_not_saved", { error: String(e) }));
    }
    const sessionOps = ["archive", "rename", "delete", "markRead", "stopSubagent"];
    const sp = core.plugins.hasSessionPlugins() ? { sessionPlugins: true } : {};
    const docs = core.connectors.hasDocuments() ? { documents: true } : {};
    const caps = {
      ...Object.fromEntries(CAPS.map((k) => [k, true])),
      replay: ["start", "_cycle.seq"],
      agents: [...core.agents.keys()],
      sessionOps,
      plugins: core.plugins.agents(),
      ...sp,
      ...docs,
    };
    return {
      protocolVersion: 2,
      info: { name: "cycle", version: core.version },
      capabilities: { session: {} },
      _meta: { [M.protocolVersion]: P.CYCLE_PROTOCOL_VERSION, [M.capabilities]: caps },
    };
  });

  registerSessions(app, core);
  registerAttach(app, core, me);
  registerPrompts(app, core, me);
  registerAgents(app, core);
  registerWorktreeExec(app, core, me);

  const busy = (agent: string) =>
    [...core.sessions.values()].some(
      (s: Session) =>
        s.entry.agent === agent &&
        !s.closed &&
        (s.preparing > 0 ||
          s.starting !== undefined ||
          s.entry.turnOpen === true ||
          s.busy() ||
          s.pending.size > 0 ||
          s.backgroundCount() > 0),
    );
  cycle(P.storageRead, async () => ({
    agents: await readStorage(core.agentHomes(), core.dataDir),
  }));
  cycle(P.storageClean, async (p) =>
    busy(p.agent)
      ? {
          cleaned: false as const,
          problem: "busy" as const,
          message: "A session of this agent is working. Clean up when it has finished.",
        }
      : cleanStorage(
          core.agentHomes(),
          core.dataDir,
          p.agent,
          () => busy(p.agent),
          core.cacheRemovals,
        ),
  );

  cycle(P.agentSetupRead, (p) => core.readAgentSetup(p));
  cycle(P.agentSetupSetRuntime, (p) => core.setAgentRuntime(p));
  cycle(P.agentPrewarm, (p) => ok(core.prewarmAgent(p.agent)));
  cycle(P.agentAuthStart, (p) => core.startAgentAuth(me().id, p));
  cycle(P.agentAuthSubmit, (p) => core.submitAgentAuth(me().id, p));
  cycle(P.agentAuthCancel, (p) => core.cancelAgentAuth(me().id, p));
  cycle(P.agentAuthLogout, (p) => core.logoutAgent(p));

  const trusted = (repo: string) => core.trust.of(repo).trusted === true;
  cycle(P.filesSearch, async (p) => {
    if (p.cwd !== undefined && (!isAbsolute(p.cwd) || p.cwd.includes("\0")))
      throw new err.RpcError(err.INVALID_PARAMS, "cwd must be an absolute path", { cwd: p.cwd });
    const cwd = p.cwd ?? (await core.session(p.sessionId as string)).entry.cwd;
    return { root: cwd, ...(await searchFiles(cwd, p.query, p.limit)) };
  });
  cycle(P.foldersList, (p) => listFolders(p.path, p.hidden === true));
  cycle(P.fsList, (p) =>
    listFolder(core.cwdOf(p.sessionId), p.path, (d, n) => ignoredNames(d, n, trusted)),
  );
  cycle(P.fsRead, (p) => {
    if (p.scope !== "artifact")
      return readFile(core.cwdOf(p.sessionId), p.path, p.offset, (r) =>
        worktreeRootsOf(r, trusted),
      );
    const [entry, loaded] = [core.index.get(p.sessionId), core.sessions.get(p.sessionId)];
    if (!entry || loaded?.closed) throw err.sessionNotFound(p.sessionId);
    const active = loaded?.entry ?? entry;
    return readArtifactFile(
      core.agents.get(active.agent)?.sessionArtifactDir?.(active.agentSessionId),
      p.path,
      p.offset,
    );
  });
  cycle(P.diffStatus, (p) => workspaceStatus(core.cwdOf(p.sessionId), trusted));
  cycle(P.diffFile, (p) => workspaceFile(core.cwdOf(p.sessionId), p.path, trusted));

  cycle(P.docRead, (p) => {
    if ("documentId" in p) {
      const adapter = core.cloudDocAdapter(p.documentId, {
        ...(p.version !== undefined ? { version: p.version } : {}),
      });
      return core.docs.readAdapter(adapter);
    }
    return core.docs.read(core.cwdOf(p.sessionId), p.path);
  });
  cycle(P.documentsRead, (p) => readDocument(core.documentStore(), p));
  cycle(P.documentsList, (p) => listDocuments(core.documentStore(), p));
  cycle(P.docComment, async (p) => {
    if ("documentId" in p) {
      const metaAdapter = core.cloudDocAdapter(
        p.documentId,
        p.sessionId !== undefined ? { sessionId: p.sessionId } : {},
      );
      const doc = await core.docs.readAdapter(metaAdapter);
      let sessionId = p.sessionId;
      if (sessionId === undefined) {
        const snap = await core
          .documentStore()
          ?.read({ documentId: p.documentId })
          .catch(() => undefined);
        if (snap?.createdBySessionId && core.index.get(snap.createdBySessionId)) {
          sessionId = snap.createdBySessionId;
        }
      }
      if (sessionId === undefined) {
        throw new err.RpcError(err.INVALID_PARAMS, "A session is required to run the comment", {
          reason: "no_session",
        });
      }
      const s = await core.session(sessionId);
      if (s.historyError !== undefined) throw err.logUnavailable(s.id, s.historyError);
      if ((s.busy() || core.draining()) && s.queue.length >= P.QUEUE_LIMIT)
        throw err.queueFull(s.id, P.QUEUE_LIMIT);
      const cwd = core.cwdOf(s.id);
      const author = await humanAuthor(cwd);
      const adapter = core.cloudDocAdapter(p.documentId, { sessionId: s.id });
      let commentId: string;
      let threadId: string;
      if (p.threadId !== undefined) {
        ({ commentId } = await core.docs.replyAdapter(adapter, p.threadId, {
          text: p.text,
          author,
          intent: p.intent,
          reopen: true,
        }));
        threadId = p.threadId;
      } else {
        ({ commentId } = await core.docs.addThreadAdapter(adapter, {
          version: p.version,
          anchor: p.anchor,
          intent: p.intent,
          text: p.text,
          author,
        }));
        threadId = commentId;
      }
      const relPath = materializedDocRelPath(p.documentId, doc.path);
      try {
        await core.turns.submit(s, {
          prompt: [
            {
              type: "text",
              text: docPrompt({ path: relPath, anchor: p.anchor, intent: p.intent, text: p.text }),
            },
          ],
          doc: {
            documentId: p.documentId,
            path: relPath,
            commentId: threadId,
            intent: p.intent,
            version: p.version,
          },
        });
      } catch (e) {
        if (typeof e === "object" && e !== null && core.turns.docFailures.has(e)) throw e;
        const reply = {
          text: "This could not be given to the agent. Ask again.",
          author: { name: "cycle", kind: "agent" as const },
          resolve: false,
        };
        await core.docs
          .replyAdapter(adapter, threadId, reply)
          .then(({ version }) =>
            core.clients.broadcast(P.DOC_CHANGED, {
              documentId: p.documentId,
              version: Number(version),
              comment: { commentId: threadId, outcome: "failed" },
            }),
          )
          .catch(() => undefined);
        throw e;
      }
      return { commentId };
    }
    const s = await core.session(p.sessionId);
    if (s.historyError !== undefined) throw err.logUnavailable(s.id, s.historyError);
    if ((s.busy() || core.draining()) && s.queue.length >= P.QUEUE_LIMIT)
      throw err.queueFull(s.id, P.QUEUE_LIMIT);
    const cwd = core.cwdOf(s.id);
    const { commentId } = await core.docs.addThread(cwd, p.path, {
      ...p,
      author: await humanAuthor(cwd),
    });
    try {
      await core.turns.submit(s, {
        prompt: [{ type: "text", text: docPrompt(p) }],
        doc: { path: p.path, commentId, intent: p.intent },
      });
    } catch (e) {
      if (typeof e === "object" && e !== null && core.turns.docFailures.has(e)) throw e;
      const reply = {
        text: "This could not be given to the agent. Ask again.",
        author: { name: "cycle", kind: "agent" as const },
        resolve: false,
      };
      await core.docs
        .reply(cwd, p.path, commentId, reply)
        .then(({ version }) =>
          core.clients.broadcast(P.DOC_CHANGED, {
            sessionId: s.id,
            path: p.path,
            version,
            comment: { commentId, outcome: "failed" },
          }),
        )
        .catch(() => undefined);
      throw e;
    }
    return { commentId };
  });

  cycle(P.gatewayStatus, () => core.gateway.readStatus());
  cycle(P.gatewaySet, (p) => ok(core.gateway.set(p)));
  cycle(P.gatewayClear, () => ok(core.gateway.clear()));

  const sink = (): TerminalSink => ({ id: me().id, send: (m, p) => me().notify(m, p) });
  cycle(P.terminalCreate, async (p) => {
    const [cwd, entry] = [core.cwdOf(p.sessionId), core.index.get(p.sessionId)];
    if (entry?.archived)
      throw new err.RpcError(err.INVALID_PARAMS, "The session is archived", {
        sessionId: p.sessionId,
        reason: "archived",
      });
    let command: { title: string; script: string } | undefined;
    if (p.actionId !== undefined) {
      const action = (entry ? environmentOf(entry)?.actions : undefined)?.find(
        (a) => a.id === p.actionId,
      );
      const script = scriptFor(action?.command);
      if (!action || !script)
        throw new err.RpcError(err.INVALID_PARAMS, "The session's environment has no such action", {
          sessionId: p.sessionId,
          actionId: p.actionId,
          reason: "unknown_action",
        });
      command = { title: action.name, script };
    }
    const { variables: env } = await shellVariables(entry, core.dataDir);
    return core.terminals.create(p.sessionId, cwd, p.cols, p.rows, sink(), {
      env,
      ...(command ? { command } : {}),
    });
  });
  cycle(P.terminalList, (p) => {
    core.cwdOf(p.sessionId);
    return { terminals: core.terminals.list(p.sessionId) };
  });
  cycle(P.terminalAttach, (p) => core.terminals.attach(p.terminalId, sink()));
  cycle(P.terminalDetach, (p) => ok(core.terminals.detach(p.terminalId, me().id)));
  cycle(P.terminalInput, (p) => ok(core.terminals.input(p.terminalId, p.data)));
  cycle(P.terminalResize, (p) => ok(core.terminals.resize(p.terminalId, p.cols, p.rows)));
  cycle(P.terminalClose, (p) => ok(core.terminals.close(p.terminalId)));

  cycle(P.trustRead, async (p) => core.trust.of(await realFolder(p.path)));
  cycle(P.trustSet, async (p) => {
    const real = await realFolder(p.path);
    const trust = await core.trust.set(real, p.trusted);
    await core.applyTrust(real);
    return trust;
  });

  const pl = core.plugins;
  cycle(P.pluginsList, (p) => pl.list(p.agentId));
  cycle(P.pluginsAvailable, (p) => pl.available(p));
  cycle(P.pluginsInstall, async (p) => ({ plugin: await pl.install(p.agentId, p.id) }));
  cycle(P.pluginsUninstall, (p) => ok(pl.uninstall(p.agentId, p.id)));
  cycle(P.pluginsUpdate, (p) => pl.update(p.agentId, p.id));
  cycle(P.pluginsSetEnabled, async (p) => ({
    plugin: await pl.setEnabled(p.agentId, p.id, p.enabled),
  }));
  cycle(P.pluginSourcesAdd, async (p) => ({ source: await pl.addSource(p.agentId, p.location) }));
  cycle(P.pluginSourcesRemove, (p) => ok(pl.removeSource(p.agentId, p.id)));
  cycle(P.pluginSourcesRefresh, (p) => ok(pl.refreshSource(p.agentId, p.id)));

  const cn = core.connectors;
  cycle(P.connectorsList, async () => ({ connectors: await cn.list() }));
  cycle(P.connectorsAdd, async (p) => ({ connector: await cn.add(p) }));
  cycle(P.connectorsUpdate, async (p) => ({ connector: await cn.update(p) }));
  cycle(P.connectorsRemove, (p) => ok(cn.remove(p.id)));
  cycle(P.connectorsAuthStart, (p) => cn.authStart(p.id, p.redirectUri));
  cycle(P.connectorsAuthFinish, async (p) => ({ connector: await cn.authFinish(p) }));
  cycle(P.connectorsAuthClear, async (p) => ({ connector: await cn.authClear(p.id) }));

  cycle(P.providersList, () => ({
    providers: core.providers.list(),
    kinds: core.providers.kinds(),
  }));
  cycle(P.providersCatalog, (p) => ({ models: core.providers.catalog(p.kind) }));
  cycle(P.providersSave, async (p) => ({ provider: await core.providers.save(p.provider) }));
  cycle(P.providersRemove, (p) => ok(core.providers.remove(p.id)));

  const team = () => {
    if (!core.providers.team)
      throw new err.RpcError(err.INVALID_PARAMS, "Team models are not available.");
    return core.providers.team;
  };
  cycle(P.teamStatus, () => team().status());
  cycle(P.teamRefresh, (p) => team().refresh(p.force === undefined ? {} : { force: p.force }));

  cycle(P.vaultList, async () => ({
    items: (await secretKeys(core.dataDir)).map((key) => ({ key })),
  }));
  cycle(P.vaultSet, (p) => ok(setSecret(core.dataDir, p.key, p.value)));
  cycle(P.vaultRemove, (p) => ok(removeSecret(core.dataDir, p.key)));

  return app;
};
