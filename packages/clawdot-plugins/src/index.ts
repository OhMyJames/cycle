import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const PLUGINS_DIR = join(import.meta.dir, "..", "plugins");

export const MARKETPLACE_DIR = join(import.meta.dir, "..");

export const SESSION_MARKETPLACE_DIR = join(import.meta.dir, "..", "session-plugins");

export const SESSION_MARKETPLACE = "cycle-session";

const directories = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

export const builtinPluginNames = (): string[] => directories(PLUGINS_DIR);

export const sessionPluginNames = (): string[] =>
  directories(join(SESSION_MARKETPLACE_DIR, "plugins"));
