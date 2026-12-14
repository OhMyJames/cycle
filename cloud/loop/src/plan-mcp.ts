import { errMsg } from "./ports/forge.ts";
import type { Tracker } from "./ports/tracker.ts";
import type { LoopFields } from "./project.ts";
import { redactPreservingMarker, type SecretKind } from "./secrets.ts";
import * as T from "./types.ts";

const asRec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const optInt = (v: unknown): number | null => {
  const n =
    typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isInteger(n) ? n : null;
};
const optStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const parentOf = (raw: unknown, projectKey: string): Pick<T.Issue, "parent"> => {
  const p = asRec(raw);
  const ident = typeof p.identifier === "string" ? /^(.+)-(\d+)$/.exec(p.identifier.trim()) : null;
  const number = optInt(p.sequenceNumber) ?? (ident ? Number(ident[2]) : null);
  if (number === null) return {};
  const key = ident ? `${ident[1]}-${ident[2]}` : `${projectKey}-${number}`;
  return { parent: { number, key, title: String(p.title ?? "") } };
};
const linksOf = (raw: unknown, projectKey: string): Pick<T.Issue, "links"> => {
  if (!Array.isArray(raw)) return {};
  return {
    links: raw.map(asRec).flatMap((l) => {
      const other = asRec(l.issue);
      const n = optInt(other.sequenceNumber);
      if (n === null || typeof l.kind !== "string") return [];
      const direction = String(l.direction ?? "");
      return [
        { kind: l.kind, direction, key: `${projectKey}-${n}`, title: String(other.title ?? "") },
      ];
    }),
  };
};
export const toIssue = (raw: unknown, projectKey: string): T.Issue => {
  const r = asRec(raw);
  const number = Number(r.sequenceNumber ?? r.number);
  const id = Number(r.id);
  if (!Number.isInteger(number) || !Number.isInteger(id))
    throw new Error("unexpected issue shape from the tracker");
  const labelIds = Array.isArray(r.labelIds)
    ? r.labelIds.map(Number)
    : Array.isArray(r.labels)
      ? r.labels.map((l) => Number(asRec(l).id ?? l))
      : [];
  const parsedSub = optInt(r.subtaskCount);
  const subtaskCount = Array.isArray(r.subtasks)
    ? r.subtasks.filter((s) => asRec(s).archived !== true).length
    : parsedSub !== null && parsedSub >= 0
      ? parsedSub
      : null;
  const blockerColumnIds = Array.isArray(r.links)
    ? r.links
        .map(asRec)
        .filter((l) => l.kind === "blocks" && l.direction === "inward")
        .map((l) => optInt(l.columnId ?? asRec(l.issue).columnId) ?? -1)
    : null;
  return {
    id,
    number,
    key: `${projectKey}-${number}`,
    title: String(r.title ?? ""),
    description: String(r.description ?? ""),
    priority: typeof r.priority === "string" ? (r.priority as T.Priority) : null,
    createdAt: String(r.createdAt ?? ""),
    columnId: Number(r.columnId ?? asRec(r.column).id),
    labelIds,
    statusSince: optStr(r.statusSince),
    updatedAt: optStr(r.updatedAt),
    typeId: optInt(r.typeId ?? asRec(r.type).id),
    subtaskCount,
    blockerColumnIds,
    parentId: optInt(r.parentId ?? asRec(r.parent).id),
    ...parentOf(r.parent, projectKey),
    ...linksOf(r.links, projectKey),
    ...(r.development === undefined ? {} : { development: r.development }),
  };
};
const payload = (raw: unknown): unknown => {
  const b = asRec(raw);
  return b.data !== undefined ? b.data : raw;
};
const createdId = (raw: unknown, tool: string): number => {
  const id = optInt(asRec(payload(raw)).id);
  if (id === null) throw new Error(`tracker ${tool}: no id in the reply`);
  return id;
};
export const DEFAULT_TIMEOUT_MS = 30_000;
const READ_RETRY_DELAYS_MS = [1000, 3000];
const BACKLOG_LIMIT = 500;
const ACTIVITY_PAGE = 100;
const ACTIVITY_PAGES = 20;
const isRead = (name: string): boolean => name.startsWith("get_") || name.startsWith("list_");
class RetryableError extends Error {}
const toComments = (raw: unknown): T.IssueComment[] => {
  const r = asRec(raw);
  const id = optInt(r.id);
  const replies = Array.isArray(r.replies) ? r.replies.flatMap(toComments) : [];
  if (id === null || (r.kind !== undefined && r.kind !== "comment")) return replies;
  const item: T.IssueComment = {
    id,
    replyToId: optInt(r.replyToId),
    authorId: String(r.actorUserId ?? r.authorId ?? ""),
    authorName: String(r.actorName ?? r.authorName ?? ""),
    body: String(r.body ?? ""),
    createdAt: String(r.createdAt ?? ""),
  };
  return [item, ...replies];
};
type TrackerConn = { url: string; key: string; projectKey: string; columns?: T.Config["columns"] };
export type PlanTrackerOptions = TrackerConn & {
  timeoutMs?: number;
  retryDelaysMs?: number[];
  onRedact?: (kinds: SecretKind[], issueKey: string) => void;
};
export class PlanTracker implements Tracker {
  readonly #url: string;
  readonly #key: string;
  readonly #project: string;
  #columns: T.Config["columns"] | undefined;
  #backlog: number | undefined;
  #loopFields: LoopFields | null = null;
  #timeoutMs: number;
  readonly #retryDelaysMs: number[];
  #onRedact: ((kinds: SecretKind[], issueKey: string) => void) | undefined;
  #trimmedCatalog: Promise<boolean> | undefined;
  constructor(options: PlanTrackerOptions) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retryDelaysMs = options.retryDelaysMs ?? READ_RETRY_DELAYS_MS;
    this.#url = options.url;
    this.#key = options.key;
    this.#project = options.projectKey;
    this.#columns = options.columns;
    this.#onRedact = options.onRedact;
  }
  setOnRedact(fn: (kinds: SecretKind[], issueKey: string) => void): void {
    this.#onRedact = fn;
  }
  setTimeoutMs(ms: number): void {
    this.#timeoutMs = ms;
  }
  setColumns(columns: T.Config["columns"]): void {
    this.#columns = columns;
  }
  setBacklogColumn(columnId: number): void {
    this.#backlog = columnId;
  }
  setLoopFields(fields: LoopFields | null): void {
    this.#loopFields = fields;
  }
  getCustomFields = () => this.#read("list_custom_fields", { projectKey: this.#project });
  getProject = () => this.#call("get_project", { projectKey: this.#project });
  #read = (name: string, args: Record<string, unknown>, t?: number) =>
    this.#tool("execute_read", name, args, t);
  #write = (name: string, args: Record<string, unknown>, t?: number) =>
    this.#tool("execute_write", name, args, t);
  async #tool(
    via: "execute_read" | "execute_write",
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.#trimmedCatalog !== undefined) {
      const trimmed = await this.#trimmedCatalog.catch(() => undefined);
      if (trimmed !== undefined)
        return trimmed
          ? this.#call(via, { name, arguments: args }, timeoutMs)
          : this.#call(name, args, timeoutMs);
    }
    let firstResult: unknown;
    let probeErr: unknown;
    this.#trimmedCatalog = this.#call(name, args, timeoutMs).then(
      (res) => {
        firstResult = res;
        return false;
      },
      (err) => {
        if (err instanceof Error && /unknown tool/i.test(err.message)) return true;
        this.#trimmedCatalog = undefined;
        probeErr = err;
        throw err;
      },
    );
    const trimmed = await this.#trimmedCatalog.catch(() => false);
    if (probeErr !== undefined) throw probeErr;
    return trimmed ? this.#call(via, { name, arguments: args }, timeoutMs) : firstResult;
  }
  async setLoopPhase(issue: T.Issue, phase: T.LoopPhase | null, at: Date): Promise<void> {
    const f = this.#loopFields;
    if (f === null) return;
    const set = (fieldId: number, rest: Record<string, unknown>) =>
      this.#write("set_issue_field_value", { issueId: issue.id, fieldId, ...rest }, 10_000);
    if (phase === null) {
      await set(f.phaseFieldId, { optionIds: [] });
      await set(f.startedFieldId, { value: null });
      return;
    }
    const optionId = f.optionIds[phase];
    if (optionId === undefined) return;
    await set(f.phaseFieldId, { optionIds: [optionId] });
    await set(f.startedFieldId, { value: at.toISOString() });
  }
  #column(stage: T.Stage): number {
    const id = this.#columns?.[stage];
    if (id === undefined) throw new Error("the project's columns are not resolved yet");
    return id;
  }
  async #call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const delays = isRead(name) || name === "execute_read" ? this.#retryDelaysMs : [];
    for (let attempt = 0; ; attempt++)
      try {
        return await this.#callOnce(name, args, timeoutMs ?? this.#timeoutMs);
      } catch (e) {
        const wait = delays[attempt];
        if (!(e instanceof RetryableError) || wait === undefined) throw e;
        await new Promise((r) => setTimeout(r, wait));
      }
  }
  async #callOnce(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const failConnect = (e: unknown): never => {
      if (e instanceof Error && e.name === "TimeoutError")
        throw new Error(
          `tracker ${name}: operation timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
      if (
        e instanceof TypeError &&
        /invalid url|unable to parse|failed to parse url/i.test(e.message)
      )
        throw e;
      throw new RetryableError(`tracker ${name}: error connecting to the tracker: ${errMsg(e)}`);
    };
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.#key}`,
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const res = await fetch(this.#url, {
      signal: AbortSignal.timeout(timeoutMs),
      method: "POST",
      headers,
      body,
    }).catch(failConnect);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      const msg = `tracker ${name}: HTTP ${res.status}`;
      throw res.status >= 500 ? new RetryableError(msg) : new Error(msg);
    }
    const msg = asRec(this.#message(await res.text().catch(failConnect), name));
    if (msg.error !== undefined) throw new Error(`tracker ${name}: ${JSON.stringify(msg.error)}`);
    const result = asRec(msg.result);
    const text = (result.content as { text?: string }[] | undefined)?.[0]?.text ?? "";
    if (result.isError === true) throw new Error(`tracker ${name}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  #message(text: string, name: string): unknown {
    try {
      return JSON.parse(text);
    } catch {}
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if (asRec(msg).id === 1) return msg;
      } catch {}
    }
    throw new Error(`tracker ${name}: no reply to the request in the stream`);
  }
  listTodo = () => this.#listColumn(this.#column("todo"), 100);
  listInProgress = () => this.#listColumn(this.#column("inProgress"), 100);
  listRows = (columnId: number, limit: number) => this.#rows(columnId, limit);
  #backlogCol(): number {
    if (this.#backlog === undefined)
      throw new Error("the project's Backlog column is not resolved");
    return this.#backlog;
  }
  async listBacklog(): Promise<T.Issue[]> {
    const issues = await this.#listColumn(this.#backlogCol(), BACKLOG_LIMIT);
    if (issues.length >= BACKLOG_LIMIT)
      throw new Error(`the Backlog has ${BACKLOG_LIMIT} or more issues; list_issues cannot page`);
    return issues;
  }
  async listBacklogRows(): Promise<T.BacklogRow[]> {
    const rows = await this.#rows(this.#backlogCol(), BACKLOG_LIMIT);
    if (rows.length >= BACKLOG_LIMIT)
      throw new Error(`the Backlog has ${BACKLOG_LIMIT} or more issues; list_issues cannot page`);
    return rows.map(asRec).flatMap((r) => {
      const number = optInt(r.sequenceNumber ?? r.number);
      const id = optInt(r.id);
      if (number === null || id === null) return [];
      const labelIds = Array.isArray(r.labelIds) ? r.labelIds.map(Number) : [];
      return [
        {
          id,
          key: `${this.#project}-${number}`,
          number,
          title: String(r.title ?? ""),
          typeId: optInt(r.typeId),
          labelIds,
          columnId: Number(r.columnId),
          updatedAt: String(r.updatedAt ?? ""),
        },
      ];
    });
  }
  async #listColumn(columnId: number, limit: number): Promise<T.Issue[]> {
    const rows = await this.#rows(columnId, limit);
    return T.mapLimit(rows, 8, (r) => this.get(Number(asRec(r).sequenceNumber ?? asRec(r).number)));
  }
  async #rows(columnId: number, limit: number): Promise<unknown[]> {
    const raw = await this.#call("list_issues", { projectKey: this.#project, columnId, limit });
    if (Array.isArray(raw)) return raw;
    const listed = asRec(raw);
    const rows = Array.isArray(listed.data)
      ? listed.data
      : Array.isArray(asRec(listed.data).issues)
        ? (asRec(listed.data).issues as unknown[])
        : Array.isArray(listed.issues)
          ? listed.issues
          : undefined;
    if (!rows)
      throw new Error(`unrecognized list_issues reply: ${JSON.stringify(listed).slice(0, 300)}`);
    return rows;
  }
  async get(number: number): Promise<T.Issue> {
    const raw = await this.#call("get_issue_by_number", {
      projectKey: this.#project,
      sequenceNumber: number,
    });
    const b = asRec(raw);
    return toIssue(asRec(b.data).id !== undefined ? b.data : (b.issue ?? raw), this.#project);
  }
  moveToColumn = async (issue: Pick<T.Issue, "id">, columnId: number) =>
    void (await this.#call("update_issue", { issueId: issue.id, columnId }));
  move = async (issue: T.Issue, stage: T.Stage) =>
    void (await this.#call("update_issue", { issueId: issue.id, columnId: this.#column(stage) }));
  async comment(issue: T.Issue, text: string): Promise<void> {
    const clean = redactPreservingMarker(text);
    if (clean.kinds.length > 0) this.#onRedact?.(clean.kinds, issue.key);
    await this.#call("add_comment", { issueId: issue.id, body: clean.text });
  }
  #writeIssue = async (issueId: number, patch: Record<string, unknown>) =>
    void (await this.#write("update_issue", { issueId, ...patch }));
  updateIssue = (
    issue: Pick<T.Issue, "id">,
    patch: { title?: string; description?: string; priority?: T.Priority | null },
  ) => this.#writeIssue(issue.id, patch);
  setLabelIds = (issue: Pick<T.Issue, "id">, labelIds: number[]) =>
    this.#writeIssue(issue.id, { labelIds });
  setDescription = (issue: T.Issue, description: string) =>
    this.#writeIssue(issue.id, { description });
  setTitle = (issue: T.Issue, title: string) => this.#writeIssue(issue.id, { title });
  setType = (issue: T.Issue, typeId: number) => this.#writeIssue(issue.id, { typeId });
  setPriority = (issue: T.Issue, priority: T.Priority | null) =>
    this.#writeIssue(issue.id, { priority });
  async listDocuments(): Promise<T.DocumentEntry[]> {
    const raw = payload(await this.#read("list_documents", { projectKey: this.#project }));
    if (!Array.isArray(raw))
      throw new Error(`unrecognized list_documents reply: ${JSON.stringify(raw).slice(0, 300)}`);
    return raw.map(asRec).flatMap((d) => {
      const id = optInt(d.id);
      return id === null
        ? []
        : [{ id, title: String(d.title ?? ""), parentId: optInt(d.parentId) }];
    });
  }
  async listIssueDocuments(issue: Pick<T.Issue, "id">): Promise<T.IssueDocument[]> {
    const raw = payload(
      await this.#read("list_issue_documents", { projectKey: this.#project, issueId: issue.id }),
    );
    const bad = (w: string, r: unknown) =>
      new Error(`unrecognized ${w} reply: ${JSON.stringify(r).slice(0, 300)}`);
    if (!Array.isArray(raw)) throw bad("list_issue_documents", raw);
    const docs: T.IssueDocument[] = [];
    for (const d of raw.map(asRec)) {
      const id = optInt(d.documentId);
      if (id === null || typeof d.archived !== "boolean" || typeof d.title !== "string")
        throw bad("list_issue_documents", d);
      if (d.archived) {
        docs.push({ id, title: d.title, version: 0, locked: false, archived: true });
        continue;
      }
      const full = asRec(
        payload(await this.#read("get_document", { projectKey: this.#project, documentId: id })),
      );
      const version = optInt(full.version);
      if (version === null || typeof full.isLocked !== "boolean")
        throw bad("get_document", { ...full, content: undefined, contentJson: undefined });
      docs.push({
        id,
        title: d.title,
        version,
        locked: full.isLocked,
        archived: full.archivedAt != null,
      });
    }
    return docs;
  }
  async getDocumentContent(docId: number): Promise<string> {
    const raw = asRec(
      payload(await this.#read("get_document", { projectKey: this.#project, documentId: docId })),
    );
    if (typeof raw.content !== "string")
      throw new Error(`tracker get_document: no content for ${docId}`);
    return raw.content;
  }
  createDocument = async (parentId: number | null, title: string, content: string) => ({
    id: createdId(
      await this.#write("create_document", {
        projectKey: this.#project,
        ...(parentId !== null ? { parentId } : {}),
        title,
        content,
      }),
      "create_document",
    ),
  });
  linkDocument = async (issue: T.Issue, docId: number) =>
    void (await this.#write("link_document_issue", {
      projectKey: this.#project,
      documentId: docId,
      issueId: issue.id,
    }));
  async createIssue(input: T.NewIssue): Promise<{ id: number; number: number }> {
    const raw = await this.#write("create_issue", {
      projectKey: this.#project,
      typeId: input.typeId,
      title: input.title,
      description: input.description,
      columnId: input.columnId,
      ...(input.parentId !== null ? { parentId: input.parentId } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
    });
    const data = asRec(payload(raw));
    const number = optInt(data.sequenceNumber ?? data.number);
    if (number === null) throw new Error("tracker create_issue: no sequenceNumber in the reply");
    return { id: createdId(raw, "create_issue"), number };
  }
  linkIssues = async (from: T.Issue, toId: number, kind: "relates" | "blocks") =>
    void (await this.#write("link_issues", { issueId: from.id, targetIssueId: toId, kind }));
  async listComments(issue: Pick<T.Issue, "id" | "key">): Promise<T.IssueComment[]> {
    const comments: T.IssueComment[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < ACTIVITY_PAGES; page++) {
      const args = {
        issueId: issue.id,
        filter: "comments",
        order: "asc",
        limit: ACTIVITY_PAGE,
        ...(cursor !== undefined ? { cursor } : {}),
      };
      const data = asRec(payload(await this.#read("list_issue_activity", args)));
      if (!Array.isArray(data.items))
        throw new Error(
          `unrecognized list_issue_activity reply: ${JSON.stringify(data).slice(0, 300)}`,
        );
      comments.push(...data.items.flatMap(toComments));
      if (typeof data.nextCursor !== "string" || data.nextCursor === "")
        return comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
      cursor = data.nextCursor;
    }
    throw new Error(`${issue.key} has more than ${ACTIVITY_PAGES * ACTIVITY_PAGE} comments`);
  }
  addLabel = (issue: T.Issue, labelId: number) =>
    this.#relabel(issue, (ids) => (ids.includes(labelId) ? ids : [...ids, labelId]));
  removeLabel = (issue: T.Issue, labelId: number) =>
    this.#relabel(issue, (ids) => ids.filter((id) => id !== labelId));
  async #relabel(issue: T.Issue, change: (ids: number[]) => number[]): Promise<void> {
    const now = (await this.get(issue.number)).labelIds;
    const next = change(now);
    if (next.length === now.length && next.every((id, i) => id === now[i])) return;
    await this.#writeIssue(issue.id, { labelIds: next });
  }
}
export const planningTracker = (
  tracker: Tracker,
  config: Pick<T.Config, "featureTypeId" | "bugTypeId"> & { planning: T.PlanningConfig },
): T.PlanningTracker => {
  const { labels, backlogColumn, epicTypeId } = config.planning;
  return {
    get: (n) => tracker.get(n),
    listBacklog: () => tracker.listBacklog(),
    listTodo: () => tracker.listTodo(),
    listInProgress: () => tracker.listInProgress(),
    listBacklogRows: () => tracker.listBacklogRows(),
    listComments: (i) => tracker.listComments(i),
    comment: (i, t) => tracker.comment(i, t),
    setTitle: (i, t) => tracker.setTitle(i, t),
    setDescription: (i, d) => tracker.setDescription(i, d),
    makeEpic: (i) => tracker.setType(i, epicTypeId),
    setPriority: (i, p) => tracker.setPriority(i, p),
    createIssue: (i) =>
      tracker.createIssue({
        typeId: i.kind === "Bug" ? config.bugTypeId : config.featureTypeId,
        title: i.title,
        description: i.description,
        columnId: backlogColumn,
        parentId: i.parentId,
        priority: i.priority,
      }),
    linkBlocks: (from, toId) => tracker.linkIssues(from, toId, "blocks"),
    markPending: (i) => tracker.addLabel(i, labels.pending),
    unmarkPending: (i) => tracker.removeLabel(i, labels.pending),
    markAwaitingAnswer: (i) => tracker.addLabel(i, labels.awaitingAnswer),
    unmarkAwaitingAnswer: (i) => tracker.removeLabel(i, labels.awaitingAnswer),
  };
};
