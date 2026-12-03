import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin, PluginFailureReason, PluginSource } from "@cycle/protocol";

/**
 * Plugins (docs/protocol.md §15, note 2026-11-23-plugins-are-the-agents-their-mcp-is-cycles). They are each agent's
 * own: an agent that has them gives a `PluginProvider`, which is that agent's machinery in words any agent's plugins
 * can be said in.
 */

export type ProviderSource = Omit<PluginSource, "agentId">;

export type ProviderServer = {
  /** As the plugin names it. */
  name: string;
  /** As the agent's sessions name it: what a server given to a session is called to stand in for it. */
  agentName: string;
  /** Present when it is a plain http server, which Cycle's gateway can serve in the agent's place. */
  http?: { url: string; headers: Record<string, string> };
};

export type ProviderPlugin = Omit<Plugin, "agentId" | "servers" | "builtin" | "icon"> & {
  servers?: ProviderServer[];
};

/**
 * What ships with Cycle (packages/clawdot-plugins): a marketplace `root` of plugins, each in its own `dir` and in
 * Claude's layout, which Claude and Codex read as they are and agy converts as it installs.
 */
export type BuiltinBundle = {
  root: string;
  marketplace: string;
  plugins: { name: string; version: string; dir: string; icon?: string }[];
};

export type ProviderSnapshot = {
  sources: ProviderSource[];
  installed: ProviderPlugin[];
  /** What can be installed, the installed ones among them. */
  available: ProviderPlugin[];
};

/**
 * An agent's plugin machinery. A method that fails throws an error with a `reason` (one of protocol.md §15's words)
 * and, for a person, a `detail`.
 */
export interface PluginProvider {
  snapshot(): Promise<ProviderSnapshot>;
  /** What is installed only, without asking any source: quick enough to ask as an agent starts. */
  installed(): Promise<ProviderPlugin[]>;
  /** False when this agent's plugins never expose HTTP MCP servers for `ConnectorService` to proxy. Default true. */
  readonly hasServers?: boolean;
  install(id: string): Promise<void>;
  uninstall(id: string): Promise<void>;
  update(id: string): Promise<{ updated: boolean }>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  /** Returns the id of the source added. */
  addSource(location: string): Promise<string>;
  removeSource(id: string): Promise<void>;
  refreshSource(id?: string): Promise<void>;
  /**
   * Makes what ships with Cycle installed, and newer when Cycle is: nothing the person turned off is turned on, and
   * what is there already is not asked again. Absent: the agent has none.
   */
  ensureBuiltin?(bundle: BuiltinBundle): Promise<void>;
  /**
   * For an agent that loads a plugin only once it is installed (Codex): makes the session plugins installed and newer
   * when Cycle is, and turned off, so the person's own sessions never load them; a session that asks for one turns it on
   * for itself. Throws when it could not. Absent: the agent loads a session plugin from its folder.
   */
  ensureSession?(bundle: BuiltinBundle): Promise<void>;
}

/** Structured error thrown by an agent's `PluginProvider`, mapped by the daemon onto protocol.md §15 error codes. */
export class HarnessPluginError extends Error {
  readonly reason: PluginFailureReason;
  readonly detail: string | undefined;

  constructor(reason: PluginFailureReason, detail?: string) {
    super(detail ?? reason);
    this.name = "HarnessPluginError";
    this.reason = reason;
    this.detail = detail;
  }
}

/** Canonical path comparison (resolving symlinks such as `/var` -> `/private/var` on macOS when present). */
export const samePath = (a: string, b: string): boolean => {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
};

/** Rejects empty or `-`-prefixed values so a plugin/source id can never be parsed as a CLI flag. */
export const assertSafeCliArg = (value: string, label: string): void => {
  if (value.trim() === "" || value.startsWith("-")) {
    throw new HarnessPluginError("failed", `Invalid ${label}`);
  }
};
