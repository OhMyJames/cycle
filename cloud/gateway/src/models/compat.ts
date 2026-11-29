/**
 * Request-body compatibility patches and secret scrubbing for Bifrost inference proxying.
 *
 * Kept self-contained inside `cloud/gateway` so the single-file container image needs no
 * workspace runtime dependencies.
 */

export type InferenceEndpoint = "responses" | "chat_completions";

/**
 * Headers sent to Bifrost so it does not attach gateway-side MCP tools to inference requests.
 * Bifrost injects MCP tools belonging to the API key unless both headers are explicitly empty.
 */
export const BIFROST_NO_MCP_HEADERS: Readonly<Record<string, string>> = {
  "x-bf-mcp-include-clients": "",
  "x-bf-mcp-include-tools": "",
};

const OUT_OF_EVERY_REQUEST = ["service_tier"] as const;
const OUT_OF_RESPONSES_REQUESTS = [
  "prompt_cache_options",
  "prompt_cache_retention",
  "prompt_cache_key",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Returns a copy of a Responses API `input` array with `logprobs: []` added to every assistant
 * message's `output_text` content part that omits `logprobs`, or `undefined` if no item needed
 * patching. Bifrost's Codex upstream rejects `logprobs: null` filled in when the field is missing.
 */
export function withAnswerLogprobs(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) return undefined;
  let added = false;
  const items = input.map((item: unknown) => {
    if (
      !isRecord(item) ||
      item.type !== "message" ||
      item.role !== "assistant" ||
      !Array.isArray(item.content)
    ) {
      return item;
    }
    let itemChanged = false;
    const content = item.content.map((part: unknown) => {
      if (!isRecord(part) || part.type !== "output_text" || part.logprobs !== undefined) {
        return part;
      }
      added = true;
      itemChanged = true;
      return { ...part, logprobs: [] };
    });
    return itemChanged ? { ...item, content } : item;
  });
  return added ? items : undefined;
}

/**
 * Strips fields refused by Bifrost/upstreams and patches Responses `input` items without mutating
 * the caller's object. Legal fields such as `reasoning`, `reasoning_effort`, `store`, `model`,
 * and `stream` are preserved untouched.
 */
export function sanitizeInferenceBody(
  body: Record<string, unknown>,
  endpoint: InferenceEndpoint,
): Record<string, unknown> {
  const fieldsToDrop =
    endpoint === "responses"
      ? [...OUT_OF_EVERY_REQUEST, ...OUT_OF_RESPONSES_REQUESTS]
      : [...OUT_OF_EVERY_REQUEST];
  const drop = fieldsToDrop.filter((field) => field in body);
  const patchedInput = endpoint === "responses" ? withAnswerLogprobs(body.input) : undefined;
  if (drop.length === 0 && patchedInput === undefined) return body;

  const next: Record<string, unknown> = { ...body };
  for (const field of drop) delete next[field];
  if (patchedInput !== undefined) next.input = patchedInput;
  return next;
}

export const MAX_UPSTREAM_ERROR_BYTES = 64 * 1024;

/**
 * Replaces every occurrence of any non-empty secret in `text` with `"***"`.
 * Longer secrets are scrubbed first so overlapping substrings cannot leave partial leaks.
 */
export function scrub(text: string, secrets: readonly (string | undefined | null)[]): string {
  const unique = [
    ...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length > 0)),
  ].sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of unique) {
    out = out.split(secret).join("***");
  }
  return out;
}

/**
 * Reads up to `maxBytes` from a Response body, cancelling the upstream stream immediately once the
 * limit is exceeded. Throws on stream read failure unless `swallowErrors` is true.
 */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  opts: { swallowErrors?: boolean } = {},
): Promise<{ text: string; truncated: boolean }> {
  if (response.body === null) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (!opts.swallowErrors) throw err;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

/**
 * Reads a bounded upstream error body and scrubs secrets without leaking a partial secret prefix
 * across the truncation cut: reads `maxBytes + longestSecretBytes` so secrets straddling `maxBytes`
 * are scrubbed in full, and strips any partial secret prefix left at the very end when truncated.
 */
export async function readErrorTextSafe(
  response: Response,
  maxBytes: number,
  secrets: readonly (string | undefined | null)[],
): Promise<string> {
  const unique = [
    ...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length > 0)),
  ];
  let maxSecretBytes = 0;
  for (const secret of unique) {
    const bytes = Buffer.byteLength(secret, "utf8");
    if (bytes > maxSecretBytes) maxSecretBytes = bytes;
  }
  const { text, truncated } = await readBoundedText(response, maxBytes + maxSecretBytes, {
    swallowErrors: true,
  });
  let out = scrub(text, unique);
  if (truncated && unique.length > 0) {
    // Strip trailing replacement character from a split multi-byte UTF-8 sequence before prefix check.
    while (out.endsWith("\uFFFD")) out = out.slice(0, -1);
    let longestMatch = 0;
    for (const secret of unique) {
      const maxLen = Math.min(secret.length - 1, out.length);
      const minLen = Math.min(4, secret.length - 1);
      for (let len = maxLen; len >= minLen && len > longestMatch; len--) {
        if (out.endsWith(secret.slice(0, len))) {
          longestMatch = len;
          break;
        }
      }
    }
    if (longestMatch > 0) {
      out = `${out.slice(0, -longestMatch)}***`;
    }
  }
  return out;
}
