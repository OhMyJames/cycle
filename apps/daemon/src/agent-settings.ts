import { existsSync, readFileSync, unlinkSync } from "node:fs";
import {
  type AgentRuntimePatchValue,
  type AgentRuntimeValue,
  AgentRuntimeValueSchema,
  type RuntimeProperty,
} from "@cycle/protocol";
import { z } from "zod";
import { agentSettingsPath } from "./data-dir.ts";
import { type CycleDb, resolveDb } from "./db.ts";
import { type Logger, silentLogger } from "./logger.ts";

const ValuesSchema = z.record(z.string(), AgentRuntimeValueSchema);
const AgentEntrySchema = z.object({
  revision: z.number().int().nonnegative(),
  values: ValuesSchema,
});
const LegacySchema = z.object({
  version: z.literal(1),
  agents: z.record(z.string(), AgentEntrySchema),
});
type AgentEntry = z.infer<typeof AgentEntrySchema>;

export const AGENT_SETTINGS_UNREADABLE = "agent-settings.json is unreadable";

export class AgentSettingsConflictError extends Error {
  readonly currentRevision: number;
  constructor(agent: string, expected: number, current: number) {
    super(`Revision conflict for ${agent}: expected ${expected}, current ${current}`);
    this.name = "AgentSettingsConflictError";
    this.currentRevision = current;
  }
}

export class AgentSettingsCorruptError extends Error {
  constructor() {
    super(AGENT_SETTINGS_UNREADABLE);
    this.name = "AgentSettingsCorruptError";
  }
}

export class AgentSettingsValidationError extends Error {
  readonly field?: string | undefined;
  readonly reason: string;
  constructor(message: string, opts: { field?: string; reason: string }) {
    super(message);
    this.name = "AgentSettingsValidationError";
    this.field = opts.field;
    this.reason = opts.reason;
  }
}

const valErr = (msg: string, field: string, reason: string) =>
  new AgentSettingsValidationError(msg, { field, reason });

export const validateRuntimePatch = (
  schema: Record<string, RuntimeProperty>,
  patch: Record<string, AgentRuntimePatchValue>,
): Record<string, AgentRuntimePatchValue> => {
  for (const [key, val] of Object.entries(patch)) {
    if (!Object.hasOwn(schema, key))
      throw valErr(`Unknown runtime setting: ${key}`, key, "unknown_field");
    if (val === null) continue;
    const p = schema[key] as RuntimeProperty;
    if (p.type === "boolean") {
      if (typeof val !== "boolean")
        throw valErr(`Expected boolean for ${key}`, key, "invalid_type");
    } else if (p.type === "integer") {
      if (typeof val !== "number" || !Number.isInteger(val))
        throw valErr(`Expected integer for ${key}`, key, "invalid_type");
      if (val < p.minimum || val > p.maximum)
        throw valErr(
          `Value for ${key} must be between ${p.minimum} and ${p.maximum}`,
          key,
          "out_of_range",
        );
      if (p.multipleOf !== undefined && val % p.multipleOf !== 0)
        throw valErr(`Value for ${key} must be a multiple of ${p.multipleOf}`, key, "invalid_step");
    } else if (p.type === "string") {
      if (typeof val !== "string") throw valErr(`Expected string for ${key}`, key, "invalid_type");
      if (!p.oneOf.some((c) => c.const === val))
        throw valErr(`Unsupported choice for ${key}`, key, "invalid_choice");
    }
  }
  return patch;
};

export class AgentSettings {
  readonly #db: CycleDb;
  readonly #legacyPath: string | undefined;
  readonly #log: Logger;
  #agents = new Map<string, AgentEntry>();
  #unreadable = false;
  #schemas = new Map<string, Record<string, RuntimeProperty>>();

  constructor(db: CycleDb, log: Logger = silentLogger, legacyPath?: string) {
    this.#db = db;
    this.#log = log;
    this.#legacyPath =
      legacyPath ?? (db.dataDir !== undefined ? agentSettingsPath(db.dataDir) : undefined);
    this.#reload();
  }

  static load = async (
    dbOrPath: CycleDb | string,
    log: Logger = silentLogger,
  ): Promise<AgentSettings> =>
    new AgentSettings(
      resolveDb(dbOrPath).db,
      log,
      typeof dbOrPath === "string" && dbOrPath.endsWith(".json") ? dbOrPath : undefined,
    );

