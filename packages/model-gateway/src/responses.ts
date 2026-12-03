import * as pi from "@earendil-works/pi-ai";

export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const isEffort = (v: unknown): v is Effort => EFFORTS.includes(v as Effort);

type Json = Record<string, unknown>;
export interface ResponsesRequest {
  model: string;
  instructions?: string;
  input: Json[];
  tools?: Json[];
  reasoning?: { effort?: string | null } | null;
  prompt_cache_key?: string;
}
type ToolNames = {
  namespaced: Map<string, { namespace: string; name: string }>;
  freeform: Set<string>;
  search: string | null;
};
export type Origin = { api: string; provider: string; model: string };
export type CallSignatures = Map<string, { signature: string; origin: Origin }>;
export type Translated = {
  context: pi.Context;
  effort: Effort | null;
  sessionId: string | null;
  names: ToolNames;
};
export type ResponseEvent = Json & { type: string };

const [MAX_SIGNATURES, REASONING_MARK, TOOL_SEARCH] = [4000, "cycle:", "tool_search"];
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const NO_USAGE: pi.Usage = { ...ZERO, totalTokens: 0, cost: { ...ZERO, total: 0 } };
const INPUT_PROP = { input: { type: "string", description: "The tool's input, as text." } };
const FREEFORM_SCHEMA = {
  type: "object",
  properties: INPUT_PROP,
  required: ["input"],
  additionalProperties: false,
};

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const flatName = (ns: string, name: string): string => `${ns}__${name}`;
const sameOrigin = (a: Origin, b: Origin): boolean =>
  a.api === b.api && a.provider === b.provider && a.model === b.model;

function parseArgs(raw: unknown): pi.JsonObject {
  try {
    const p: unknown = JSON.parse(text(raw) || "{}");
    return isJson(p) ? (p as pi.JsonObject) : {};
  } catch {
    return {};
  }
}

function toParts(content: unknown): (pi.TextContent | pi.ImageContent)[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part): (pi.TextContent | pi.ImageContent)[] => {
    if (!isJson(part)) return [];
    if (part.type === "input_image") {
      const m = /^data:([^;,]+);base64,(.+)$/s.exec(text(part.image_url));
      return [
        m?.[1] && m[2]
          ? { type: "image", mimeType: m[1], data: m[2] }
          : { type: "text", text: "[an image that could not be attached]" },
      ];
    }
    return typeof part.text === "string" && part.text ? [{ type: "text", text: part.text }] : [];
  });
}

const partsText = (c: unknown): string =>
  toParts(c)
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("");

function collectTools(
  raw: unknown,
  names: ToolNames,
  tools: pi.Tool[],
  seen: Set<string>,
  skipDeferred = false,
): void {
  if (!Array.isArray(raw)) return;
  const push = (name: string, description: string, parameters: Json) => {
    if (seen.has(name)) return;
    seen.add(name);
    tools.push({ name, description, parameters });
  };
  const add = (t: Json, ns: string | null) => {
    const params = isJson(t.parameters) ? t.parameters : { type: "object", properties: {} };
    const desc = text(t.description);
    if (t.type === "tool_search") {
      names.search = TOOL_SEARCH;
      return push(TOOL_SEARCH, desc, params);
    }
    const name = text(t.name);
    if (!name) return;
    if (t.type === "function") {
      const exposed = ns ? flatName(ns, name) : name;
      if (ns) names.namespaced.set(exposed, { namespace: ns, name });
      push(exposed, desc, params);
    } else if (t.type === "custom") {
      names.freeform.add(name);
      push(name, desc, FREEFORM_SCHEMA);
    }
  };
  const keep = (t: unknown): t is Json => isJson(t) && !(skipDeferred && t.defer_loading === true);
  for (const t of raw) {
    if (!keep(t)) continue;
    if (t.type === "namespace" && Array.isArray(t.tools)) {
      for (const inner of t.tools) if (keep(inner)) add(inner, text(t.name));
    } else add(t, null);
  }
}

function foundText(raw: unknown): string {
  const tools: pi.Tool[] = [];
  collectTools(raw, { namespaced: new Map(), freeform: new Set(), search: null }, tools, new Set());
  return tools.length
    ? `Found these tools, which can be called now: ${tools.map((t) => t.name).join(", ")}.`
    : "No tools matched. Try other words.";
}

