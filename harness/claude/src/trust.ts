import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const TRUSTED = "cycle/trusted";

export const trustOf = (meta: unknown): boolean | undefined => {
  const value = (meta as Record<string, unknown> | null | undefined)?.[TRUSTED];
  return typeof value === "boolean" ? value : undefined;
};

export const claudeJsonPath = (env: Record<string, string>): string | undefined => {
  const dir = env.CLAUDE_CONFIG_DIR ?? env.HOME;
  return dir === undefined ? undefined : join(dir, ".claude.json");
};

export const recordTrust = (
  file: string,
  cwd: string,
  trusted: boolean,
): "written" | "unchanged" | { failed: string } => {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof config !== "object" || config === null || Array.isArray(config))
      return { failed: `${file} is not a JSON object` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return { failed: error instanceof Error ? error.message : String(error) };
    config = {};
  }
  const paths = new Set([cwd]);
  try {
    paths.add(realpathSync(cwd));
  } catch {}
  const projects = { ...((config.projects as Record<string, unknown> | undefined) ?? {}) };
  let changed = false;
  for (const path of paths) {
    const project = (projects[path] as Record<string, unknown> | undefined) ?? {};
    if (project.hasTrustDialogAccepted === trusted) continue;
    projects[path] = { ...project, hasTrustDialogAccepted: trusted };
    changed = true;
  }
  if (!changed) return "unchanged";
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.cycle-${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ ...config, projects }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, file);
    return "written";
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
};
