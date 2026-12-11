// The packaged app, as a user's machine would run it: assembled by scripts/package.ts (or given, in
// CYCLE_PACKAGED_APP, as the workflow does for the bundle it just built), started with a bare
// environment (no bun or node on PATH, no repository). It must find the daemon and Claude inside
// itself, start the daemon, and show a window that is connected to it.
//
// The window is read over the DevTools protocol, which Electron serves when asked
// (--remote-debugging-port): the page's own location indicator has to say "connected", and the page has to be locked
// down (its CSP, no Node, only the bridge's methods).
// Linux (under xvfb) and macOS run the same test; what differs is only where the executable is.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHomeKeychain } from "../../../../packages/harness/src/home-keychain.ts";
import { packageApp } from "../../scripts/package.ts";
import { AGENT_BINS } from "../../src/main/layout.ts";
import { evaluate } from "./cdp.ts";
import { packagedReady, packagedRun } from "./packaged-ready.ts";
import { signedIn } from "./signed-in.ts";

const linux = process.platform === "linux";
const mac = process.platform === "darwin";
const decision = packagedRun(process.env, packagedReady());
if (decision.action === "skip") {
  console.log(`Skipping packaged integration test: ${decision.reason}`);
}

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cv1-packaged-"));
  // The agents get this as HOME and keep keys with `security`: without a keychain, a window on the screen.
  ensureHomeKeychain(root);
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Where the pieces are, for an app that was built here or one that was handed in. */
const locate = () => {
  const given = process.env.CYCLE_PACKAGED_APP;
  if (given === undefined) return packageApp(join(root, "build"));
  const appDir = mac ? join(given, "Contents/Resources/app") : join(given, "resources/app");
  const executable = mac ? join(given, "Contents/MacOS/Electron") : join(given, "cycle");
  return { app: given, appDir, executable, version: "" };
};

