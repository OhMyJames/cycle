import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";

export type Block = { type: string; [key: string]: unknown };

type InTurn = {
  turn: number;
  at?: number;
};

type Streamed = InTurn & { blocks: Block[]; lastAt?: number };

export type UserItem = Streamed & { kind: "user"; id: string };
export type AgentItem = Streamed & { kind: "agent"; id: string };
export type ThoughtItem = Streamed & { kind: "thought"; id: string };
export type ToolItem = InTurn & {
  kind: "tool";
  id: string;
  name?: string;
  title?: string;
  toolKind?: string;
  status?: string;
  content: Block[];
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: { path: string; line?: number | null }[];
  result?: unknown;
  subagent?: Subagent;
  started?: boolean;
};

export type Subagent = {
  id?: string;
  stoppable?: boolean;
  conversation?: Conversation;
  state: "running" | "done" | "failed" | "stopped" | "unknown" | "dismissed";
  background: boolean;
  summary?: string;
  lastTool?: string;
  usage?: { tokens: number; toolUses: number; durationMs: number };
};
export type PlanEntry = { content: string; priority: string; status: string };
export type ContextPart = {
  id?: string;
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
};

export type Usage = {
  used: number;
  size: number;
  parts?: ContextPart[];
  autoCompactAt?: number;
  cost?: { amount: number; currency: string };
  beforeCompaction?: true;
};

export type ContextState = {
  usage: Usage | undefined;
  compactions: number;
  compacting: boolean;
};

export type PlanItem = InTurn & { kind: "plan"; id: string; entries: PlanEntry[] };
export type NoticeItem = InTurn & {
  kind: "notice";
  id: string;
  severity: string;
  title: string;
  retry?: { attempt?: number; maxRetries?: number };
};
export type CompactionItem = InTurn & {
  kind: "compaction";
  id: string;
  status: "in_progress" | "completed" | "failed" | "cancelled";
};
export type DocumentCardItem = InTurn & {
  kind: "document-card";
  id: string;
  documentId: string;
  title: string;
  version: number;
  change: "created" | "updated";
};
export type TicketChangeField = "title" | "body" | "priority" | "type";
export type TicketCardItem = InTurn & {
  kind: "ticket-card";
  id: string;
  project: string;
  ticketKey: string;
  title: string;
  previousTitle?: string;
  changedFields: TicketChangeField[];
  change: "created" | "updated";
  ticketType?: string;
  priority?: string | null;
  previousPriority?: string | null;
  updatedAt?: string | null;
};

export type Item =
  | UserItem
  | AgentItem
  | ThoughtItem
  | ToolItem
  | PlanItem
  | NoticeItem
  | CompactionItem
  | DocumentCardItem
  | TicketCardItem;

export type Status = "idle" | "running" | "requires_action";

export type StopReason = {
  stopReason: string;
  error?: { code?: number; message?: string } | null | undefined;
};

export type QueuedPrompt = { queueId: string; prompt: Block[] };

export type Returned = {
  serial: number;
  returnId?: string;
  prompts: QueuedPrompt[];
  reason?: string;
};

export type Command = { name: string; description: string; hint?: string };

export type DynamicConfigChoice = {
  value: string;
  name: string;
  description?: string;
  recommended?: boolean;
  danger?: boolean;
  efforts?: string[];
  provider?: { id: string; name: string };
};

export type DynamicConfigOption = {
  configId: string;
  name: string;
  currentValue?: string;
  options: DynamicConfigChoice[];
};

const TASK_UPDATE = "_cycle/task_update";
const GOAL_UPDATE = "_cycle/goal_update";
const SCHEDULE_UPDATE = "_cycle/schedule_update";
const PROMPT_SUGGESTION_UPDATE = "_cycle/prompt_suggestion";
const CHILD_UPDATE = "_cycle/child_update";
const DOCUMENT_CHANGED_UPDATE = "_cycle/documents/changed";
const TICKET_CHANGED_UPDATE = "_cycle/tickets/changed";
const TASK_KINDS = ["shell", "monitor", "workflow", "mcp", "other"] as const;
const TASK_STATES = ["running", "completed", "failed", "stopped", "unknown"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskState = (typeof TASK_STATES)[number];

export type Goal = {
  condition: string;
  iterations: number;
  setAt: number;
  lastReason?: string;
};

const oneOf = <T extends string>(words: readonly T[], value: unknown): T | undefined =>
  words.find((w) => w === value);
const textOr = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const goalOf = (value: unknown): Goal | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.condition !== "string") return undefined;
  const lastReason = textOr(v.lastReason);
  return {
    condition: v.condition,
    iterations: typeof v.iterations === "number" && v.iterations >= 0 ? v.iterations : 0,
    setAt: typeof v.setAt === "number" ? v.setAt : 0,
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
};

export type BackgroundTask = {
  id: string;
  kind: TaskKind;
  title: string | undefined;
  toolCallId: string | undefined;
  state: TaskState;
};

export type ScheduledJob = {
  id: string;
  kind: "cron" | "wakeup";
  schedule: string;
  humanSchedule: string | undefined;
  recurring: boolean;
  durable: boolean;
  prompt: string;
  nextFireAt: number | undefined;
  toolCallId: string | undefined;
};