function toThinking(item: Json): { block: pi.ThinkingContent; origin: Origin } | null {
  const sealed = text(item.encrypted_content);
  if (!sealed.startsWith(REASONING_MARK)) return null;
  try {
    const raw = Buffer.from(sealed.slice(REASONING_MARK.length), "base64").toString("utf8");
    const o: unknown = JSON.parse(raw);
    return isJson(o) && isJson(o.block) && isJson(o.origin) && o.block.type === "thinking"
      ? { block: o.block as unknown as pi.ThinkingContent, origin: o.origin as unknown as Origin }
      : null;
  } catch {
    return null;
  }
}

export function toContext(
  req: ResponsesRequest,
  now: number,
  target: Origin,
  signatures: CallSignatures = new Map(),
): Translated {
  const names: ToolNames = { namespaced: new Map(), freeform: new Set(), search: null };
  const tools: pi.Tool[] = [];
  const seen = new Set<string>();
  collectTools(req.tools, names, tools, seen, true);
  const system: string[] = req.instructions ? [req.instructions] : [];
  const messages: pi.Message[] = [];
  let assistant: pi.AssistantMessage | null = null;
  const toolNames = new Map<string, string>();

  const say = (block: pi.AssistantMessage["content"][number]) => {
    if (!assistant) {
      assistant = {
        role: "assistant",
        content: [],
        api: "openai-responses",
        provider: "cycle",
        model: req.model,
        usage: NO_USAGE,
        stopReason: "stop",
        timestamp: now,
      };
      messages.push(assistant);
    }
    assistant.content.push(block);
    if (block.type === "toolCall") assistant.stopReason = "toolUse";
  };
  const call = (id: string, name: string, args: pi.JsonObject) => {
    toolNames.set(id, name);
    const signed = signatures.get(id);
    const own = signed && sameOrigin(signed.origin, target);
    say({
      type: "toolCall",
      id,
      name,
      arguments: args,
      ...(own ? { thoughtSignature: signed.signature } : {}),
    });
    if (own) Object.assign(assistant ?? {}, target);
  };
  const result = (toolCallId: string, output: unknown) => {
    assistant = null;
    const c = toParts(output);
    const content = c.length ? c : [{ type: "text" as const, text: "" }];
    messages.push({
      role: "toolResult",
      toolCallId,
      toolName: toolNames.get(toolCallId) ?? "",
      content,
      isError: false,
      timestamp: now,
    });
  };

  for (const item of req.input) {
    const cid = text(item.call_id);
    switch (item.type) {
      case "message": {
        if (item.role === "assistant") {
          const said = partsText(item.content);
          if (said) say({ type: "text", text: said });
        } else if (item.role === "user") {
          assistant = null;
          const content = toParts(item.content);
          if (content.length) messages.push({ role: "user", content, timestamp: now });
        } else {
          const said = partsText(item.content);
          if (!said) break;
          if (!messages.length) system.push(said);
          else {
            assistant = null;
            messages.push({ role: "system", content: said, timestamp: now });
          }
        }
        break;
      }
      case "reasoning": {
        const t = toThinking(item);
        if (t && sameOrigin(t.origin, target)) {
          say(t.block);
          Object.assign(assistant ?? {}, target);
        }
        break;
      }
      case "function_call":
        call(
          cid,
          item.namespace ? flatName(text(item.namespace), text(item.name)) : text(item.name),
          parseArgs(item.arguments),
        );
        break;
      case "custom_tool_call":
        call(cid, text(item.name), { input: text(item.input) });
        break;
      case "function_call_output":
      case "custom_tool_call_output":
        result(cid, item.output);
        break;
      case "tool_search_call":
        call(
          cid,
          TOOL_SEARCH,
          isJson(item.arguments) ? (item.arguments as pi.JsonObject) : parseArgs(item.arguments),
        );
        break;
      case "tool_search_output":
        collectTools(item.tools, names, tools, seen);
        result(cid, foundText(item.tools));
        break;
    }
  }

  const eff = req.reasoning?.effort;
  const sys = system.length ? { systemPrompt: system.join("\n\n") } : {};
  return {
    context: { ...sys, messages, ...(tools.length ? { tools } : {}) },
    effort: isEffort(eff) ? eff : null,
    sessionId: req.prompt_cache_key ?? null,
    names,
  };
}

function callItem(id: string, c: pi.ToolCall, names: ToolNames): Json {
  const base = { id, call_id: c.id };
  if (names.search && c.name === names.search)
    return {
      ...base,
      type: "tool_search_call",
      status: "completed",
      execution: "client",
      arguments: c.arguments,
    };
  if (names.freeform.has(c.name)) {
    const raw = c.arguments.input;
    const input = typeof raw === "string" ? raw : JSON.stringify(c.arguments);
    return { ...base, type: "custom_tool_call", name: c.name, input };
  }
  const ns = names.namespaced.get(c.name);
  const args = JSON.stringify(c.arguments);
  return {
    ...base,
    type: "function_call",
    name: ns?.name ?? c.name,
    ...(ns ? { namespace: ns.namespace } : {}),
    arguments: args,
  };
}

