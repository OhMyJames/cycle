import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = ["HOME", "PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"] as const;
const DELIVER = ["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"] as const;
const GH_ALLOWED = ["PATH", "GH_TOKEN", "GH_HOST"] as const;
const LOOP_GITCONFIG =
  "[user]\n\tname = Cycle Loop\n\temail = loop@cycle.local\n[safe]\n\tdirectory = *\n";
const READY_GITCONFIG = new Set<string>();
const READY_GH = new Set<string>();

type EnvSource = Record<string, string | undefined>;
export type GitDeliverAuth = { forge?: "github" | "gitlab"; repoUrl?: string; token?: string };

const pick = (source: EnvSource, names: readonly string[]): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of names) if (source[name] !== undefined) env[name] = source[name] as string;
  return env;
};

export const verifyEnv = (source: EnvSource): Record<string, string> => ({
  ...pick(source, BASE),
  CI: "1",
});
export const deliverEnv = (source: EnvSource): Record<string, string> => ({
  ...pick(source, BASE),
  ...pick(source, DELIVER),
});

export const ensureLoopGitConfig = (stateDir: string): string => {
  const path = join(stateDir, "gitconfig");
  if (READY_GITCONFIG.has(stateDir) && existsSync(path)) return path;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, LOOP_GITCONFIG, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  READY_GITCONFIG.add(stateDir);
  return path;
};

export const gitCleanEnv = (source: EnvSource, stateDir?: string): Record<string, string> => ({
  ...verifyEnv(source),
  GIT_CONFIG_NOSYSTEM: "1",
  ...(stateDir !== undefined ? { GIT_CONFIG_GLOBAL: ensureLoopGitConfig(stateDir) } : {}),
});

export const gitDeliverEnv = (
  source: EnvSource,
  stateDir?: string,
  auth?: GitDeliverAuth,
): Record<string, string> => ({
  ...deliverEnv(source),
  GIT_CONFIG_NOSYSTEM: "1",
  ...(stateDir !== undefined ? { GIT_CONFIG_GLOBAL: ensureLoopGitConfig(stateDir) } : {}),
  ...(auth?.token ? { LOOP_GIT_TOKEN: auth.token } : {}),
});

const hostFromRepoUrl = (repoUrl?: string): string | undefined => {
  if (!repoUrl?.startsWith("https://")) return undefined;
  try {
    const host = new URL(repoUrl).host;
    return /^[A-Za-z0-9.:-]+$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
};

export const gitDeliverAuthArgs = (source: EnvSource, auth?: GitDeliverAuth): string[] => {
  const explicitToken = Boolean(auth?.token);
  const envToken = Boolean(source.GH_TOKEN || source.GITHUB_TOKEN);
  if (!explicitToken && !envToken) return [];
  const rawHost = source.GH_HOST?.trim() ?? "";
  const host =
    hostFromRepoUrl(auth?.repoUrl) ?? (/^[A-Za-z0-9.:-]+$/.test(rawHost) ? rawHost : "github.com");
  const user = explicitToken && auth?.forge === "gitlab" ? "oauth2" : "x-access-token";
  const expr = explicitToken ? "$LOOP_GIT_TOKEN" : source.GH_TOKEN ? "$GH_TOKEN" : "$GITHUB_TOKEN";
  return [
    "-c",
    `credential.https://${host}.helper=`,
    "-c",
    `credential.https://${host}.helper=!f() { if [ "$1" = get ]; then printf "username=${user}\\npassword=%s\\n" "${expr}"; fi; }; f`,
  ];
};

export const ensureGhDirs = (stateDir: string): { cwd: string; configDir: string } => {
  const [cwd, configDir] = [join(stateDir, "gh-cwd"), join(stateDir, "gh")];
  if (!READY_GH.has(stateDir) || !existsSync(configDir) || !existsSync(cwd)) {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    READY_GH.add(stateDir);
  }
  return { cwd, configDir };
};

export const ghEnv = (source: EnvSource, stateDir: string): Record<string, string> => {
  const [{ configDir }, picked] = [ensureGhDirs(stateDir), pick(source, GH_ALLOWED)];
  if (picked.GH_TOKEN === undefined && source.GITHUB_TOKEN !== undefined)
    picked.GH_TOKEN = source.GITHUB_TOKEN;
  return { ...picked, GH_CONFIG_DIR: configDir };
};

export const GIT_SAFE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=ssh",
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=",
  "-c",
  "core.pager=cat",
  "-c",
  "core.quotePath=false",
  "-c",
  "protocol.ext.allow=never",
] as const;
