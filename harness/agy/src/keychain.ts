import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type KeychainCommandResult = { code: number | null; stdout: string; stderr: string };
export type KeychainCommandRunner = (
  command: readonly string[],
  options: { env: Record<string, string> },
) => Promise<KeychainCommandResult>;
export type KeychainLogger = {
  warn: (
    event: string,
    fields?: Record<string, string | number | boolean | undefined | null>,
  ) => void;
};
export type EnsureKeychainOptions = {
  run?: KeychainCommandRunner;
  platform?: NodeJS.Platform;
  hostHome?: string | undefined;
  log?: KeychainLogger;
};

export const keychainPathFor = (home: string): string =>
  join(home, "Library", "Keychains", "login.keychain-db");

const inFlight = new Map<string, Promise<void>>();
const settled = new Set<string>();

const defaultRunner: KeychainCommandRunner = async (command, { env }) => {
  const proc = Bun.spawn([...command], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, 10_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: timedOut ? null : code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

const canonicalPath = (path: string): string => {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const p = dirname(abs);
    return p === abs ? abs : join(canonicalPath(p), abs.slice(p.length).replace(/^[/\\]+/, ""));
  }
};
const samePath = (a: string, b: string): boolean =>
  a === b || resolve(a) === resolve(b) || canonicalPath(a) === canonicalPath(b);

export const ensureKeychain = async (
  home: string,
  options: EnsureKeychainOptions = {},
): Promise<void> => {
  if ((options.platform ?? process.platform) !== "darwin") return;
  if (!home || !isAbsolute(home))
    return void options.log?.warn("agy_keychain_skipped", { reason: "invalid_home" });
  const hostHome = options.hostHome ?? process.env.HOME ?? homedir();
  if (hostHome && samePath(home, hostHome))
    return void options.log?.warn("agy_keychain_skipped", { reason: "host_home" });
  const [kc, key] = [keychainPathFor(home), keychainPathFor(canonicalPath(home))];
  if (options.run === undefined && settled.has(key) && existsSync(kc)) return;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const task = runKeychainSetup(home, kc, options, key).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  return task;
};

const runKeychainSetup = async (
  home: string,
  kc: string,
  opts: EnsureKeychainOptions,
  key: string,
) => {
  const [run, env] = [opts.run ?? defaultRunner, { HOME: home, PATH: "/usr/bin:/bin" }];
  const exec = (step: string, args: readonly string[]) =>
    run(["/usr/bin/security", ...args], { env }).catch((e) => {
      opts.log?.warn("agy_keychain_failed", {
        step,
        reason: e instanceof Error ? e.message : String(e),
      });
      return undefined;
    });
  const ok = async (step: string, args: readonly string[]) => {
    const res = await exec(step, args);
    if (res && res.code === 0) return true;
    if (res) opts.log?.warn("agy_keychain_failed", { step, code: res.code ?? -1 });
    return false;
  };
  if (existsSync(kc)) {
    const check = await exec("default_keychain_read", ["default-keychain"]);
    if (!check) return;
    const t = check.code === 0 ? check.stdout.trim() : "";
    const cur = t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
    if (!(await ok("list_keychains_set", ["list-keychains", "-s", kc]))) return;
    if (
      (!cur || !samePath(cur, kc)) &&
      !(await ok("default_keychain_set", ["default-keychain", "-s", kc]))
    )
      return;
    if (!(await ok("unlock_keychain", ["unlock-keychain", "-p", "", kc]))) return;
    if (
      (await ok("set_keychain_settings", ["set-keychain-settings", kc])) &&
      opts.run === undefined
    )
      settled.add(key);
    return;
  }
  try {
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true, mode: 0o700 });
  } catch (e) {
    return void opts.log?.warn("agy_keychain_failed", {
      step: "mkdir",
      reason: e instanceof Error ? e.message : String(e),
    });
  }
  const steps: readonly [string, readonly string[]][] = [
    ["create_keychain", ["create-keychain", "-p", "", kc]],
    ["set_keychain_settings", ["set-keychain-settings", kc]],
    ["list_keychains_set", ["list-keychains", "-s", kc]],
    ["default_keychain_set", ["default-keychain", "-s", kc]],
    ["unlock_keychain", ["unlock-keychain", "-p", "", kc]],
  ];
  for (const [step, args] of steps) if (!(await ok(step, args))) return;
  if (opts.run === undefined) settled.add(key);
};
