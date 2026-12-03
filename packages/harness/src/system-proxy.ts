export const PROXY_ENV_NAMES = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
];

export const AGENT_ENV = ["PATH", "LANG", "LC_ALL", "TERM", ...PROXY_ENV_NAMES];

export const HOST_HOME_AGENT_ENV = ["HOME", ...AGENT_ENV];

type Env = Record<string, string | undefined>;

const entry = (text: string, key: string): string | undefined =>
  new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, "m").exec(text)?.[1];

export const parseScutilProxy = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const url = (scheme: string, kind: string): string | undefined => {
    if (entry(text, `${kind}Enable`) !== "1") return undefined;
    const host = entry(text, `${kind}Proxy`);
    const port = entry(text, `${kind}Port`);
    if (host === undefined || host === "") return undefined;
    return `${scheme}://${host}${port === undefined ? "" : `:${port}`}`;
  };
  const https = url("http", "HTTPS");
  const http = url("http", "HTTP");
  const socks = url("socks5", "SOCKS");
  if (https) out.HTTPS_PROXY = https;
  if (http) out.HTTP_PROXY = http;
  if (socks) out.ALL_PROXY = socks;
  if (!out.HTTPS_PROXY && out.HTTP_PROXY) out.HTTPS_PROXY = out.HTTP_PROXY;
  if (!out.HTTP_PROXY && out.HTTPS_PROXY) out.HTTP_PROXY = out.HTTPS_PROXY;
  if (Object.keys(out).length === 0) return out;
  const list = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(text)?.[1];
  const hosts = [...(list ?? "").matchAll(/^\s*\d+\s*:\s*(.+?)\s*$/gm)].map((m) =>
    (m[1] ?? "").replace(/^\*\./, "."),
  );
  if (hosts.length > 0) out.NO_PROXY = hosts.join(",");
  return out;
};

let cached: { at: number; env: Record<string, string> } | undefined;
const CACHE_MS = 60_000;

export const systemProxyEnv = (): Record<string, string> => {
  if (process.platform !== "darwin") return {};
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.env;
  let env: Record<string, string> = {};
  try {
    const result = Bun.spawnSync(["/usr/sbin/scutil", "--proxy"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    if (result.exitCode === 0) env = parseScutilProxy(result.stdout.toString());
  } catch {}
  cached = { at: now, env };
  return env;
};

const spellings = (name: string): string[] => [name.toUpperCase(), name.toLowerCase()];

export const systemProxyFill = (
  allowEnv: readonly string[],
  inherited: Env,
  explicit: Record<string, string>,
  system: () => Record<string, string> = systemProxyEnv,
): Record<string, string> => {
  const allowed = new Set(allowEnv);
  const missing = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"].filter(
    (name) =>
      spellings(name).some((s) => allowed.has(s)) &&
      !spellings(name).some((s) => inherited[s] !== undefined || explicit[s] !== undefined),
  );
  if (missing.length === 0) return {};
  const found = system();
  const out: Record<string, string> = {};
  for (const name of missing) {
    const value = found[name];
    if (value === undefined) continue;
    for (const spelling of spellings(name)) if (allowed.has(spelling)) out[spelling] = value;
  }
  return out;
};
