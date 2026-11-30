import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgySetupProvider } from "../../../apps/daemon/src/agent-setup.ts";
import { createAgyDefinition } from "../../../apps/daemon/src/agy-agent.ts";
import { ConfigSchema } from "../../../apps/daemon/src/config.ts";
import {
  ensureKeychain,
  type KeychainCommandRunner,
  type KeychainLogger,
  keychainPathFor,
} from "../src/keychain.ts";
import { AgyPlugins } from "../src/plugins.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

type RecordedCall = {
  command: readonly string[];
  env: Record<string, string>;
};

type LogEntry = {
  event: string;
  fields: Record<string, string | number | boolean | undefined | null> | undefined;
};

const makeLog = () => {
  const warnings: LogEntry[] = [];
  const log: KeychainLogger = {
    warn: (event, fields) => warnings.push({ event, fields }),
  };
  return { log, warnings };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("ensureKeychain (CYC-327)", () => {
  test("does not run any command or touch the filesystem on non-darwin platforms", async () => {
    const root = makeTemp("cycle-agy-keychain-nondarwin-");
    const home = join(root, "agy-home");
    const calls: RecordedCall[] = [];
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      return { code: 0, stdout: "", stderr: "" };
    };

    for (const platform of ["linux", "win32", "freebsd"] as const) {
      await ensureKeychain(home, { platform, run });
    }

    expect(calls).toEqual([]);
    expect(existsSync(join(home, "Library", "Keychains"))).toBe(false);
  });

  test("on darwin, does not recreate when login.keychain-db already exists and is the default keychain", async () => {
    const root = makeTemp("cycle-agy-keychain-existing-");
    const home = join(root, "agy-home");
    const keychainPath = keychainPathFor(home);
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
    writeFileSync(keychainPath, "placeholder-db");

    const calls: RecordedCall[] = [];
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      if (command[1] === "default-keychain" && command.length === 2) {
        return { code: 0, stdout: `    "${keychainPath}"\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const { log, warnings } = makeLog();
    await ensureKeychain(home, { platform: "darwin", run, log });

    expect(warnings).toEqual([]);
    expect(calls.map((c) => c.command)).toEqual([
      ["/usr/bin/security", "default-keychain"],
      ["/usr/bin/security", "list-keychains", "-s", keychainPath],
      ["/usr/bin/security", "unlock-keychain", "-p", "", keychainPath],
      ["/usr/bin/security", "set-keychain-settings", keychainPath],
    ]);
    expect(calls.some((c) => c.command.includes("create-keychain"))).toBe(false);
    expect(calls.some((c) => c.command[1] === "default-keychain" && c.command.includes("-s"))).toBe(
      false,
    );
    for (const call of calls) {
      expect(call.env.HOME).toBe(home);
      expect(call.env.HOME).not.toBe(process.env.HOME);
    }
  });

  test("on darwin, updates search list, default, unlocks, and updates settings without recreating when the file exists but is not default", async () => {
    const root = makeTemp("cycle-agy-keychain-notdefault-");
    const home = join(root, "agy-home");
    const keychainPath = keychainPathFor(home);
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
    writeFileSync(keychainPath, "placeholder-db");

    const calls: RecordedCall[] = [];
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      if (command[1] === "default-keychain" && command.length === 2) {
        return {
          code: 50,
          stdout: "",
          stderr: "security: SecKeychainCopyDefault: A default keychain could not be found.\n",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const { log, warnings } = makeLog();
    await ensureKeychain(home, { platform: "darwin", run, log });

    expect(warnings).toEqual([]);
    expect(calls.map((c) => c.command)).toEqual([
      ["/usr/bin/security", "default-keychain"],
      ["/usr/bin/security", "list-keychains", "-s", keychainPath],
      ["/usr/bin/security", "default-keychain", "-s", keychainPath],
      ["/usr/bin/security", "unlock-keychain", "-p", "", keychainPath],
      ["/usr/bin/security", "set-keychain-settings", keychainPath],
    ]);
    expect(calls.some((c) => c.command.includes("create-keychain"))).toBe(false);
    for (const call of calls) {
      expect(call.env.HOME).toBe(home);
    }
  });

  test("unlocks a locked existing keychain before calling set-keychain-settings and never leaks output (CYC-591)", async () => {
    const setupExisting = (prefix: string) => {
      const home = join(makeTemp(prefix), "agy-home");
      const keychainPath = keychainPathFor(home);
      mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
      writeFileSync(keychainPath, "placeholder-db");
      return { home, keychainPath };
    };

    const { home, keychainPath } = setupExisting("cycle-agy-keychain-locked-");
    let locked = true;
    const calls: RecordedCall[] = [];
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      if (command[1] === "default-keychain" && command.length === 2) {
        return { code: 0, stdout: `    "${keychainPath}"\n`, stderr: "" };
      }
      if (command[1] === "unlock-keychain") {
        expect(command).toEqual(["/usr/bin/security", "unlock-keychain", "-p", "", keychainPath]);
        locked = false;
        return { code: 0, stdout: "sensitive-unlock-stdout", stderr: "sensitive-unlock-stderr" };
      }
      if (command[1] === "set-keychain-settings") {
        // Simulate macOS blocking on a password modal and getting canceled when the keychain is locked.
        return {
          code: locked ? 128 : 0,
          stdout: "sensitive-settings-stdout",
          stderr: "sensitive-settings-stderr",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const { log, warnings } = makeLog();
    await ensureKeychain(home, { platform: "darwin", run, log });

    expect(locked).toBe(false);
    expect(warnings).toEqual([]);
    const commands = calls.map((c) => c.command);
    const unlockIndex = commands.findIndex((c) => c[1] === "unlock-keychain");
    const settingsIndex = commands.findIndex((c) => c[1] === "set-keychain-settings");
    expect(unlockIndex).toBeGreaterThan(-1);
    expect(settingsIndex).toBeGreaterThan(unlockIndex);

    // Even if set-keychain-settings fails after unlock, command stdout/stderr are never logged.
    const failCase = setupExisting("cycle-agy-keychain-settings-fail-");
    const failLog = makeLog();
    await expect(
      ensureKeychain(failCase.home, {
        platform: "darwin",
        log: failLog.log,
        run: async (command) => {
          if (command[1] === "default-keychain" && command.length === 2) {
            return { code: 0, stdout: `    "${failCase.keychainPath}"\n`, stderr: "" };
          }
          if (command[1] === "set-keychain-settings") {
            return {
              code: 36,
              stdout: "sensitive-settings-stdout",
              stderr: "sensitive-settings-stderr",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ).resolves.toBeUndefined();
    expect(failLog.warnings).toEqual([
      { event: "agy_keychain_failed", fields: { step: "set_keychain_settings", code: 36 } },
    ]);
    expect(JSON.stringify(failLog.warnings)).not.toContain("sensitive-");
  });

  test("aborts before set-keychain-settings when unlocking an existing keychain fails or throws (CYC-591)", async () => {
    const cases: Array<{
      prefix: string;
      onUnlock: () => Promise<{ code: number | null; stdout: string; stderr: string }>;
      expectedFields: Record<string, string | number>;
    }> = [
      {
        prefix: "cycle-agy-keychain-unlock-fail-code-",
        onUnlock: async () => ({
          code: 51,
          stdout: "sensitive-unlock-stdout",
          stderr: "sensitive-unlock-stderr",
        }),
        expectedFields: { step: "unlock_keychain", code: 51 },
      },
      {
        prefix: "cycle-agy-keychain-unlock-fail-throw-",
        onUnlock: async () => {
          throw new Error("unlock process failed");
        },
        expectedFields: { step: "unlock_keychain", reason: "unlock process failed" },
      },
    ];

    for (const { prefix, onUnlock, expectedFields } of cases) {
      const home = join(makeTemp(prefix), "agy-home");
      const keychainPath = keychainPathFor(home);
      mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
      writeFileSync(keychainPath, "placeholder-db");

      const calls: RecordedCall[] = [];
      const run: KeychainCommandRunner = async (command, { env }) => {
        calls.push({ command, env });
        if (command[1] === "default-keychain" && command.length === 2) {
          return { code: 0, stdout: `    "${keychainPath}"\n`, stderr: "" };
        }
        if (command[1] === "unlock-keychain") {
          return await onUnlock();
        }
        return { code: 0, stdout: "", stderr: "" };
      };

      const { log, warnings } = makeLog();
      await expect(ensureKeychain(home, { platform: "darwin", run, log })).resolves.toBeUndefined();

      expect(calls.some((c) => c.command[1] === "set-keychain-settings")).toBe(false);
      expect(warnings).toEqual([{ event: "agy_keychain_failed", fields: expectedFields }]);
      expect(JSON.stringify(warnings)).not.toContain("sensitive-unlock-");
    }
  });

  test("on darwin, creates Library/Keychains and runs create, settings, list-keychains, default-keychain, and unlock when missing", async () => {
    const root = makeTemp("cycle-agy-keychain-missing-");
    const home = join(root, "agy-home");
    const keychainPath = keychainPathFor(home);

    const calls: RecordedCall[] = [];
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      return { code: 0, stdout: "", stderr: "" };
    };

    const { log, warnings } = makeLog();
    await ensureKeychain(home, { platform: "darwin", run, log });

    expect(warnings).toEqual([]);
    expect(existsSync(join(home, "Library", "Keychains"))).toBe(true);
    expect(statSync(join(home, "Library", "Keychains")).mode & 0o777).toBe(0o700);
    expect(calls.map((c) => c.command)).toEqual([
      ["/usr/bin/security", "create-keychain", "-p", "", keychainPath],
      ["/usr/bin/security", "set-keychain-settings", keychainPath],
      ["/usr/bin/security", "list-keychains", "-s", keychainPath],
      ["/usr/bin/security", "default-keychain", "-s", keychainPath],
      ["/usr/bin/security", "unlock-keychain", "-p", "", keychainPath],
    ]);
    for (const call of calls) {
      expect(call.env.HOME).toBe(home);
      expect(call.env.HOME).not.toBe(process.env.HOME);
    }
  });

  test("refuses to touch the host HOME keychain when home matches hostHome (including trailing slash / symlink) (CYC-401)", async () => {
    const root = makeTemp("cycle-agy-keychain-hostguard-");
    const calls: RecordedCall[] = [];
    const { log, warnings } = makeLog();
    for (const candidate of [root, `${root}/`, join(root, ".")]) {
      await ensureKeychain(candidate, {
        platform: "darwin",
        hostHome: root,
        log,
        run: async (command, { env }) => {
          calls.push({ command, env });
          return { code: 0, stdout: "", stderr: "" };
        },
      });
    }
    expect(calls).toEqual([]);
    expect(warnings).toEqual([
      { event: "agy_keychain_skipped", fields: { reason: "host_home" } },
      { event: "agy_keychain_skipped", fields: { reason: "host_home" } },
      { event: "agy_keychain_skipped", fields: { reason: "host_home" } },
    ]);
  });

  test("coalesces concurrent ensureKeychain calls for the same isolated HOME (CYC-401)", async () => {
    const root = makeTemp("cycle-agy-keychain-concurrent-");
    const home = join(root, "agy-home");
    const calls: RecordedCall[] = [];
    let releaseFirst = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const run: KeychainCommandRunner = async (command, { env }) => {
      calls.push({ command, env });
      if (calls.length === 1) await gate;
      return { code: 0, stdout: "", stderr: "" };
    };

    const p1 = ensureKeychain(home, { platform: "darwin", run });
    const p2 = ensureKeychain(home, { platform: "darwin", run });
    releaseFirst();
    await Promise.all([p1, p2]);

    // Five steps for a single create sequence, not ten.
    expect(calls).toHaveLength(5);
  });

  test("never throws when any step returns a non-zero exit code or rejects, and logs without leaking output", async () => {
    // 1. Non-zero exit code at each step of the 5-step create sequence.
    for (const failAt of [0, 1, 2, 3, 4]) {
      const root = makeTemp(`cycle-agy-keychain-fail-code-${failAt}-`);
      const home = join(root, "agy-home");
      const { log, warnings } = makeLog();
      let step = 0;
      const run: KeychainCommandRunner = async () => {
        const current = step++;
        if (current === failAt) {
          return {
            code: 48,
            stdout: "sensitive-stdout-should-not-be-logged",
            stderr: "sensitive-stderr-should-not-be-logged",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      };

      await expect(ensureKeychain(home, { platform: "darwin", run, log })).resolves.toBeUndefined();
      expect(step).toBe(failAt + 1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.event).toBe("agy_keychain_failed");
      expect(JSON.stringify(warnings)).not.toContain("sensitive-stdout");
      expect(JSON.stringify(warnings)).not.toContain("sensitive-stderr");
    }

    // 2. Runner throws at each step of the 5-step create sequence.
    for (const failAt of [0, 1, 2, 3, 4]) {
      const root = makeTemp(`cycle-agy-keychain-fail-throw-${failAt}-`);
      const home = join(root, "agy-home");
      const { log, warnings } = makeLog();
      let step = 0;
      const run: KeychainCommandRunner = async () => {
        const current = step++;
        if (current === failAt) {
          throw new Error(`boom at ${current}`);
        }
        return { code: 0, stdout: "", stderr: "" };
      };

      await expect(ensureKeychain(home, { platform: "darwin", run, log })).resolves.toBeUndefined();
      expect(step).toBe(failAt + 1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.event).toBe("agy_keychain_failed");
    }

    // 3. Runner throws when reading default-keychain for an existing file.
    {
      const root = makeTemp("cycle-agy-keychain-existing-throw-");
      const home = join(root, "agy-home");
      mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
      writeFileSync(keychainPathFor(home), "placeholder-db");
      const { log, warnings } = makeLog();
      await expect(
        ensureKeychain(home, {
          platform: "darwin",
          log,
          run: async () => {
            throw new Error("security ENOENT");
          },
        }),
      ).resolves.toBeUndefined();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.fields?.step).toBe("default_keychain_read");
    }

    // 4. mkdir fails (regular file blocks Library directory).
    {
      const root = makeTemp("cycle-agy-keychain-mkdir-fail-");
      const home = join(root, "agy-home");
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "Library"), "not-a-directory");
      const { log, warnings } = makeLog();
      let called = false;
      await expect(
        ensureKeychain(home, {
          platform: "darwin",
          log,
          run: async () => {
            called = true;
            return { code: 0, stdout: "", stderr: "" };
          },
        }),
      ).resolves.toBeUndefined();
      expect(called).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.fields?.step).toBe("mkdir");
    }
  });
});

describe("agy-agent launch integrates ensureKeychain (CYC-327)", () => {
  test("calls ensureKeychain with agy's isolated HOME before launching agy on darwin", async () => {
    const dataDir = makeTemp("cycle-agy-launch-keychain-");
    const hostHome = "/Users/real-host-user-must-not-be-used";
    const expectedHome = join(dataDir, "agy");
    const markerFile = join(dataDir, "adapter-started");

    const keychainHomes: string[] = [];
    const securityCalls: RecordedCall[] = [];
    let adapterAlreadyStartedDuringKeychain = false;

    const fakeRunner: KeychainCommandRunner = async (command, { env }) => {
      securityCalls.push({ command, env });
      return { code: 0, stdout: "", stderr: "" };
    };

    const def = createAgyDefinition(
      {
        config: ConfigSchema.parse({}),
        dataDir,
        inherited: { PATH: "/usr/bin:/bin", HOME: hostHome },
        self: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "started")`,
        ],
      },
      {
        ensureKeychain: async (home, opts) => {
          adapterAlreadyStartedDuringKeychain = existsSync(markerFile);
          keychainHomes.push(home);
          await ensureKeychain(home, { ...opts, platform: "darwin", run: fakeRunner });
        },
      },
    );

    const launched = await def.launch({ sessionId: "test-session", sessionEnv: {} });
    try {
      expect(adapterAlreadyStartedDuringKeychain).toBe(false);
      expect(keychainHomes).toEqual([expectedHome]);
      expect(securityCalls.map((c) => c.command)).toEqual([
        ["/usr/bin/security", "create-keychain", "-p", "", keychainPathFor(expectedHome)],
        ["/usr/bin/security", "set-keychain-settings", keychainPathFor(expectedHome)],
        ["/usr/bin/security", "list-keychains", "-s", keychainPathFor(expectedHome)],
        ["/usr/bin/security", "default-keychain", "-s", keychainPathFor(expectedHome)],
        ["/usr/bin/security", "unlock-keychain", "-p", "", keychainPathFor(expectedHome)],
      ]);
      for (const call of securityCalls) {
        expect(call.env.HOME).toBe(expectedHome);
        expect(call.env.HOME).not.toBe(hostHome);
      }
    } finally {
      launched.kill?.();
    }
  });

  test("passes custom config.agy.home to ensureKeychain and still launches when keychain setup fails", async () => {
    const dataDir = makeTemp("cycle-agy-launch-custom-");
    const customHome = join(dataDir, "custom-agy-home");
    const hostHome = "/Users/real-host-user-must-not-be-used";
    const seenHomes: string[] = [];

    const def = createAgyDefinition(
      {
        config: ConfigSchema.parse({ agy: { home: customHome } }),
        dataDir,
        inherited: { PATH: "/usr/bin:/bin", HOME: hostHome },
        self: [process.execPath, "-e", ""],
      },
      {
        ensureKeychain: async (home, opts) => {
          seenHomes.push(home);
          await ensureKeychain(home, {
            ...opts,
            platform: "darwin",
            run: async () => {
              throw new Error("security unavailable");
            },
          });
        },
      },
    );

    const launched = await def.launch({ sessionId: "test-session-2", sessionEnv: {} });
    try {
      expect(seenHomes).toEqual([customHome]);
      expect(launched.target).toBeDefined();
    } finally {
      launched.kill?.();
    }
  });

  test("AgyPlugins, createAgySetupProvider, and createAgyDefinition wire prepareKeychain before running agy commands (CYC-401)", async () => {
    const root = makeTemp("cycle-agy-entrypoints-");
    const agyHome = join(root, "agy");
    const events: string[] = [];

    const plugins = new AgyPlugins({
      executable: () => "/fake/agy",
      env: { PATH: "/usr/bin:/bin", HOME: agyHome },
      cwd: join(root, "plugins"),
      prepareKeychain: async (home) => {
        events.push(`plugins:prepare:${home}`);
      },
      run: async () => {
        events.push("plugins:run");
        return { code: 0, stdout: "[]", stderr: "", timedOut: false };
      },
    });
    expect(await plugins.installed()).toEqual([]);

    const fakeBin = join(root, "agy-bin");
    writeFileSync(fakeBin, "#!/bin/sh\necho 1.5.17\n");
    chmodSync(fakeBin, 0o755);
    const setup = createAgySetupProvider({
      config: ConfigSchema.parse({}).agy,
      dataDir: root,
      inherited: { PATH: "/usr/bin:/bin", HOME: "/Users/real-host" },
      env: () => ({ PATH: "/usr/bin:/bin", HOME: agyHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }),
      locateBinary: () => ({ source: "path", path: fakeBin }),
      prepareKeychain: async (home) => {
        events.push(`setup:prepare:${home}`);
      },
      runCommand: async (command) => {
        if (command[1] === "--version") {
          return { exitCode: 0, stdout: "1.5.17\n", stderr: "", timedOut: false };
        }
        events.push("setup:models");
        return { exitCode: 0, stdout: "models ok\n", stderr: "", timedOut: false };
      },
      startCodeAuth: async () => {
        events.push("setup:login");
        return {
          authorizationUrl: "https://accounts.google.com/o/oauth2/auth",
          completed: Promise.resolve({ ok: true }),
          cancel: () => {},
        };
      },
      logoutAcp: async () => {
        events.push("setup:logout");
      },
    });

    const auth = await setup.readAuth({ forceRefresh: true });
    expect(auth.state).toBe("signed_in");
    await setup.authDriver?.start("code");
    await setup.authDriver?.logout?.();

    expect(events).toEqual([
      `plugins:prepare:${agyHome}`,
      "plugins:run",
      `setup:prepare:${agyHome}`,
      "setup:models",
      `setup:prepare:${agyHome}`,
      "setup:login",
      `setup:prepare:${agyHome}`,
      "setup:logout",
    ]);

    // Verify `createAgyDefinition` itself wires `ensureKeychain` into both `plugins` and `setup`.
    const defData = makeTemp("cycle-agy-def-wire-");
    const defBin = join(defData, "fake-agy");
    writeFileSync(
      defBin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.5.17"; exit 0; fi\nif [ "$1" = "plugin" ]; then echo "[]"; exit 0; fi\necho "models ok"\n',
    );
    chmodSync(defBin, 0o755);
    const wiredCalls: Array<{ home: string; hostHome: string | undefined }> = [];
    const def = createAgyDefinition(
      {
        config: ConfigSchema.parse({ agy: { executable: defBin } }),
        dataDir: defData,
        inherited: { PATH: "/usr/bin:/bin", HOME: "/Users/real-host" },
        self: [process.execPath, "-e", ""],
      },
      {
        ensureKeychain: async (home, opts) => {
          wiredCalls.push({ home, hostHome: opts?.hostHome });
        },
      },
    );
    await def.plugins?.snapshot();
    await def.setup?.readAuth({ forceRefresh: true });
    expect(wiredCalls).toEqual([
      { home: join(defData, "agy"), hostHome: "/Users/real-host" },
      { home: join(defData, "agy"), hostHome: "/Users/real-host" },
    ]);
  });
});
