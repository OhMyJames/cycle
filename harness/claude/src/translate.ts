import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { mcpToolTitle } from "@cycle/harness/adapter";
import {
  CODE_MODE_MAX_TEXT,
  clipContent,
  contentOf,
  MAX_PATCH,
  MAX_TOOL_TEXT,
  rawOutputOf,
  resultOf,
  TOOL_RESULT_META,
} from "./results.ts";

export type StopReason =
  | { stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" }
  | { stopReason: "error"; error: { code: number; message: string } };

export type ToolKind = "read" | "edit" | "search" | "execute" | "fetch" | "think" | "other";

export const toolKind = (name: string): ToolKind => {
  switch (name) {
    case "Read":
      return "read";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    case "Grep":
    case "Glob":
    case "WebSearch":
      return "search";
    case "Bash":
      return "execute";
    case "WebFetch":
      return "fetch";
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "ToolSearch":
      return "think";
    default:
      return "other";
  }
};

export const titleOf = (name: string, servers: readonly string[] = []): { title?: string } => {
  const title = mcpToolTitle(name, servers);
  return title !== undefined ? { title } : {};
};

type Block = { type?: string; [key: string]: unknown };

const asText = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
      .join("");
  }
  return content === undefined ? "" : JSON.stringify(content);
};

export const ADVISOR_TOOL = "advisor";

const isAdvisorCall = (block: Block): boolean =>
  block.type === "server_tool_use" && block.name === ADVISOR_TOOL;

const advisorStarted = (block: Block): SessionUpdate =>
  ({
    sessionUpdate: "tool_call_update",
    toolCallId: String(block.id),
    name: ADVISOR_TOOL,
    title: "Advisor",
    kind: "other",
    status: "in_progress",
    rawInput: {},
  }) as SessionUpdate;

const advisorEnded = (block: Block): SessionUpdate => {
  const content = (block.content ?? {}) as Block;
  const id = String(block.tool_use_id);
  if (content.type === "advisor_tool_result_error") {
    const code = typeof content.error_code === "string" ? content.error_code : "unavailable";
    return {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "failed",
      rawOutput: { type: content.type, error_code: code },
    } as SessionUpdate;
  }
  const text =
    content.type === "advisor_result" && typeof content.text === "string" ? content.text : "";
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: "completed",
    ...(text !== "" ? { content: [{ type: "content", content: { type: "text", text } }] } : {}),
    rawOutput: { type: typeof content.type === "string" ? content.type : "advisor_result" },
  } as SessionUpdate;
};

export class TurnTranslator {
  #messageId: string | undefined;
  #contextTokens: number | undefined;
  #model: string | undefined;
  readonly #streamed = new Set<string>();
  readonly #calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  readonly #names = new Map<string, string>();
  readonly #open = new Set<string>();
  readonly #virtual = new Set<string>();
  readonly #advised = new Set<string>();

  constructor(
    readonly plan: PlanState = new PlanState(),
    readonly servers: readonly string[] = [],
    readonly child: boolean = false,
  ) {}