export type Schedules = {
  jobs: ScheduledJob[];
  dormant: boolean;
};

const jobOf = (value: unknown): ScheduledJob | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const kind = oneOf(["cron", "wakeup"] as const, v.kind);
  if (typeof v.id !== "string" || typeof v.schedule !== "string" || kind === undefined)
    return undefined;
  return {
    id: v.id,
    kind,
    schedule: v.schedule,
    humanSchedule: textOr(v.humanSchedule),
    recurring: v.recurring === true,
    durable: v.durable === true,
    prompt: typeof v.prompt === "string" ? v.prompt : "",
    nextFireAt: typeof v.nextFireAt === "number" ? v.nextFireAt : undefined,
    toolCallId: textOr(v.toolCallId),
  };
};

export type Conversation = {
  items: Item[];
  status: Status;
  turns: number;
  stops: StopReason[];
  replaying: boolean;
  usage: Usage | undefined;
  queue: QueuedPrompt[];
  returned: Returned | undefined;
  commands: Command[];
  configOptions: DynamicConfigOption[];
  ignored: number;
  waiting: Record<string, Subagent>;
  tasks: BackgroundTask[];
  goal: Goal | null | undefined;
  schedules: Schedules | undefined;
  suggestion: string | undefined;
  planId: string | undefined;
};

export const emptyConversation = (): Conversation => ({
  items: [],
  status: "idle",
  turns: 0,
  stops: [],
  replaying: false,
  usage: undefined,
  queue: [],
  returned: undefined,
  commands: [],
  configOptions: [],
  ignored: 0,
  waiting: {},
  tasks: [],
  goal: undefined,
  schedules: undefined,
  suggestion: undefined,
  planId: undefined,
});

const PART_KINDS: readonly string[] = ["used", "free", "buffer", "deferred"];
const tokensOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const contextOfMeta = (
  value: unknown,
): { parts?: ContextPart[]; autoCompactAt?: number } | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const parts = Array.isArray(v.parts)
    ? v.parts.flatMap((p): ContextPart[] => {
        if (typeof p !== "object" || p === null) return [];
        const { id, name, tokens, kind } = p as Record<string, unknown>;
        const n = tokensOf(tokens);
        if (typeof name !== "string" || !n || !PART_KINDS.includes(kind as string)) return [];
        return [
          {
            ...(typeof id === "string" ? { id } : {}),
            name,
            tokens: n,
            kind: kind as ContextPart["kind"],
          },
        ];
      })
    : undefined;
  const autoCompactAt = tokensOf(v.autoCompactAt);
  return {
    ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
    ...(autoCompactAt !== undefined ? { autoCompactAt } : {}),
  };
};

type SharedItemIndex = {
  byKey: Map<string, number>;
  subagents: Map<string, number>;
  len: number;
};

type ItemMeta = {
  shared: SharedItemIndex;
  compactionsDone: number;
  compactionsGoing: number;
  openTools: number;
};

const itemMeta = new WeakMap<readonly Item[], ItemMeta>();

const FINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

const isToolOpen = (item: Item): item is ToolItem =>
  item.kind === "tool" && !FINAL.has(item.status ?? "pending");

const buildMeta = (items: readonly Item[]): ItemMeta => {
  const byKey = new Map<string, number>();
  const subagents = new Map<string, number>();
  let compactionsDone = 0;
  let compactionsGoing = 0;
  let openTools = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    byKey.set(`${item.kind}:${item.id}`, i);
    if (item.kind === "tool") {
      if (!FINAL.has(item.status ?? "pending")) openTools += 1;
      if (item.subagent?.id !== undefined) subagents.set(item.subagent.id, i);
    } else if (item.kind === "compaction") {
      if (item.status === "completed") compactionsDone += 1;
      else if (item.status === "in_progress") compactionsGoing += 1;
    }
  }
  const meta: ItemMeta = {
    shared: { byKey, subagents, len: items.length },
    compactionsDone,
    compactionsGoing,
    openTools,
  };
  itemMeta.set(items, meta);
  return meta;
};

const metaOf = (items: readonly Item[]): ItemMeta => itemMeta.get(items) ?? buildMeta(items);

export const contextOf = (c: Conversation): ContextState => {
  const meta = metaOf(c.items);
  return {
    usage: c.usage,
    compactions: meta.compactionsDone,
    compacting: meta.compactionsGoing > 0 && c.status !== "idle",
  };
};

const queuedPrompts = (value: unknown): QueuedPrompt[] =>
  Array.isArray(value)
    ? value.flatMap((entry): QueuedPrompt[] => {
        const e = entry as { queueId?: unknown; prompt?: unknown } | null;
        return typeof e?.queueId === "string" && Array.isArray(e.prompt)
          ? [{ queueId: e.queueId, prompt: e.prompt as Block[] }]
          : [];
      })
    : [];

export const effortLevelsOf = (meta: Record<string, unknown> | undefined): string[] | undefined => {
  const value = meta?.["cycle/efforts"];
  return Array.isArray(value) && value.every((e) => typeof e === "string")
    ? [...(value as string[])]
    : undefined;
};

