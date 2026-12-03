import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { appVersionPath } from "./data-dir.ts";
import { type Staged, swapIn } from "./self-update.ts";
import { VERSION_FORMAT } from "./version.ts";

export const recordedVersion = async (dataDir: string): Promise<string | undefined> => {
  const text = await readFile(appVersionPath(dataDir), "utf8").catch(() => "");
  const version = text.trim();
  return VERSION_FORMAT.test(version) ? version : undefined;
};

export type Install =
  | { kind: "bundled" }
  | { kind: "managed" }
  | { kind: "unsupported"; platform: string }
  | { kind: "source" }
  | { kind: "unknown" }
  | { kind: "installed"; prefix: string };

export const installOf = (
  execPath: string,
  compiled: boolean,
  platform: string = process.platform,
): Install => {
  if (execPath.includes(".app/Contents/")) return { kind: "bundled" };
  if (!compiled) return { kind: "source" };
  if (
    basename(execPath) === "cycle" &&
    basename(dirname(execPath)) === "bin" &&
    basename(dirname(dirname(execPath))) === "daemon"
  )
    return { kind: "managed" };
  if (platform !== "linux") return { kind: "unsupported", platform };
  const share = dirname(dirname(execPath));
  if (
    basename(execPath) === "cycle" &&
    basename(dirname(execPath)) === "cycle" &&
    basename(share) === "share"
  )
    return { kind: "installed", prefix: dirname(share) };
  return { kind: "unknown" };
};

export type UpdateDeps = {
  version: string;
  requested: string | undefined;
  now: boolean;
  install: Install;
  installDir: string;
  stage: () => Promise<{ staged?: Staged; error?: string }>;
  isRunning: () => Promise<boolean>;
  stop: (force: boolean) => Promise<number>;
  start: (installed: string) => Promise<boolean>;
  stillStaged: () => Promise<boolean>;
  selfUpdating: () => Promise<boolean>;
  say: (line: string) => void;
  swap?: (installDir: string) => Promise<void>;
};

export const runUpdate = async (deps: UpdateDeps): Promise<number> => {
  const { say } = deps;
  if (deps.requested !== undefined) {
    say(
      "cycle update installs the newest version on the release channel; --version is no longer taken.",
    );
    return 2;
  }
  if (deps.install.kind === "bundled") {
    say("This daemon is part of the desktop app and is updated with it. Nothing was changed.");
    return 2;
  }
  if (deps.install.kind === "unsupported") {
    say(
      `cycle update installs Linux releases only; this is ${deps.install.platform}. Nothing was changed.`,
    );
    return 2;
  }
  if (deps.install.kind === "source" || deps.install.kind === "unknown") {
    say(
      deps.install.kind === "source"
        ? "This daemon runs from source: there is no installed program to replace."
        : "This program is not where the installer puts it (<prefix>/share/cycle/cycle): not replacing it.",
    );
    return 2;
  }
  say(`This is ${deps.version}. Looking for a newer version...`);
  const { staged, error } = await deps.stage();
  if (error !== undefined) {
    say(`The update could not be downloaded: ${error}`);
    say("Nothing was changed; the current version stays.");
    return 1;
  }
  if (staged === undefined) {
    say(`Already the newest: ${deps.version}. Nothing to do.`);
    return 0;
  }
  const swap = deps.swap ?? swapIn;
  if (!(await deps.isRunning())) {
    try {
      await swap(deps.installDir);
    } catch (error) {
      say(
        `The new version could not be put in place: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
    say(`Installed ${staged.version}. No daemon is running; the next connection starts it.`);
    return 0;
  }
  say(
    deps.now
      ? "Switching now: sessions that are working are interrupted."
      : "Waiting for sessions to finish, then switching to the new version...",
  );
  const updatesItself = await deps.selfUpdating().catch(() => false);
  const stopped = await deps.stop(deps.now);
  if (stopped !== 0) {
    say(
      updatesItself
        ? `${staged.version} is ready, but the running daemon was not stopped. It switches by itself once nothing is working.`
        : `${staged.version} is ready, but the running daemon was not stopped. Run \`cycle stop --wait\`, then \`cycle update\` again.`,
    );
    return 1;
  }
  if (await deps.stillStaged()) {
    try {
      await swap(deps.installDir);
    } catch (error) {
      say(
        `The new version could not be put in place (${error instanceof Error ? error.message : String(error)}); the current one is started again.`,
      );
      await deps.start(join(deps.installDir, "cycle"));
      return 1;
    }
  }
  say("Starting the new version...");
  if (!(await deps.start(join(deps.installDir, "cycle")))) {
    say(
      "The new daemon did not start listening. See `cycle logs`; the next connection tries again.",
    );
    return 1;
  }
  say(`Updated to ${staged.version}; the daemon is listening.`);
  return 0;
};