  feed(message: SDKMessage): SessionUpdate[] {
    const fromChild = Boolean(
      (message as { parent_tool_use_id?: string | null }).parent_tool_use_id,
    );
    if (fromChild !== this.child) return [];
    const flags = message as { isVirtual?: unknown; is_virtual?: unknown };
    const virtualMessage = flags.isVirtual === true || flags.is_virtual === true;
    switch (message.type) {
      case "stream_event":
        if (this.child) return [];
        return this.#stream(message.event as unknown as { type: string; [key: string]: unknown });
      case "assistant":
        if (!this.child && !virtualMessage) this.#noteUsage(message);
        return this.#assistant(
          message.message as unknown as { id: string; content: Block[] },
          virtualMessage,
        );
      case "user":
        return this.#toolResults(
          message.message as unknown as { content: unknown },
          (message as { tool_use_result?: unknown }).tool_use_result,
          virtualMessage,
        );
      default:
        return [];
    }
  }

  #stream(event: { type: string; [key: string]: unknown }): SessionUpdate[] {
    if (event.type === "message_start") {
      const id = (event.message as { id?: string } | undefined)?.id;
      this.#messageId = id;
      if (id !== undefined) this.#streamed.add(id);
      return [];
    }
    if (event.type === "content_block_start") {
      const block = event.content_block as Block;
      if (isAdvisorCall(block) || block.type === "advisor_tool_result") return this.#advisor(block);
      if (block.type === "tool_use") {
        const id = String(block.id);
        const name = String(block.name);
        this.#open.add(id);
        this.#names.set(id, name);
        if (isCodeModeCallId(id)) this.#virtual.add(id);
        return [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            name,
            kind: toolKind(name),
            ...titleOf(name, this.servers),
            status: "pending",
          } as SessionUpdate,
        ];
      }
      return [];
    }
    if (event.type === "content_block_delta" && this.#messageId !== undefined) {
      const delta = event.delta as Block;
      if (delta.type === "text_delta") {
        return [chunk("agent_message_chunk", this.#messageId, String(delta.text))];
      }
      if (delta.type === "thinking_delta") {
        return [chunk("agent_thought_chunk", this.#messageId, String(delta.thinking))];
      }
    }
    return [];
  }

  #assistant(message: { id: string; content: Block[] }, virtualMessage = false): SessionUpdate[] {
    const updates: SessionUpdate[] = [];
    const streamed = this.#streamed.has(message.id);
    for (const block of message.content) {
      if (isAdvisorCall(block) || block.type === "advisor_tool_result") {
        updates.push(...this.#advisor(block));
      } else if (block.type === "tool_use") {
        const id = String(block.id);
        const name = String(block.name);
        this.#open.add(id);
        this.#names.set(id, name);
        if (virtualMessage || isCodeModeCallId(id)) this.#virtual.add(id);
        const input = (block.input ?? {}) as Record<string, unknown>;
        const where = locationOf(name, input);
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          name,
          kind: toolKind(name),
          ...titleOf(name, this.servers),
          status: "in_progress",
          rawInput: trimmedInput(name, block.input),
          ...(where !== undefined ? { locations: [where] } : {}),
        } as SessionUpdate);
        if (name === "TodoWrite" && Array.isArray(input.todos)) {
          this.plan.replace(input.todos as { content?: unknown; status?: unknown }[]);
          updates.push(this.plan.toUpdate());
        } else if (name === "TaskCreate" || name === "TaskUpdate") {
          this.#calls.set(id, { name, input });
        }
      } else if (this.child && block.type === "text") {
        updates.push(chunk("agent_message_chunk", message.id, String(block.text)));
      } else if (this.child && block.type === "thinking" && String(block.thinking ?? "") !== "") {
        updates.push(chunk("agent_thought_chunk", message.id, String(block.thinking)));
      } else if (!streamed && block.type === "text") {
        updates.push({
          sessionUpdate: "agent_message",
          messageId: message.id,
          content: [{ type: "text", text: String(block.text) }],
        } as SessionUpdate);
      } else if (!streamed && block.type === "thinking" && String(block.thinking ?? "") !== "") {
        updates.push({
          sessionUpdate: "agent_thought",
          messageId: message.id,
          content: [{ type: "text", text: String(block.thinking) }],
        } as SessionUpdate);
      }
    }
    return updates;
  }

  #planned(
    callId: string,
    failed: boolean,
    structured: unknown,
    text: string,
    sole: boolean,
  ): SessionUpdate | undefined {
    const call = this.#calls.get(callId);
    if (call === undefined) return undefined;
    this.#calls.delete(callId);
    if (failed) return undefined;
    const said = /#(\w+)/.exec(text)?.[1];
    const given = (structured ?? {}) as {
      task?: { id?: unknown; subject?: unknown };
      success?: boolean;
      taskId?: unknown;
    };
    const own =
      sole ||
      (call.name === "TaskCreate"
        ? given.task?.id !== undefined && String(given.task.id) === said
        : given.taskId !== undefined && String(given.taskId) === String(call.input.taskId));
    const result: typeof given = own ? given : {};
    if (call.name === "TaskCreate") {
      const id = result.task?.id !== undefined ? String(result.task.id) : said;
      if (id === undefined) return undefined;
      this.plan.create(id, String(result.task?.subject ?? call.input.subject ?? ""));
    } else {
      if (result.success === false || call.input.taskId === undefined) return undefined;
      this.plan.update(String(call.input.taskId), call.input);
    }
    return this.plan.toUpdate();
  }

  #noteUsage(message: SDKMessage): void {
    const said = (message as { message?: { usage?: Record<string, unknown>; model?: unknown } })
      .message;
    if (typeof said?.model === "string" && said.model !== "<synthetic>") this.#model = said.model;
    const usage = said?.usage;
    if (usage === undefined) return;
    const n = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
    this.#contextTokens =
      n("input_tokens") +
      n("cache_read_input_tokens") +
      n("cache_creation_input_tokens") +
      n("output_tokens");
  }

  compacted(tokens: number): void {
    this.#contextTokens = tokens;
  }

  usageOf(result: SDKMessage): SessionUpdate | undefined {
    if (result.type !== "result" || this.#contextTokens === undefined) return undefined;
    const byModel =
      (result as { modelUsage?: Record<string, { contextWindow?: number }> }).modelUsage ?? {};
    const model = this.#model;
    const key =
      model === undefined
        ? undefined
        : model in byModel
          ? model
          : Object.keys(byModel).find((k) => k.startsWith(model) || model.startsWith(k));
    const advisors = new Set(
      (
        (result as { usage?: { iterations?: { type?: string; model?: string }[] } }).usage
          ?.iterations ?? []
      ).flatMap((i) => (i.type === "advisor_message" && i.model !== undefined ? [i.model] : [])),
    );
    const size =
      (key !== undefined ? byModel[key]?.contextWindow : undefined) ??
      Math.max(
        0,
        ...Object.entries(byModel)
          .filter(([name]) => !advisors.has(name))
          .map(([, m]) => m.contextWindow ?? 0),
      );
    if (size === 0) return undefined;
    const cost = (result as { total_cost_usd?: number }).total_cost_usd;
    return {
      sessionUpdate: "usage_update",
      used: this.#contextTokens,
      size,
      ...(typeof cost === "number" ? { cost: { amount: cost, currency: "USD" } } : {}),
    } as SessionUpdate;
  }

  unfinished(): SessionUpdate[] {
    const updates = [...this.#open].map(
      (id) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: "cancelled",
        }) as SessionUpdate,
    );
    for (const id of this.#open) {
      this.#names.delete(id);
      this.#virtual.delete(id);
    }
    this.#open.clear();
    return updates;
  }

  #advisor(block: Block): SessionUpdate[] {
    if (isAdvisorCall(block)) {
      const id = String(block.id);
      if (this.#open.has(id) || this.#advised.has(id)) return [];
      this.#open.add(id);
      this.#names.set(id, ADVISOR_TOOL);
      return [advisorStarted(block)];
    }
    const id = String(block.tool_use_id);
    if (this.#advised.has(id)) return [];
    this.#advised.add(id);
    this.#open.delete(id);
    this.#names.delete(id);
    return [advisorEnded(block)];
  }

  #toolResults(
    message: { content: unknown },
    structured: unknown,
    virtualMessage = false,
  ): SessionUpdate[] {
    if (!Array.isArray(message.content)) return [];
    const blocks = (message.content as Block[]).filter((block) => block.type === "tool_result");
    const sole = blocks.length === 1;
    const updates: SessionUpdate[] = [];
    for (const block of blocks) {
      const id = String(block.tool_use_id);
      const failed = block.is_error === true;
      this.#open.delete(id);
      const name = this.#names.get(id);
      this.#names.delete(id);
      const virtual = this.#virtual.delete(id) || virtualMessage || isCodeModeCallId(id);
      const planned = this.#planned(id, failed, structured, asText(block.content), sole);
      if (planned !== undefined) updates.push(planned);
      const read =
        name !== undefined
          ? resultOf(name, sole ? structured : undefined, block.content, failed, { virtual })
          : undefined;
      const limit = virtual ? CODE_MODE_MAX_TEXT : MAX_TOOL_TEXT;
      const raw = rawOutputOf(block.content, limit);
      const content = clipContent(read?.content ?? contentOf(block.content), limit);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: failed ? "failed" : "completed",
        content,
        ...(raw !== undefined ? { rawOutput: raw } : {}),
        ...(read?.locations !== undefined ? { locations: read.locations } : {}),
        ...(read?.meta !== undefined ? { _meta: { [TOOL_RESULT_META]: read.meta } } : {}),
      } as SessionUpdate);
    }
    return updates;
  }
}