export const providerOfChoice = (
  meta: Record<string, unknown> | undefined,
): { id: string; name: string } | undefined => {
  const value = meta?.["cycle/provider"] as { id?: unknown; name?: unknown } | null | undefined;
  return typeof value?.id === "string" && value.id !== "" && typeof value.name === "string"
    ? { id: value.id, name: value.name }
    : undefined;
};

const effortsEntry = (meta: Record<string, unknown> | undefined): { efforts?: string[] } => {
  const efforts = effortLevelsOf(meta);
  return efforts !== undefined ? { efforts } : {};
};

const configOptionsOf = (value: unknown): DynamicConfigOption[] => {
  if (!Array.isArray(value)) return [];
  const out: DynamicConfigOption[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as {
      configId?: unknown;
      name?: unknown;
      currentValue?: unknown;
      options?: unknown;
    };
    if (typeof e.configId !== "string" || !Array.isArray(e.options)) continue;
    const options: DynamicConfigChoice[] = [];
    for (const raw of e.options) {
      if (typeof raw !== "object" || raw === null) continue;
      const o = raw as {
        value?: unknown;
        name?: unknown;
        description?: unknown;
        _meta?: Record<string, unknown>;
      };
      if (typeof o.value !== "string" || o.value === "") continue;
      options.push({
        value: o.value,
        name: typeof o.name === "string" && o.name !== "" ? o.name : o.value,
        ...(typeof o.description === "string" && o.description !== ""
          ? { description: o.description }
          : {}),
        ...(o._meta?.["cycle/recommended"] === true ? { recommended: true } : {}),
        ...(o._meta?.["cycle/danger"] === true ? { danger: true } : {}),
        ...effortsEntry(o._meta),
        ...(providerOfChoice(o._meta) !== undefined
          ? { provider: providerOfChoice(o._meta) as { id: string; name: string } }
          : {}),
      });
    }
    if (options.length === 0) continue;
    out.push({
      configId: e.configId,
      name: typeof e.name === "string" && e.name !== "" ? e.name : e.configId,
      ...(typeof e.currentValue === "string" ? { currentValue: e.currentValue } : {}),
      options,
    });
  }
  return out;
};

const commandsOf = (value: unknown): Command[] =>
  Array.isArray(value)
    ? value.flatMap((entry): Command[] => {
        const e = entry as {
          type?: unknown;
          name?: unknown;
          description?: unknown;
          input?: { type?: unknown; hint?: unknown } | null;
        } | null;
        if (e === null || (e.type !== undefined && e.type !== "command")) return [];
        if (typeof e.name !== "string" || e.name === "") return [];
        const hint =
          e.input?.type === "text" && typeof e.input.hint === "string" ? e.input.hint : "";
        return [
          {
            name: e.name,
            description: typeof e.description === "string" ? e.description : "",
            ...(hint === "" ? {} : { hint }),
          },
        ];
      })
    : [];

type Fields = Record<string, unknown>;

type Draft = {
  owned: WeakSet<object>;
};

const patch = <T>(old: T | undefined, next: unknown): T | undefined => {
  if (next === undefined) return old;
  if (next === null) return undefined;
  return next as T;
};

const indexOf = (items: readonly Item[], kind: Item["kind"], id: string): number => {
  const lastAt = items.length - 1;
  if (lastAt >= 0) {
    const tail = items[lastAt] as Item;
    if (tail.id === id && tail.kind === kind) return lastAt;
  }
  if (lastAt <= 0) return -1;
  const hit = metaOf(items).shared.byKey.get(`${kind}:${id}`);
  if (hit !== undefined && hit < items.length) {
    const item = items[hit] as Item;
    if (item.id === id && item.kind === kind) return hit;
  }
  for (let at = lastAt - 1; at >= 0; at--) {
    const item = items[at] as Item;
    if (item.id === id && item.kind === kind) return at;
  }
  return -1;
};

const adjustMeta = (meta: ItemMeta, old: Item | undefined, next: Item, index: number): void => {
  if (old !== undefined) {
    if (isToolOpen(old)) meta.openTools -= 1;
    else if (old.kind === "compaction") {
      if (old.status === "completed") meta.compactionsDone -= 1;
      else if (old.status === "in_progress") meta.compactionsGoing -= 1;
    }
  }
  if (isToolOpen(next)) meta.openTools += 1;
  else if (next.kind === "compaction") {
    if (next.status === "completed") meta.compactionsDone += 1;
    else if (next.status === "in_progress") meta.compactionsGoing += 1;
  }
  if (next.kind === "tool" && next.subagent?.id !== undefined) {
    meta.shared.subagents.set(next.subagent.id, index);
  }
};

