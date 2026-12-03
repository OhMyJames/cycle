import { type Conversation, type Item, type ToolItem, textOf } from "./conversation.ts";
import { type DiffLine, type ToolFacts, toolFacts } from "./facts.ts";

export type SessionEdit = {
  toolId: string;
  path: string | undefined;
  created: boolean;
  additions: number;
  deletions: number;
  lines?: DiffLine[];
  staged: boolean;
};

export type TurnEdits = {
  turn: number;
  prompt: string | undefined;
  edits: SessionEdit[];
  additions: number;
  deletions: number;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const editPathOf = (tool: ToolItem): string | undefined => {
  const diff = tool.content.find((b) => b.type === "diff");
  for (const c of Array.isArray(diff?.changes) ? diff.changes : [])
    if (isObj(c) && typeof c.path === "string" && c.path !== "") return c.path;
  const where = tool.locations?.[0]?.path;
  return typeof where === "string" && where !== "" ? where : undefined;
};

const factsCache = new WeakMap<ToolItem, ToolFacts>();
const factsFor = (tool: ToolItem): ToolFacts => {
  let f = factsCache.get(tool);
  if (!f) {
    f = toolFacts(tool);
    factsCache.set(tool, f);
  }
  return f;
};

const isRelevant = (i: Item): boolean =>
  i.kind === "user" || (i.kind === "tool" && i.status === "completed");

const editsByFirst = new WeakMap<Item, { items: readonly Item[]; result: TurnEdits[] }>();
const EMPTY: TurnEdits[] = [];

const sameRelevant = (a: readonly Item[], b: readonly Item[]): boolean => {
  if (b.length < a.length) return false;
  for (let i = 0; i < a.length; i++) {
    const [ai, bi] = [a[i] as Item, b[i] as Item];
    if (ai !== bi && (isRelevant(ai) || isRelevant(bi))) return false;
  }
  for (let i = a.length; i < b.length; i++) if (isRelevant(b[i] as Item)) return false;
  return true;
};

export const sessionEdits = (c: Conversation): TurnEdits[] => {
  const first = c.items[0];
  if (!first) return EMPTY;
  const cached = editsByFirst.get(first);
  if (cached) {
    if (cached.items === c.items) return cached.result;
    if (sameRelevant(cached.items, c.items)) {
      cached.items = c.items;
      return cached.result;
    }
  }
  const turns = new Map<number, TurnEdits>();
  const prompts = new Map<number, string>();
  for (const item of c.items) {
    if (item.kind === "user" && !prompts.has(item.turn)) {
      const words = textOf(item.blocks).trim();
      if (words !== "") prompts.set(item.turn, words);
    }
    if (item.kind !== "tool" || item.status !== "completed") continue;
    const edit = factsFor(item).edit;
    if (!edit) continue;
    const turn = turns.get(item.turn) ?? {
      turn: item.turn,
      prompt: undefined,
      edits: [],
      additions: 0,
      deletions: 0,
    };
    turn.edits.push({
      toolId: item.id,
      path: editPathOf(item),
      created: edit.created,
      additions: edit.additions,
      deletions: edit.deletions,
      ...(edit.lines !== undefined ? { lines: edit.lines } : {}),
      staged: edit.staged,
    });
    turn.additions += edit.additions;
    turn.deletions += edit.deletions;
    turns.set(item.turn, turn);
  }
  const result = [...turns.values()]
    .map((t) => ({ ...t, prompt: prompts.get(t.turn) }))
    .sort((a, b) => b.turn - a.turn);
  editsByFirst.set(first, { items: c.items, result });
  return result;
};
