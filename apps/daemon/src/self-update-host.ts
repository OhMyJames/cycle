import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Paths } from "./config.ts";
import { startDetached } from "./proxy.ts";
import { isListening } from "./transport/server.ts";

const run = async (
  argv: string[],
  timeoutMs: number,
): Promise<{ code: number; out: string; err: string }> => {
  const child = Bun.spawn(argv, {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, out, err };
  } finally {
    clearTimeout(timer);
  }
};

export const teamOf = async (path: string): Promise<string | undefined> => {
  if (process.platform !== "darwin") return undefined;
  const { err } = await run(["/usr/bin/codesign", "-dv", path], 30_000);
  const team = /^TeamIdentifier=(.+)$/m.exec(err)?.[1]?.trim();
  return team === undefined || team === "not set" ? undefined : team;
};

const programsIn = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await programsIn(path)));
    else if (entry.isFile() && ((await stat(path)).mode & 0o111) !== 0) out.push(path);
  }
  return out;
};

export const checkFolder =
  (runningExecutable: string) =>
  async (dir: string, version: string): Promise<void> => {
    const said = await run([join(dir, "cycle"), "version"], 30_000);
    if (said.code !== 0 || said.out.trim() !== version)
      throw new Error(`The new daemon says it is ${said.out.trim() || "nothing"}, not ${version}.`);
    const team = await teamOf(runningExecutable);
    if (team === undefined) return;
    for (const program of await programsIn(dir)) {
      const verified = await run(["/usr/bin/codesign", "--verify", "--strict", program], 60_000);
      if (verified.code !== 0)
        throw new Error(`A program of the new daemon is not validly signed: ${program}`);
      if ((await teamOf(program)) !== team)
        throw new Error(`A program of the new daemon is not signed by ${team}: ${program}`);
    }
  };

export const startAndWait = async (
  paths: Paths,
  executable: string,
  ms = 30_000,
): Promise<{ listening: boolean; kill: () => void }> => {
  const child = startDetached(paths, [executable]);
  const kill = () => {
    if (child.exited()) return;
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {}
  };
  for (const at = Date.now(); Date.now() - at < ms; await Bun.sleep(100)) {
    if (await isListening(paths.socket)) return { listening: true, kill };
    if (child.exited()) break;
  }
  return { listening: await isListening(paths.socket), kill };
};