export const failure = (id: string, message: string, overflow = false): ResponseEvent => {
  const code = overflow ? "context_length_exceeded" : "server_error";
  return { type: "response.failed", response: { id, status: "failed", error: { code, message } } };
};

const itemEv = (done: boolean, output_index: number, item: Json): ResponseEvent => ({
  type: `response.output_item.${done ? "done" : "added"}`,
  output_index,
  item,
});
const msgItem = (id: string, content: Json[]) => ({
  type: "message",
  id,
  role: "assistant",
  content,
});

export async function* toResponseEvents(
  events: AsyncIterable<pi.AssistantMessageEvent>,
  responseId: string,
  names: ToolNames,
  origin: Origin & { contextWindow: number },
  signatures: CallSignatures = new Map(),
): AsyncGenerator<ResponseEvent> {
  yield { type: "response.created", response: { id: responseId } };
  const ids = new Map<number, string>();
  const idOf = (i: number, p: string): string => {
    const cur = ids.get(i) ?? `${p}_${responseId}_${i}`;
    ids.set(i, cur);
    return cur;
  };
  const orig: Origin = { api: origin.api, provider: origin.provider, model: origin.model };
  for await (const ev of events) {
    switch (ev.type) {
      case "text_start":
        yield itemEv(false, ev.contentIndex, msgItem(idOf(ev.contentIndex, "msg"), []));
        break;
      case "text_delta": {
        const [i, id] = [ev.contentIndex, idOf(ev.contentIndex, "msg")];
        yield {
          type: "response.output_text.delta",
          item_id: id,
          output_index: i,
          content_index: 0,
          delta: ev.delta,
        };
        break;
      }
      case "text_end":
        yield itemEv(
          true,
          ev.contentIndex,
          msgItem(idOf(ev.contentIndex, "msg"), [{ type: "output_text", text: ev.content }]),
        );
        break;
      case "thinking_start": {
        const [i, id] = [ev.contentIndex, idOf(ev.contentIndex, "rs")];
        yield itemEv(false, i, { type: "reasoning", id, summary: [] });
        yield {
          type: "response.reasoning_summary_part.added",
          item_id: id,
          output_index: i,
          summary_index: 0,
        };
        break;
      }
      case "thinking_delta": {
        const [i, id] = [ev.contentIndex, idOf(ev.contentIndex, "rs")];
        yield {
          type: "response.reasoning_summary_text.delta",
          item_id: id,
          output_index: i,
          summary_index: 0,
          delta: ev.delta,
        };
        break;
      }
      case "thinking_end": {
        const block = ev.partial.content[ev.contentIndex];
        if (block?.type !== "thinking") break;
        const summary = block.thinking ? [{ type: "summary_text", text: block.thinking }] : [];
        const enc =
          REASONING_MARK +
          Buffer.from(JSON.stringify({ block, origin: orig }), "utf8").toString("base64");
        yield itemEv(true, ev.contentIndex, {
          type: "reasoning",
          id: idOf(ev.contentIndex, "rs"),
          summary,
          encrypted_content: enc,
        });
        break;
      }
      case "toolcall_end":
        if (ev.toolCall.thoughtSignature) {
          signatures.set(ev.toolCall.id, { signature: ev.toolCall.thoughtSignature, origin: orig });
          for (const k of signatures.keys()) {
            if (signatures.size <= MAX_SIGNATURES) break;
            signatures.delete(k);
          }
        }
        yield itemEv(
          true,
          ev.contentIndex,
          callItem(idOf(ev.contentIndex, "fc"), ev.toolCall, names),
        );
        break;
      case "done": {
        const u = ev.message.usage;
        const inp = u.input + u.cacheRead + u.cacheWrite;
        const usage = {
          input_tokens: inp,
          input_tokens_details: { cached_tokens: u.cacheRead },
          output_tokens: u.output,
          output_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
          total_tokens: inp + u.output,
        };
        yield { type: "response.completed", response: { id: responseId, usage } };
        return;
      }
      case "error":
        if (ev.reason !== "aborted") {
          const msg = ev.error.errorMessage || "The provider failed to answer.";
          yield failure(responseId, msg, pi.isContextOverflow(ev.error, origin.contextWindow));
        }
        return;
    }
  }
}