const upsert = (items: Item[], next: Item, draft?: Draft): Item[] => {
  const at = indexOf(items, next.kind, next.id);
  const prev = metaOf(items);
  let shared = prev.shared;
  if (at === -1 && shared.len !== items.length) {
    shared = {
      byKey: new Map(shared.byKey),
      subagents: new Map(shared.subagents),
      len: items.length,
    };
  }
  const index = at === -1 ? items.length : at;
  const old = at === -1 ? undefined : items[at];
  if (at === -1) {
    shared.byKey.set(`${next.kind}:${next.id}`, index);
    shared.len = index + 1;
  }
  if (draft?.owned.has(items)) {
    if (at === -1) items.push(next);
    else items[at] = next;
    prev.shared = shared;
    adjustMeta(prev, old, next, index);
    return items;
  }
  const copy = at === -1 ? [...items, next] : items.slice();
  if (at !== -1) copy[at] = next;
  const meta: ItemMeta = {
    shared,
    compactionsDone: prev.compactionsDone,
    compactionsGoing: prev.compactionsGoing,
    openTools: prev.openTools,
  };
  adjustMeta(meta, old, next, index);
  itemMeta.set(copy, meta);
  if (draft !== undefined) draft.owned.add(copy);
  return copy;
};

export const latestPlan = (c: Conversation): PlanItem | undefined =>
  c.planId === undefined ? undefined : find(c.items, "plan", c.planId);

const find = <K extends Item["kind"]>(items: Item[], kind: K, id: string) =>
  items[indexOf(items, kind, id)] as Extract<Item, { kind: K }> | undefined;

const asBlocks = (content: unknown): Block[] =>
  Array.isArray(content) ? (content as Block[]) : [];

const appendBlock = (blocks: Block[], block: Block, draft?: Draft): Block[] => {
  const last = blocks.at(-1);
  if (block.type === "text" && last?.type === "text") {
    const joined: Block = { ...last, text: String(last.text) + String(block.text) };
    if (draft?.owned.has(blocks)) {
      blocks[blocks.length - 1] = joined;
      return blocks;
    }
    const copy = blocks.slice();
    copy[copy.length - 1] = joined;
    if (draft !== undefined) draft.owned.add(copy);
    return copy;
  }
  if (draft?.owned.has(blocks)) {
    blocks.push(block);
    return blocks;
  }
  const copy = [...blocks, block];
  if (draft !== undefined) draft.owned.add(copy);
  return copy;
};

const timeOf = (at: number | undefined): number | undefined =>
  at !== undefined && Number.isFinite(at) && at > 0 ? at : undefined;

const began = (old: InTurn | undefined, at: number | undefined): { at?: number } => {
  const when = old === undefined ? at : old.at;
  return when !== undefined ? { at: when } : {};
};

const messageUpdate = (
  c: Conversation,
  kind: "user" | "agent" | "thought",
  update: Fields,
  chunk: boolean,
  at: number | undefined,
  draft?: Draft,
): Conversation => {
  const id = String(update.messageId);
  const old = find(c.items, kind, id);
  let blocks = old?.blocks ?? [];
  if (chunk) {
    if (update.content !== undefined && update.content !== null) {
      blocks = appendBlock(blocks, update.content as Block, draft);
    }
  } else if (update.content === null) {
    blocks = [];
  } else if (update.content !== undefined) {
    blocks = asBlocks(update.content);
  }
  const lastAt = at ?? old?.lastAt;
  return {
    ...c,
    items: upsert(
      c.items,
      {
        kind,
        id,
        blocks,
        turn: old?.turn ?? c.turns,
        ...began(old, at),
        ...(lastAt !== undefined ? { lastAt } : {}),
      },
      draft,
    ),
  };
};

const toolUpdate = (
  c: Conversation,
  update: Fields,
  at: number | undefined,
  streamed = false,
  draft?: Draft,
): Conversation => {
  const id = String(update.toolCallId);
  const old = find(c.items, "tool", id);
  const next: ToolItem = {
    kind: "tool",
    id,
    turn: old?.turn ?? c.turns,
    ...began(old, at),
    content: old?.content ?? [],
  };
  const name = patch(old?.name, update.name);
  const title = patch(old?.title, update.title);
  const toolKind = patch(old?.toolKind, update.kind);
  const status = patch(old?.status, update.status);
  const content =
    update.content === undefined ? old?.content : update.content === null ? [] : update.content;
  const rawInput = update.rawInput === undefined ? old?.rawInput : update.rawInput;
  const rawOutput = update.rawOutput === undefined ? old?.rawOutput : update.rawOutput;
  const locations = patch(old?.locations, update.locations);
  const said = (update._meta as Record<string, unknown> | null | undefined)?.["cycle/toolResult"];
  const result = said !== undefined ? said : update.content !== undefined ? undefined : old?.result;
  if (name !== undefined) next.name = name;
  if (title !== undefined) next.title = title;
  if (toolKind !== undefined) next.toolKind = toolKind;
  if (status !== undefined) next.status = status;
  if (
    old?.started === true ||
    streamed ||
    (typeof update.status === "string" && update.status !== "pending")
  )
    next.started = true;
  next.content = asBlocks(content);
  if (rawInput !== undefined) next.rawInput = rawInput;
  if (rawOutput !== undefined) next.rawOutput = rawOutput;
  if (locations !== undefined) next.locations = locations;
  if (result !== undefined) next.result = result;
  if (old?.subagent !== undefined) next.subagent = old.subagent;
  const waiting = c.waiting[id];
  if (old === undefined && waiting !== undefined) {
    next.subagent = waiting;
    const { [id]: _taken, ...rest } = c.waiting;
    return { ...c, items: upsert(c.items, next, draft), waiting: rest };
  }
  return { ...c, items: upsert(c.items, next, draft) };
};

