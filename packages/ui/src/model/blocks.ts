import { type CommandLabel, commandLabel } from "./command-label.ts";
import type {
  AgentItem,
  Block,
  CompactionItem,
  Conversation,
  DocumentCardItem,
  Item,
  NoticeItem,
  PlanItem,
  StopReason,
  ThoughtItem,
  TicketCardItem,
  ToolItem,
  UserItem,
} from "./conversation.ts";
import { isPendingReview, isRunningReview, type Review, reviewOf } from "./review.ts";

export type Activity = "run" | "read" | "edit" | "search" | "list" | "fetch" | "advise" | "other";

const BY_NAME: Record<string, Activity> = {
  Bash: "run",
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Grep: "search",
  Glob: "search",
  WebFetch: "fetch",
  WebSearch: "search",
  advisor: "advise",
};

const BY_KIND: Record<string, Activity> = {
  execute: "run",
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  search: "search",
  fetch: "fetch",
};

const kindOf = (tool: ToolItem): Activity =>
  BY_NAME[tool.name ?? ""] ?? BY_KIND[tool.toolKind ?? ""] ?? "other";

export const commandOf = (tool: ToolItem): string | undefined => {
  const input = tool.rawInput;
  if (typeof input === "object" && input !== null) {
    const raw = input as Record<string, unknown>;
    const command =
      typeof raw.command === "string" && raw.command !== ""
        ? raw.command
        : typeof raw.CommandLine === "string" && raw.CommandLine !== ""
          ? raw.CommandLine
          : undefined;
    if (command !== undefined) return command;
  }
  if (
    kindOf(tool) === "run" &&
    typeof tool.title === "string" &&
    tool.title.trim() !== "" &&
    tool.title !== tool.name &&
    tool.title !== "Tool"
  )
    return tool.title;
  return undefined;
};

export const commandLabelOf = (tool: ToolItem): CommandLabel | undefined => {
  if (kindOf(tool) !== "run") return undefined;
  const description = (tool.rawInput as Record<string, unknown> | undefined)?.description;
  if (typeof description === "string" && description.trim() !== "") return undefined;
  const command = commandOf(tool);
  return command === undefined ? undefined : commandLabel(command);
};

export const activityOf = (tool: ToolItem): Activity => commandLabelOf(tool)?.kind ?? kindOf(tool);

export const activityCounts = (
  tools: readonly ToolItem[],
): { activity: Activity; count: number }[] => {
  const counts = new Map<Activity, number>();
  for (const tool of tools) {
    const label = commandLabelOf(tool);
    const activity = label?.kind ?? kindOf(tool);
    const count = label?.count ?? 1;
    counts.set(activity, (counts.get(activity) ?? 0) + count);
  }
  return [...counts].map(([activity, count]) => ({ activity, count }));
};

const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

export const isSubagentCall = (tool: ToolItem): boolean =>
  tool.subagent !== undefined || SUBAGENT_TOOLS.has(tool.name ?? "");

const FINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

export const isLive = (tool: ToolItem): boolean => !FINAL.has(tool.status ?? "pending");

export type LaidBlock = { key: string; turn: number; startsTurn: boolean } & (
  | { kind: "user"; item: UserItem }
  | { kind: "agent"; item: AgentItem }
  | { kind: "thought"; item: ThoughtItem }
  | { kind: "plan"; item: PlanItem }
  | { kind: "notice"; item: NoticeItem }
  | { kind: "compaction"; item: CompactionItem }
  | { kind: "document-card"; item: DocumentCardItem }
  | { kind: "ticket-card"; item: TicketCardItem }
  | { kind: "work"; tools: readonly ToolItem[] }
  | { kind: "subagent"; tool: ToolItem }
  | { kind: "review"; tool: ToolItem; review: Review }
  | { kind: "failed"; tool: ToolItem }
  | { kind: "end"; stop: StopReason }
  | { kind: "fold"; blocks: readonly LaidBlock[]; ms?: number }
);

type Body = LaidBlock extends infer B
  ? B extends LaidBlock
    ? Omit<B, "key" | "turn" | "startsTurn">
    : never
  : never;

