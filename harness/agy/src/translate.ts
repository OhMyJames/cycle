import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { isJsonObject } from "@cycle/harness";
import { gitPatchFromTexts } from "@cycle/harness/adapter";
import { describePromptProblem, META, normalizePrompt } from "@cycle/protocol";
import * as V1 from "./v1.ts";

const VALID_KINDS = new Set(
  "read edit delete move search execute think fetch switch_mode other".split(" "),
);
const VALID_STATUSES = new Set<acp.ToolCallStatus>([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);
export const AGY_PLAN_TOOL = "update_steps";

const stepStatus = (s: unknown): "pending" | "in_progress" | "completed" =>
  s === "in_progress"
    ? "in_progress"
    : s === "done" || s === "completed" || s === "failed"
      ? "completed"
      : "pending";

export class StepsPlans {
  readonly #steps = new Map<string, unknown>();
  readonly #sent = new Map<string, string>();

  see(
    payload: V1.V1ToolCallPayload,
    planId: string,
  ): { plan: boolean; update?: acp.SessionUpdate } {
    const id = payload.toolCallId;
    if (payload.name === AGY_PLAN_TOOL && !this.#steps.has(id)) this.#steps.set(id, undefined);
    if (!this.#steps.has(id)) return { plan: false };
    const given = (payload.rawInput as { steps?: unknown } | undefined)?.steps;
    if (given !== undefined) this.#steps.set(id, given);
    const ended = payload.status === "completed" || payload.status === "failed";
    const [steps, sent] = [this.#steps.get(id), this.#sent.get(id)];
    if (ended) {
      this.#steps.delete(id);
      this.#sent.delete(id);
    }
    if (payload.status === "failed" || !Array.isArray(steps)) return { plan: true };
    const entries = steps.flatMap((s: { title?: unknown; status?: unknown } | null) =>
      typeof s?.title === "string" && s.title.trim()
        ? [{ content: s.title, priority: "medium", status: stepStatus(s.status) }]
        : [],
    );
    const key = JSON.stringify(entries);
    if (key === sent || (!entries.length && !ended)) return { plan: true };
    if (!ended) this.#sent.set(id, key);
    const update = {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId, entries },
    } as acp.SessionUpdate;
    return { plan: true, update };
  }
}

export const validatePromptBlocks = (blocks: readonly unknown[]): void => {
  const n = normalizePrompt(blocks, V1.AGY_PROMPT_CAPABILITIES, { limits: false, pdf: false });
  if (!n.ok) throw new acp.RequestError(-32602, describePromptProblem(n.problem), n.problem);
};

const translateToolContent = (
  content: readonly V1.V1ToolCallContent[] | undefined,
): {
  content?: unknown[] | undefined;
  editStats?: { additions: number; deletions: number; created: boolean } | undefined;
} => {
  if (!content) return {};
  const out: unknown[] = [];
  let [additions, deletions, created, hasDiff] = [0, 0, false, false];
  for (const item of content) {
    if (item.type === "diff") {
      const t = gitPatchFromTexts(item.path, item.oldText, item.newText);
      out.push(t.block);
      [hasDiff, additions, deletions, created] = [
        true,
        additions + t.additions,
        deletions + t.deletions,
        created || t.created,
      ];
    } else out.push(item);
  }
  return { content: out, ...(hasDiff ? { editStats: { additions, deletions, created } } : {}) };
};

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const trMeta = (v: Record<string, unknown>) => ({ [META.toolResult]: v });

const toolResultMeta = (
  p: V1.V1ToolCallPayload,
  editStats?: { additions: number; deletions: number; created: boolean },
): Record<string, unknown> | undefined => {
  if (p.status !== "completed" && p.status !== "failed") return undefined;
  const raw = p.rawOutput as Record<string, unknown> | undefined;
  if (p.kind === "execute" && raw && isCount(raw.exit_code))
    return trMeta({ run: { exitCode: raw.exit_code } });
  if (
    p.kind === "read" &&
    p.status === "completed" &&
    raw &&
    isCount(raw.start_line) &&
    isCount(raw.num_lines)
  ) {
    const total = isCount(raw.total_lines) ? { totalLines: raw.total_lines } : {};
    return trMeta({ read: { startLine: raw.start_line, numLines: raw.num_lines, ...total } });
  }
  if (p.kind === "search" && p.status === "completed" && raw && isCount(raw.num_files)) {
    return trMeta({
      search: {
        files: raw.num_files,
        ...(isCount(raw.num_matches) ? { matches: raw.num_matches } : {}),
        ...(isCount(raw.num_lines) ? { lines: raw.num_lines } : {}),
        ...(raw.truncated === true ? { more: true } : {}),
      },
    });
  }
  return editStats
    ? trMeta({
        edit: {
          additions: editStats.additions,
          deletions: editStats.deletions,
          ...(editStats.created ? { created: true } : {}),
        },
      })
    : undefined;
};

const INPUT_RENAMES: ReadonlyArray<[string, string, readonly string[]]> = [
  ["CommandLine", "command", ["command"]],
  ["Cwd", "cwd", ["cwd"]],
  ["Path", "file_path", ["file_path", "path"]],
  ["Query", "query", ["query"]],
  ["Url", "url", ["url"]],
  ["Pattern", "pattern", ["pattern"]],
];

const normalizeRawInput = (rawInput: unknown): unknown => {
  if (!isJsonObject(rawInput)) return rawInput;
  let out: Record<string, unknown> | undefined;
  for (const [from, to, keepIf] of INPUT_RENAMES) {
    if (typeof rawInput[from] === "string" && !keepIf.some((k) => rawInput[k] !== undefined)) {
      out ??= { ...rawInput };
      out[to] = rawInput[from];
      delete out[from];
    }
  }
  return out ?? rawInput;
};

export const toV2ToolCallUpdate = (p: V1.V1ToolCallPayload, start = true): acp.SessionUpdate => {
  const { content, editStats } = translateToolContent(p.content);
  const meta = toolResultMeta(p, editStats);
  let title = p.title ?? (start ? p.name : undefined);
  if (p.name === "invoke_subagent" && (!p.title || p.title === "invoke_subagent")) {
    const role = (p.rawInput as { Role?: unknown } | undefined)?.Role;
    title =
      typeof role === "string" && role.trim()
        ? `Sub-agent: ${role.trim()}`
        : start
          ? title
          : undefined;
  }
  const status =
    p.status === undefined
      ? "pending"
      : VALID_STATUSES.has(p.status as acp.ToolCallStatus)
        ? (p.status as acp.ToolCallStatus)
        : "in_progress";
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: p.toolCallId,
    ...(p.name !== undefined ? { name: p.name } : {}),
    ...(title !== undefined ? { title } : start ? { title: "Tool" } : {}),
    ...(p.kind !== undefined || start
      ? { kind: p.kind && VALID_KINDS.has(p.kind) ? p.kind : "other" }
      : {}),
    ...(p.status !== undefined || start ? { status } : {}),
    ...(p.locations !== undefined ? { locations: p.locations } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(p.rawInput !== undefined ? { rawInput: normalizeRawInput(p.rawInput) } : {}),
    ...(p.rawOutput !== undefined ? { rawOutput: p.rawOutput } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  } as acp.SessionUpdate;
};

export const translateSimpleUpdate = (
  update: V1.V1SessionUpdate,
  messageId: string,
  planId: string,
  logUnknown: (kind: string) => void,
): acp.SessionUpdate | undefined => {
  const kind = update.sessionUpdate;
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk")
    return { sessionUpdate: kind, messageId, content: update.content } as acp.SessionUpdate;
  if (kind === "tool_call" || kind === "tool_call_update")
    return toV2ToolCallUpdate(update as V1.V1ToolCallPayload, kind === "tool_call");
  if (kind === "plan") {
    const entries = (update as { entries: unknown[] }).entries;
    return {
      sessionUpdate: "plan_update",
      plan: { type: "items", planId, entries },
    } as acp.SessionUpdate;
  }
  if (kind === "session_info_update") {
    const u = update as { title?: string | null; updatedAt?: string | null };
    return {
      sessionUpdate: "session_info_update",
      ...(u.title !== undefined ? { title: u.title } : {}),
      ...(u.updatedAt !== undefined ? { updatedAt: u.updatedAt } : {}),
    } as acp.SessionUpdate;
  }
  if (kind === "usage_update") {
    const u = update as {
      used: number;
      size: number;
      cost?: { amount: number; currency: string } | null;
    };
    return {
      sessionUpdate: "usage_update",
      used: u.used,
      size: u.size,
      ...(u.cost != null ? { cost: u.cost } : {}),
    } as acp.SessionUpdate;
  }
  if (kind === "available_commands_update") {
    const raw = (update as { availableCommands?: V1.V1Command[] }).availableCommands ?? [];
    const availableCommands = raw.flatMap((c) =>
      typeof c?.name === "string" && c.name
        ? [
            {
              type: "command" as const,
              name: c.name,
              description: c.description ?? "",
              ...(typeof c.input?.hint === "string" && c.input.hint
                ? { input: { type: "text" as const, hint: c.input.hint } }
                : {}),
            },
          ]
        : [],
    );
    return { sessionUpdate: "available_commands_update", availableCommands } as acp.SessionUpdate;
  }
  if (kind !== "user_message_chunk") logUnknown(String(kind));
  return undefined;
};
