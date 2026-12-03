import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { posthogSink } from "@cycle/analytics/posthog";
import { app, safeStorage } from "electron";
import { CONTRACT_MAJOR } from "../shared/contract.ts";
import { POSTHOG_HOST } from "../shared/posthog.ts";
import { RELEASE_REPO } from "../shared/release.ts";
import { ssoClientFor } from "./account.ts";
import { accountStoreFor } from "./account-store.ts";
import * as An from "./analytics.ts";
import { startApp, stayInBackground } from "./app.ts";
import { managedDaemonDir, seedAndReport } from "./daemon-home.ts";
import { localHome } from "./home.ts";
import { BUILD_FILE, bundledDaemonDir, daemonCommand, loginShellPath } from "./layout.ts";
import { filePreferencesStore } from "./preferences.ts";
import { stopRefusal } from "./stop-refused.ts";
import { verifySignature } from "./ui-crypto.ts";
import { UI_KEYS } from "./ui-keys.ts";
import { createUiStore } from "./ui-store.ts";
import { SWAP_SCRIPT, type Swap, verifySameTeam } from "./updater.ts";
import { fileFrameStore } from "./window-frame.ts";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const hidden = env.CYCLE_TEST_HIDDEN_WINDOW === "1";
if (hidden) stayInBackground();
const packaged = existsSync(join(here, "..", BUILD_FILE));
if (env.CYCLE_USER_DATA) app.setPath("userData", env.CYCLE_USER_DATA);
if (env.CYCLE_SSO_ISSUER || env.CYCLE_USER_DATA) app.commandLine.appendSwitch("use-mock-keychain");

const run = (prog: string, args: string[], timeout: number, e?: Record<string, string>) =>
  new Promise<string>((done, fail) =>
    execFile(prog, args, { timeout, encoding: "utf8", ...(e ? { env: e } : {}) }, (err, out) =>
      err ? fail(err) : done(out),
    ),
  );

type BuildInfo = {
  version: string;
  platform: string;
  arch: string;
  contract?: number;
  uiVersion?: number;
  daemonVersion?: string;
  posthogKey?: string;
  posthogHost?: string;
};
const buildInfo = (): BuildInfo | undefined =>
  packaged
    ? (JSON.parse(readFileSync(join(here, "..", BUILD_FILE), "utf8")) as BuildInfo)
    : undefined;

const loopbackHttp = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname)
      ? u.origin
      : undefined;
  } catch {
    return undefined;
  }
};

const listening = (socket: string): Promise<boolean> =>
  new Promise((r) => {
    const p = connect(socket);
    const done = (up: boolean) => {
      p.destroy();
      r(up);
    };
    p.once("connect", () => done(true))
      .once("error", () => done(false))
      .setTimeout(2_000, () => done(false));
  });

const copyDaemonFolder = async (from: string, to: string): Promise<void> => {
  if (process.platform === "darwin") {
    await run("/bin/cp", ["-c", "-R", from, to], 120_000).catch(async () => {
      await rm(to, { recursive: true, force: true });
      await run("/bin/cp", ["-R", from, to], 300_000);
    });
    await run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", to], 60_000).catch(() => "");
  } else await run("/bin/cp", ["-R", from, to], 300_000);
};

const dittoExtract = (zip: string, into: string) =>
  run("/usr/bin/ditto", ["-x", "-k", zip, into], 300_000).then(() => {});

const interfaceOptions = (userData: string, info: BuildInfo | undefined) => {
  const contract = info?.contract ?? CONTRACT_MAJOR;
  let testKeys: Record<string, string> = {};
  if (!packaged && env.CYCLE_UI_KEYS) {
    try {
      testKeys = JSON.parse(env.CYCLE_UI_KEYS) as Record<string, string>;
    } catch {}
  }
  const [keys, bundledVersion, lb] = [
    { ...UI_KEYS, ...testKeys },
    info?.uiVersion ?? 0,
    !packaged ? loopbackHttp(env.CYCLE_UI_URL) : undefined,
  ];
  if (!packaged && !lb) return {};
  const verify = (bytes: Uint8Array, sig: string, keyId: string) =>
    verifySignature(bytes, sig, keyId, keys);
  const log = (m: string) => console.warn(`[interface] ${m}`);
  return {
    interface: {
      store: createUiStore({ root: join(userData, "ui"), verify, bundledVersion, contract, log }),
      bundledVersion,
      ...(!packaged && Number(env.CYCLE_UI_BOOT_MS) > 0
        ? { bootMs: Number(env.CYCLE_UI_BOOT_MS) }
        : {}),
      updater: {
        contract,
        hasKeys: Object.keys(keys).length > 0,
        verify,
        repo: RELEASE_REPO,
        ...(lb ? { baseUrl: `${lb}/` } : {}),
        fetch,
        extract: dittoExtract,
        log,
      },
    },
  };
};

