// Session plugins for agy (docs/protocol.md §6 "会话插件"). agy has no plugin option per session, but it finds skills
// under `.agents/skills/` of each folder a session is given (`additionalDirectories`), for that session only when each
// session is a process of its own (`acp --process-per-session`): checked with agy 1.5.19. It does not read Claude's
// plugin layout there (`skills/` at the root), so the skills are copied into a folder of that shape. A copy, not the
// shipped files: a folder a session is given is one it may write to.
//
// The copies are under agy's HOME (`cycle-session-skills/<pid>-<n>`), one folder per set of plugins and adapter process.
// They go when the process exits; one ended by a signal leaves its folder, which the next adapter removes (its process
// is gone). The loop's policy reads that path as a session plugin's (cloud/loop/src/policy.ts).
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

/** Once per process: the folders of adapters that are gone are removed, and this one's go at exit. */
const start = (base: string) => {
  if (started) return;
  started = true;
  for (const entry of existsSync(base) ? readdirSync(base) : []) {
    const pid = Number.parseInt(entry.split("-")[0] ?? "", 10);
    if (pid === process.pid) continue;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !alive(pid))
      rmSync(join(base, entry), { recursive: true, force: true });
  }
  process.on("exit", () => {
    for (const folder of made.values()) rmSync(folder, { recursive: true, force: true });
  });
};

/** A folder holding `.agents/skills/<skill>` for each skill of the plugins, under `home`; one per set of plugins. */
export const sessionSkillsFolder = (
  home: string,
  plugins: readonly SessionPluginLoad[],
): string => {
  const key = plugins.map((plugin) => `${plugin.name}\0${plugin.dir}`).join("\n");
  const held = made.get(key);
  if (held !== undefined && existsSync(held)) return held;
  const base = join(home, SESSION_SKILLS_DIR);
  start(base);
  const root = join(base, `${process.pid}-${++count}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    const taken = new Set<string>();
    for (const plugin of plugins) {
      const skills = join(plugin.dir, "skills");
      if (!existsSync(skills)) continue;
      for (const entry of readdirSync(skills, { withFileTypes: true })) {
        if (!entry.isDirectory() || !existsSync(join(skills, entry.name, "SKILL.md"))) continue;
        // agy names a skill without its plugin: two of one name would be one hidden by the other.
        if (taken.has(entry.name))
          throw new Error(`Two session plugins have a skill named ${entry.name}`);
        taken.add(entry.name);
        cpSync(join(skills, entry.name), join(root, ".agents", "skills", entry.name), {
          recursive: true,
          dereference: true,
        });
      }
    }
  } catch (error) {
    // Never kept half made: the same request again is refused again.
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  made.set(key, root);
  return root;
};

/** The request with the session plugins' folder among its directories; as it was when it names none. */
export const withSessionPlugins = <
  T extends { additionalDirectories?: string[] | null; _meta?: unknown },
>(
  params: T,
  home: string,
): T => {
  const plugins = sessionPluginLoadsOf(params._meta);
  if (plugins.length === 0) return params;
  return {
    ...params,
    additionalDirectories: [
      ...(params.additionalDirectories ?? []),
      sessionSkillsFolder(home, plugins),
    ],
  };
};
