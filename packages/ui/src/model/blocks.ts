// How a conversation is laid out: its items, cut into turns, as a column of blocks.
//
// A pure function of the conversation, so every rule here is tested without a page. The rules are taken from the earlier
// Cycle (old-cycle's `acp/blocks.ts`), minus what it needed because that daemon kept no log: here the log keeps how each
// turn ended, so a turn is read from the data (see `InTurn` in conversation.ts) and not guessed from the text.
//
// - What the user and the agent say, a plan and a notice are blocks of their own. They cut a turn into stretches.
// - The tool calls of one stretch share one block (the view draws a card for two or more, a bare row for one).
// - A call that starts a sub-agent is a block of its own, like a message: it cuts the stretch. So is a code review the
//   agent reported (CYCL-138).
// - In a turn that did not end normally, the failures of its last stretch are pulled out under it, because they may
//   be why it stopped (closed like any row: the turn says how it ended, the row says it failed). Elsewhere the agent dealt
//   with them, and they stay in the card.
// - A thought is a block of its own, where its stretch's card is: it never cuts a stretch. Shown only in detailed mode
//   (`shownBlocks`).
// - A turn that did not end normally says how, last.
// - A turn begins a new group: the view puts more space before it than between blocks.
// - A turn that ended normally is read by its answer: the work before its last reply folds into one block
//   (`foldedBlocks`), opened on request. A turn that ended any other way stays open: how it got there is what to read.
import { type CommandLabel, commandLabel } from "./command-label.ts";
import type {
  AgentItem,
  Block,
  CompactionItem,
  Conversation,
  Item,
  NoticeItem,
  PlanItem,
  StopReason,
  ThoughtItem,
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
  // Claude's advisor (the API's server tool), as its adapter names the call.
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

/** What a tool call does, by its name (Claude's own) and else by the kind ACP gives it. */
const kindOf = (tool: ToolItem): Activity =>
  BY_NAME[tool.name ?? ""] ?? BY_KIND[tool.toolKind ?? ""] ?? "other";

/** The command a call ran, from its structured input or (for older logs / title-only ACP calls) its title. */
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

/**
 * What a command call plainly does, from its command (`rg` searches, `cat` reads, `ls` lists), when it can be told.
 * Only for a call that runs a command (another tool's `command` field may be anything), and one the agent gave no
 * description of.
 */
export const commandLabelOf = (tool: ToolItem): CommandLabel | undefined => {
  if (kindOf(tool) !== "run") return undefined;
  // The agent said what it is for: the row says that, and the call stays a command, in its count and its mark too.
  const description = (tool.rawInput as Record<string, unknown> | undefined)?.description;
  if (typeof description === "string" && description.trim() !== "") return undefined;
  const command = commandOf(tool);
  return command === undefined ? undefined : commandLabel(command);
};

/**
 * What a call did; a command that only searches, reads or lists is counted as that, so a stretch of them says
 * "searched" or "read", not "ran".
 */
export const activityOf = (tool: ToolItem): Activity => commandLabelOf(tool)?.kind ?? kindOf(tool);

/** How much of each activity (calls, or a command's files or searches), in the order each first appeared. For a card's summary. */
export const activityCounts = (
  tools: readonly ToolItem[],
): { activity: Activity; count: number }[] => {
  const counts = new Map<Activity, number>();
  for (const tool of tools) {
    // A command that read three files read three, as three reads would have.
    const label = commandLabelOf(tool);
    const activity = label?.kind ?? kindOf(tool);
    const count = label?.count ?? 1;
    counts.set(activity, (counts.get(activity) ?? 0) + count);
  }
  return [...counts].map(([activity, count]) => ({ activity, count }));
};

/** Claude's tools that start a sub-agent: "Agent", and "Task" as it was called before. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** A call that started a sub-agent: its name says so from its start, or the sub-agent's own updates did. */
export const isSubagentCall = (tool: ToolItem): boolean =>
  tool.subagent !== undefined || SUBAGENT_TOOLS.has(tool.name ?? "");

const FINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** A tool call that has not ended. */
export const isLive = (tool: ToolItem): boolean => !FINAL.has(tool.status ?? "pending");

export type LaidBlock = { key: string; turn: number; startsTurn: boolean } & (
  | { kind: "user"; item: UserItem }
  | { kind: "agent"; item: AgentItem }
  | { kind: "thought"; item: ThoughtItem }
  | { kind: "plan"; item: PlanItem }
  | { kind: "notice"; item: NoticeItem }
  | { kind: "compaction"; item: CompactionItem }
  | { kind: "work"; tools: readonly ToolItem[] }
  /** A call that started a sub-agent (Claude's Agent tool): its own card. */
  | { kind: "subagent"; tool: ToolItem }
  /** A code review the agent reported (ReportFindings, or the code-review skill): its findings, on a card of their own. */
  | { kind: "review"; tool: ToolItem; review: Review }
  /** A failure pulled out from under the card of a turn that stopped. */
  | { kind: "failed"; tool: ToolItem }
  /** How a turn that did not end normally ended. */
  | { kind: "end"; stop: StopReason }
  /**
   * The work of a turn that ended normally, before its last reply: one line, opened on request. `ms` is how long it
   * worked before it answered, when both ends are known.
   */
  | { kind: "fold"; blocks: readonly LaidBlock[]; ms?: number }
);

/** What a block's kind is, apart from the fields every block has. */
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
        // The agent changing its plan (ACP's `think`: TodoWrite, TaskCreate, TaskUpdate, agy's update_steps): the plan
        // says it, not a row per call, from its start (so nothing shows and then goes). One that failed is shown; none
        // cuts a stretch.
        // A sub-agent is work of its own, with its own answer: a card of its own, which cuts the stretch. Before the plan's
        // calls, so one an agent marks `think` is not left out with them.
        // A code review is what the agent found, not a step of its work: a card of its own, like what it says.
        const review = reviewOf(item);
        // One on its way whose input is not yet a review shows nothing, rather than a row that then turns into the card.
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
        // Never cuts a stretch: a thought between two tool calls leaves them in one card.
        add(`thought:${item.id}`, { kind: "thought", item });
        break;
      case "notice":
        // The agent trying its request again is a state of the step line while it lasts, not a row; nor does it cut a stretch.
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
    // The last stretch, if nothing was said after it: what failed in it may be why the turn stopped.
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

/** What laying out a turn depended on: if all of it is the same, so is the result, object for object. */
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

/**
 * The blocks of a conversation, in order. With a `cache`, a turn that has not changed gives back the very blocks it gave
 * before, so a view that remembers its blocks by identity redraws only the turn that is going.
 */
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
  // Up to the turn that is going (its number is how many have ended). A turn that ended with nothing in it still says how.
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

/**
 * The blocks a session shows in its display mode: normal leaves the agent's thoughts out, detailed keeps those that have
 * words (one with none, not yet or not at all, has nothing to show). A turn that began with a thought left out begins at
 * its next block, so the space between turns stays. Blocks that are kept are the same objects, except one that now begins
 * its turn.
 */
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

/** When a block began, when its item says: a stretch of work by its first call. */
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
    // Under a second says nothing ("0 sec"): the line then says only that it worked.
    const ms =
      began !== undefined && answered !== undefined && answered - began >= 1000
        ? answered - began
        : undefined;
    out.push({
      // By its turn and place in it, not by its first block: that is a thought in detailed mode and not in normal, and a
      // fold must stay the same block (open, and the anchor of the reader's place) when the mode changes.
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
    // What the person said stays, a message put into the turn while it went included; and so does all after the reply.
    // So does a sub-agent still at work (sent to the background): its card is the one sign that something still runs.
    const running = block.kind === "subagent" && block.tool.subagent?.state === "running";
    if (at >= reply || block.kind === "user" || running) {
      close(block);
      out.push(block);
    } else run.push(block);
  });
  return out;
};

