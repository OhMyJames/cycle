import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { type AgentApp, ndJsonStream, type Stream } from "@agentclientprotocol/sdk/experimental/v2";
import { type AgentRuntimeValue, type PromptCapabilities, parseSecretsFile } from "@cycle/protocol";
import type { PluginProvider } from "./plugins.ts";
import type { AgentSetupProvider } from "./setup.ts";

export * from "./home-keychain.ts";
export * from "./plugins.ts";
export * from "./setup.ts";
export * from "./util.ts";

import { compact, pumpText, tryRun } from "./util.ts";
export const LEVELS = ["error", "warn", "info", "debug"] as const;
export type Level = (typeof LEVELS)[number];
export type Fields = Record<string, string | number | boolean | undefined | null>;
export type Logger = Record<Level, (event: string, fields?: Fields) => void>;
const noop = () => {};
export const silentLogger: Logger = { error: noop, warn: noop, info: noop, debug: noop };
export const compiled = (): boolean => Bun.main.startsWith("/$bunfs");
export const shippedExecutable = (name: string): string | undefined =>
  compiled() ? join(dirname(process.execPath), name) : undefined;
export type HarnessProviderModel = {
  id: string;
  name: string;
  description: string;
  efforts: { id: string; description: string }[];
  defaultEffort: string | null;
  images: boolean;
  contextWindow: number;
  provider: { id: string; name: string };
};
export type HarnessAdapterProviders = {
  url: string;
  token: string;
  models: HarnessProviderModel[];
};
export interface HarnessModelProviders {
  models(): HarnessProviderModel[];
  adapterConfig(): HarnessAdapterProviders | undefined;
}
export type LaunchContext = {
  sessionId: string;
  sessionEnv: Record<string, string>;
  loopRole?: string;
};
export type AgentTarget = { target: Stream | AgentApp; kill?: () => void };
export type AgentDefinition = {
  id: string;
  name: string;
  configSchema: Record<string, unknown>;
  newSession?: Record<string, string>;
  promptCapabilities?: PromptCapabilities;
  steer?: boolean;
  providerModels?: () => HarnessProviderModel[];
  available?: () => boolean | Promise<boolean>;
  maxAhead?: number | (() => number | undefined);
  standby?: boolean;
  usesLoopRole?: boolean;
  sessionPlugins?: boolean;
  worktreeTools?: boolean;
  plugins?: PluginProvider;
  setup?: AgentSetupProvider;
  sessionArtifactDir?: (agentSessionId: string) => string | undefined;
  launch: (context?: LaunchContext) => Promise<AgentTarget>;
};
export type ProcessAgentOptions = Omit<AgentDefinition, "configSchema" | "launch"> & {
  configSchema?: Record<string, unknown>;
  command?: string[];
  inProcess?: (context: LaunchContext) => Promise<AgentTarget>;
  env: Record<string, string> | ((context: LaunchContext) => Record<string, string>);
  cwd?: string;
  log?: Logger;
};
export const processAgent = (options: ProcessAgentOptions): AgentDefinition => {
  const { command, inProcess, env: rawEnv, cwd, log, configSchema, ...rest } = options;
  return {
    ...rest,
    configSchema: configSchema ?? { type: "object", properties: {} },
    launch: async (ctx = { sessionId: "", sessionEnv: {} }) => {
      if (!command) {
        if (!inProcess)
          throw new Error(`Agent ${options.id} requires either command or inProcess launch`);
        return inProcess(ctx);
      }
      const env = typeof rawEnv === "function" ? rawEnv(ctx) : rawEnv;
      const proc = Bun.spawn(command, {
        ...compact({ env, cwd }),
        stdin: "pipe",
        stdout: "pipe",
        stderr: log ? "pipe" : "inherit",
      });
      if (log) {
        const pid = proc.pid;
        log.info("agent_process_started", { agent: options.id, pid });
        let [said, buf] = [0, ""];
        const emit = (line: string) => {
          if (!line.trim()) return;
          if (++said <= 200) log.warn("agent_stderr", { agent: options.id, pid, line });
          else if (said === 201)
            log.warn("agent_stderr_dropped", { agent: options.id, pid, after: 200 });
        };
        void pumpText((proc.stderr as ReadableStream<Uint8Array>).getReader(), (t) => {
          buf += t;
          for (let at = buf.indexOf("\n"); at !== -1; at = buf.indexOf("\n")) {
            emit(buf.slice(0, at));
            buf = buf.slice(at + 1);
          }
        }).then(() => buf && emit(buf));
        void proc.exited.then((code) =>
          (code === 0 || proc.killed ? log.info : log.warn).call(log, "agent_process_exited", {
            agent: options.id,
            pid,
            code,
            signal: proc.signalCode ?? undefined,
          }),
        );
      }
      const input = new WritableStream<Uint8Array>({
        write: (c) => {
          proc.stdin.write(c);
          proc.stdin.flush();
        },
        close: () => void proc.stdin.end(),
      });
      return { target: ndJsonStream(input, proc.stdout), kill: () => proc.kill() };
    },
  };
};
export const PROXY_ENV_NAMES =
  "HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY https_proxy http_proxy all_proxy no_proxy".split(" ");
