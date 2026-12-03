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

const AgentEntrySchema = z.object({
  revision: z.number().int().nonnegative(),
  values: z.record(z.string(), AgentRuntimeValueSchema),
});

const LegacyAgentSettingsSchema = z.object({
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
  constructor(message: string, options: { field?: string; reason: string }) {
    super(message);
    this.name = "AgentSettingsValidationError";
    this.field = options.field;
    this.reason = options.reason;
  }
}

export const validateRuntimePatch = (
  schema: Record<string, RuntimeProperty>,
  patch: Record<string, AgentRuntimePatchValue>,
): Record<string, AgentRuntimePatchValue> => {
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(schema, key)) {
      throw new AgentSettingsValidationError(`Unknown runtime setting: ${key}`, {
        field: key,
        reason: "unknown_field",
      });
    }
    if (value === null) continue;
    const prop = schema[key] as RuntimeProperty;
    if (prop.type === "boolean") {
      if (typeof value !== "boolean") {
        throw new AgentSettingsValidationError(`Expected boolean for ${key}`, {
          field: key,
          reason: "invalid_type",
        });
      }
    } else if (prop.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new AgentSettingsValidationError(`Expected integer for ${key}`, {
          field: key,
          reason: "invalid_type",
        });
      }
      if (value < prop.minimum || value > prop.maximum) {
        throw new AgentSettingsValidationError(
          `Value for ${key} must be between ${prop.minimum} and ${prop.maximum}`,
          { field: key, reason: "out_of_range" },
        );
      }
      if (prop.multipleOf !== undefined && value % prop.multipleOf !== 0) {
        throw new AgentSettingsValidationError(
          `Value for ${key} must be a multiple of ${prop.multipleOf}`,
          { field: key, reason: "invalid_step" },
        );
      }
    } else if (prop.type === "string") {
      if (typeof value !== "string") {
        throw new AgentSettingsValidationError(`Expected string for ${key}`, {
          field: key,
          reason: "invalid_type",
        });
      }
      if (!prop.oneOf.some((c) => c.const === value)) {
        throw new AgentSettingsValidationError(`Unsupported choice for ${key}`, {
          field: key,
          reason: "invalid_choice",
        });
      }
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

  static async load(
    dbOrPath: CycleDb | string,
    log: Logger = silentLogger,
  ): Promise<AgentSettings> {
    const legacy =
      typeof dbOrPath === "string" && dbOrPath.endsWith(".json") ? dbOrPath : undefined;
    return new AgentSettings(resolveDb(dbOrPath).db, log, legacy);
  }

  useSchemas(schemas: Record<string, Record<string, RuntimeProperty>>): void {
    this.#schemas = new Map(Object.entries(schemas));
    this.#agents = this.#validated(this.#agents);
  }

  fileError(): string | undefined {
    this.#recheck();
    return this.#unreadable ? AGENT_SETTINGS_UNREADABLE : undefined;
  }

  #recheck(): void {
    if (this.#unreadable || (this.#legacyPath !== undefined && existsSync(this.#legacyPath))) {
      this.#reload();
    }
  }

  #reload(): void {
    if (this.#legacyPath !== undefined && existsSync(this.#legacyPath)) {
      try {
        const parsed = LegacyAgentSettingsSchema.parse(
          JSON.parse(readFileSync(this.#legacyPath, "utf8")),
        );
        this.#db.transaction(() => {
          for (const [agent, entry] of Object.entries(parsed.agents)) {
            this.#db.kvSet("agent_settings", agent, JSON.stringify(entry.values), entry.revision);
          }
        });
        try {
          unlinkSync(this.#legacyPath);
        } catch {}
      } catch (error) {
        if (!this.#unreadable) {
          this.#log.error("agent_settings_unreadable", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        this.#unreadable = true;
        this.#agents = new Map();
        return;
      }
    }
    if (this.#unreadable) this.#log.info("agent_settings_readable_again");
    this.#unreadable = false;
    const loaded = new Map<string, AgentEntry>();
    for (const row of this.#db.kvList("agent_settings")) {
      try {
        const values = z
          .record(z.string(), AgentRuntimeValueSchema)
          .parse(JSON.parse(row.valueJson));
        loaded.set(row.key, { revision: row.revision, values });
      } catch {}
    }
    this.#agents = this.#validated(loaded);
  }

  #validated(agents: Map<string, AgentEntry>): Map<string, AgentEntry> {
    const out = new Map<string, AgentEntry>();
    for (const [agent, entry] of agents) {
      const schema = this.#schemas.get(agent);
      if (schema === undefined) {
        out.set(agent, entry);
        continue;
      }
      const values: Record<string, AgentRuntimeValue> = {};
      for (const [key, value] of Object.entries(entry.values)) {
        try {
          validateRuntimePatch(schema, { [key]: value });
          values[key] = value;
        } catch (error) {
          this.#log.warn("agent_settings_value_dropped", {
            agent,
            field: Object.hasOwn(schema, key) ? key : "unknown",
            reason: error instanceof AgentSettingsValidationError ? error.reason : "invalid",
          });
        }
      }
      out.set(agent, { revision: entry.revision, values });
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
  ): { values: T; overrides: string[]; revision: number } {
    this.#recheck();
    const entry = this.#agents.get(agent);
    const merged: Record<string, AgentRuntimeValue> = { ...defaults };
    for (const [k, v] of Object.entries(configValues)) {
      if (v !== undefined) merged[k] = v;
    }
    const overrides: string[] = [];
    if (entry !== undefined) {
      for (const [k, v] of Object.entries(entry.values)) {
        if (Object.hasOwn(defaults, k) && typeof v === typeof defaults[k]) {
          merged[k] = v;
          overrides.push(k);
        }
      }
    }
    overrides.sort();
    return {
      values: merged as T,
      overrides,
      revision: entry?.revision ?? 0,
    };
  }

  async patch(
    agent: string,
    patch: Record<string, AgentRuntimePatchValue>,
    expectedRevision: number,
    schema: Record<string, RuntimeProperty>,
  ): Promise<{ overrides: Record<string, AgentRuntimeValue>; revision: number }> {
    this.#recheck();
    if (this.#unreadable) throw new AgentSettingsCorruptError();
    const current = this.#agents.get(agent) ?? { revision: 0, values: {} };
    if (expectedRevision !== current.revision) {
      throw new AgentSettingsConflictError(agent, expectedRevision, current.revision);
    }
    validateRuntimePatch(schema, patch);
    const nextValues: Record<string, AgentRuntimeValue> = { ...current.values };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete nextValues[key];
      else nextValues[key] = value;
    }
    const nextRevision = current.revision + 1;
    this.#db.kvSet("agent_settings", agent, JSON.stringify(nextValues), nextRevision);
    this.#agents.set(agent, { revision: nextRevision, values: nextValues });
    return { overrides: { ...nextValues }, revision: nextRevision };
  }
}