  useSchemas(schemas: Record<string, Record<string, RuntimeProperty>>): void {
    this.#schemas = new Map(Object.entries(schemas));
    this.#agents = this.#validated(this.#agents);
  }

  fileError(): string | undefined {
    this.#recheck();
    return this.#unreadable ? AGENT_SETTINGS_UNREADABLE : undefined;
  }

  #recheck(): void {
    if (this.#unreadable || (this.#legacyPath !== undefined && existsSync(this.#legacyPath)))
      this.#reload();
  }

  #reload(): void {
    if (this.#legacyPath !== undefined && existsSync(this.#legacyPath)) {
      try {
        const parsed = LegacySchema.parse(JSON.parse(readFileSync(this.#legacyPath, "utf8")));
        this.#db.transaction(() => {
          for (const [agent, e] of Object.entries(parsed.agents))
            this.#db.kvSet("agent_settings", agent, JSON.stringify(e.values), e.revision);
        });
        try {
          unlinkSync(this.#legacyPath);
        } catch {}
      } catch (e) {
        if (!this.#unreadable)
          this.#log.error("agent_settings_unreadable", {
            error: e instanceof Error ? e.message : String(e),
          });
        this.#unreadable = true;
        this.#agents = new Map();
        return;
      }
    }
    if (this.#unreadable) this.#log.info("agent_settings_readable_again");
    this.#unreadable = false;
    const loaded = new Map<string, AgentEntry>();
    for (const r of this.#db.kvList("agent_settings")) {
      try {
        loaded.set(r.key, {
          revision: r.revision,
          values: ValuesSchema.parse(JSON.parse(r.valueJson)),
        });
      } catch {}
    }
    this.#agents = this.#validated(loaded);
  }

  #validated(agents: Map<string, AgentEntry>): Map<string, AgentEntry> {
    const out = new Map<string, AgentEntry>();
    for (const [agent, e] of agents) {
      const schema = this.#schemas.get(agent);
      if (!schema) {
        out.set(agent, e);
        continue;
      }
      const values: Record<string, AgentRuntimeValue> = {};
      for (const [k, v] of Object.entries(e.values)) {
        try {
          validateRuntimePatch(schema, { [k]: v });
          values[k] = v;
        } catch (err) {
          const reason = err instanceof AgentSettingsValidationError ? err.reason : "invalid";
          this.#log.warn("agent_settings_value_dropped", {
            agent,
            field: Object.hasOwn(schema, k) ? k : "unknown",
            reason,
          });
        }
      }
      out.set(agent, { revision: e.revision, values });
    }
    return out;
  }

  revisionOf(agent: string): number {
    this.#recheck();
    return this.#agents.get(agent)?.revision ?? 0;
  }

  overridesOf(agent: string): Record<string, AgentRuntimeValue> {
    this.#recheck();
    return { ...(this.#agents.get(agent)?.values ?? {}) };
  }

  effective<T extends Record<string, AgentRuntimeValue>>(
    agent: string,
    defaults: T,
    configValues: Partial<T>,
  ) {
    this.#recheck();
    const entry = this.#agents.get(agent);
    const merged: Record<string, AgentRuntimeValue> = { ...defaults };
    for (const [k, v] of Object.entries(configValues)) if (v !== undefined) merged[k] = v;
    const overrides: string[] = [];
    for (const [k, v] of Object.entries(entry?.values ?? {})) {
      if (Object.hasOwn(defaults, k) && typeof v === typeof defaults[k]) {
        merged[k] = v;
        overrides.push(k);
      }
    }
    overrides.sort();
    return { values: merged as T, overrides, revision: entry?.revision ?? 0 };
  }

  async patch(
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    expectedRevision: number,
    schema: Record<string, RuntimeProperty>,
  ) {
    this.#recheck();
    if (this.#unreadable) throw new AgentSettingsCorruptError();
    const cur = this.#agents.get(agent) ?? { revision: 0, values: {} };
    if (expectedRevision !== cur.revision)
      throw new AgentSettingsConflictError(agent, expectedRevision, cur.revision);
    validateRuntimePatch(schema, patch);
    const nextValues: Record<string, AgentRuntimeValue> = { ...cur.values };
    for (const [k, v] of Object.entries(patch))
      if (v === null) delete nextValues[k];
      else nextValues[k] = v;
    const revision = cur.revision + 1;
    this.#db.kvSet("agent_settings", agent, JSON.stringify(nextValues), revision);
    this.#agents.set(agent, { revision, values: nextValues });
    return { overrides: { ...nextValues }, revision };
  }
}