test.skipIf(decision.action === "skip")(
  "the packaged app starts the daemon it carries from a folder of its own, and its window connects to it",
  async () => {
    if (decision.action === "fail") {
      throw new Error(decision.reason);
    }
    const packaged = locate();
    expect(existsSync(join(packaged.appDir, "build.json"))).toBe(true);
    for (const bin of AGENT_BINS) expect(existsSync(join(packaged.appDir, bin))).toBe(true);

    const data = join(root, "data");
    const port = 20000 + Math.floor(Math.random() * 20000);
    const flags = [
      "--no-sandbox", // the test machine has no setuid chrome-sandbox; the window itself stays sandboxed
      "--disable-gpu",
      "--use-mock-keychain", // Electron's own secrets stay out of the test HOME's keychain
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${join(root, "electron")}`,
    ];
    // Signed in already, to a stand-in on this machine: the sign-in page is not what this test is about.
    const sso = await signedIn(join(root, "electron"));
    const proc = Bun.spawn(
      linux ? ["xvfb-run", "-a", packaged.executable, ...flags] : [packaged.executable, ...flags],
      {
        // The packaged app carries the real project key: a test must say that nothing is to be reported.
        // On a Mac the window is hidden, so that it does not take the person's focus: it is read over DevTools, not looked
        // at. Under xvfb nobody's focus is there to take, and the window is shown as it is for a user.
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          CYCLE_HOME: data,
          CYCLE_DAEMON_UPDATES: "off",
          CYCLE_ANALYTICS: "off",
          ...sso.env,
          ...(mac ? { CYCLE_TEST_HIDDEN_WINDOW: "1" } : {}),
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      // The window says it is connected: the page, the main process and the bundled daemon, together.
      const started = Date.now();
      let state: unknown;
      for (;;) {
        state = await evaluate(
          port,
          // A location that is connected is not shown in the sidebar's list of locations that are apart (only one that is not is),
          // so the window says it by the button that starts a session being usable: it is while some location is connected.
          "document.querySelector('button[title^=\"New session\"]')?.disabled === false ? 'connected' : null",
        ).catch(() => undefined);
        if (state === "connected") break;
        if (Date.now() - started > 45_000) {
          throw new Error(`the window never said connected (last: ${String(state)})`);
        }
        await Bun.sleep(250);
      }
      // The page is locked down, as the preload and the main process leave it: what Electron alone decides, and so what
      // the tests in a browser (web.integration.ts) cannot show.
      const page = (await evaluate(
        port,
        `({
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null,
          nodeRequire: typeof require,
          nodeProcess: typeof process,
          ipcRenderer: typeof window.ipcRenderer,
          bridgeKeys: Object.keys(window.cycle).sort(),
        })`,
      )) as Record<string, unknown>;
      expect(page.csp).toContain("default-src 'none'");
      expect(page.csp).toContain("connect-src 'none'");
      expect(page.nodeRequire).toBe("undefined");
      expect(page.nodeProcess).toBe("undefined");
      expect(page.ipcRenderer).toBe("undefined");
      // The bridge has these methods and nothing else. Written out on purpose: a method added to the bridge is something
      // more the page can do, and has to be added here, where a review sees it.
      expect(page.bridgeKeys).toEqual(
        [
          "account",
          "ackReturn",
          "addConnector",
          "addPluginSource",
          "availablePlugins",
          "installPlugin",
          "listPlugins",
          "refreshPluginSources",
          "removePluginSource",
          "setPluginEnabled",
          "uninstallPlugin",
          "updatePlugin",
          "agentDefaults",
          "agents",
          "analytics",
          "answerForm",
          "answerPermission",
          "archiveSession",
          "attachTerminal",
          "authorizeConnector",
          "cancel",
          "cancelConnectorAuth",
          "cancelSignIn",
          "checkForUpdate",
          "chooseDirectory",
          "closeTerminal",
          "connect",
          "copyText",
          "copyImage",
          "browserLoad",
          "browserBack",
          "browserForward",
          "browserShow",
          "browserState",
          "saveImage",
          "createSession",
          "createTerminal",
          "deleteSession",
          "dequeue",
          "detachTerminal",
          "disconnect",
          "dismissBackground",
          "docComment",
          "docCommentStored",
          "docRead",
          "docReadStored",
          "readDocument",
          "listDocuments",
          "locations",
          "environments",
          "saveEnvironment",
          "removeEnvironment",
          "setEnvironmentDefault",
          "gitBranches",
          "installUpdate",
          "interfaceState",
          "interfaceBooted",
          "applyInterfaceUpdate",
          "listConnectors",
          "listFiles",
          "listFolders",
          "listTerminals",
          "markRead",
          "onEvent",
          "openSession",
          "planUsage",
          "preferences",
          "prewarmAgent",
          "listProviders",
          "readStorage",
          "cleanStorage",
          "providerCatalog",
          "teamModelsStatus",
          "refreshTeamModels",
          "reconnectTeamModels",
          "saveProvider",
          "removeProvider",
          "listVault",
          "loopBoard",
          "loopTimeline",
          "loopStats",
          "loopTicket",
          "loopRun",
          "loopCancelRun",
          "loopDismissBlockedRun",
          "loopRetryIntents",
          "loopAct",
          "loopGraphAct",
          "loopActMany",
          "loopCreateTicket",
          "loopUpdateTicket",
          "loopTicketDocuments",
          "loopAttachTicketDocument",
          "loopDetachTicketDocument",
          "loopDocumentTickets",
          "loopCreateTicketDocument",
          "loopSaveTicketSteps",
          "loopSetTicketAgent",
          "loopChat",
          "loopProjectChat",
          "loopNotices",
          "loopDismissNotices",
          "loopSession",
          "loopAnswerPermission",
          "loopOperatorActions",
          "loopUndoOperatorAction",
          "loopProjects",
          "loopRuns",
          "setVaultItem",
          "removeVaultItem",
          "prompt",
          "readFile",
          "readTrust",
          "removeConnector",
          "removeLocation",
          "renameSession",
          "resizeTerminal",
          "saveLocation",
          "searchFiles",
          "sessions",
          "setAgentDefaults",
          "readAgentSetup",
          "setAgentRuntimeSettings",
          "revealDaemonConfig",
          "startAgentAuth",
          "openAgentAuthUrl",
          "submitAgentAuth",
          "cancelAgentAuth",
          "logoutAgent",
          "setAnalytics",
          "setPreferences",
          "setSessionConfig",
          "setTrust",
          "signIn",
          "signOut",
          "signOutConnector",
          "syncGateway",
          "stopSubagent",
          "terminalInput",
          "track",
          "updateConnector",
          "updateState",
          "upgradeDaemon",
          "workspaceFile",
          "workspaceRepo",
          "workspaceStatus",
        ].sort(),
      );

      // Signed in: the page is told who, and never a token; the login renewed with the stand-in at the start.
      const account = (await evaluate(port, "window.cycle.account()")) as Record<string, unknown>;
      expect(account).toMatchObject({
        state: "signed-in",
        open: true,
        user: { name: "Ada Lovelace" },
      });
      expect(sso.idp.stats.refreshed).toBe(1);

      // And the daemon that serves it is the one the app carries, put in a folder of its own (CYC-538).
      const pid = Number((await Bun.file(join(data, "daemon.pid")).text()).trim());
      const managed = join(data, "daemon", "bin", "cycle");
      if (linux) expect(await readlink(`/proc/${pid}/exe`)).toBe(managed);
      else {
        const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]);
        expect(ps.stdout.toString()).toContain(managed);
      }
      const carried = (await Bun.file(join(packaged.appDir, "build.json")).json()).daemonVersion;
      expect(Bun.spawnSync([managed, "version"]).stdout.toString().trim()).toBe(carried);
      process.kill(pid, "SIGTERM");
    } finally {
      proc.kill();
      await proc.exited;
      await sso.idp.close();
    }
  },
  120_000,
);