const MAX_WAITING = 16;

const MAX_DEPTH = 8;

type SubagentCall = ToolItem & { subagent: Subagent };

const isSubagentCall = (item: Item): item is SubagentCall =>
  item.kind === "tool" && item.subagent !== undefined;

function* subagentCalls(c: Conversation, depth = 0): Generator<SubagentCall> {
  if (depth > MAX_DEPTH) return;
  for (const item of c.items) {
    if (!isSubagentCall(item)) continue;
    yield item;
    if (item.subagent.conversation !== undefined)
      yield* subagentCalls(item.subagent.conversation, depth + 1);
  }
}

const rewriteSubagent = (
  c: Conversation,
  rewrite: (sub: Subagent) => Subagent | undefined,
  depth = 0,
  draft?: Draft,
): Conversation | undefined => {
  if (depth > MAX_DEPTH) return undefined;
  for (const item of c.items) {
    if (!isSubagentCall(item)) continue;
    const sub = item.subagent;
    let next = rewrite(sub);
    if (next === undefined && sub.conversation !== undefined) {
      const inner = rewriteSubagent(sub.conversation, rewrite, depth + 1, draft);
      if (inner !== undefined) next = { ...sub, conversation: inner };
    }
    if (next !== undefined)
      return { ...c, items: upsert(c.items, { ...item, subagent: next }, draft) };
  }
  for (const [callId, sub] of Object.entries(c.waiting)) {
    const next = rewrite(sub);
    if (next !== undefined) return { ...c, waiting: { ...c.waiting, [callId]: next } };
  }
  return undefined;
};

const withChild = (
  c: Conversation,
  childId: string,
  change: (conversation: Conversation) => Conversation,
  draft?: Draft,
): Conversation | undefined => {
  const hit = metaOf(c.items).shared.subagents.get(childId);
  if (hit !== undefined && hit < c.items.length) {
    const item = c.items[hit];
    if (item !== undefined && isSubagentCall(item) && item.subagent.id === childId) {
      const sub = item.subagent;
      return {
        ...c,
        items: upsert(
          c.items,
          {
            ...item,
            subagent: { ...sub, conversation: change(sub.conversation ?? emptyConversation()) },
          },
          draft,
        ),
      };
    }
  }
  return rewriteSubagent(
    c,
    (sub) =>
      sub.id === childId
        ? { ...sub, conversation: change(sub.conversation ?? emptyConversation()) }
        : undefined,
    0,
    draft,
  );
};

export const subagentCallOf = (c: Conversation, childId: string): ToolItem | undefined => {
  const hit = metaOf(c.items).shared.subagents.get(childId);
  if (hit !== undefined && hit < c.items.length) {
    const item = c.items[hit];
    if (item !== undefined && isSubagentCall(item) && item.subagent.id === childId) return item;
  }
  for (const call of subagentCalls(c)) if (call.subagent.id === childId) return call;
  return undefined;
};

const CHILD_KINDS: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call_update",
  "tool_call_content_chunk",
]);

const childUpdate = (
  c: Conversation,
  update: Fields,
  record: { at?: number | undefined } | undefined,
  draft?: Draft,
): Conversation => {
  const inner = update.update as Fields | null | undefined;
  if (
    typeof update.childId !== "string" ||
    typeof inner !== "object" ||
    inner === null ||
    typeof inner.sessionUpdate !== "string" ||
    !CHILD_KINDS.has(inner.sessionUpdate)
  )
    return { ...c, ignored: c.ignored + 1 };
  const next = withChild(
    c,
    update.childId,
    (conversation) =>
      applyUpdateWithDraft(conversation, inner as unknown as SessionUpdate, record, draft),
    draft,
  );
  return next ?? { ...c, ignored: c.ignored + 1 };
};

const ended = (conversation: Conversation | undefined, depth = 0): Conversation | undefined => {
  if (conversation === undefined || depth > MAX_DEPTH) return conversation;
  return {
    ...conversation,
    items: conversation.items.map((item) => {
      if (item.kind !== "tool") return item;
      const open = !FINAL.has(item.status ?? "pending");
      const sub = item.subagent;
      const running = sub !== undefined && sub.state === "running";
      if (!open && !running) return item;
      const conversation = running ? ended(sub.conversation, depth + 1) : undefined;
      return {
        ...item,
        ...(open ? { status: "cancelled" } : {}),
        ...(running
          ? {
              subagent: {
                ...sub,
                state: "stopped" as const,
                ...(conversation !== undefined ? { conversation } : {}),
              },
            }
          : {}),
      };
    }),
  };
};

