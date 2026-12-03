import type { AgentDefinition } from "@cycle/harness";
import { CycleErrorCode, META } from "@cycle/protocol";
import { RpcError } from "./errors.ts";

export const currentValues = (options: unknown): Record<string, string> => {
  const config: Record<string, string> = {};
  if (Array.isArray(options)) {
    for (const option of options as { configId?: unknown; currentValue?: unknown }[]) {
      if (typeof option?.configId === "string" && typeof option.currentValue === "string") {
        config[option.configId] = option.currentValue;
      }
    }
  }
  return config;
};

export const orderedConfigEntries = (config: Record<string, string>): [string, string][] => {
  const entries = Object.entries(config);
  const effortIndex = entries.findIndex(([key]) => key === "effort");
  const modelIndex = entries.findIndex(([key]) => key === "model");
  if (effortIndex === -1 || modelIndex === -1 || effortIndex > modelIndex) return entries;
  const [effort] = entries.splice(effortIndex, 1);
  if (effort !== undefined) entries.splice(modelIndex, 0, effort);
  return entries;
};

const closedChoices = (property: unknown): unknown[] | undefined => {
  if (typeof property !== "object" || property === null) return undefined;
  const {
    enum: values,
    oneOf,
    _meta,
  } = property as {
    enum?: unknown;
    oneOf?: unknown;
    _meta?: Record<string, unknown>;
  };
  if (_meta?.[META.open] === true) return undefined;
  if (Array.isArray(values)) return values;
  if (Array.isArray(oneOf)) {
    const consts = oneOf.map((entry) => (entry as { const?: unknown } | null)?.const);
    return consts.every((value) => value !== undefined) ? consts : undefined;
  }
  return undefined;
};

export const checkedConfig = (agent: AgentDefinition, raw: unknown): Record<string, string> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new RpcError(CycleErrorCode.InvalidConfig, "Expected a configuration object", {
      agent: agent.id,
    });
  const properties = agent.configSchema.properties as Record<string, unknown> | undefined;
  const entries = Object.entries(raw);
  for (const [configId, value] of entries) {
    const field = { agent: agent.id, configId };
    if (properties !== undefined && !Object.hasOwn(properties, configId))
      throw new RpcError(CycleErrorCode.InvalidConfig, `Unknown setting: ${configId}`, field);
    if (typeof value !== "string")
      throw new RpcError(CycleErrorCode.InvalidConfig, `Expected a string for ${configId}`, field);
    const allowed = closedChoices(properties?.[configId]);
    if (allowed && !allowed.includes(value))
      throw new RpcError(CycleErrorCode.InvalidConfig, `Unsupported value for ${configId}`, {
        ...field,
        value,
        allowed,
      });
  }
  return raw as Record<string, string>;
};
