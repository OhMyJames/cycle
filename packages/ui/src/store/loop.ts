import type {
  LoopDismissBlockedRunResult as BridgeDismissBlockedRunResult,
  LoopDismissNoticesResult as BridgeDismissNoticesResult,
  LoopAction,
  LoopActResult,
  LoopActSurface,
  LoopAttachTicketDocumentResult,
  LoopBoardAnswer,
  LoopCancelRunResult,
  LoopChatResult,
  LoopCreateTicketDocumentInput,
  LoopCreateTicketDocumentResult,
  LoopCreateTicketInput,
  LoopCreateTicketResult,
  LoopDetachTicketDocumentResult,
  LoopDismissNoticesTarget,
  LoopGraphNodeAction,
  LoopGraphNodeEdits,
  LoopManyAction,
  LoopManyItem,
  LoopManyResult,
  LoopNoticesAnswer,
  LoopOperatorAction,
  LoopOperatorUndoResult,
  LoopPermissionAnswerResult,
  LoopPermissionDecision,
  LoopProjectChatResult,
  LoopProjectInfo,
  LoopRetryIntentsResult,
  LoopRunAnswer,
  LoopRunsAnswer,
  LoopSaveTicketStepsInput,
  LoopSaveTicketStepsResult,
  LoopSessionAnswer,
  LoopSetTicketAgentResult,
  LoopStats,
  LoopSurface,
  LoopTicketAnswer,
  LoopTicketChangeEvent,
  LoopTicketDocumentsAnswer,
  LoopTimelineEntry,
  LoopUpdateTicketInput,
  LoopUpdateTicketResult,
} from "../api.ts";
import { RequestGate, type StoreKit } from "./core.ts";

const isUnsupportedAppMethod = (e: unknown): boolean =>
  /cannot do .* yet\. Update Cycle|is not answered here|is not a method of the app|No handler registered/i.test(
    e instanceof Error ? e.message : String(e),
  );

export type LoopDismissBlockedRunResult =
  | BridgeDismissBlockedRunResult
  | { kind: "failed"; reason: "unsupported_app" };

export type LoopDismissNoticesResult =
  | BridgeDismissNoticesResult
  | { kind: "failed"; reason: "unsupported_app" };

export type LoopTimelineState =
  | "loading"
  | {
      kind: "ok";
      entries: LoopTimelineEntry[];
      hasMore: boolean;
      nextBefore: string | null;
      loadingMore: boolean;
    }
  | { kind: "no_server" }
  | { kind: "unreachable" };

export type LoopState = {
  projects: LoopProjectInfo[];
  workspaceRepos: Record<string, string | null>;
  connected?: boolean;
  runs?: LoopRunsAnswer;
  boards: Record<string, LoopBoardAnswer | "loading">;
  timelines: Record<string, LoopTimelineState>;
  stats: Record<string, LoopStats | null>;
  knownSessions: Record<string, string[]>;
  notices: Record<string, LoopNoticesAnswer>;
  operatorActions: Record<string, LoopOperatorAction[]>;
  activity: Record<string, number>;
  request?: { projectKey: string; identifier?: string | undefined; n: number };
};

const runKeys = (runs: LoopRunsAnswer | undefined, key: string): string =>
  runs?.kind === "ok" ? [...(runs.running[key] ?? [])].sort().join(",") : "";

const offline = { kind: "failed" as const, reason: "offline" as const };
const unreachable = { kind: "unreachable" as const };

export class LoopSlice {
  readonly #kit: StoreKit;
  readonly #repos = new RequestGate();
  readonly #stats = new RequestGate();
  readonly #timeline = new RequestGate();
  readonly #board = new RequestGate();
  readonly #notices = new RequestGate();
  readonly #ops = new RequestGate();
  readonly #noticeFailures = new Map<string, number>();
  #pushes = 0;
  #requests = 0;

  constructor(kit: StoreKit) {
    this.#kit = kit;
  }

