import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const DEFAULT_BASE_URL = "https://cycle.ops.shrimpdot.ai/gateway";
export const DEFAULT_BIFROST_MODELS_TTL_MS = 60_000;
export const DEFAULT_BIFROST_TIMEOUT_MS = 15_000;

export type BifrostConfig = {
  url: string;
  apiKey?: string;
  modelsTtlMs: number;
  modelsTimeoutMs: number;
};

export type GatewayConfig = {
  baseUrl: string;
  /** "" at the root, otherwise "/gateway". */
  basePath: string;
  host: string;
  port: number;
  dataDir: string;
  clientId: string;
  upstream: { issuer: string; clientId: string; clientSecret: string };
  adminEmails: string[];
  bifrost?: BifrostConfig;
  /** `CYCLE_GATEWAY_LOOP=off` pauses the embedded Loop: `/loop/rpc` answers 503, login and models are untouched. */
  loopEnabled: boolean;
};

const PortSchema = z.coerce.number().int().min(0).max(65535);
const ModelsTtlSchema = z.coerce.number().int().min(0).max(3_600_000);
const BifrostTimeoutSchema = z.coerce.number().int().min(1_000).max(120_000);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function normalizeUrl(
  raw: string,
  name: string,
  opts: { rejectUserinfo?: boolean } = {},
): { url: URL; text: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!ok) throw new Error(`${name} must be https:// (http:// only for loopback)`);
  if (opts.rejectUserinfo && (url.username || url.password)) {
    throw new Error(`${name} must not have userinfo`);
  }
  if (url.search || url.hash) throw new Error(`${name} must not have a query or fragment`);
  return { url, text: url.toString().replace(/\/+$/, "") };
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  schema: z.ZodType<number>,
  name: string,
  range: string,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = schema.safeParse(trimmed);
  if (!parsed.success) throw new Error(`${name} must be an integer in ${range}`);
  return parsed.data;
}

export function parseAdminEmails(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "");
}

/** Parse the gateway configuration from environment variables; `mkdir` creates the data directory (0700). */
export function loadConfig(
  env: Record<string, string | undefined>,
  opts: { mkdir?: boolean } = {},
): GatewayConfig {
  const { url, text: baseUrl } = normalizeUrl(
    env.CYCLE_GATEWAY_BASE_URL || DEFAULT_BASE_URL,
    "CYCLE_GATEWAY_BASE_URL",
  );
  const basePath = url.pathname.replace(/\/+$/, "");

  const parsedPort = PortSchema.safeParse(env.CYCLE_GATEWAY_PORT?.trim() || "8787");
  if (!parsedPort.success) throw new Error("CYCLE_GATEWAY_PORT must be 0-65535");
  const port = parsedPort.data;

  const dataDir = env.CYCLE_GATEWAY_DATA_DIR?.trim() || join(homedir(), ".cycle-gateway");
  if (opts.mkdir !== false) mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const issuerRaw = env.CYCLE_GATEWAY_UPSTREAM_ISSUER?.trim();
  const upstreamClientId = env.CYCLE_GATEWAY_UPSTREAM_CLIENT_ID?.trim();
  const upstreamSecret = env.CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET?.trim();
  const missing = [
    ["CYCLE_GATEWAY_UPSTREAM_ISSUER", issuerRaw],
    ["CYCLE_GATEWAY_UPSTREAM_CLIENT_ID", upstreamClientId],
    ["CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET", upstreamSecret],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) throw new Error(`missing required environment: ${missing.join(", ")}`);

  normalizeUrl(issuerRaw as string, "CYCLE_GATEWAY_UPSTREAM_ISSUER");
  const upstreamIssuer = issuerRaw as string;

  const bifrostUrlRaw = env.CYCLE_GATEWAY_BIFROST_URL?.trim();
  const bifrostApiKey = env.CYCLE_GATEWAY_BIFROST_API_KEY?.trim();
  if (!bifrostUrlRaw) {
    const ignoredBifrostVars = [
      ["CYCLE_GATEWAY_BIFROST_API_KEY", env.CYCLE_GATEWAY_BIFROST_API_KEY],
      ["CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS", env.CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS],
      ["CYCLE_GATEWAY_BIFROST_TIMEOUT_MS", env.CYCLE_GATEWAY_BIFROST_TIMEOUT_MS],
    ]
      .filter(([, value]) => Boolean(value?.trim()))
      .map(([name]) => name);
    if (ignoredBifrostVars.length > 0) {
      console.warn(
        `CYCLE_GATEWAY_BIFROST_URL is not set; ignoring ${ignoredBifrostVars.join(", ")} (team model proxy disabled)`,
      );
    }
  }
  const bifrost: BifrostConfig | undefined = bifrostUrlRaw
    ? {
        url: normalizeUrl(bifrostUrlRaw, "CYCLE_GATEWAY_BIFROST_URL", { rejectUserinfo: true })
          .text,
        ...(bifrostApiKey ? { apiKey: bifrostApiKey } : {}),
        modelsTtlMs: parseIntEnv(
          env.CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS,
          DEFAULT_BIFROST_MODELS_TTL_MS,
          ModelsTtlSchema,
          "CYCLE_GATEWAY_BIFROST_MODELS_TTL_MS",
          "0-3600000",
        ),
        modelsTimeoutMs: parseIntEnv(
          env.CYCLE_GATEWAY_BIFROST_TIMEOUT_MS,
          DEFAULT_BIFROST_TIMEOUT_MS,
          BifrostTimeoutSchema,
          "CYCLE_GATEWAY_BIFROST_TIMEOUT_MS",
          "1000-120000",
        ),
      }
    : undefined;

  return {
    baseUrl,
    basePath,
    host: env.CYCLE_GATEWAY_HOST?.trim() || "127.0.0.1",
    port,
    dataDir,
    clientId: env.CYCLE_GATEWAY_CLIENT_ID?.trim() || "cycle-desktop",
    upstream: {
      // The issuer is compared as a string with the tokens' `iss`, so keep what the operator wrote.
      issuer: upstreamIssuer,
      clientId: upstreamClientId as string,
      clientSecret: upstreamSecret as string,
    },
    adminEmails: parseAdminEmails(env.CYCLE_GATEWAY_ADMIN_EMAILS),
    ...(bifrost ? { bifrost } : {}),
    loopEnabled: !["off", "false", "0", "no", "disabled"].includes(
      env.CYCLE_GATEWAY_LOOP?.trim().toLowerCase() ?? "",
    ),
  };
}
