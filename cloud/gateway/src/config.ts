import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  DEFAULT_S3_ACCESS_KEY_ID_ENV,
  DEFAULT_S3_REGION,
  DEFAULT_S3_SECRET_ACCESS_KEY_ENV,
  DEFAULT_S3_SESSION_TOKEN_ENV,
} from "./documents-objects.ts";
import { trimStr } from "./http.ts";
import { loadMcpConfig, type McpConfig } from "./mcp-config.ts";

export const DEFAULT_BASE_URL = "https://cycle.ops.shrimpdot.ai/gateway";
export const DEFAULT_BIFROST_MODELS_TTL_MS = 60_000;
export const DEFAULT_BIFROST_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_WEB_SESSION_TTL_MS = 12 * 3_600_000;
export const DEFAULT_WEB_SESSION_MAX_TTL_MS = 7 * 86_400_000;
export const DEFAULT_WEB_APP_PATH = "/app";
const MAX_DOCUMENT_BYTES_LIMIT = 100 * 1024 * 1024;
export const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
type BfNums = { modelsTtlMs: number; modelsTimeoutMs: number };
export type BifrostConfig = BfNums & { url: string; apiKey?: string };
export type DocumentsConfig = {
  bucket: string;
  endpoint?: string;
  region: string;
  accessKeyIdEnv: string;
  secretAccessKeyEnv: string;
  sessionTokenEnv: string;
  maxBytes: number;
};
export type WebSessionConfig = {
  callbackUrl: string;
  sessionTtlMs: number;
  sessionMaxTtlMs: number;
};
export type WebAppConfig = {
  dir: string;
  path: string;
};
type UpstreamCfg = { issuer: string; clientId: string; clientSecret: string };
type HostCfg = { baseUrl: string; basePath: string; host: string; port: number; dataDir: string };
export const EXTRA_CLIENT_IDS = ["codex-mcp", "claude-code-mcp"] as const;
type AppCfg = {
  clientId: string;
  extraClientIds: string[];
  upstream: UpstreamCfg;
  adminEmails: string[];
};
export type GatewayConfig = HostCfg &
  AppCfg & {
    mcp?: McpConfig | undefined;
    bifrost?: BifrostConfig;
    documents?: DocumentsConfig;
    web: WebSessionConfig;
    webApp?: WebAppConfig;
    loopEnabled: boolean;
  };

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
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function envName(raw: string | undefined, def: string, name: string): string {
  const t = trimStr(raw);
  if (!t) return def;
  if (!ENV_NAME_RE.test(t)) throw new Error(`${name} must be a valid environment variable name`);
  return t;
}
export const parseAdminEmails = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
export const parseExtraClientIds = (raw: string | undefined): string[] => {
  const ids = (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.some((id) => !(EXTRA_CLIENT_IDS as readonly string[]).includes(id)))
    throw new Error(`${P}EXTRA_CLIENTS may only contain ${EXTRA_CLIENT_IDS.join(", ")}`);
  return [...new Set(ids)];
};
const P = "CYCLE_GATEWAY_";
const REQ = ["ISSUER", "CLIENT_ID", "CLIENT_SECRET"] as const;
const BF_OPT = ["API_KEY", "MODELS_TTL_MS", "TIMEOUT_MS"].map((k) => `${P}BIFROST_${k}`);
const DOCS_OPT = [
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_ACCESS_KEY_ID_ENV",
  "S3_SECRET_ACCESS_KEY_ENV",
  "S3_SESSION_TOKEN_ENV",
  "MAX_BYTES",
].map((k) => `${P}DOCS_${k}`);
const OFF_WORDS = new Set(["off", "false", "0", "no", "disabled"]);
type Env = Record<string, string | undefined>;
function loadDocumentsConfig(
  env: Env,
  get: (s: string) => string | undefined,
): DocumentsConfig | undefined {
  const bucket = get("DOCS_S3_BUCKET");
  if (!bucket) {
    const ign = DOCS_OPT.filter((k) => Boolean(trimStr(env[k])));
    if (ign.length) {
      console.warn(
        `${P}DOCS_S3_BUCKET is not set; ignoring ${ign.join(", ")} (document service disabled)`,
      );
    }
    return undefined;
  }
  const rawEndpoint = get("DOCS_S3_ENDPOINT");
  const epOpt = rawEndpoint
    ? { endpoint: normUrl(rawEndpoint, `${P}DOCS_S3_ENDPOINT`, true).text }
    : {};
  const region = get("DOCS_S3_REGION") ?? DEFAULT_S3_REGION;
  const accessKeyIdEnv = envName(
    env[`${P}DOCS_S3_ACCESS_KEY_ID_ENV`],
    DEFAULT_S3_ACCESS_KEY_ID_ENV,
    `${P}DOCS_S3_ACCESS_KEY_ID_ENV`,
  );
  const secretAccessKeyEnv = envName(
    env[`${P}DOCS_S3_SECRET_ACCESS_KEY_ENV`],
    DEFAULT_S3_SECRET_ACCESS_KEY_ENV,
    `${P}DOCS_S3_SECRET_ACCESS_KEY_ENV`,
  );
  const sessionTokenEnv = envName(
    env[`${P}DOCS_S3_SESSION_TOKEN_ENV`],
    DEFAULT_S3_SESSION_TOKEN_ENV,
    `${P}DOCS_S3_SESSION_TOKEN_ENV`,
  );
  const maxBytes = intEnv(
    env[`${P}DOCS_MAX_BYTES`],
    DEFAULT_MAX_DOCUMENT_BYTES,
    1,
    MAX_DOCUMENT_BYTES_LIMIT,
    `${P}DOCS_MAX_BYTES`,
  );
  return {
    bucket,
    ...epOpt,
    region,
    accessKeyIdEnv,
    secretAccessKeyEnv,
    sessionTokenEnv,
    maxBytes,
  };
}
const WEB_APP_PATH_RE = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const RESERVED_WEB_APP_ROOTS = new Set([
  "health",
  "v1",
  "web",
  "oauth",
  ".well-known",
  "mcp",
  "loop",
  "executor",
  "executors",
  "ws",
]);
function loadWebAppConfig(
  env: Env,
  get: (s: string) => string | undefined,
): WebAppConfig | undefined {
  const rawDir = get("WEB_APP_DIR");
  if (!rawDir) {
    if (trimStr(env[`${P}WEB_APP_PATH`])) {
      console.warn(
        `${P}WEB_APP_DIR is not set; ignoring ${P}WEB_APP_PATH (web app static serving disabled)`,
      );
    }
    return undefined;
  }
  const rawPath = get("WEB_APP_PATH") ?? DEFAULT_WEB_APP_PATH;
  const normalized = rawPath.replace(/\/+$/, "");
  const segments = normalized.split("/").slice(1);
  const badSegment = segments.some((s) => s === "." || s === "..");
  const reserved = RESERVED_WEB_APP_ROOTS.has(segments[0] ?? "");
  if (!WEB_APP_PATH_RE.test(normalized) || badSegment || reserved) {
    throw new Error(`${P}WEB_APP_PATH must be a valid non-reserved path prefix`);
  }
  return { dir: resolve(rawDir), path: normalized };
}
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
  const docs = loadDocumentsConfig(env, get);
  const docsOpt = docs ? { documents: docs } : {};
  const webApp = loadWebAppConfig(env, get);
  const webAppOpt = webApp ? { webApp } : {};
  const rawWebCb = get("WEB_CALLBACK_URL");
  const webCb = rawWebCb
    ? normUrl(rawWebCb, `${P}WEB_CALLBACK_URL`, true)
    : { url: new URL(`${baseUrl}/web/callback`), text: `${baseUrl}/web/callback` };
  if (webCb.url.origin !== url.origin)
    throw new Error(`${P}WEB_CALLBACK_URL must have the same origin as ${P}BASE_URL`);
  const sessionTtlMs = intEnv(
    env[`${P}WEB_SESSION_TTL_MS`],
    DEFAULT_WEB_SESSION_TTL_MS,
    60_000,
    30 * 86_400_000,
    `${P}WEB_SESSION_TTL_MS`,
  );
  const sessionMaxTtlMs = intEnv(
    env[`${P}WEB_SESSION_MAX_TTL_MS`],
    Math.max(DEFAULT_WEB_SESSION_MAX_TTL_MS, sessionTtlMs),
    sessionTtlMs,
    30 * 86_400_000,
    `${P}WEB_SESSION_MAX_TTL_MS`,
  );
  const web: WebSessionConfig = { callbackUrl: webCb.text, sessionTtlMs, sessionMaxTtlMs };
  const [host, cid] = [get("HOST") ?? "127.0.0.1", get("CLIENT_ID") ?? "cycle-desktop"];
  const loopEnabled = !OFF_WORDS.has(get("LOOP")?.toLowerCase() ?? "");
  const h = { baseUrl, basePath: url.pathname.replace(/\/+$/, ""), host, port, dataDir };
  const app = {
    clientId: cid,
    extraClientIds: parseExtraClientIds(env[`${P}EXTRA_CLIENTS`]),
    upstream: { issuer, clientId, clientSecret },
  };
  return {
    ...h,
    ...app,
    mcp: loadMcpConfig(env, baseUrl, [cid, ...EXTRA_CLIENT_IDS]),
    adminEmails: parseAdminEmails(env[`${P}ADMIN_EMAILS`]),
    ...bOpt,
    ...docsOpt,
    web,
    ...webAppOpt,
    loopEnabled,
  };
}