  #patch(fn: (loop: LoopState) => Partial<LoopState> | undefined): void {
    this.#kit.set((s) => {
      const p = fn(s.loop);
      return p ? { loop: { ...s.loop, ...p } } : {};
    });
  }

  #reload = (key: string) => Promise.all([this.loadBoard(key), this.loadNotices(key)]);

  async #actReload<T extends { kind: string }>(
    key: string,
    req: Promise<T>,
    fallback: T,
  ): Promise<T> {
    const res = await req.catch(() => fallback);
    if (res.kind === "ok") await this.#reload(key);
    return res;
  }

  loadProjects = async (): Promise<void> => {
    const res = await this.#kit.bridge
      .loopProjects()
      .catch(() => ({ kind: "disconnected" as const }));
    this.#patch((l) => ({
      connected: res.kind === "ok",
      projects: res.kind === "ok" ? res.projects : l.projects,
    }));
  };

  loadWorkspaceRepo = async (cwd: string): Promise<string | null> => {
    if (cwd === "") return null;
    const cached = this.#kit.state().loop.workspaceRepos;
    if (Object.hasOwn(cached, cwd)) return cached[cwd] ?? null;
    return this.#repos.once(cwd, () =>
      this.#kit.bridge
        .workspaceRepo(cwd)
        .catch(() => null)
        .then((repo) => {
          this.#patch((l) => ({ workspaceRepos: { ...l.workspaceRepos, [cwd]: repo } }));
          return repo;
        }),
    );
  };

  loadRuns = async (): Promise<void> => {
    const before = this.#pushes;
    const runs = await this.#kit.bridge.loopRuns().catch(() => ({ kind: "disconnected" as const }));
    if (this.#pushes === before) this.#patch(() => ({ runs }));
  };

  setRuns = (runs: LoopRunsAnswer): void => {
    this.#pushes++;
    const before = this.#kit.state().loop.runs;
    this.#patch(() => ({ runs }));
    for (const [key, board] of Object.entries(this.#kit.state().loop.boards))
      if (typeof board === "object" && runKeys(before, key) !== runKeys(runs, key))
        void this.loadBoard(key);
  };

  noteActivity = (projectKeys: string[]): void => {
    if (projectKeys.length === 0) return;
    this.#patch((l) => {
      const activity = { ...l.activity };
      for (const k of projectKeys) activity[k] = (activity[k] ?? 0) + 1;
      return { activity };
    });
    const l = this.#kit.state().loop;
    for (const k of projectKeys) {
      if (typeof l.boards[k] === "object" && !this.#board.busy(k)) void this.loadBoard(k);
      if (l.notices[k] !== undefined) void this.loadNotices(k);
      if (l.operatorActions[k] !== undefined) void this.loadOperatorActions(k);
    }
  };

  noteTicketChanged = (change: LoopTicketChangeEvent): void => {
    const k = change.project;
    if (!k) return;
    this.#patch((l) => ({
      activity: { ...l.activity, [k]: (l.activity[k] ?? 0) + 1 },
    }));
    const l = this.#kit.state().loop;
    if (l.boards[k] !== undefined) void this.loadBoard(k);
    if (l.notices[k] !== undefined) void this.loadNotices(k);
  };

  loadStats = async (key: string): Promise<void> => {
    const ask = this.#stats.bump(key);
    const res = await this.#kit.bridge.loopStats(key).catch(() => unreachable);
    if (!this.#stats.current(key, ask)) return;
    if (
      (res.kind === "unreachable" || res.kind === "no_server") &&
      key in this.#kit.state().loop.stats
    )
      return;
    const next = res.kind === "ok" && res.stats.runs > 0 ? res.stats : null;
    this.#patch((l) => ({ stats: { ...l.stats, [key]: next } }));
  };

  loadTimeline = async (key: string, options?: { merge?: boolean }): Promise<void> => {
    const merge = options?.merge === true;
    if (merge && this.#timeline.busy(key)) return;
    const ask = this.#timeline.bump(key);
    this.#timeline.mark(key, true);
    const had = this.#kit.state().loop.timelines[key];
    if (had === undefined)
      this.#patch((l) => ({ timelines: { ...l.timelines, [key]: "loading" } }));
    const res = await this.#kit.bridge.loopTimeline(key).catch(() => unreachable);
    if (!this.#timeline.current(key, ask)) return;
    this.#timeline.mark(key, false);
    if (typeof had === "object" && had.kind === "ok" && res.kind !== "ok") return;
    this.#patch((l) => {
      const cur = l.timelines[key];
      let next: LoopTimelineState;
      if (res.kind !== "ok") next = res;
      else if (merge && typeof cur === "object" && cur.kind === "ok" && cur.entries.length > 0) {
        const fresh = new Set(res.entries.map((e) => e.id));
        const tail = cur.entries.filter((e) => !fresh.has(e.id));
        const entries = [...res.entries, ...tail].sort((a, b) =>
          b.updatedAt !== a.updatedAt
            ? b.updatedAt > a.updatedAt
              ? 1
              : -1
            : b.id > a.id
              ? 1
              : b.id < a.id
                ? -1
                : 0,
        );
        next = {
          kind: "ok",
          entries,
          hasMore: tail.length > 0 ? cur.hasMore : res.hasMore,
          nextBefore: tail.length > 0 ? cur.nextBefore : res.nextBefore,
          loadingMore: false,
        };
      } else {
        next = {
          kind: "ok",
          entries: res.entries,
          hasMore: res.hasMore,
          nextBefore: res.nextBefore,
          loadingMore: false,
        };
      }
      return {
        timelines: { ...l.timelines, [key]: next },
        ...(res.kind === "ok"
          ? { knownSessions: { ...l.knownSessions, [key]: res.knownSessionIds } }
          : {}),
      };
    });
  };

  loadMoreTimeline = async (key: string): Promise<void> => {
    const cur = this.#kit.state().loop.timelines[key];
    if (
      typeof cur !== "object" ||
      cur.kind !== "ok" ||
      !cur.hasMore ||
      cur.nextBefore === null ||
      cur.loadingMore ||
      this.#timeline.busy(key)
    )
      return;
    const ask = this.#timeline.seq(key);
    this.#timeline.mark(key, true);
    this.#patch((l) => {
      const c = l.timelines[key];
      return typeof c === "object" && c.kind === "ok"
        ? { timelines: { ...l.timelines, [key]: { ...c, loadingMore: true } } }
        : undefined;
    });
    const res = await this.#kit.bridge
      .loopTimeline(key, { before: cur.nextBefore })
      .catch(() => unreachable);
    this.#timeline.mark(key, false);
    if (!this.#timeline.current(key, ask)) return;
    this.#patch((l) => {
      const c = l.timelines[key];
      if (typeof c !== "object" || c.kind !== "ok") return undefined;
      if (res.kind !== "ok")
        return { timelines: { ...l.timelines, [key]: { ...c, loadingMore: false } } };
      const seen = new Set(c.entries.map((e) => e.id));
      return {
        timelines: {
          ...l.timelines,
          [key]: {
            kind: "ok",
            entries: [...c.entries, ...res.entries.filter((e) => !seen.has(e.id))],
            hasMore: res.hasMore,
            nextBefore: res.nextBefore,
            loadingMore: false,
          },
        },
        knownSessions: { ...l.knownSessions, [key]: res.knownSessionIds },
      };
    });
  };

  loadBoard = async (key: string): Promise<void> => {
    const ask = this.#board.bump(key);
    this.#board.mark(key, true);
    const started = runKeys(this.#kit.state().loop.runs, key);
    const had = this.#kit.state().loop.boards[key];
    if (had === undefined) this.#patch((l) => ({ boards: { ...l.boards, [key]: "loading" } }));
    const res = await this.#kit.bridge.loopBoard(key).catch(() => unreachable);
    if (!this.#board.current(key, ask)) return;
    this.#board.mark(key, false);
    if (typeof had === "object" && had.kind === "ok" && res.kind !== "ok") return;
    this.#patch((l) => ({ boards: { ...l.boards, [key]: res } }));
    if (runKeys(this.#kit.state().loop.runs, key) !== started) void this.loadBoard(key);
  };

  loadNotices = async (key: string): Promise<void> => {
    const ask = this.#notices.bump(key);
    const res = await this.#kit.bridge.loopNotices(key).catch(() => unreachable);
    if (!this.#notices.current(key, ask)) return;
    this.#patch((l) => {
      if (res.kind === "unreachable") {
        const fails = (this.#noticeFailures.get(key) ?? 0) + 1;
        this.#noticeFailures.set(key, fails);
        if (l.notices[key]?.kind === "ok" && fails < 3) return undefined;
      } else this.#noticeFailures.delete(key);
      return { notices: { ...l.notices, [key]: res } };
    });
  };

  loadOperatorActions = async (key: string): Promise<void> => {
    const ask = this.#ops.bump(key);
    const res = await this.#kit.bridge.loopOperatorActions(key).catch(() => unreachable);
    if (!this.#ops.current(key, ask)) return;
    if (res.kind === "unreachable" && key in this.#kit.state().loop.operatorActions) return;
    this.#patch((l) => ({
      operatorActions: { ...l.operatorActions, [key]: res.kind === "ok" ? res.actions : [] },
    }));
  };

  undoOperatorAction = async (
    key: string,
    action: Pick<LoopOperatorAction, "id" | "verb">,
  ): Promise<LoopOperatorUndoResult> => {
    const res = await this.#kit.bridge
      .loopUndoOperatorAction(key, action.id, action.verb)
      .catch((): LoopOperatorUndoResult => offline);
    if (res.kind === "ok") await Promise.all([this.loadOperatorActions(key), this.#reload(key)]);
    else if (res.reason !== "offline" && res.reason !== "no_server")
      await this.loadOperatorActions(key);
    return res;
  };

  takeRequest = (n: number): void =>
    this.#kit.set((s) => {
      if (s.loop.request?.n !== n) return {};
      const { request: _taken, ...rest } = s.loop;
      return { loop: rest };
    });

  requestTicket = (projectKey: string, identifier?: string): void =>
    this.#patch(() => ({ request: { projectKey, identifier, n: ++this.#requests } }));

  loadTicket = (key: string, id: string): Promise<LoopTicketAnswer> =>
    this.#kit.bridge.loopTicket(key, id).catch(() => unreachable);
  loadRun = (key: string, id: string): Promise<LoopRunAnswer> =>
    this.#kit.bridge.loopRun(key, id).catch(() => unreachable);

  cancelRun = (key: string, id: string): Promise<LoopCancelRunResult> =>
    this.#actReload(key, this.#kit.bridge.loopCancelRun(key, id), offline);

  dismissBlockedRun = async (key: string, id: string): Promise<LoopDismissBlockedRunResult> => {
    const res = await this.#kit.bridge.loopDismissBlockedRun(key, id).catch(
      (e): LoopDismissBlockedRunResult => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported_app" : "no_server",
      }),
    );
    if (res.kind === "ok") await this.#reload(key);
    return res;
  };

  dismissNotices = async (
    key: string,
    target: LoopDismissNoticesTarget,
  ): Promise<LoopDismissNoticesResult> => {
    const call = (chunk: LoopDismissNoticesTarget) =>
      this.#kit.bridge.loopDismissNotices(key, chunk).catch(
        (e): LoopDismissNoticesResult => ({
          kind: "failed",
          reason: isUnsupportedAppMethod(e) ? "unsupported_app" : "no_server",
        }),
      );
    if (!Array.isArray(target) || target.length <= 200) {
      const res = await call(target);
      if (res.kind === "ok") await this.loadNotices(key);
      return res;
    }
    let dismissed = 0;
    for (let i = 0; i < target.length; i += 200) {
      const res = await call(target.slice(i, i + 200));
      if (res.kind !== "ok") {
        if (dismissed > 0) await this.loadNotices(key);
        return res;
      }
      dismissed += res.dismissed;
    }
    await this.loadNotices(key);
    return { kind: "ok", dismissed };
  };

  retryIntents = (key: string, id: string): Promise<LoopRetryIntentsResult> =>
    this.#actReload(key, this.#kit.bridge.loopRetryIntents(key, id), offline);

  act = (
    key: string,
    id: string,
    action: LoopAction,
    confirmed = false,
    reason?: string,
    surface?: LoopActSurface,
  ): Promise<LoopActResult> => {
    const b = this.#kit.bridge;
    const req =
      surface === "console"
        ? b.loopAct(key, id, action, confirmed, reason, undefined, { surface: "console" })
        : surface !== undefined
          ? b.loopAct(key, id, action, confirmed, reason, surface)
          : reason !== undefined
            ? b.loopAct(key, id, action, confirmed, reason)
            : b.loopAct(key, id, action, confirmed);
    return this.#actReload(key, req, offline);
  };

  actOnGraph = (
    key: string,
    id: string,
    nodeId: string,
    action: LoopGraphNodeAction,
    edits?: LoopGraphNodeEdits,
  ): Promise<LoopActResult> =>
    this.#actReload(
      key,
      edits !== undefined
        ? this.#kit.bridge.loopGraphAct(key, id, nodeId, action, edits)
        : this.#kit.bridge.loopGraphAct(key, id, nodeId, action),
      offline,
    );

  async #writeTicket<T extends { kind: string }>(
    key: string,
    call: () => Promise<T>,
  ): Promise<T | { kind: "failed"; reason: "unsupported" | "offline" }> {
    try {
      const res = await call();
      if (res.kind === "ok") await this.#reload(key);
      return res;
    } catch (e) {
      return { kind: "failed", reason: isUnsupportedAppMethod(e) ? "unsupported" : "offline" };
    }
  }

  createTicket = (key: string, input: LoopCreateTicketInput): Promise<LoopCreateTicketResult> =>
    this.#writeTicket(key, () => this.#kit.bridge.loopCreateTicket(key, input));

  updateTicket = (
    key: string,
    id: string,
    input: LoopUpdateTicketInput,
  ): Promise<LoopUpdateTicketResult> =>
    this.#writeTicket(key, () => this.#kit.bridge.loopUpdateTicket(key, id, input));

  loadTicketDocuments = (key: string, id: string): Promise<LoopTicketDocumentsAnswer> =>
    this.#kit.bridge.loopTicketDocuments(key, id).catch(
      (e): LoopTicketDocumentsAnswer => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "offline",
      }),
    );

  attachTicketDocument = (
    key: string,
    id: string,
    documentId: string,
  ): Promise<LoopAttachTicketDocumentResult> =>
    this.#kit.bridge.loopAttachTicketDocument(key, id, documentId).catch(
      (e): LoopAttachTicketDocumentResult => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "offline",
      }),
    );

  detachTicketDocument = (
    key: string,
    id: string,
    documentId: string,
  ): Promise<LoopDetachTicketDocumentResult> =>
    this.#kit.bridge.loopDetachTicketDocument(key, id, documentId).catch(
      (e): LoopDetachTicketDocumentResult => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "offline",
      }),
    );

  createTicketDocument = (
    key: string,
    id: string,
    input: LoopCreateTicketDocumentInput,
  ): Promise<LoopCreateTicketDocumentResult> =>
    this.#kit.bridge.loopCreateTicketDocument(key, id, input).catch(
      (e): LoopCreateTicketDocumentResult => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "offline",
      }),
    );
  saveTicketSteps = (
    key: string,
    id: string,
    input: LoopSaveTicketStepsInput,
  ): Promise<LoopSaveTicketStepsResult> =>
    this.#writeTicket(key, () => this.#kit.bridge.loopSaveTicketSteps(key, id, input));

  setTicketAgent = (
    key: string,
    id: string,
    agent: string | null,
  ): Promise<LoopSetTicketAgentResult> =>
    this.#writeTicket(key, () => this.#kit.bridge.loopSetTicketAgent(key, id, agent));

  actMany = async (
    key: string,
    action: LoopManyAction,
    identifiers: string[],
    confirmed = false,
    reason?: string,
  ): Promise<LoopManyResult> => {
    const results: LoopManyItem[] = [];
    let result: LoopManyResult = { kind: "done", results };
    for (let i = 0; i < identifiers.length; i += 50) {
      const answer = await this.#kit.bridge
        .loopActMany(key, action, identifiers.slice(i, i + 50), confirmed, reason)
        .catch((): LoopManyResult => offline);
      if (answer.kind === "done") {
        results.push(...answer.results);
        continue;
      }
      if (results.length === 0) {
        result = answer;
        break;
      }
      for (const identifier of identifiers.slice(i))
        results.push({ identifier, outcome: "failed", reason: answer.reason });
      break;
    }
    if (result.kind === "done") {
      const count = (o: LoopManyItem["outcome"]) =>
        result.results.filter((r) => r.outcome === o).length;
      this.#kit.track("loop_tickets_acted", {
        action,
        total: identifiers.length,
        ok: count("ok"),
        skipped: count("skipped"),
        failed: count("failed"),
      });
      if (result.results.some((r) => r.outcome !== "failed")) await this.#reload(key);
    }
    return result;
  };

  chat = (
    key: string,
    id: string,
    agent?: string,
    surface?: LoopSurface,
  ): Promise<LoopChatResult> =>
    (surface !== undefined
      ? this.#kit.bridge.loopChat(key, id, agent, surface)
      : agent !== undefined
        ? this.#kit.bridge.loopChat(key, id, agent)
        : this.#kit.bridge.loopChat(key, id)
    ).catch((): LoopChatResult => offline);

  openProjectChat = (key: string, agent?: string): Promise<LoopProjectChatResult> =>
    (agent !== undefined
      ? this.#kit.bridge.loopProjectChat(key, agent)
      : this.#kit.bridge.loopProjectChat(key)
    ).catch((): LoopProjectChatResult => offline);

  readSession = (
    key: string,
    sessionId: string,
    options?: { limit?: number; background?: boolean },
  ): Promise<LoopSessionAnswer> =>
    (options !== undefined
      ? this.#kit.bridge.loopSession(key, sessionId, options)
      : this.#kit.bridge.loopSession(key, sessionId)
    ).catch(
      (e): LoopSessionAnswer => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "unreachable",
      }),
    );

  answerPermission = (
    key: string,
    sessionId: string,
    requestId: string,
    decision: LoopPermissionDecision,
  ): Promise<LoopPermissionAnswerResult> =>
    this.#kit.bridge.loopAnswerPermission(key, sessionId, requestId, decision).catch(
      (e): LoopPermissionAnswerResult => ({
        kind: "failed",
        reason: isUnsupportedAppMethod(e) ? "unsupported" : "refused",
      }),
    );
}
