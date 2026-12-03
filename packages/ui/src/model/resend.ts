import type { Block, Conversation, ToolItem } from "./conversation.ts";

const CHANGES = new Set(["execute", "edit", "delete", "move"]);
const FAILURES: Record<number, Failure> = {
  [-32012]: "agent_exited",
  [-32018]: "daemon_stopped",
  [-32015]: "history",
  [-32013]: "resume",
};

export type Failure = "agent_exited" | "daemon_stopped" | "history" | "resume" | "agent_error";
export const failureOf = (code: number | undefined): Failure =>
  (code !== undefined ? FAILURES[code] : undefined) ?? "agent_error";

export type Resend = {
  turn: number;
  prompts: Block[][];
  changed: ToolItem[];
  failure: Failure;
  busy: boolean;
};

export const resendOf = (c: Conversation): Resend | undefined => {
  const turn = c.turns - 1;
  const stop = c.stops[turn];
  if (c.turns === 0 || c.replaying || stop?.stopReason !== "error") return undefined;
  for (let i = c.items.length - 1; i >= 0; i--) {
    const t = c.items[i]?.turn ?? 0;
    if (t > turn) return undefined;
    if (t < turn) break;
  }
  const prompts: Block[][] = [];
  const changed: ToolItem[] = [];
  for (const item of c.items) {
    if (item.turn !== turn) continue;
    if (item.kind === "user" && item.blocks.length > 0) prompts.push(item.blocks);
    if (item.kind === "tool" && CHANGES.has(item.toolKind ?? "") && item.started === true)
      changed.push(item);
  }
  return prompts.length === 0
    ? undefined
    : {
        turn,
        prompts,
        changed,
        failure: failureOf(stop.error?.code ?? undefined),
        busy: c.status !== "idle",
      };
};
