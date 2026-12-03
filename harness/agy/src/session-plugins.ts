import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type SessionPluginLoad, sessionPluginLoadsOf } from "@cycle/protocol";

export const SESSION_SKILLS_DIR = "cycle-session-skills";

const made = new Map<string, string>();
let count = 0;
let started = false;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export const sessionSkillsFolder = (
  home: string,
  plugins: readonly SessionPluginLoad[],
): string => {
  const key = plugins.map((p) => `${p.name}\0${p.dir}`).join("\n");
  const held = made.get(key);
  if (held && existsSync(held)) return held;
  const base = join(home, SESSION_SKILLS_DIR);
  if (!started) {
    started = true;
    for (const entry of existsSync(base) ? readdirSync(base) : []) {
      const pid = Number.parseInt(entry.split("-")[0] ?? "", 10);
      if (pid !== process.pid && (!Number.isSafeInteger(pid) || pid <= 0 || !alive(pid)))
        rmSync(join(base, entry), { recursive: true, force: true });
    }
    process.on("exit", () => {
      for (const folder of made.values()) rmSync(folder, { recursive: true, force: true });
    });
  }
  const root = join(base, `${process.pid}-${++count}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    const taken = new Set<string>();
    for (const plugin of plugins) {
      const skills = join(plugin.dir, "skills");
      if (!existsSync(skills)) continue;
      for (const e of readdirSync(skills, { withFileTypes: true })) {
        if (!e.isDirectory() || !existsSync(join(skills, e.name, "SKILL.md"))) continue;
        if (taken.has(e.name)) throw new Error(`Two session plugins have a skill named ${e.name}`);
        taken.add(e.name);
        cpSync(join(skills, e.name), join(root, ".agents", "skills", e.name), {
          recursive: true,
          dereference: true,
        });
      }
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  made.set(key, root);
  return root;
};

export const withSessionPlugins = <
  T extends { additionalDirectories?: string[] | null; _meta?: unknown },
>(
  params: T,
  home: string,
): T => {
  const plugins = sessionPluginLoadsOf(params._meta);
  return plugins.length === 0
    ? params
    : {
        ...params,
        additionalDirectories: [
          ...(params.additionalDirectories ?? []),
          sessionSkillsFolder(home, plugins),
        ],
      };
};
