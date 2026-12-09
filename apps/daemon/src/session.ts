import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentDefinition } from "@cycle/harness";
import {
  CycleErrorCode,
  type DocJob,
  META,
  type QueueEntry,
  type QueueReason,
} from "@cycle/protocol";
import type { AgentLink } from "./agent-link.ts";
import { RpcError } from "./errors.ts";
import type { SessionEntry } from "./index-file.ts";
import type { SessionLog } from "./log/types.ts";
import { PromptQueue } from "./prompt-queue.ts";

export type ClientConn = {
  readonly id: string;
  notify: (method: string, params: unknown) => Promise<void>;
  request: (method: string, params: unknown) => Promise<unknown>;
  elicitation: boolean;
  ackReturns: boolean;
  updateNotify: boolean;
  readonly executor?: boolean;
};

export type Attachment = {
  conn: ClientConn;
  ready: boolean;
  detach: () => void;
  flush?: () => Promise<void>;
};
export type Pending = {
  requestId: string;
  method: string;
  cancelled: unknown;
  answer: (response: unknown) => unknown;
  params: Record<string, unknown>;
  asked: Set<Attachment>;
  resolve: (outcome: unknown) => void;
};

export const HISTORY_NOT_SAVED = "The session's history cannot be saved, so the turn was stopped";
export type SessionStatus = "running" | "idle" | "requires_action" | "stopped";

export const currentValues = (options: unknown): Record<string, string> => {
  const config: Record<string, string> = {};
  if (Array.isArray(options)) {
    for (const o of options as { configId?: unknown; currentValue?: unknown }[])
      if (typeof o?.configId === "string" && typeof o.currentValue === "string")
        config[o.configId] = o.currentValue;
  }
  return config;
};

export const orderedConfigEntries = (config: Record<string, string>): [string, string][] => {
  const entries = Object.entries(config);
  const [ei, mi] = [
    entries.findIndex(([k]) => k === "effort"),
    entries.findIndex(([k]) => k === "model"),
  ];
  if (ei === -1 || mi === -1 || ei > mi) return entries;
  const [effort] = entries.splice(ei, 1);
  if (effort) entries.splice(mi, 0, effort);
  return entries;
};

const closedChoices = (prop: unknown): unknown[] | undefined => {
  if (typeof prop !== "object" || prop === null) return undefined;
  const {
    enum: values,
    oneOf,
    _meta,
  } = prop as { enum?: unknown; oneOf?: unknown; _meta?: Record<string, unknown> };
  if (_meta?.[META.open] === true) return undefined;
  if (Array.isArray(values)) return values;
  if (Array.isArray(oneOf)) {
    const consts = oneOf.map((e) => (e as { const?: unknown } | null)?.const);
    return consts.every((v) => v !== undefined) ? consts : undefined;
  }
  return undefined;
};

export const checkedConfig = (agent: AgentDefinition, raw: unknown): Record<string, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new RpcError(CycleErrorCode.InvalidConfig, "Expected a configuration object", {
      agent: agent.id,
    });
  const props = agent.configSchema.properties as Record<string, unknown> | undefined;
  for (const [configId, value] of Object.entries(raw)) {
    const field = { agent: agent.id, configId };
    if (props !== undefined && !Object.hasOwn(props, configId))
      throw new RpcError(CycleErrorCode.InvalidConfig, `Unknown setting: ${configId}`, field);
    if (typeof value !== "string")
      throw new RpcError(CycleErrorCode.InvalidConfig, `Expected a string for ${configId}`, field);
    const allowed = closedChoices(props?.[configId]);
    if (allowed && !allowed.includes(value))
      throw new RpcError(CycleErrorCode.InvalidConfig, `Unsupported value for ${configId}`, {
        ...field,
        value,
        allowed,
      });
  }
  return raw as Record<string, string>;
};

export type DocTurnBefore = {
  version: string;
  materialized?: {
    cwd: string;
    relPath: string;
    text: string;
    documentVersion: number;
    ownerSessionId: string;
  };
};

export class Session {
  readonly id: string;
  entry: SessionEntry;
  readonly log: SessionLog;
  link: AgentLink | undefined;
  agentState: "running" | "idle" | "requires_action" = "idle";
  turnEnded = true;
  turnGeneration = 0;
  readonly pending = new Map<string, Pending>();
  turnDoc:
    | {
        job: DocJob;
        said: Map<string, string>;
        lastId: string | undefined;
        before: Promise<DocTurnBefore | undefined>;
      }
    | undefined;
  promptSuggestions: boolean | undefined;
  readonly queue = new PromptQueue();
  queueIndexed: Promise<boolean> = Promise.resolve(true);
  heldReason: QueueReason | undefined;
  readonly returns = new Map<
    string,
    { returned: QueueEntry[]; reason: QueueReason; durable: boolean }
  >();
  returnOwner: { conn: ClientConn; id: string; acknowledging: boolean } | undefined;
  readonly #attachments = new Set<Attachment>();
  #requests = 0;
  resuming = false;
  startingCancels = 0;
  preparing = 0;
  readonly #subagents = new Map<string, boolean>();
  readonly #tasks = new Set<string>();
  readonly #children = new Set<string>();
  readonly #stoppable = new Set<string>();
  readonly unknownBackground = new Map<
    string,
    { toolCallId: string | undefined; dismissing?: boolean; task?: boolean }
  >();
  historyError: string | undefined;
  lastCommands: string | undefined;
  closed = false;
  readonly #staleReasons = new Set<string>();
  starting: Promise<AgentLink> | undefined;
  lastActive = 0;

