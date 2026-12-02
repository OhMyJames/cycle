import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { trimStr } from "./http.ts";

export const DEFAULT_BASE_URL = "https://cycle.ops.shrimpdot.ai/gateway";
export const DEFAULT_BIFROST_MODELS_TTL_MS = 60_000;
export const DEFAULT_BIFROST_TIMEOUT_MS = 15_000;
export const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
type BfNums = { modelsTtlMs: number; modelsTimeoutMs: number };
export type BifrostConfig = BfNums & { url: string; apiKey?: string };
type UpstreamCfg = { issuer: string; clientId: string; clientSecret: string };
type HostCfg = { baseUrl: string; basePath: string; host: string; port: number; dataDir: string };
type AppCfg = { clientId: string; upstream: UpstreamCfg; adminEmails: string[] };
export type GatewayConfig = HostCfg & AppCfg & { bifrost?: BifrostConfig; loopEnabled: boolean };

function normUrl(raw: string, name: string, noAuth = false): { url: URL; text: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    throw new Error(`${name} must be https:// (http:// only for loopback)`);
  if (noAuth && (url.username || url.password)) throw new Error(`${name} must not have userinfo`);
  if (url.search || url.hash) throw new Error(`${name} must not have a query or fragment`);
  return { url, text: url.toString().replace(/\/+$/, "") };
}
function intEnv(raw: string | undefined, def: number, min: number, max: number, name: string) {
  const t = trimStr(raw);
  if (!t) return def;
  const p = z.coerce.number().int().min(min).max(max).safeParse(t);
  if (!p.success) throw new Error(`${name} must be an integer in ${min}-${max}`);
  return p.data;
}
export const parseAdminEmails = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
const P = "CYCLE_GATEWAY_";
const REQ = ["ISSUER", "CLIENT_ID", "CLIENT_SECRET"] as const;
const BF_OPT = ["API_KEY", "MODELS_TTL_MS", "TIMEOUT_MS"].map((k) => `${P}BIFROST_${k}`);
const OFF_WORDS = new Set(["off", "false", "0", "no", "disabled"]);
type Env = Record<string, string | undefined>;
export function loadConfig(env: Env, opts: { mkdir?: boolean } = {}): GatewayConfig {
  const get = (s: string) => trimStr(env[`${P}${s}`]);
  const { url, text: baseUrl } = normUrl(env[`${P}BASE_URL`] || DEFAULT_BASE_URL, `${P}BASE_URL`);
  const port = intEnv(env[`${P}PORT`], 8787, 0, 65535, `${P}PORT`);
  const dataDir = get("DATA_DIR") ?? join(homedir(), ".cycle-gateway");
  if (opts.mkdir !== false) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const up = REQ.map((k) => [`${P}UPSTREAM_${k}`, get(`UPSTREAM_${k}`) ?? ""] as const);
  const miss = up.filter(([, v]) => !v).map(([k]) => k);
  if (miss.length) throw new Error(`missing required environment: ${miss.join(", ")}`);
  const [issuer = "", clientId = "", clientSecret = ""] = up.map(([, v]) => v);
  normUrl(issuer, `${P}UPSTREAM_ISSUER`);
  const [bfUrl, bfKey] = [get("BIFROST_URL"), get("BIFROST_API_KEY")];
  let bOpt: { bifrost?: BifrostConfig } = {};
  if (bfUrl) {
    const [ttlK, toK] = [`${P}BIFROST_MODELS_TTL_MS`, `${P}BIFROST_TIMEOUT_MS`];
    const modelsTtlMs = intEnv(env[ttlK], DEFAULT_BIFROST_MODELS_TTL_MS, 0, 3_600_000, ttlK);
    const modelsTimeoutMs = intEnv(env[toK], DEFAULT_BIFROST_TIMEOUT_MS, 1_000, 120_000, toK);
    const clean = normUrl(bfUrl, `${P}BIFROST_URL`, true).text;
    const kOpt = bfKey ? { apiKey: bfKey } : {};
    bOpt = { bifrost: { url: clean, ...kOpt, modelsTtlMs, modelsTimeoutMs } };
  } else {
    const ign = BF_OPT.filter((k) => Boolean(trimStr(env[k])));
    const warnMsg = `${P}BIFROST_URL is not set; ignoring ${ign.join(", ")} (team model proxy disabled)`;
    if (ign.length) console.warn(warnMsg);
  }
  const [host, cid] = [get("HOST") ?? "127.0.0.1", get("CLIENT_ID") ?? "cycle-desktop"];
  const loopEnabled = !OFF_WORDS.has(get("LOOP")?.toLowerCase() ?? "");
  const h = { baseUrl, basePath: url.pathname.replace(/\/+$/, ""), host, port, dataDir };
  const app = { clientId: cid, upstream: { issuer, clientId, clientSecret } };
  return {
    ...h,
    ...app,
    adminEmails: parseAdminEmails(env[`${P}ADMIN_EMAILS`]),
    ...bOpt,
    loopEnabled,
  };
}
