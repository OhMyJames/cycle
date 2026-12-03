import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
export const TEST_KEYCHAIN_FILE_ENV = "CYCLE_TEST_KEYCHAIN_FILE";
export type HomeKeychainResult = "created" | "unlocked" | "skipped" | "failed";
export type HomeKeychainOptions = {
  platform?: NodeJS.Platform;
  run?: (args: string[], env: Record<string, string>) => number;
  realHome?: string;
};
const unlocked = new Set<string>();
const runSecurity = (args: string[], env: Record<string, string>): number =>
  Bun.spawnSync(["/usr/bin/security", ...args], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 10_000,
  }).exitCode ?? -1;
const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
export const ensureHomeKeychain = (
  home: string | undefined,
  opts: HomeKeychainOptions = {},
): HomeKeychainResult => {
  if ((opts.platform ?? process.platform) !== "darwin" || !home || !isAbsolute(home))
    return "skipped";
  let realHome = opts.realHome;
  if (!realHome)
    try {
      realHome = userInfo().homedir;
    } catch {}
  if (realHome && real(home) === real(realHome)) return "skipped";
  const [run, custom, env] = [
    opts.run ?? runSecurity,
    opts.run !== undefined,
    { HOME: home, PATH: "/usr/bin:/bin" },
  ];
  const kc = join(home, "Library", "Keychains", "login.keychain-db");
  try {
    if (existsSync(kc)) {
      const c = real(kc);
      if (!custom && unlocked.has(c)) return "unlocked";
      if (run(["unlock-keychain", "-p", "", kc], env) !== 0) return "failed";
      if (!custom) unlocked.add(c);
      return "unlocked";
    }
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true, mode: 0o700 });
    const tpl = !custom ? process.env[TEST_KEYCHAIN_FILE_ENV] : undefined;
    if (tpl && existsSync(tpl) && real(tpl) !== real(kc)) {
      symlinkSync(tpl, kc);
      unlocked.add(real(tpl));
      return "created";
    }
    if (
      run(["create-keychain", "-p", "", kc], env) !== 0 ||
      run(["set-keychain-settings", kc], env) !== 0
    )
      return "failed";
    if (!custom) unlocked.add(real(kc));
    return "created";
  } catch {
    return "failed";
  }
};
