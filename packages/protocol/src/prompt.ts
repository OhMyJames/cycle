import { z } from "zod";

export const PROMPT_LIMITS = {
  blockBytes: 5 * 1024 * 1024,
  promptBytes: 12 * 1024 * 1024,
  blocks: 32,
} as const;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

const LooseCap = z.object({}).loose().nullish();
export const PromptCapabilitiesSchema = z.object({
  image: LooseCap,
  audio: LooseCap,
  embeddedContext: LooseCap,
});
export type PromptCapabilities = z.infer<typeof PromptCapabilitiesSchema>;

export type PromptProblemReason =
  | "empty"
  | "too_many_blocks"
  | "unsupported_block"
  | "malformed_block"
  | "unsupported_media_type"
  | "block_too_large"
  | "prompt_too_large"
  | "invalid_base64";
export type PromptProblem = { reason: PromptProblemReason; index?: number };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
export const base64Bytes = (data: string): number | undefined => {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return undefined;
  return (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
};

export type PromptBlock =
  | { type: "text"; text: string }
  | { type: "link"; name: string; uri: string }
  | { type: "image"; mimeType: (typeof IMAGE_TYPES)[number]; data: string }
  | { type: "file"; uri: string; text: string }
  | { type: "pdf"; uri: string; data: string };
export type NormalizedPrompt =
  | { ok: true; blocks: PromptBlock[] }
  | { ok: false; problem: PromptProblem };
export type PromptRules = { limits?: boolean; pdf?: boolean };

const enc = new TextEncoder();
const utf8Len = (s: string) => enc.encode(s).length;

export const normalizePrompt = (
  prompt: readonly unknown[],
  capabilities: PromptCapabilities | undefined,
  rules: PromptRules = {},
): NormalizedPrompt => {
  const limits = rules.limits ?? true;
  const refuse = (reason: PromptProblemReason, index?: number): NormalizedPrompt => ({
    ok: false,
    problem: index === undefined ? { reason } : { reason, index },
  });
  if (prompt.length === 0) return refuse("empty");
  if (limits && prompt.length > PROMPT_LIMITS.blocks) return refuse("too_many_blocks");
  const blocks: PromptBlock[] = [];
  let total = 0;
  for (const [i, raw] of prompt.entries()) {
    const b = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    let bytes = 0;
    if (b.type === "text") {
      if (typeof b.text !== "string") return refuse("malformed_block", i);
      if (limits) bytes = utf8Len(b.text);
      blocks.push({ type: "text", text: b.text });
    } else if (b.type === "resource_link") {
      if (typeof b.name !== "string" || typeof b.uri !== "string")
        return refuse("malformed_block", i);
      if (limits) bytes = utf8Len(b.name + b.uri);
      blocks.push({ type: "link", name: b.name, uri: b.uri });
    } else if (b.type === "image") {
      if (capabilities?.image == null) return refuse("unsupported_block", i);
      const mimeType = IMAGE_TYPES.find((t) => t === b.mimeType);
      if (!mimeType) return refuse("unsupported_media_type", i);
      const decoded = typeof b.data === "string" ? base64Bytes(b.data) : undefined;
      if (!decoded) return refuse("invalid_base64", i);
      bytes = decoded;
      blocks.push({ type: "image", mimeType, data: b.data as string });
    } else if (b.type === "resource") {
      if (capabilities?.embeddedContext == null) return refuse("unsupported_block", i);
      const r = (b.resource ?? {}) as Record<string, unknown>;
      if (typeof r.uri !== "string") return refuse("malformed_block", i);
      if (typeof r.text === "string") {
        if (limits) bytes = utf8Len(r.text);
        blocks.push({ type: "file", uri: r.uri, text: r.text });
      } else if (typeof r.blob === "string") {
        if (r.mimeType !== "application/pdf" || rules.pdf === false)
          return refuse("unsupported_media_type", i);
        const decoded = base64Bytes(r.blob);
        if (!decoded) return refuse("invalid_base64", i);
        bytes = decoded;
        blocks.push({ type: "pdf", uri: r.uri, data: r.blob });
      } else return refuse("unsupported_block", i);
    } else return refuse("unsupported_block", i);
    if (!limits) continue;
    if (bytes > PROMPT_LIMITS.blockBytes) return refuse("block_too_large", i);
    total += bytes;
    if (total > PROMPT_LIMITS.promptBytes) return refuse("prompt_too_large", i);
  }
  return { ok: true, blocks };
};

export const checkPrompt = (
  prompt: readonly unknown[],
  capabilities: PromptCapabilities | undefined,
): PromptProblem | undefined => {
  const n = normalizePrompt(prompt, capabilities);
  return n.ok ? undefined : n.problem;
};

const PROBLEM_TEXT: Record<PromptProblemReason, string> = {
  empty: "A prompt needs content",
  too_many_blocks: "The prompt has too many blocks",
  unsupported_block: "Unsupported content block",
  malformed_block: "A content block is malformed",
  unsupported_media_type: "Unsupported media type",
  block_too_large: "A content block is too large",
  prompt_too_large: "The prompt is too large",
  invalid_base64: "A content block's data is not base64",
};
export const describePromptProblem = (problem: PromptProblem): string =>
  PROBLEM_TEXT[problem.reason];