const isCodeModeCallId = (id: string): boolean => id.startsWith("toolu_cc_");

const LARGE_EDIT_INPUT_FIELDS = new Set(["content", "old_string", "new_string", "new_source"]);

const trimmedInput = (name: string, rawInput: unknown): unknown => {
  if (
    (name !== "Write" && name !== "Edit" && name !== "MultiEdit" && name !== "NotebookEdit") ||
    typeof rawInput !== "object" ||
    rawInput === null ||
    Array.isArray(rawInput)
  ) {
    return rawInput;
  }
  const input = rawInput as Record<string, unknown>;
  let changed = false;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (LARGE_EDIT_INPUT_FIELDS.has(key) && typeof value === "string" && value.length > MAX_PATCH) {
      changed = true;
      continue;
    }
    if (key === "edits" && Array.isArray(value) && JSON.stringify(value).length > MAX_PATCH) {
      changed = true;
      continue;
    }
    copy[key] = value;
  }
  return changed ? copy : rawInput;
};

const locationOf = (
  name: string,
  input: Record<string, unknown>,
): { path: string; line?: number } | undefined => {
  const path =
    name === "Read" || name === "Edit" || name === "MultiEdit" || name === "Write"
      ? input.file_path
      : name === "NotebookEdit"
        ? input.notebook_path
        : undefined;
  if (typeof path !== "string" || path === "") return undefined;
  const offset = input.offset;
  return name === "Read" && typeof offset === "number" && offset >= 1
    ? { path, line: Math.floor(offset) }
    : { path };
};