const laidTurn = (
  turn: number,
  items: readonly Item[],
  stop: StopReason | undefined,
): LaidBlock[] => {
  const out: LaidBlock[] = [];
  const add = (key: string, body: Body): LaidBlock => {
    const block = { key, turn, startsTurn: false, ...body } as LaidBlock;
    out.push(block);
    return block;
  };
  let stretch: { key: string; tools: ToolItem[] } | undefined;
  for (const item of items) {
    switch (item.kind) {
      case "tool": {
        const review = reviewOf(item);
        if (isPendingReview(item)) break;
        if (review !== undefined) {
          stretch = undefined;
          add(`review:${item.id}`, { kind: "review", tool: item, review });
          break;
        }
        if (isSubagentCall(item)) {
          stretch = undefined;
          add(`subagent:${item.id}`, { kind: "subagent", tool: item });
          break;
        }
        if (item.toolKind === "think" && item.status !== "failed") break;
        if (stretch === undefined) {
          stretch = { key: `work:${item.id}`, tools: [] };
          add(stretch.key, { kind: "work", tools: stretch.tools });
        }
        stretch.tools.push(item);
        break;
      }
      case "thought":
        add(`thought:${item.id}`, { kind: "thought", item });
        break;
      case "notice":
        if (item.retry !== undefined) break;
        stretch = undefined;
        add(`notice:${item.id}`, { kind: "notice", item });
        break;
      default:
        stretch = undefined;
        add(`${item.kind}:${item.id}`, { kind: item.kind, item } as Body);
    }
  }
  const stopped = stop !== undefined && stop.stopReason !== "end_turn";
  if (stopped) {
    const last = out.findLast((block) => block.kind !== "thought");
    if (last?.kind === "work") {
      const failed = last.tools.filter((tool) => tool.status === "failed");
      if (failed.length > 0) {
        const at = out.indexOf(last);
        const rest = last.tools.filter((tool) => tool.status !== "failed");
        const pulled = failed.map(
          (tool): LaidBlock => ({
            key: `failed:${tool.id}`,
            turn,
            startsTurn: false,
            kind: "failed",
            tool,
          }),
        );
        const replaced: LaidBlock[] =
          rest.length > 0
            ? [{ ...last, key: last.key, tools: rest } as LaidBlock, ...pulled]
            : pulled;
        out.splice(at, 1, ...replaced);
      }
    }
    add(`end:${turn}`, { kind: "end", stop });
  }
  const first = out[0];
  if (first !== undefined) first.startsTurn = true;
  return out;
};

export type BlockCache = Map<
  number,
  {
    items: readonly Item[];
    stop: StopReason | undefined;
    blocks: LaidBlock[];
  }
>;

const same = (a: readonly Item[], b: readonly Item[]): boolean =>
  a.length === b.length && a.every((item, at) => item === b[at]);

const hasNonSpaceText = (blocks: readonly Block[]): boolean => {
  for (const b of blocks) if (b.type === "text" && String(b.text).trim() !== "") return true;
  return false;
};

type PrefixTag = { token: object; inEnd: number };
const prefixTags = new WeakMap<readonly LaidBlock[], PrefixTag>();

type BlockIncremental = {
  items: readonly Item[];
  stops: readonly StopReason[];
  prefixItemCount: number;
  prefixBlocks: LaidBlock[];
  prefixToken: object;
  activeItems: readonly Item[];
  activeBlocks: LaidBlock[];
  result: LaidBlock[];
};
const blockInc = new WeakMap<BlockCache, BlockIncremental>();

const samePrefixItems = (
  a: readonly Item[],
  b: readonly Item[],
  prefixCount: number,
  activeTurn: number,
): boolean => {
  if (b.length < prefixCount) return false;
  for (let i = 0; i < prefixCount; i++) if (a[i] !== b[i]) return false;
  for (let i = prefixCount; i < b.length; i++) if (b[i]?.turn !== activeTurn) return false;
  return true;
};

