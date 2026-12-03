import { META } from "@cycle/protocol";
import { z } from "zod";
import { type CycleDb, resolveDb } from "./db.ts";

const CachedChoiceSchema = z.object({
  const: z.string(),
  title: z.string(),
  description: z.string().optional(),
  efforts: z.array(z.string()).optional(),
});

export type CachedChoice = z.infer<typeof CachedChoiceSchema>;

export class AgentOptionsCache {
  readonly #db: CycleDb;
  readonly #agents = new Map<string, Record<string, CachedChoice[]>>();

  constructor(db: CycleDb) {
    this.#db = db;
    for (const row of db.kvList("agent_options")) {
      try {
        const parsed = z
          .record(z.string(), z.array(CachedChoiceSchema))
          .parse(JSON.parse(row.valueJson));
        this.#agents.set(row.key, parsed);
      } catch {}
    }
  }

  static async load(dbOrPath: CycleDb | string): Promise<AgentOptionsCache> {
    return new AgentOptionsCache(resolveDb(dbOrPath).db);
  }

  apply(agent: string, schema: Record<string, unknown>): Record<string, unknown> {
    const cached = this.#agents.get(agent);
    if (cached === undefined) return schema;
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (properties === undefined || typeof properties !== "object") return schema;
    let changed = false;
    const nextProperties: Record<string, Record<string, unknown>> = { ...properties };
    for (const [configId, choices] of Object.entries(cached)) {
      const existing = properties[configId];
      if (existing === undefined || choices.length === 0) continue;
      const oneOf: Record<string, unknown>[] = choices.map((c) => ({
        const: c.const,
        title: c.title,
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.efforts !== undefined ? { _meta: { [META.efforts]: c.efforts } } : {}),
      }));
      const fallback = (existing.oneOf as Record<string, unknown>[] | undefined)?.find(
        (o) => o.const === existing.default,
      );
      if (fallback !== undefined && !choices.some((c) => c.const === existing.default))
        oneOf.push(fallback);
      nextProperties[configId] = { ...existing, oneOf };
      changed = true;
    }
    return changed ? { ...schema, properties: nextProperties } : schema;
  }

  async update(agent: string, configId: string, choices: readonly CachedChoice[]): Promise<void> {
    if (choices.length === 0) return;
    const normalized: CachedChoice[] = choices.map((c) => ({
      const: c.const,
      title: c.title,
      ...(c.description !== undefined && c.description !== ""
        ? { description: c.description }
        : {}),
      ...(c.efforts !== undefined ? { efforts: [...c.efforts] } : {}),
    }));
    const previous = this.#agents.get(agent);
    const current = previous?.[configId];
    const next = normalized.map((choice) => {
      if (choice.efforts !== undefined) return choice;
      const known = current?.find((c) => c.const === choice.const)?.efforts;
      return known !== undefined ? { ...choice, efforts: known } : choice;
    });
    if (current !== undefined && JSON.stringify(current) === JSON.stringify(next)) return;
    const updated = { ...(previous ?? {}), [configId]: next };
    this.#db.kvSet("agent_options", agent, JSON.stringify(updated));
    this.#agents.set(agent, updated);
  }

  async flush(): Promise<void> {}
}

export const choicesFromConfigOptions = (
  options: unknown,
  configId: string,
): CachedChoice[] | undefined => {
  if (!Array.isArray(options)) return undefined;
  const entry = options.find(
    (item): item is { configId?: unknown; options?: unknown } =>
      typeof item === "object" &&
      item !== null &&
      (item as { configId?: unknown }).configId === configId,
  );
  if (!Array.isArray(entry?.options)) return undefined;
  if (
    entry.options.some(
      (choice) =>
        typeof choice === "object" &&
        choice !== null &&
        (choice as { _meta?: Record<string, unknown> })._meta?.[META.provider] !== undefined,
    )
  )
    return undefined;
  const out: CachedChoice[] = [];
  for (const choice of entry.options) {
    if (typeof choice !== "object" || choice === null) continue;
    const c = choice as {
      value?: unknown;
      name?: unknown;
      description?: unknown;
      _meta?: Record<string, unknown>;
    };
    if (c._meta?.["cycle/custom"] === true) continue;
    if (typeof c.value !== "string" || c.value === "") continue;
    const efforts = c._meta?.[META.efforts];
    out.push({
      const: c.value,
      title: typeof c.name === "string" && c.name !== "" ? c.name : c.value,
      ...(typeof c.description === "string" && c.description !== ""
        ? { description: c.description }
        : {}),
      ...(Array.isArray(efforts) && efforts.every((e) => typeof e === "string")
        ? { efforts: efforts as string[] }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
};