const subagentUpdate = (
  c: Conversation,
  update: Fields,
  nested = false,
  draft?: Draft,
): Conversation => {
  const meta = (update._meta as Record<string, unknown> | null | undefined)?.["cycle/subagent"] as
    | Record<string, unknown>
    | undefined;
  const callId = typeof meta?.toolCallId === "string" ? meta.toolCallId : undefined;
  if (callId === undefined || meta === undefined) return { ...c, ignored: c.ignored + 1 };
  if (typeof meta.parentId === "string" && !nested) {
    const next = withChild(
      c,
      meta.parentId,
      (inner) => subagentUpdate(inner, update, true, draft),
      draft,
    );
    return next ?? { ...c, ignored: c.ignored + 1 };
  }
  const tool = find(c.items, "tool", callId);
  const was = tool?.subagent ??
    c.waiting[callId] ?? { state: "running" as const, background: false };
  const next: Subagent = { ...was };
  if (typeof update.sessionId === "string") next.id = update.sessionId;
  if (update.capabilities !== undefined) {
    const cancel = (update.capabilities as { cancel?: unknown } | null)?.cancel;
    if (cancel !== undefined && cancel !== null) next.stoppable = true;
    else if (update.capabilities === null || cancel === null) delete next.stoppable;
  }
  const state = update.state as { state?: unknown; stopReason?: unknown } | null | undefined;
  if (state?.state === "running") next.state = "running";
  else if (state?.state === "idle") {
    next.state =
      state.stopReason === "end_turn"
        ? "done"
        : state.stopReason === "error"
          ? "failed"
          : "stopped";
  }
  if (meta.status === "unknown" || meta.status === "dismissed") next.state = meta.status;
  if (typeof meta.background === "boolean") next.background = meta.background;
  if (typeof meta.summary === "string") next.summary = meta.summary;
  if (typeof meta.lastTool === "string") next.lastTool = meta.lastTool;
  const usage = meta.usage as Record<string, unknown> | null | undefined;
  if (typeof usage === "object" && usage !== null) {
    const was = next.usage ?? { tokens: 0, toolUses: 0, durationMs: 0 };
    const n = (key: "tokens" | "toolUses" | "durationMs") =>
      typeof usage[key] === "number" ? (usage[key] as number) : was[key];
    next.usage = { tokens: n("tokens"), toolUses: n("toolUses"), durationMs: n("durationMs") };
  }
  if (next.state !== "running" && next.state !== "unknown" && next.conversation !== undefined) {
    const over = ended(next.conversation);
    if (over !== undefined) next.conversation = over;
  }
  if (tool === undefined) {
    const { [callId]: _was, ...rest } = c.waiting;
    const kept = Object.entries(rest).slice(-(MAX_WAITING - 1));
    return { ...c, waiting: { ...Object.fromEntries(kept), [callId]: next } };
  }
  return { ...c, items: upsert(c.items, { ...tool, subagent: next }, draft) };
};

const stateUpdate = (c: Conversation, update: Fields, draft?: Draft): Conversation => {
  const state = update.state;
  if (state !== "running" && state !== "idle" && state !== "requires_action")
    return { ...c, ignored: c.ignored + 1 };
  if (state !== "idle") return { ...c, status: state };
  const reason = update.stopReason;
  if (typeof reason !== "string") return { ...c, status: "idle" };
  const prev = metaOf(c.items);
  let items = c.items;
  if (prev.openTools > 0) {
    if (draft?.owned.has(items)) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as Item;
        if (isToolOpen(item)) items[i] = { ...item, status: "cancelled" };
      }
      prev.openTools = 0;
    } else {
      items = c.items.map((item) => (isToolOpen(item) ? { ...item, status: "cancelled" } : item));
      itemMeta.set(items, { ...prev, openTools: 0 });
      if (draft !== undefined) draft.owned.add(items);
    }
  }
  const stop: StopReason = { stopReason: reason };
  if (update.error !== undefined) stop.error = update.error as StopReason["error"];
  return { ...c, items, status: "idle", turns: c.turns + 1, stops: [...c.stops, stop] };
};

const applyUpdateWithDraft = (
  c: Conversation,
  update: SessionUpdate,
  record?: { at?: number | undefined },
  draft?: Draft,
): Conversation => {
  const u = update as unknown as Fields;
  const begins =
    u.sessionUpdate === "user_message" ||
    u.sessionUpdate === "user_message_chunk" ||
    (u.sessionUpdate === "state_update" &&
      (u.state === "running" || u.state === "requires_action"));
  return applyOne(
    begins && c.suggestion !== undefined ? { ...c, suggestion: undefined } : c,
    u,
    record,
    draft,
  );
};

export const applyUpdate = (
  c: Conversation,
  update: SessionUpdate,
  record?: { at?: number | undefined },
): Conversation => applyUpdateWithDraft(c, update, record);