export const blocksOf = (c: Conversation, cache?: BlockCache): LaidBlock[] => {
  const activeTurn = c.stops.length;
  if (cache !== undefined) {
    const inc = blockInc.get(cache);
    if (inc !== undefined) {
      if (inc.items === c.items && inc.stops === c.stops) return inc.result;
      if (
        inc.stops === c.stops &&
        samePrefixItems(inc.items, c.items, inc.prefixItemCount, activeTurn)
      ) {
        const activeItems = c.items.slice(inc.prefixItemCount);
        let activeBlocks: LaidBlock[];
        if (same(inc.activeItems, activeItems)) {
          activeBlocks = inc.activeBlocks;
        } else {
          activeBlocks =
            activeItems.length === 0 ? [] : laidTurn(activeTurn, activeItems, undefined);
          if (activeItems.length > 0)
            cache.set(activeTurn, { items: activeItems, stop: undefined, blocks: activeBlocks });
        }
        const result =
          inc.prefixBlocks.length === 0 ? activeBlocks : [...inc.prefixBlocks, ...activeBlocks];
        if (inc.prefixBlocks.length > 0)
          prefixTags.set(result, { token: inc.prefixToken, inEnd: inc.prefixBlocks.length });
        blockInc.set(cache, {
          items: c.items,
          stops: c.stops,
          prefixItemCount: inc.prefixItemCount,
          prefixBlocks: inc.prefixBlocks,
          prefixToken: inc.prefixToken,
          activeItems,
          activeBlocks,
          result,
        });
        return result;
      }
    }
  }

  const byTurn = new Map<number, Item[]>();
  let orderedPrefixCount = 0;
  let sawActive = false;
  let ordered = true;
  for (const item of c.items) {
    if (item.turn === activeTurn) sawActive = true;
    else if (item.turn < activeTurn && !sawActive) orderedPrefixCount += 1;
    else ordered = false;
    const items = byTurn.get(item.turn);
    if (items === undefined) byTurn.set(item.turn, [item]);
    else items.push(item);
  }
  const prefixBlocks: LaidBlock[] = [];
  let activeBlocks: LaidBlock[] = [];
  let activeItems: Item[] = [];
  for (let turn = 0; turn <= activeTurn; turn += 1) {
    const items = byTurn.get(turn) ?? [];
    const stop = c.stops[turn];
    if (items.length === 0 && stop === undefined) continue;
    const cached = cache?.get(turn);
    let blocks: LaidBlock[];
    if (cached !== undefined && cached.stop === stop && same(cached.items, items)) {
      blocks = cached.blocks;
    } else {
      blocks = laidTurn(turn, items, stop);
      cache?.set(turn, { items, stop, blocks });
    }
    if (turn < activeTurn) prefixBlocks.push(...blocks);
    else {
      activeItems = items;
      activeBlocks = blocks;
    }
  }
  const result = prefixBlocks.length === 0 ? activeBlocks : [...prefixBlocks, ...activeBlocks];
  if (cache !== undefined && ordered) {
    const prefixToken = {};
    if (prefixBlocks.length > 0)
      prefixTags.set(result, { token: prefixToken, inEnd: prefixBlocks.length });
    blockInc.set(cache, {
      items: c.items,
      stops: c.stops,
      prefixItemCount: orderedPrefixCount,
      prefixBlocks,
      prefixToken,
      activeItems,
      activeBlocks,
      result,
    });
  }
  return result;
};

type ShownPrefix = {
  mode: "normal" | "detailed";
  out: LaidBlock[];
  starts: boolean;
  token: object;
};
const shownPrefixes = new WeakMap<object, ShownPrefix>();

const filterShown = (
  blocks: readonly LaidBlock[],
  from: number,
  to: number,
  mode: "normal" | "detailed",
  initialStarts: boolean,
): { out: LaidBlock[]; starts: boolean } => {
  const out: LaidBlock[] = [];
  let starts = initialStarts;
  for (let i = from; i < to; i++) {
    const block = blocks[i] as LaidBlock;
    const hidden =
      block.kind === "thought" && (mode === "normal" || !hasNonSpaceText(block.item.blocks));
    if (hidden) {
      starts ||= block.startsTurn;
      continue;
    }
    if (starts && block.startsTurn) starts = false;
    out.push(starts && !block.startsTurn ? { ...block, startsTurn: true } : block);
    starts = false;
  }
  return { out, starts };
};

export const shownBlocks = (
  blocks: readonly LaidBlock[],
  mode: "normal" | "detailed",
): LaidBlock[] => {
  const tag = prefixTags.get(blocks);
  if (tag === undefined || tag.inEnd <= 0)
    return filterShown(blocks, 0, blocks.length, mode, false).out;
  let prefix = shownPrefixes.get(tag.token);
  if (prefix === undefined || prefix.mode !== mode) {
    const built = filterShown(blocks, 0, tag.inEnd, mode, false);
    prefix = { mode, out: built.out, starts: built.starts, token: {} };
    shownPrefixes.set(tag.token, prefix);
  }
  const suffix = filterShown(blocks, tag.inEnd, blocks.length, mode, prefix.starts).out;
  const result = prefix.out.length === 0 ? suffix : [...prefix.out, ...suffix];
  if (prefix.out.length > 0)
    prefixTags.set(result, { token: prefix.token, inEnd: prefix.out.length });
  return result;
};

const startOf = (block: LaidBlock): number | undefined =>
  "item" in block
    ? block.item.at
    : "tools" in block
      ? block.tools[0]?.at
      : "tool" in block
        ? block.tool.at
        : undefined;