export const AGENT_ENV = ["PATH", "LANG", "LC_ALL", "TERM", ...PROXY_ENV_NAMES];
export const HOST_HOME_AGENT_ENV = ["HOME", ...AGENT_ENV];
export const parseScutilProxy = (text: string): Record<string, string> => {
  const entry = (k: string) => new RegExp(`^\\s*${k}\\s*:\\s*(.+?)\\s*$`, "m").exec(text)?.[1];
  const url = (s: string, k: string) => {
    const [en, h, p] = [entry(`${k}Enable`), entry(`${k}Proxy`), entry(`${k}Port`)];
    return en === "1" && h ? `${s}://${h}${p ? `:${p}` : ""}` : undefined;
  };
  const [https, http, socks] = [url("http", "HTTPS"), url("http", "HTTP"), url("socks5", "SOCKS")];
  const out = compact({
    HTTPS_PROXY: https ?? http,
    HTTP_PROXY: http ?? https,
    ALL_PROXY: socks,
  }) as Record<string, string>;
  if (!Object.keys(out).length) return out;
  const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(text)?.[1] ?? "";
  const hosts = [...list.matchAll(/^\s*\d+\s*:\s*(.+?)\s*$/gm)].map((m) =>
    (m[1] ?? "").replace(/^\*\./, "."),
  );
  if (hosts.length > 0) out.NO_PROXY = hosts.join(",");
  return out;
};
let proxyCache: { at: number; env: Record<string, string> } | undefined;
export const systemProxyEnv = (): Record<string, string> => {
  if (process.platform !== "darwin") return {};
  const now = Date.now();
  if (proxyCache && now - proxyCache.at < 60_000) return proxyCache.env;
  const env =
    tryRun(() => {
      const r = Bun.spawnSync(["/usr/sbin/scutil", "--proxy"], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: 2000,
      });
      return r.exitCode === 0 ? parseScutilProxy(r.stdout.toString()) : {};
    }) ?? {};
  proxyCache = { at: now, env };
  return env;
};
export const systemProxyFill = (
  allowEnv: readonly string[],
  inherited: Record<string, string | undefined>,
  explicit: Record<string, string>,
  system: () => Record<string, string> = systemProxyEnv,
): Record<string, string> => {
  const allowed = new Set(allowEnv);
  const both = (n: string) => [n.toUpperCase(), n.toLowerCase()];
  const missing = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].filter(
    (n) =>
      both(n).some((s) => allowed.has(s)) &&
      !both(n).some((s) => inherited[s] !== undefined || explicit[s] !== undefined),
  );
  if (!missing.length) return {};
  const found = system();
  const out: Record<string, string> = {};
  for (const n of missing)
    if (found[n] !== undefined)
      for (const s of both(n)) if (allowed.has(s)) out[s] = found[n] as string;
  return out;
};
const PROTECTED =
  "cycle.db cycle.db-wal cycle.db-shm secrets.env providers.json gateway.json team-provider.json executor.token".split(
    " ",
  );