/** What folding a turn depended on: the same shown blocks and the same end give back the same blocks. */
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

/**
 * The shown blocks with each turn that ended normally (`end_turn`) read by its answer: the runs of blocks before its last
 * reply that has words become one `fold` block each (what the person said is never folded, so a message put into the
 * turn while it went splits the work in two). A turn still going, one that ended any other way, and one with no reply
 * are left as they are. With a `cache`, a turn that has not changed gives back the very blocks it gave before.
 */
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

/** What the agent is doing now, for the line at the end of a turn that is going. */
export type Step =
  | { kind: "approval" }
  | { kind: "tool"; tool: ToolItem }
  | { kind: "thinking" }
  | { kind: "working" }
  /**
   * A code review on its way. Its call shows nothing until its findings come (`isPendingReview`), and a review runs for
   * minutes: the line says it, so the turn does not look stuck.
   */
  | { kind: "review" }
  /** The agent's model request failed and it is trying again by itself: nothing for the person to do. */
  | { kind: "retrying"; attempt?: number; maxRetries?: number };

/**
 * Nothing when the turn is over, or when the agent's own text is on its way: it is its own feedback. A thought on its way
 * says "Thinking…" here, whether its words are shown (detailed mode) or not: they are an aside, not a sign of life, and a
 * thought that has stopped arriving is still the agent at work until what comes next.
 */
export const stepOf = (c: Conversation): Step | undefined => {
  if (c.status === "idle") return undefined;
  if (c.status === "requires_action") return { kind: "approval" };
  const last = c.items.at(-1);
  if (last === undefined || last.turn !== c.turns) return { kind: "working" };
  // What is said when nothing more particular is going: a review still at work, if one is, since nothing else says it.
  const busy = (): Step => (reviewing(c) ? { kind: "review" } : { kind: "working" });
  switch (last.kind) {
    case "tool":
      // A call that shows no row (a review on its way, or a review card) has no row to say it is at work: the line does.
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

/** Whether the turn that is going has the code-review skill at work: from its end, back to the turn's first item. */
const reviewing = (c: Conversation): boolean => {
  for (let at = c.items.length - 1; at >= 0; at--) {
    const item = c.items[at];
    if (item === undefined || item.turn !== c.turns) return false;
    if (item.kind === "tool" && isRunningReview(item)) return true;
  }
  return false;
};
