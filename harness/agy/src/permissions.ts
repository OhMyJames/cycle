import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isJsonObject } from "@cycle/harness";
import { META } from "@cycle/protocol";

const perm = <V extends string, M extends Record<string, unknown> | undefined = undefined>(
  value: V,
  name: string,
  description: string,
  _meta?: M,
) => ({ value, name, description, ...(_meta ? { _meta } : {}) });

export const TOOL_PERMISSIONS = [
  perm(
    "request-review",
    "Ask",
    "Ask before edits, commands, web and MCP calls, as agy does by default.",
  ),
  perm(
    "proceed-in-sandbox",
    "Sandbox",
    "Run sandboxed commands without asking; ask before anything outside the sandbox.",
  ),
  perm("strict", "Strict", "Ask for every call, even where the mode would let it through."),
  perm(
    "always-proceed",
    "Allow all",
    "Run every edit, command and tool call without asking, whatever the mode.",
    {
      [META.danger]: true as const,
    },
  ),
] as const;

export type ToolPermission = (typeof TOOL_PERMISSIONS)[number]["value"];
export const DEFAULT_TOOL_PERMISSION: ToolPermission = "request-review";
export const isToolPermission = (v: unknown): v is ToolPermission =>
  TOOL_PERMISSIONS.some((e) => e.value === v);
export const agySettingsPath = (home: string): string =>
  join(home, ".gemini", "antigravity-cli", "settings.json");

export const writeManagedSettings = async (
  path: string,
  managed: { toolPermission: ToolPermission },
): Promise<void> => {
  let [current, text] = [{} as Record<string, unknown>, undefined as string | undefined];
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (text?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${path} is not valid JSON; fix or remove it`);
    }
    if (!isJsonObject(parsed)) throw new Error(`${path} is not a JSON object; fix or remove it`);
    current = parsed;
  }
  if (current.toolPermission === managed.toolPermission) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ ...current, ...managed }, null, 2)}\n`, {
      mode: 0o600,
      flush: true,
    });
    await rename(temp, path);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
};

export const withSettingsLock = async <T>(
  path: string,
  work: () => Promise<T>,
  timing: { staleMs?: number; heartbeatMs?: number } = {},
): Promise<T> => {
  const [staleMs, lock, deadline] = [
    timing.staleMs ?? 30_000,
    `${path}.lock`,
    Date.now() + 300_000,
  ];
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = await stat(lock)
        .then((i) => Date.now() - i.mtimeMs)
        .catch(() => 0);
      if (age > staleMs) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for agy's settings lock");
      await Bun.sleep(25);
    }
  }
  const hb = setInterval(() => {
    const now = new Date();
    void utimes(lock, now, now).catch(() => undefined);
  }, timing.heartbeatMs ?? 5_000);
  try {
    return await work();
  } finally {
    clearInterval(hb);
    await rm(lock, { recursive: true, force: true });
  }
};