const updateDeps = (
  daemon: string[],
  localEnv: Record<string, string>,
  dataRoot: string,
  info: BuildInfo | undefined,
) => {
  const lb = loopbackHttp(env.CYCLE_UPDATE_URL);
  const codesign = (args: string[]) =>
    new Promise<string>((done, fail) =>
      execFile("/usr/bin/codesign", args, { encoding: "utf8" }, (err, out, serr) =>
        err ? fail(err) : done(`${out}${serr}`),
      ),
    );
  return {
    current: info ?? { version: "0.0.0", platform: process.platform, arch: process.arch },
    appPath: resolve(here, "../../../.."),
    repo: RELEASE_REPO,
    fetch,
    ...(lb ? { apiBase: lb, assetPrefix: `${lb}/dl/` } : {}),
    disabled:
      packaged && process.platform === "darwin"
        ? undefined
        : "Updates are for the installed macOS app.",
    extract: dittoExtract,
    verifyBundle: verifySameTeam(codesign),
    log: (m: string) => console.warn(`[update] ${m}`),
    handOff: async (swap: Swap) => {
      const pid = Number(
        (await readFile(join(dataRoot, "daemon.pid"), "utf8").catch(() => "")).trim(),
      );
      const prog =
        Number.isInteger(pid) && pid > 0
          ? await run("/bin/ps", ["-o", "comm=", "-p", String(pid)], 5_000).catch(() => "")
          : "";
      if (prog.trim().startsWith(`${swap.appPath}/`)) {
        try {
          await run(daemon[0] ?? "", [...daemon.slice(1), "stop"], 20_000, localEnv);
        } catch (e) {
          const refused = stopRefusal(e);
          throw refused === undefined ? e : new Error(refused);
        }
      }
      const args = [
        "-c",
        SWAP_SCRIPT,
        "cycle-swap",
        String(process.pid),
        swap.appPath,
        swap.newApp,
        swap.oldApp,
        swap.staging,
        "/usr/bin/open",
      ];
      const h = spawn("/bin/sh", args, { detached: true, stdio: "ignore" });
      await new Promise<void>((res, rej) => h.once("error", rej).once("spawn", res));
      h.unref();
    },
  };
};

const main = async () => {
  const path =
    packaged && process.platform === "darwin" ? await loginShellPath(env.SHELL, run) : undefined;
  const dataHome = localHome({ packaged, env, home: homedir() });
  const dataRoot = dataHome ?? join(homedir(), ".cycle");
  let daemon = daemonCommand({
    here,
    env,
    platform: process.platform,
    arch: process.arch,
    exists: existsSync,
    managedDir: managedDaemonDir(dataRoot),
  });
  const localEnv: Record<string, string> = {
    PATH: path ?? env.PATH ?? "",
    ...Object.fromEntries(
      (["HOME", "LANG", "SHELL", "USER", "LOGNAME"] as const).flatMap((k) =>
        env[k] !== undefined ? [[k, env[k]]] : [],
      ),
    ),
    ...(dataHome !== undefined ? { CYCLE_HOME: dataHome } : {}),
    ...(env.CYCLE_DAEMON_UPDATES === "off" ? { CYCLE_DAEMON_UPDATES: "off" } : {}),
  };
  const info = buildInfo();
  const project = An.optedOutByEnvironment(env) ? undefined : An.projectOf(info, env);
  const userData = app.getPath("userData");
  const analytics = await An.startAnalytics({
    store: An.fileAnalyticsStore(join(userData, "analytics.json")),
    sink: project
      ? () => posthogSink({ apiKey: project.key, host: project.host ?? POSTHOG_HOST })
      : undefined,
    context: {
      app_version: info?.version ?? "dev",
      platform: process.platform,
      arch: process.arch,
    },
    onDrop: (n, r) => console.warn(`[analytics] ${n} not sent: ${r}`),
  });
  if (packaged && info?.daemonVersion) {
    const seeded = await seedAndReport(
      {
        bundledDir: bundledDaemonDir(here),
        bundledVersion: info.daemonVersion,
        managedDir: managedDaemonDir(dataRoot),
        versionOf: (dir) =>
          run(join(dir, "cycle"), ["version"], 15_000, localEnv).then(
            (o) => o.trim(),
            () => undefined,
          ),
        running: () => listening(join(dataRoot, "daemon.sock")),
        copy: copyDaemonFolder,
      },
      (n, p) => analytics.analytics.track(n, p),
      (m) => console.warn(`[daemon] ${m}`),
    );
    if (seeded === "failed") daemon = [join(bundledDaemonDir(here), "cycle")];
  } else if (packaged) daemon = [join(bundledDaemonDir(here), "cycle")];

  const sso = ssoClientFor(env);
  const { store: accountStore } = accountStoreFor({
    packaged,
    test: sso.test,
    userData,
    sealer: {
      available: () => safeStorage.isEncryptionAvailable(),
      seal: (t) => safeStorage.encryptString(t),
      open: (s) => safeStorage.decryptString(s),
    },
  });
  await startApp({
    account: { client: sso.client, store: accountStore },
    analytics,
    preferences: filePreferencesStore(join(userData, "preferences.json")),
    ...(hidden ? {} : { windowFrame: fileFrameStore(join(userData, "window-frame.json")) }),
    rendererDir: join(here, "renderer"),
    preloadPath: join(here, "preload.cjs"),
    localDaemon: { dataDir: dataRoot, daemon },
    localEnv,
    loop: { oldKeyFile: join(userData, "itsaplan-key"), chatCwd: join(dataRoot, "ticket-chat") },
    update: updateDeps(daemon, localEnv, dataRoot, info),
    ...interfaceOptions(userData, info),
    ...(hidden ? { show: false } : {}),
  });
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