  constructor(id: string, entry: SessionEntry, log: SessionLog) {
    this.id = id;
    this.entry = entry;
    this.log = log;
  }

  get attachments(): ReadonlySet<Attachment> {
    return this.#attachments;
  }

  attach(conn: ClientConn, now: number): Attachment {
    this.disconnect(conn, now);
    const att: Attachment = { conn, ready: false, detach: () => {} };
    this.#attachments.add(att);
    this.lastActive = now;
    return att;
  }

  detach = (att: Attachment): void => {
    if (this.#attachments.delete(att)) att.detach();
  };

  disconnect(conn: ClientConn, now: number): void {
    for (const a of this.#attachments)
      if (a.conn === conn) {
        this.detach(a);
        this.lastActive = now;
      }
  }

  beginTurn(): void {
    this.turnGeneration++;
    this.agentState = "running";
    this.turnEnded = false;
    this.turnDoc = undefined;
  }

  markStale = (r: string): void => void this.#staleReasons.add(r);
  isStale = (): boolean => this.#staleReasons.size > 0;
  isStaleFor = (r: string): boolean => this.#staleReasons.has(r);
  clearStale = (): void => this.#staleReasons.clear();
  nextRequestId = (): string => `p${++this.#requests}`;
  updatedAt = (): string => this.log.updatedAt() ?? this.entry.createdAt;
  unread = (): boolean => (this.entry.attentionSeq ?? 0) > (this.entry.readSeq ?? 0);
  backgroundCount = (): number => this.backgroundSubagents() + this.#tasks.size;
  noteChild = (id: string): void => void this.#children.add(id);
  isChild = (id: string): boolean => this.#children.has(id);
  canStop = (id: string): boolean => this.#stoppable.has(id) && this.#subagents.has(id);

  backgroundSubagents(): number {
    let n = 0;
    for (const bg of this.#subagents.values()) if (bg) n++;
    return n;
  }

  noteTask(update: Record<string, unknown>): boolean {
    const id = update.taskId;
    if (typeof id !== "string") return false;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (update.state === "unknown") {
      const [was, known] = [this.#tasks.delete(id), this.unknownBackground.get(id)];
      if (!known?.task)
        this.unknownBackground.set(id, { toolCallId: toolCallId ?? known?.toolCallId, task: true });
      return was || !known;
    }
    const wasUnknown =
      this.unknownBackground.get(id)?.task === true && this.unknownBackground.delete(id);
    if (update.state === "running") {
      if (this.#tasks.has(id)) return wasUnknown;
      this.#tasks.add(id);
      return true;
    }
    return this.#tasks.delete(id) || wasUnknown;
  }

  noteSubagent(update: Record<string, unknown>): boolean {
    const [before, unknownBefore, id] = [
      this.backgroundCount(),
      this.unknownBackground.size,
      update.sessionId,
    ];
    if (typeof id !== "string") return false;
    this.noteChild(id);
    if (update.capabilities !== undefined) {
      const cancel = (update.capabilities as { cancel?: unknown } | null)?.cancel;
      if (cancel != null) this.#stoppable.add(id);
      else if (update.capabilities === null || cancel === null) this.#stoppable.delete(id);
    }
    const st = update.state;
    const named = typeof st === "string" ? st : (st as { state?: unknown } | null)?.state;
    const info = (update._meta as Record<string, unknown> | null | undefined)?.[META.subagent] as
      | { background?: unknown; status?: string; toolCallId?: string }
      | undefined;
    if (info?.status === "unknown") {
      this.#subagents.delete(id);
      this.unknownBackground.set(id, { toolCallId: info.toolCallId });
    } else if (named === "idle" || info?.status === "dismissed") {
      this.unknownBackground.delete(id);
      this.#subagents.delete(id);
    } else if (named === "running" || this.#subagents.has(id)) {
      const wasUnknown = this.unknownBackground.delete(id);
      this.#subagents.set(
        id,
        typeof info?.background === "boolean"
          ? info.background
          : (this.#subagents.get(id) ?? wasUnknown),
      );
    }
    return before !== this.backgroundCount() || unknownBefore !== this.unknownBackground.size;
  }

  endSubagents(): void {
    for (const c of [
      this.#subagents,
      this.#tasks,
      this.#children,
      this.#stoppable,
      this.unknownBackground,
    ])
      c.clear();
  }

  status(): SessionStatus {
    if (this.pending.size > 0) return "requires_action";
    return this.agentState === "idle" && !this.link && !this.starting ? "stopped" : this.agentState;
  }

  busy(): boolean {
    const s = this.status();
    return s === "running" || s === "requires_action";
  }

  snapshot(): SessionUpdate {
    const s = this.status();
    const meta = this.historyError !== undefined ? { _meta: { [META.historyFailed]: true } } : {};
    return {
      sessionUpdate: "state_update",
      state: s === "stopped" ? "idle" : s,
      ...meta,
    } as SessionUpdate;
  }
}
