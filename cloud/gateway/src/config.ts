import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const DEFAULT_BASE_URL = "https://cycle.ops.shrimpdot.ai/gateway";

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
};

const PortSchema = z.coerce.number().int().min(0).max(65535);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function normalizeUrl(raw: string, name: string): { url: URL; text: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!ok) throw new Error(`${name} must be https:// (http:// only for loopback)`);
  if (url.search || url.hash) throw new Error(`${name} must not have a query or fragment`);
  return { url, text: url.toString().replace(/\/+$/, "") };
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
  };
}
