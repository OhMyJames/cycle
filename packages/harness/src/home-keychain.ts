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

const SECURITY = "/usr/bin/security";
const unlockedKeychains = new Set<string>();

const runSecurity = (args: string[], env: Record<string, string>): number => {
  const proc = Bun.spawnSync([SECURITY, ...args], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: 10_000,
  });
  return proc.exitCode ?? -1;
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const accountHome = (): string | undefined => {
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
};

export const ensureHomeKeychain = (
  home: string | undefined,
  options: HomeKeychainOptions = {},
): HomeKeychainResult => {
  if ((options.platform ?? process.platform) !== "darwin") return "skipped";
  if (!home || !isAbsolute(home)) return "skipped";
  const realHome = options.realHome ?? accountHome();
  if (realHome && real(home) === real(realHome)) return "skipped";
  const run = options.run ?? runSecurity;
  const customRun = options.run !== undefined;
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const keychain = join(home, "Library", "Keychains", "login.keychain-db");
  try {
    if (existsSync(keychain)) {
      const canonical = real(keychain);
      if (!customRun && unlockedKeychains.has(canonical)) return "unlocked";
      if (run(["unlock-keychain", "-p", "", keychain], env) !== 0) return "failed";
      if (!customRun) unlockedKeychains.add(canonical);
      return "unlocked";
    }
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true, mode: 0o700 });
    const testTemplate = !customRun ? process.env[TEST_KEYCHAIN_FILE_ENV] : undefined;
    if (
      testTemplate !== undefined &&
      testTemplate !== "" &&
      existsSync(testTemplate) &&
      real(testTemplate) !== real(keychain)
    ) {
      symlinkSync(testTemplate, keychain);
      unlockedKeychains.add(real(testTemplate));
      return "created";
    }
    if (run(["create-keychain", "-p", "", keychain], env) !== 0) return "failed";
    if (run(["set-keychain-settings", keychain], env) !== 0) return "failed";
    if (!customRun) unlockedKeychains.add(real(keychain));
    return "created";
  } catch {
    return "failed";
  }
};
