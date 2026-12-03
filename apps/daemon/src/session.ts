import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { type DocJob, META, type QueueEntry, type QueueReason } from "@cycle/protocol";
import type { AgentLink } from "./agent-link.ts";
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
        before: Promise<string | undefined>;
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

  get attachments(): ReadonlySet<Attachment> {
    return this.#attachments;
  }

  attach(conn: ClientConn, now: number): Attachment {
    this.disconnect(conn, now);
    const attachment: Attachment = { conn, ready: false, detach: () => {} };
    this.#attachments.add(attachment);
    this.lastActive = now;
    return attachment;
  }

  detach(attachment: Attachment): void {
    if (this.#attachments.delete(attachment)) attachment.detach();
  }

  disconnect(conn: ClientConn, now: number): void {
    for (const attachment of this.#attachments) {
      if (attachment.conn !== conn) continue;
      this.detach(attachment);
      this.lastActive = now;
    }
  }

  beginTurn(): void {
    this.turnGeneration++;
    this.agentState = "running";
    this.turnEnded = false;
    this.turnDoc = undefined;
  }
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

  markStale(reason: string): void {
    this.#staleReasons.add(reason);
  }

  isStale(): boolean {
    return this.#staleReasons.size > 0;
  }

  isStaleFor(reason: string): boolean {
    return this.#staleReasons.has(reason);
  }

  clearStale(): void {
    this.#staleReasons.clear();
  }
  lastActive = 0;

  constructor(id: string, entry: SessionEntry, log: SessionLog) {
    this.id = id;
    this.entry = entry;
    this.log = log;
  }

  nextRequestId(): string {
    this.#requests += 1;
    return `p${this.#requests}`;
  }

  updatedAt(): string {
    return this.log.updatedAt() ?? this.entry.createdAt;
  }

  unread(): boolean {
    return (this.entry.attentionSeq ?? 0) > (this.entry.readSeq ?? 0);
  }

  backgroundCount(): number {
    return this.backgroundSubagents() + this.#tasks.size;
  }

  backgroundSubagents(): number {
    let count = 0;
    for (const background of this.#subagents.values()) if (background) count += 1;
    return count;
  }

  noteTask(update: Record<string, unknown>): boolean {
    const id = update.taskId;
    if (typeof id !== "string") return false;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (update.state === "unknown") {
      const was = this.#tasks.delete(id);
      const known = this.unknownBackground.get(id);
      if (known === undefined || !known.task)
        this.unknownBackground.set(id, { toolCallId: toolCallId ?? known?.toolCallId, task: true });
      return was || known === undefined;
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
    const before = this.backgroundCount();
    const unknownBefore = this.unknownBackground.size;
    const id = update.sessionId;
    if (typeof id !== "string") return false;
    this.noteChild(id);
    if (update.capabilities !== undefined) {
      const cancel = (update.capabilities as { cancel?: unknown } | null)?.cancel;
      if (cancel !== undefined && cancel !== null) this.#stoppable.add(id);
      else if (update.capabilities === null || cancel === null) this.#stoppable.delete(id);
    }
    const state = update.state;
    const named = typeof state === "string" ? state : (state as { state?: unknown } | null)?.state;
    const meta = (update._meta as Record<string, unknown> | null | undefined)?.[META.subagent];
    const info = meta as { background?: unknown; status?: string; toolCallId?: string } | undefined;
    const said = info?.background;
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
        typeof said === "boolean" ? said : (this.#subagents.get(id) ?? wasUnknown),
      );
    }
    return before !== this.backgroundCount() || unknownBefore !== this.unknownBackground.size;
  }

  noteChild(id: string): void {
    this.#children.add(id);
  }

  isChild(id: string): boolean {
    return this.#children.has(id);
  }

  canStop(id: string): boolean {
    return this.#stoppable.has(id) && this.#subagents.has(id);
  }

  endSubagents(): void {
    this.#subagents.clear();
    this.#tasks.clear();
    this.#children.clear();
    this.#stoppable.clear();
    this.unknownBackground.clear();
  }

  status(): SessionStatus {
    if (this.pending.size > 0) return "requires_action";
    if (this.agentState === "idle" && this.link === undefined && this.starting === undefined)
      return "stopped";
    return this.agentState;
  }

  busy(): boolean {
    const status = this.status();
    return status === "running" || status === "requires_action";
  }

  snapshot(): SessionUpdate {
    const status = this.status();
    return {
      sessionUpdate: "state_update",
      state: status === "stopped" ? "idle" : status,
      ...(this.historyError !== undefined ? { _meta: { [META.historyFailed]: true } } : {}),
    } as SessionUpdate;
  }
}