export const protectedFiles = (dataDir: string, extra: readonly string[] = []): string[] => {
  const paths = new Set<string>();
  for (const p of [...PROTECTED.map((n) => join(dataDir, n)), ...extra]) {
    paths.add(p);
    const real =
      tryRun(() => realpathSync(p)) ?? tryRun(() => join(realpathSync(dirname(p)), basename(p)));
    if (real) paths.add(real);
  }
  return [...paths];
};
export const agentProtectedFiles = (dataDir: string, executor?: { tokenFile?: string }): string[] =>
  protectedFiles(
    dataDir,
    executor
      ? [join(dataDir, "config.json"), ...(executor.tokenFile ? [executor.tokenFile] : [])]
      : [],
  );
export const hasSecrets = (dataDir: string): boolean =>
  tryRun(
    () =>
      Object.keys(parseSecretsFile(readFileSync(join(dataDir, "secrets.env"), "utf8"))).length > 0,
  ) ?? false;
export const executorOf = (config: unknown): { tokenFile?: string } | undefined => {
  const ex =
    typeof config === "object" && config !== null
      ? (config as { executor?: unknown }).executor
      : undefined;
  return typeof ex === "object" && ex !== null ? (ex as { tokenFile?: string }) : undefined;
};
export interface AgentRuntimeSettingsReader {
  fileError(): string | undefined;
  revisionOf(agent: string): number;
  overridesOf(agent: string): Record<string, AgentRuntimeValue>;
  effective<T extends Record<string, AgentRuntimeValue>>(
    agent: string,
    defaults: T,
    configValues: Partial<T>,
  ): { values: T; overrides: string[]; revision: number };
}
export const harnessEnv = (
  config: { allowEnv: readonly string[]; env: Record<string, string> },
  inherited: Record<string, string | undefined>,
  defaults: Record<string, string> = {},
): Record<string, string> => {
  const env = { ...defaults };
  for (const n of config.allowEnv)
    if (!Object.hasOwn(defaults, n) && inherited[n] !== undefined) env[n] = inherited[n] as string;
  return { ...env, ...systemProxyFill(config.allowEnv, inherited, config.env), ...config.env };
};
export type HarnessContext<TConfig = unknown> = {
  config: TConfig;
  dataDir: string;
  inherited: Record<string, string | undefined>;
  self?: string[];
  log?: Logger;
  agentSettings?: AgentRuntimeSettingsReader;
  providers?: HarnessModelProviders;
  protectedFiles?: () => string[];
  hasSecrets?: () => boolean;
};
export type HarnessCliContext<TConfig = unknown> = Pick<
  HarnessContext<TConfig>,
  "config" | "dataDir" | "inherited"
>;
export type Harness<TConfig = unknown> = {
  id: string;
  name: string;
  runAdapter: () => Promise<void>;
  binary?: string;
  companions?: string[];
  definition: (context: HarnessContext<TConfig>) => AgentDefinition;
  storageDir?: (context: HarnessCliContext<TConfig>) => string | undefined;
  cli?: {
    executable: (context?: HarnessCliContext<TConfig>) => string | undefined;
    env: (context: HarnessCliContext<TConfig>) => Record<string, string>;
    args?: string[];
    login: string[];
    directories?: string[];
    prepare?: (context: HarnessCliContext<TConfig>, env: Record<string, string>) => Promise<void>;
  };
};
export const isShellEnvName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
export const isSafeSessionEntryName = (sessionId: string): boolean =>
  /^[A-Za-z0-9-]+$/.test(sessionId);
export const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
export const formatShellExports = (variables: Record<string, string>): string =>
  Object.entries(variables)
    .filter(([name]) => isShellEnvName(name))
    .map(([name, value]) => `export ${name}=${shellSingleQuote(value)}\n`)
    .join("");
export const ensurePrivateModeDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
};
export const writePrivateFileAtomic = (file: string, text: string): void => {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
};
export const clearSessionEnvRoot = (root: string): void =>
  rmSync(root, { recursive: true, force: true });
export const writeSessionEnvFile = (
  dir: string,
  sessionId: string,
  variables: Record<string, string>,
): string | undefined => {
  if (!isSafeSessionEntryName(sessionId)) return undefined;
  const file = join(dir, `${sessionId}.sh`);
  const text = formatShellExports(variables);
  if (!text) {
    rmSync(file, { force: true });
    return undefined;
  }
  ensurePrivateModeDir(dir);
  writePrivateFileAtomic(file, text);
  return file;
};
