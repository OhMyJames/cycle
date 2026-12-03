import { isAbsolute, join } from "node:path";
import { type McpServer, RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import { isJsonObject } from "@cycle/harness";
import {
  LineJsonRpcProcess,
  type LineRpcHandlers,
  type LineRpcOptions,
  RpcError,
} from "@cycle/harness/line-rpc";
import { canUseSeatbelt, seatbeltProfile } from "./deny-read.ts";
import { AGY_ENV_FILE } from "./env-dir.ts";
import type { ToolPermission } from "./permissions.ts";

export type V1McpHeaderOrEnv = { name: string; value: string };
export type V1McpServer =
  | { type: "http"; name: string; url: string; headers: V1McpHeaderOrEnv[] }
  | { name: string; command: string; args: string[]; env: V1McpHeaderOrEnv[] };

const pairsOf = (raw: unknown, field: string, name: string): V1McpHeaderOrEnv[] => {
  if (raw == null) return [];
  if (!Array.isArray(raw))
    throw new RequestError(-32602, `MCP server ${field} must be an array`, { name });
  return raw.map((i) => {
    if (!isJsonObject(i) || typeof i.name !== "string" || typeof i.value !== "string")
      throw new RequestError(-32602, `Invalid entry in MCP server ${field}`, { name });
    return { name: i.name, value: i.value };
  });
};

export const translateMcpServers = (
  servers: readonly McpServer[] | null | undefined,
): V1McpServer[] => {
  if (!servers?.length) return [];
  const seen = new Set<string>();
  return servers.map((srv) => {
    const e = srv as unknown as Record<string, unknown>;
    const name = e.name;
    if (typeof name !== "string" || !name.trim())
      throw new RequestError(-32602, "An MCP server needs a non-empty name");
    if (seen.has(name))
      throw new RequestError(-32602, "Two MCP servers have the same name", { name });
    seen.add(name);
    if (e.type === "sse")
      throw new RequestError(-32602, "agy does not support SSE MCP servers", { name });
    if (e.type === "http") {
      if (typeof e.url !== "string" || !e.url.trim())
        throw new RequestError(-32602, "An HTTP MCP server needs a url", { name });
      return { type: "http", name, url: e.url, headers: pairsOf(e.headers, "headers", name) };
    }
    if (e.type === undefined || e.type === "stdio") {
      if (typeof e.command !== "string" || !e.command.trim())
        throw new RequestError(-32602, "A stdio MCP server needs a command", { name });
      if (
        e.args !== undefined &&
        (!Array.isArray(e.args) || !e.args.every((a) => typeof a === "string"))
      )
        throw new RequestError(-32602, "A stdio MCP server's args must be strings", { name });
      const args = (e.args as string[] | undefined) ?? [];
      return { name, command: e.command, args, env: pairsOf(e.env, "env", name) };
    }
    throw new RequestError(-32602, `Unsupported MCP server transport: ${String(e.type)}`, { name });
  });
};

export type AgyServerHandlers = LineRpcHandlers;
export type AgyTransport = {
  request: <T>(method: string, params: unknown, timeoutMs?: number) => Promise<T>;
  notify: (method: string, params: unknown) => void;
  close: (reason?: Error) => void;
  readonly closed: boolean;
};

export type AdapterConfig = {
  env: Record<string, string>;
  sessionEnvDir?: string;
  denyRead?: string[];
  agyExecutable: string;
  fallbackExecutables?: string[];
  searchPath?: boolean;
  logFile?: string;
  sandbox?: boolean;
  agent?: string;
  telemetry?: boolean;
  toolPermission?: ToolPermission;
  skipPermissions?: boolean;
  pluginServers?: () => Promise<V1McpServer[]>;
  connect?: (handlers: AgyServerHandlers) => AgyTransport;
  onServerExit?: () => void;
  cancelTimeoutMs?: number;
  autonomousIdleMs?: number;
};

export { RpcError as AgyRpcError };

export const buildAgyArgs = (c: AdapterConfig): string[] => [
  "acp",
  "--process-per-session",
  ...(c.logFile ? ["--log-file", c.logFile] : []),
  ...(c.sandbox ? ["--sandbox"] : []),
  ...(c.agent ? ["--agent", c.agent] : []),
  ...(c.telemetry === false ? ["--disable-telemetry"] : []),
];

export const agyProcessEnv = (c: AdapterConfig): Record<string, string> =>
  c.sessionEnvDir && isAbsolute(c.sessionEnvDir)
    ? { ...c.env, ZDOTDIR: c.sessionEnvDir, BASH_ENV: join(c.sessionEnvDir, AGY_ENV_FILE) }
    : c.env;

export const isOsDenyReadActive = (c: AdapterConfig): boolean =>
  c.connect === undefined &&
  !c.sandbox &&
  seatbeltProfile(c.denyRead) !== undefined &&
  canUseSeatbelt();

const options = (c: AdapterConfig): LineRpcOptions => {
  if (!c.env.HOME || !isAbsolute(c.env.HOME) || !isAbsolute(c.agyExecutable))
    throw new Error("agy needs an explicit absolute HOME and executable");
  const agyArgs = buildAgyArgs(c);
  const profile = !c.sandbox ? seatbeltProfile(c.denyRead) : undefined;
  const sb = profile !== undefined && canUseSeatbelt();
  return {
    name: "agy acp",
    executable: sb ? "/usr/bin/sandbox-exec" : c.agyExecutable,
    args: sb ? ["-p", profile, c.agyExecutable, ...agyArgs] : agyArgs,
    cwd: c.env.HOME,
    env: agyProcessEnv(c),
    jsonrpc: true,
    timeoutMs: 60_000,
  };
};

export class AgyProcess extends LineJsonRpcProcess implements AgyTransport {
  constructor(config: AdapterConfig, handlers: AgyServerHandlers) {
    super(options(config), handlers);
  }
}
