import { META, SESSION_MENTION_LIMITS, sessionIdOfUri } from "@cycle/protocol";
import type { LogRecord } from "./log/types.ts";

type Block = Record<string, unknown> & { type?: unknown; _meta?: unknown };

export type Said = { from: "user" | "agent"; text: string };

export type Mentioned =
  | { found: true; title?: string | undefined; records: readonly LogRecord[] }
  | { found: false; why: "missing" | "unreadable" | "self" };

const metaOf = (block: Block): Record<string, unknown> | undefined =>
  typeof block._meta === "object" && block._meta !== null
    ? (block._meta as Record<string, unknown>)
    : undefined;

export const mentionedSession = (block: unknown): string | undefined => {
  const b = block as Block | null;
  return b !== null && typeof b === "object" && b.type === "resource_link"
    ? sessionIdOfUri(b.uri)
    : undefined;
};

export const mentionsSession = (prompt: readonly unknown[]): boolean =>
  prompt.some((block) => mentionedSession(block) !== undefined);

const wordsOf = (content: unknown): string => {
  const blocks = Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  for (const raw of blocks) {
    const b = raw as Block | null;
    if (b === null || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "image") parts.push("[image]");
    else if (b.type === "resource_link") {
      const said = metaOf(b)?.["cycle/mention"];
      if (typeof said !== "string") parts.push(`@${String(b.name ?? b.uri ?? "")}`);
    } else if (b.type === "resource") {
      const uri = (b.resource as { uri?: unknown } | undefined)?.uri;
      parts.push(`[${typeof uri === "string" ? uri : "attachment"}]`);
    }
  }
  return parts.join(" ").trim();
};

export const conversationOf = (records: readonly LogRecord[]): Said[] => {
  const said: Said[] = [];
  let reply: { messageId: unknown; at: number } | undefined;
  for (const record of records) {
    if (record.kind !== "update") continue;
    const update = record.data as Record<string, unknown> | null;
    if (update === null || typeof update !== "object") continue;
    if (update.sessionUpdate === "user_message") {
      const text = wordsOf(update.content);
      if (text !== "") said.push({ from: "user", text });
      reply = undefined;
    } else if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as Block | undefined;
      if (content?.type !== "text" || typeof content.text !== "string") continue;
      const last = reply !== undefined ? said[reply.at] : undefined;
      if (last !== undefined && reply?.messageId === update.messageId) {
        last.text += content.text;
      } else {
        said.push({ from: "agent", text: content.text });
        reply = { messageId: update.messageId, at: said.length - 1 };
      }
    }
  }
  return said.map((s) => ({ from: s.from, text: s.text.trim() })).filter((s) => s.text !== "");
};

const closing = (text: string): string => text.replace(/<\/message/gi, "<\\/message");

const cut = (text: string, limit: number): string =>
  text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n[… ${text.length - limit} more characters left out]`;

export const transcriptOf = (
  sessionId: string,
  title: string | undefined,
  said: readonly Said[],
  limits: { messageChars: number; chars: number } = SESSION_MENTION_LIMITS,
): string => {
  const kept: string[] = [];
  let used = 0;
  for (let at = said.length - 1; at >= 0; at -= 1) {
    const s = said[at] as Said;
    const line = `<message from="${s.from}">\n${closing(cut(s.text, limits.messageChars))}\n</message>`;
    if (used + line.length > limits.chars && kept.length > 0) break;
    kept.unshift(line);
    used += line.length + 2;
  }
  const dropped = said.length - kept.length;
  const name = title !== undefined && title !== "" ? `"${title}" (${sessionId})` : sessionId;
  const head = [
    `The user mentioned another Cycle session, ${name}. This is what was said in it: the user's messages and the agent's replies, without tool calls or their output.`,
    dropped > 0
      ? `The ${dropped} earliest ${dropped === 1 ? "message is" : "messages are"} left out for length.`
      : undefined,
    said.length === 0 ? "Nothing has been said in it yet." : undefined,
  ].filter((line): line is string => line !== undefined);
  return [head.join(" "), ...kept].join("\n\n");
};

const WHY: Record<"missing" | "unreadable" | "self", string> = {
  missing: "it is not a session of this Cycle daemon, or it has been deleted",
  unreadable: "its history could not be read",
  self: "it is this session, whose conversation you already have",
};

export const missingNote = (
  sessionId: string,
  name: string | undefined,
  why: keyof typeof WHY,
): string =>
  `[The user mentioned the Cycle session ${name !== undefined && name !== "" ? `"${name}" ` : ""}(${sessionId}), but its conversation is not included: ${WHY[why]}.]`;

export const expandSessionMentions = async (
  prompt: readonly unknown[],
  read: (sessionId: string) => Promise<Mentioned>,
  embedded: boolean,
): Promise<unknown[]> => {
  if (!mentionsSession(prompt)) return [...prompt];
  const out: unknown[] = [];
  for (const block of prompt) {
    const sessionId = mentionedSession(block);
    if (sessionId === undefined) {
      out.push(block);
      continue;
    }
    const link = block as Block;
    const name = typeof link.name === "string" ? link.name : undefined;
    const meta = { [META.expandedFrom]: link };
    const found = await read(sessionId).catch(
      (): Mentioned => ({ found: false, why: "unreadable" }),
    );
    if (!found.found) {
      out.push({ type: "text", text: missingNote(sessionId, name, found.why), _meta: meta });
      continue;
    }
    const text = transcriptOf(sessionId, found.title ?? name, conversationOf(found.records));
    out.push(
      embedded
        ? {
            type: "resource",
            resource: { uri: String(link.uri), mimeType: "text/plain", text },
            _meta: meta,
          }
        : { type: "text", text, _meta: meta },
    );
  }
  return out;
};

export const collapseSessionMentions = (content: unknown): unknown => {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map((block) => {
    const from = metaOf((block ?? {}) as Block)?.[META.expandedFrom];
    if (typeof from !== "object" || from === null) return block;
    changed = true;
    return from;
  });
  return changed ? out : content;
};