type TaskStatus = "pending" | "in_progress" | "completed";
const statusOf = (value: unknown): TaskStatus =>
  value === "in_progress" || value === "completed" ? value : "pending";

export class PlanState {
  readonly #tasks = new Map<string, { subject: string; status: TaskStatus }>();

  replace(todos: { content?: unknown; status?: unknown }[]): void {
    this.#tasks.clear();
    for (const [index, todo] of todos.entries()) {
      this.#tasks.set(String(index), {
        subject: String(todo.content ?? ""),
        status: statusOf(todo.status),
      });
    }
  }

  create(id: string, subject: string): void {
    this.#tasks.set(id, { subject, status: "pending" });
  }

  update(id: string, change: { subject?: unknown; status?: unknown }): void {
    if (change.status === "deleted") {
      this.#tasks.delete(id);
      return;
    }
    const task = this.#tasks.get(id) ?? { subject: `Task #${id}`, status: "pending" as TaskStatus };
    if (typeof change.subject === "string") task.subject = change.subject;
    if (change.status !== undefined) task.status = statusOf(change.status);
    this.#tasks.set(id, task);
  }

  toUpdate(): SessionUpdate {
    return {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "tasks",
        entries: [...this.#tasks.values()].map((task) => ({
          content: task.subject,
          priority: "medium",
          status: task.status,
        })),
      },
    } as SessionUpdate;
  }
}

const chunk = (
  kind: "agent_message_chunk" | "agent_thought_chunk",
  messageId: string,
  text: string,
): SessionUpdate =>
  ({ sessionUpdate: kind, messageId, content: { type: "text", text } }) as SessionUpdate;

export const stopReasonOf = (result: SDKMessage): StopReason => {
  if (result.type !== "result") {
    return {
      stopReason: "error",
      error: { code: -32603, message: "The turn ended without a result" },
    };
  }
  if (result.subtype === "success") {
    const failed = result as {
      is_error?: boolean;
      result?: string;
      api_error_status?: number | null;
    };
    if (failed.is_error === true) {
      const text = typeof failed.result === "string" ? failed.result.trim() : "";
      const status =
        typeof failed.api_error_status === "number" ? failed.api_error_status : undefined;
      const line = [...(text.split("\n")[0] ?? "")];
      const message =
        status !== undefined
          ? `API error ${status}`
          : line.length > 0
            ? line.length > 300
              ? `${line.slice(0, 300).join("")}…`
              : line.join("")
            : "The model request failed";
      return { stopReason: "error", error: { code: -32603, message } };
    }
    const reason = (result as { stop_reason?: string | null }).stop_reason;
    if (reason === "max_tokens") return { stopReason: "max_tokens" };
    if (reason === "refusal") return { stopReason: "refusal" };
    return { stopReason: "end_turn" };
  }
  if (result.subtype === "error_max_turns") return { stopReason: "max_turn_requests" };
  return {
    stopReason: "error",
    error: { code: -32603, message: `The turn failed: ${result.subtype}` },
  };
};
