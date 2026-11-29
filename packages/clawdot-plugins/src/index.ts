import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Source of the built-in plugins: one directory each, in Claude plugin layout. */
export const PLUGINS_DIR = join(import.meta.dir, "..", "plugins");

/** The marketplace root (contains `.claude-plugin/marketplace.json`), the one source every agent adds. */
export const MARKETPLACE_DIR = join(import.meta.dir, "..");

/**
 * The marketplace of session plugins: loaded only into a session that asks for one by name (`_meta["cycle/plugins"]`,
 * docs/protocol.md §6), never installed for the person's own sessions. Same layout as the built-in one.
 */
export const SESSION_MARKETPLACE_DIR = join(import.meta.dir, "..", "session-plugins");

/** Its name, as an agent with marketplaces knows it (`<plugin>@cycle-session`). */
export const SESSION_MARKETPLACE = "cycle-session";

const directories = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

/** Names of the built-in plugins. */
export const builtinPluginNames = (): string[] => directories(PLUGINS_DIR);

/** Names of the session plugins. */
export const sessionPluginNames = (): string[] =>
  directories(join(SESSION_MARKETPLACE_DIR, "plugins"));
