import { createHash } from "node:crypto";

export const WWW_AUTHENTICATE = 'Bearer realm="cycle-gateway"';
export const NO_STORE = { "cache-control": "no-store" } as const;
const [dec, ZERO] = [new TextDecoder(), new Uint8Array(0)];
type Hdrs = Record<string, string>;
export const sha256Hex = (v: string): string => createHash("sha256").update(v).digest("hex");
export const decodeUtf8 = (b: Uint8Array): string => dec.decode(b);
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const trimStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
export const kv = (s: string): Hdrs =>
  Object.fromEntries(s.split(",").map((p) => p.split(":") as [string, string]));
export const safe = (fn: () => void): void => {
  try {
    fn();
  } catch {}
};
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const json = (status: number, body: unknown, extra?: Hdrs): Response => {
  const headers = { "content-type": "application/json", ...NO_STORE, ...extra };
  return new Response(JSON.stringify(body), { status, headers });
};
export const empty = (status: number, extra?: Hdrs): Response =>
  new Response(null, { status, headers: { ...NO_STORE, ...extra } });
export const methodNotAllowed = (allow: string): Response => empty(405, { allow });
export const unauthorized = (): Response =>
  json(401, { error: "unauthorized" }, { "www-authenticate": WWW_AUTHENTICATE });
export const forbidden = (error = "forbidden"): Response => json(403, { error });
type StreamIn = ReadableStream<Uint8Array> | null;
export async function readBoundedStream(body: StreamIn, max: number, swallow = false) {
  if (!body) return { bytes: ZERO, truncated: false };
  const [reader, chunks] = [body.getReader(), [] as Uint8Array[]];
  let [total, truncated] = [0, false];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + value.byteLength > max) {
        if (max > total) chunks.push(value.subarray(0, max - total));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (!swallow) throw err;
  }
  const bytes = chunks.length > 1 ? new Uint8Array(Buffer.concat(chunks)) : (chunks[0] ?? ZERO);
  return { bytes, truncated };
}
export async function readBoundedBytes(req: Request, max: number) {
  const len = req.headers.get("content-length");
  if (len !== null && Number(len.trim()) > max) return "too_large" as const;
  if (!req.body) return ZERO;
  try {
    const { bytes, truncated } = await readBoundedStream(req.body, max);
    return truncated ? ("too_large" as const) : bytes;
  } catch {
    return "read_error" as const;
  }
}
export async function readBoundedJson(req: Request, max: number) {
  const b = await readBoundedBytes(req, max);
  if (typeof b === "string")
    return b === "too_large" ? ("too_large" as const) : ("invalid" as const);
  if (!b.byteLength) return "invalid" as const;
  try {
    return { value: JSON.parse(dec.decode(b)) as unknown, bytes: b };
  } catch {
    return "invalid" as const;
  }
}
export type RpcMsg = { id: string | number | null | undefined; method: string; params: unknown };
export async function parseJsonRpcRequest(req: Request, max: number, reqVer = true) {
  const err = (id: unknown, code: number, message: string) => {
    const safeId = typeof id === "string" || typeof id === "number" ? id : null;
    return json(400, { jsonrpc: "2.0", id: safeId, error: { code, message } });
  };
  const b = await readBoundedJson(req, max);
  if (b === "too_large") return json(413, { error: "payload_too_large" });
  if (b === "invalid") return err(null, -32700, "Parse error");
  const r = b.value;
  if (!isRecord(r)) return err(null, -32600, "Invalid Request");
  const verOk = reqVer ? r.jsonrpc === "2.0" : r.jsonrpc === undefined || r.jsonrpc === "2.0";
  const idOk =
    r.id === undefined || r.id === null || typeof r.id === "string" || typeof r.id === "number";
  return !verOk || !idOk || typeof r.method !== "string" || !r.method
    ? err(r.id, -32600, "Invalid Request")
    : ({ id: r.id as RpcMsg["id"], method: r.method, params: r.params } satisfies RpcMsg);
}