const applyOne = (
  c: Conversation,
  u: Fields,
  record?: { at?: number | undefined },
  draft?: Draft,
): Conversation => {
  const when = timeOf(record?.at);
  switch (u.sessionUpdate) {
    case "user_message":
      return messageUpdate(c, "user", u, false, when, draft);
    case "user_message_chunk":
      return messageUpdate(c, "user", u, true, when, draft);
    case "agent_message":
      return messageUpdate(c, "agent", u, false, when, draft);
    case "agent_message_chunk":
      return messageUpdate(c, "agent", u, true, when, draft);
    case "agent_thought":
      return messageUpdate(c, "thought", u, false, when, draft);
    case "agent_thought_chunk":
      return messageUpdate(c, "thought", u, true, when, draft);
    case "tool_call_update":
      return toolUpdate(c, u, when, false, draft);
    case "tool_call_content_chunk": {
      const old = find(c.items, "tool", String(u.toolCallId));
      const content = appendBlock(old?.content ?? [], (u.content ?? {}) as Block, draft);
      return toolUpdate(c, { toolCallId: u.toolCallId, content }, when, true, draft);
    }
    case "state_update":
      return stateUpdate(c, u, draft);
    case "plan_update": {
      const plan = u.plan as { type?: string; planId?: string; entries?: PlanEntry[] } | undefined;
      if (plan?.type !== "items" || plan.planId === undefined)
        return { ...c, ignored: c.ignored + 1 };
      const old = find(c.items, "plan", plan.planId);
      return {
        ...c,
        planId: plan.planId,
        items: upsert(
          c.items,
          {
            kind: "plan",
            id: plan.planId,
            turn: old?.turn ?? c.turns,
            ...began(old, when),
            entries: plan.entries ?? [],
          },
          draft,
        ),
      };
    }
    case "plan_removed": {
      const planId = typeof u.planId === "string" ? u.planId : undefined;
      if (planId === undefined) return { ...c, ignored: c.ignored + 1 };
      if (!find(c.items, "plan", planId)) return c;
      const items = c.items.filter((i) => !(i.kind === "plan" && i.id === planId));
      if (draft !== undefined) draft.owned.add(items);
      let nextPlanId = c.planId;
      if (nextPlanId === planId) {
        nextPlanId = undefined;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i]?.kind === "plan") {
            nextPlanId = items[i]?.id;
            break;
          }
        }
      }
      return { ...c, planId: nextPlanId, items };
    }
    case "notice": {
      const id = `notice-${c.items.length}`;
      const meta = u._meta as Record<string, unknown> | null | undefined;
      const said = meta?.["cycle/retry"] as Record<string, unknown> | null | undefined;
      const count = (value: unknown) =>
        typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
      let retry: NoticeItem["retry"];
      if (typeof said === "object" && said !== null) {
        const attempt = count(said.attempt);
        const maxRetries = count(said.maxRetries);
        retry = {
          ...(attempt !== undefined ? { attempt } : {}),
          ...(maxRetries !== undefined ? { maxRetries } : {}),
        };
      }
      return {
        ...c,
        items: upsert(
          c.items,
          {
            kind: "notice",
            id,
            turn: c.turns,
            ...began(undefined, when),
            severity: String(u.severity),
            title: String(u.title),
            ...(retry !== undefined ? { retry } : {}),
          },
          draft,
        ),
      };
    }
    case "usage_update": {
      const given = u.cost as { amount: number; currency: string } | null | undefined;
      const cost = given === undefined ? c.usage?.cost : (given ?? undefined);
      const context = contextOfMeta(
        (u._meta as Record<string, unknown> | null | undefined)?.["cycle/context"],
      );
      const autoCompactAt =
        context !== undefined
          ? context.autoCompactAt
          : c.usage?.size === Number(u.size)
            ? c.usage?.autoCompactAt
            : undefined;
      return {
        ...c,
        usage: {
          used: Number(u.used),
          size: Number(u.size),
          ...(cost !== undefined ? { cost } : {}),
          ...(context?.parts !== undefined ? { parts: context.parts } : {}),
          ...(autoCompactAt !== undefined ? { autoCompactAt } : {}),
        },
      };
    }
    case "replay_complete":
      return { ...c, replaying: false };
    case TASK_UPDATE: {
      const state = oneOf(TASK_STATES, u.state);
      if (typeof u.taskId !== "string" || state === undefined)
        return { ...c, ignored: c.ignored + 1 };
      const at = c.tasks.findIndex((t) => t.id === u.taskId);
      const old = c.tasks[at];
      const task: BackgroundTask = {
        id: u.taskId,
        kind: oneOf(TASK_KINDS, u.kind) ?? old?.kind ?? "other",
        title: textOr(u.title) ?? old?.title,
        toolCallId: textOr(u.toolCallId) ?? old?.toolCallId,
        state,
      };
      return {
        ...c,
        tasks: at === -1 ? [...c.tasks, task] : c.tasks.with(at, task),
      };
    }
    case SCHEDULE_UPDATE: {
      if (!Array.isArray(u.jobs)) return { ...c, ignored: c.ignored + 1 };
      const jobs = u.jobs.flatMap((j) => {
        const job = jobOf(j);
        return job !== undefined ? [job] : [];
      });
      return { ...c, schedules: { jobs, dormant: u.dormant === true } };
    }
    case PROMPT_SUGGESTION_UPDATE: {
      const suggestion = typeof u.suggestion === "string" ? u.suggestion.trim() : "";
      return suggestion !== "" ? { ...c, suggestion } : { ...c, ignored: c.ignored + 1 };
    }
    case GOAL_UPDATE: {
      if (u.goal === null) return { ...c, goal: null };
      const goal = goalOf(u.goal);
      return goal !== undefined ? { ...c, goal } : { ...c, ignored: c.ignored + 1 };
    }
    case "_cycle/queue_update": {
      const returned = queuedPrompts(u.returned);
      return {
        ...c,
        queue: typeof u.returnId === "string" ? c.queue : queuedPrompts(u.entries),
        ...(returned.length > 0 && !c.replaying
          ? {
              returned: {
                serial: (c.returned?.serial ?? 0) + 1,
                prompts: returned,
                ...(typeof u.returnId === "string" ? { returnId: u.returnId } : {}),
                ...(typeof u.reason === "string" ? { reason: u.reason } : {}),
              },
            }
          : {}),
      };
    }
    case "subagent_update":
      return subagentUpdate(c, u, false, draft);
    case CHILD_UPDATE:
      return childUpdate(c, u, record, draft);
    case DOCUMENT_CHANGED_UPDATE: {
      const documentId = textOr(u.documentId);
      const title = textOr(u.title);
      const version =
        typeof u.version === "number" && Number.isInteger(u.version) && u.version >= 1
          ? u.version
          : undefined;
      const change = u.kind === "created" || u.kind === "updated" ? u.kind : undefined;
      if (
        documentId === undefined ||
        title === undefined ||
        version === undefined ||
        change === undefined
      )
        return { ...c, ignored: c.ignored + 1 };
      const id = `doc-${documentId}-v${version}-${change}`;
      const old = find(c.items, "document-card", id);
      return {
        ...c,
        items: upsert(
          c.items,
          {
            kind: "document-card",
            id,
            turn: old?.turn ?? c.turns,
            ...began(old, when),
            documentId,
            title,
            version,
            change,
          },
          draft,
        ),
      };
    }
    case TICKET_CHANGED_UPDATE: {
      const project = textOr(u.project);
      const ticketKey = textOr(u.key);
      const title = textOr(u.title);
      const change = u.kind === "created" || u.kind === "updated" ? u.kind : undefined;
      if (
        project === undefined ||
        ticketKey === undefined ||
        title === undefined ||
        change === undefined
      )
        return { ...c, ignored: c.ignored + 1 };
      const previousTitle = textOr(u.previousTitle);
      const changedFields = Array.isArray(u.changedFields)
        ? u.changedFields.filter(
            (f): f is TicketChangeField =>
              f === "title" || f === "body" || f === "priority" || f === "type",
          )
        : [];
      const updatedAt = textOr(u.updatedAt);
      const ticketType = textOr(u.type);
      const priority = u.priority === null ? null : textOr(u.priority);
      const previousPriority = u.previousPriority === null ? null : textOr(u.previousPriority);
      const suffix = updatedAt ?? String(c.items.length);
      const id = `ticket-${ticketKey}-${change}-${suffix}`;
      const old = find(c.items, "ticket-card", id);
      return {
        ...c,
        items: upsert(
          c.items,
          {
            kind: "ticket-card",
            id,
            turn: old?.turn ?? c.turns,
            ...began(old, when),
            project,
            ticketKey,
            title,
            ...(previousTitle !== undefined ? { previousTitle } : {}),
            changedFields,
            change,
            ...(ticketType !== undefined ? { ticketType } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(previousPriority !== undefined ? { previousPriority } : {}),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
          },
          draft,
        ),
      };
    }
    case "compaction_update": {
      const id = typeof u.compactionId === "string" ? u.compactionId : undefined;
      const status = u.status;
      if (id === undefined) return { ...c, ignored: c.ignored + 1 };
      const known =
        status === "in_progress" ||
        status === "completed" ||
        status === "failed" ||
        status === "cancelled";
      const old = find(c.items, "compaction", id);
      const next =
        status === null ? "in_progress" : known ? status : (old?.status ?? "in_progress");
      const compacted = next === "completed" && old?.status !== "completed";
      return {
        ...c,
        ...(compacted && c.usage !== undefined
          ? { usage: { ...c.usage, beforeCompaction: true as const } }
          : {}),
        items: upsert(
          c.items,
          {
            kind: "compaction",
            id,
            turn: old?.turn ?? c.turns,
            ...began(old, when),
            status: next,
          },
          draft,
        ),
      };
    }
    case "compaction_summary_chunk":
      return c;
    case "available_commands_update":
      return { ...c, commands: commandsOf(u.availableCommands) };
    case "config_option_update": {
      const next = configOptionsOf(u.configOptions);
      return next.length > 0 ? { ...c, configOptions: next } : c;
    }
    case "session_info_update":
      return c;
    default:
      return { ...c, ignored: c.ignored + 1 };
  }
};

export const reduce = (
  updates: SessionUpdate[],
  from: Conversation = emptyConversation(),
): Conversation => {
  const draft: Draft = { owned: new WeakSet() };
  let current = from;
  for (const update of updates) current = applyUpdateWithDraft(current, update, undefined, draft);
  return current;
};

export const applyUpdates = (
  from: Conversation,
  records: readonly { update: SessionUpdate; at?: number | undefined }[],
): Conversation => {
  if (records.length === 0) return from;
  const draft: Draft = { owned: new WeakSet() };
  let current = from;
  for (const r of records)
    current = applyUpdateWithDraft(
      current,
      r.update,
      r.at !== undefined ? { at: r.at } : undefined,
      draft,
    );
  return current;
};

export const canPrompt = (c: Conversation): boolean => c.status === "idle";

export const textOf = (blocks: Block[]): string => {
  if (blocks.length === 1) return blocks[0]?.type === "text" ? String(blocks[0].text) : "";
  let out = "";
  for (const b of blocks) if (b.type === "text") out += String(b.text);
  return out;
};