const folded = (turn: readonly LaidBlock[]): LaidBlock[] => {
  const reply = turn.findLastIndex(
    (block) => block.kind === "agent" && hasNonSpaceText(block.item.blocks),
  );
  if (reply === -1) return [...turn];
  const out: LaidBlock[] = [];
  let run: LaidBlock[] = [];
  let folds = 0;
  const close = (next: LaidBlock | undefined) => {
    const first = run[0];
    if (first === undefined) return;
    const from = out.at(-1);
    const began = from !== undefined ? startOf(from) : undefined;
    const answered = next !== undefined ? startOf(next) : undefined;
    const ms =
      began !== undefined && answered !== undefined && answered - began >= 1000
        ? answered - began
        : undefined;
    out.push({
      key: `fold:${first.turn}:${folds++}`,
      turn: first.turn,
      startsTurn: first.startsTurn,
      kind: "fold",
      blocks: run.map((block) => (block.startsTurn ? { ...block, startsTurn: false } : block)),
      ...(ms !== undefined ? { ms } : {}),
    });
    run = [];
  };
  turn.forEach((block, at) => {
    const running = block.kind === "subagent" && block.tool.subagent?.state === "running";
    if (
      at >= reply ||
      block.kind === "user" ||
      block.kind === "document-card" ||
      block.kind === "ticket-card" ||
      running
    ) {
      close(block);
      out.push(block);
    } else run.push(block);
  });
  return out;
};

export type FoldCache = Map<
  number,
  { from: readonly LaidBlock[]; stop: StopReason | undefined; blocks: LaidBlock[] }
>;

type FoldIncremental = {
  token: object;
  stops: readonly StopReason[];
  prefixOut: LaidBlock[];
};
const foldInc = new WeakMap<FoldCache, FoldIncremental>();

const foldRange = (
  blocks: readonly LaidBlock[],
  fromIndex: number,
  toIndex: number,
  stops: readonly StopReason[],
  cache?: FoldCache,
): LaidBlock[] => {
  const out: LaidBlock[] = [];
  let at = fromIndex;
  while (at < toIndex) {
    const turn = blocks[at]?.turn ?? 0;
    let end = at;
    while (end < toIndex && blocks[end]?.turn === turn) end += 1;
    const from = blocks.slice(at, end);
    at = end;
    const stop = stops[turn];
    if (stop?.stopReason !== "end_turn") {
      out.push(...from);
      continue;
    }
    const cached = cache?.get(turn);
    if (
      cached !== undefined &&
      cached.stop === stop &&
      cached.from.length === from.length &&
      cached.from.every((block, i) => block === from[i])
    ) {
      out.push(...cached.blocks);
      continue;
    }
    const laid = folded(from);
    cache?.set(turn, { from, stop, blocks: laid });
    out.push(...laid);
  }
  return out;
};

export const foldedBlocks = (
  blocks: readonly LaidBlock[],
  stops: readonly StopReason[],
  cache?: FoldCache,
): LaidBlock[] => {
  const tag = cache !== undefined ? prefixTags.get(blocks) : undefined;
  if (cache === undefined || tag === undefined || tag.inEnd <= 0)
    return foldRange(blocks, 0, blocks.length, stops, cache);
  let inc = foldInc.get(cache);
  if (inc === undefined || inc.token !== tag.token || inc.stops !== stops) {
    inc = {
      token: tag.token,
      stops,
      prefixOut: foldRange(blocks, 0, tag.inEnd, stops, cache),
    };
    foldInc.set(cache, inc);
  }
  const suffix = foldRange(blocks, tag.inEnd, blocks.length, stops, cache);
  return inc.prefixOut.length === 0 ? suffix : [...inc.prefixOut, ...suffix];
};

export type Step =
  | { kind: "approval" }
  | { kind: "tool"; tool: ToolItem }
  | { kind: "thinking" }
  | { kind: "working" }
  | { kind: "review" }
  | { kind: "retrying"; attempt?: number; maxRetries?: number };

export const stepOf = (c: Conversation): Step | undefined => {
  if (c.status === "idle") return undefined;
  if (c.status === "requires_action") return { kind: "approval" };
  const last = c.items.at(-1);
  if (last === undefined || last.turn !== c.turns) return { kind: "working" };
  const busy = (): Step => (reviewing(c) ? { kind: "review" } : { kind: "working" });
  switch (last.kind) {
    case "tool":
      if (isPendingReview(last) || (isLive(last) && reviewOf(last) !== undefined)) return busy();
      return isLive(last) ? { kind: "tool", tool: last } : busy();
    case "thought":
      return { kind: "thinking" };
    case "agent":
      return undefined;
    case "notice":
      return last.retry !== undefined ? { kind: "retrying", ...last.retry } : busy();
    default:
      return busy();
  }
};

const reviewing = (c: Conversation): boolean => {
  for (let at = c.items.length - 1; at >= 0; at--) {
    const item = c.items[at];
    if (item === undefined || item.turn !== c.turns) return false;
    if (item.kind === "tool" && isRunningReview(item)) return true;
  }
  return false;
};
