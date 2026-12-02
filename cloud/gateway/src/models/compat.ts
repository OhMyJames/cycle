import { decodeUtf8, isRecord, kv, readBoundedStream } from "../http.ts";

export type InferenceEndpoint = "responses" | "chat_completions";
type RO = Readonly<Record<string, string>>;
export const BIFROST_NO_MCP_HEADERS: RO = kv("x-bf-mcp-include-clients:,x-bf-mcp-include-tools:");
export const MAX_UPSTREAM_ERROR_BYTES = 64 * 1024;
const DROP_ALL = ["service_tier"] as const;
const DROP_RESP = [
  "service_tier",
  "prompt_cache_options",
  "prompt_cache_retention",
  "prompt_cache_key",
] as const;

export function withAnswerLogprobs(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) return undefined;
  let added = false;
  const items = input.map((item: unknown) => {
    const isAsst = isRecord(item) && item.type === "message" && item.role === "assistant";
    if (!isAsst || !Array.isArray(item.content)) return item;
    let chg = false;
    const content = item.content.map((p: unknown) => {
      if (!isRecord(p) || p.type !== "output_text" || p.logprobs !== undefined) return p;
      added = true;
      chg = true;
      return { ...p, logprobs: [] };
    });
    return chg ? { ...item, content } : item;
  });
  return added ? items : undefined;
}
export function sanitizeInferenceBody(body: Record<string, unknown>, ep: InferenceEndpoint) {
  const drop = (ep === "responses" ? DROP_RESP : DROP_ALL).filter((f) => f in body);
  const patched = ep === "responses" ? withAnswerLogprobs(body.input) : undefined;
  if (!drop.length && !patched) return body;
  const next: Record<string, unknown> = { ...body, ...(patched ? { input: patched } : {}) };
  for (const f of drop) delete next[f];
  return next;
}
const HTML_MAPS = [
  "&amp;,&lt;,&gt;,&quot;,&#39;",
  "&amp;,&lt;,&gt;,&#34;,&#39;",
  "&amp;,&lt;,&gt;,&quot;,&apos;",
  "&#x26;,&#x3c;,&#x3e;,&#x22;,&#x27;",
  "&#x26;,&#x3C;,&#x3E;,&#x22;,&#x27;",
].map((row) => {
  const [a = "", l = "", g = "", q = "", s = ""] = row.split(",");
  return { "&": a, "<": l, ">": g, '"': q, "'": s } as Record<string, string>;
});
const GO_JSON: Record<string, string> = { "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" };
type Secrets = readonly (string | undefined | null)[];

function secretVariants(secrets: Secrets): string[] {
  const set = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== "string" || !s) continue;
    const [url, js] = [encodeURIComponent(s), JSON.stringify(s).slice(1, -1)];
    for (const v of [s, url, url.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), js]) set.add(v);
    set.add(js.replace(/[<>&]/g, (c) => GO_JSON[c] ?? c));
    for (const m of HTML_MAPS) set.add(s.replace(/[&<>"']/g, (c) => m[c] ?? c));
  }
  return [...set].sort((a, b) => b.length - a.length);
}
export function scrub(text: string, secrets: Secrets): string {
  let out = text;
  for (const v of secretVariants(secrets)) if (out.includes(v)) out = out.split(v).join("***");
  return out;
}
type ReadOpts = { swallowErrors?: boolean };
export async function readBoundedText(res: Response, max: number, opts?: ReadOpts) {
  const { bytes, truncated } = await readBoundedStream(res.body, max, opts?.swallowErrors === true);
  return { text: decodeUtf8(bytes), truncated };
}
export async function readErrorTextSafe(res: Response, max: number, secrets: Secrets) {
  const vars = secretVariants(secrets);
  const pad = vars.reduce((m, v) => Math.max(m, Buffer.byteLength(v, "utf8")), 0);
  const { text, truncated } = await readBoundedText(res, max + pad, { swallowErrors: true });
  let out = text;
  for (const v of vars) if (out.includes(v)) out = out.split(v).join("***");
  if (truncated && vars.length) {
    while (out.endsWith("\uFFFD")) out = out.slice(0, -1);
    let longest = 0;
    for (const v of vars) {
      const minLen = Math.min(4, v.length - 1);
      for (let n = Math.min(v.length - 1, out.length); n >= minLen && n > longest; n--)
        if (out.endsWith(v.slice(0, n))) {
          longest = n;
          break;
        }
    }
    if (longest > 0) out = `${out.slice(0, -longest)}***`;
  }
  return out;
}
