import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isNewer } from "../shared/release.ts";

const olderThan = (a: string, b: string): boolean => isNewer(b, a);
const rmDir = (p: string) => rm(p, { recursive: true, force: true });

export const managedDaemonDir = (dataRoot: string): string => join(dataRoot, "daemon", "bin");
export const stagedDir = (dir: string): string => `${dir}.staged`;
export const stagedNote = (dir: string): string => `${dir}.staged.json`;
export type SeedResult = "installed" | "staged" | "current";
export type SeedDeps = {
  bundledDir: string;
  bundledVersion: string;
  managedDir: string;
  versionOf: (dir: string) => Promise<string | undefined>;
  running: () => Promise<boolean>;
  copy: (from: string, to: string) => Promise<void>;
};

export const seedDaemon = async (d: SeedDeps): Promise<SeedResult> => {
  const installed = existsSync(join(d.managedDir, "cycle"))
    ? await d.versionOf(d.managedDir)
    : undefined;
  if (installed !== undefined && !olderThan(installed, d.bundledVersion)) return "current";
  const running = await d.running();
  const [seeding, sDir, sNote] = [
    `${d.managedDir}.seeding`,
    stagedDir(d.managedDir),
    stagedNote(d.managedDir),
  ];
  await mkdir(dirname(d.managedDir), { recursive: true, mode: 0o700 });
  await rmDir(seeding);
  await d.copy(d.bundledDir, seeding);
  if (!running) {
    const aside = `${d.managedDir}.replaced`;
    await rmDir(aside);
    if (existsSync(d.managedDir)) await rename(d.managedDir, aside);
    await rename(seeding, d.managedDir);
    await Promise.all([rmDir(aside), rmDir(sDir), rm(sNote, { force: true })]);
    return "installed";
  }
  const note = await readFile(sNote, "utf8")
    .then((t) => JSON.parse(t) as { version?: unknown })
    .catch(() => undefined);
  const staged = typeof note?.version === "string" ? note.version : undefined;
  if (
    staged !== undefined &&
    existsSync(join(sDir, "cycle")) &&
    !olderThan(staged, d.bundledVersion)
  ) {
    await rmDir(seeding);
    return "staged";
  }
  await rm(sNote, { force: true });
  await rmDir(sDir);
  await rename(seeding, sDir);
  await writeFile(sNote, `${JSON.stringify({ version: d.bundledVersion })}\n`, { mode: 0o600 });
  return "staged";
};

export const seedAndReport = async (
  deps: SeedDeps,
  track: (name: "local_daemon_seeded", props: { result: SeedResult | "failed" }) => void,
  warn: (message: string) => void = () => {},
): Promise<SeedResult | "failed"> => {
  const result = await seedDaemon(deps).catch((e: unknown) => {
    warn(`could not put the app's daemon in place: ${String(e)}`);
    return "failed" as const;
  });
  track("local_daemon_seeded", { result });
  return result;
};
