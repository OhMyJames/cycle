import { chmod, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { agentProtectedFiles, hasSecrets, protectedFiles } from "@cycle/harness";
import { parseSecretsFile, VARIABLE_NAME } from "@cycle/protocol";
import { secureConfigFile } from "./config.ts";
import { secretsPath } from "./data-dir.ts";

export { agentProtectedFiles, hasSecrets, protectedFiles };

export const readSecrets = async (dataDir: string): Promise<Record<string, string>> => {
  const path = secretsPath(dataDir);
  try {
    await secureConfigFile(path);
    return parseSecretsFile(await Bun.file(path).text());
  } catch {
    return {};
  }
};

export const missingSecrets = async (
  dataDir: string,
  names: readonly string[],
): Promise<string[]> => {
  if (names.length === 0) return [];
  const held = await readSecrets(dataDir);
  return names.filter((name) => held[name] === undefined);
};

const MIN_HIDDEN = 4;

export const withoutSecrets = (text: string, values: Iterable<string>): string => {
  let shown = text;
  for (const value of values)
    if (value.length >= MIN_HIDDEN) shown = shown.split(value).join("***");
  return shown;
};

export const secretKeys = async (dataDir: string): Promise<string[]> =>
  Object.keys(await readSecrets(dataDir)).sort();

const keyOfLine = (raw: string): string | undefined => {
  const line = raw.trim().replace(/^export\s+/, "");
  if (line === "" || line.startsWith("#")) return undefined;
  const equals = line.indexOf("=");
  if (equals === -1) return undefined;
  const name = line.slice(0, equals).trim();
  return VARIABLE_NAME.test(name) ? name : undefined;
};

let queue: Promise<unknown> = Promise.resolve();

const edit = (dataDir: string, change: (lines: string[]) => string[]): Promise<void> => {
  const run = queue.then(async () => {
    const path = await realpath(secretsPath(dataDir)).catch(() => secretsPath(dataDir));
    const text = await Bun.file(path)
      .text()
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    const lines = change(text === "" ? [] : text.replace(/\n$/, "").split(/\r?\n/));
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, lines.length === 0 ? "" : `${lines.join("\n")}\n`, {
        mode: 0o600,
      });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  });
  queue = run.catch(() => undefined);
  return run;
};

const lineOf = (key: string, value: string): string => `${key}='${value}'`;

export const setSecret = async (dataDir: string, key: string, value: string): Promise<void> => {
  if (!VARIABLE_NAME.test(key) || /[\n\r\0]/.test(value))
    throw new Error("Not a key and a one-line value");
  await edit(dataDir, (lines) => {
    let placed = false;
    const next: string[] = [];
    for (const line of lines) {
      if (keyOfLine(line) !== key) next.push(line);
      else if (!placed) {
        next.push(lineOf(key, value));
        placed = true;
      }
    }
    if (!placed) next.push(lineOf(key, value));
    return next;
  });
};

export const removeSecret = async (dataDir: string, key: string): Promise<void> => {
  await edit(dataDir, (lines) => lines.filter((line) => keyOfLine(line) !== key));
};
