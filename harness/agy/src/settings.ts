import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2";
import { META } from "@cycle/protocol";
import { DEFAULT_TOOL_PERMISSION, TOOL_PERMISSIONS, type ToolPermission } from "./permissions.ts";
import type { V1ConfigOption, V1ModelInfo } from "./v1.ts";

const opt = <V extends string, M extends Record<string, unknown> | undefined = undefined>(
  value: V,
  name: string,
  description: string,
  _meta?: M,
) => ({ value, name, description, ...(_meta ? { _meta } : {}) });

export const AGY_MODES = [
  opt("auto", "Auto", "Approve edits and safe commands; ask before irreversible actions.", {
    [META.recommended]: true as const,
  }),
  opt("default", "Default", "Ask before edits and commands, per your permission settings."),
  opt("accept-edits", "Accept edits", "Approve file edits in the workspace without asking."),
  opt("plan", "Plan", "Plan carefully before executing a task."),
] as const;

export type AgyMode = (typeof AGY_MODES)[number]["value"];
export const DEFAULT_AGY_MODE: AgyMode = "auto";

export const AGY_EFFORT_LEVELS = [
  opt("default", "Default", "Use the model's default thinking level."),
  opt("low", "Low", "Fast responses with light reasoning."),
  opt("medium", "Medium", "Balanced reasoning depth and speed."),
  opt("high", "High", "Deep reasoning for complex tasks."),
  opt("xhigh", "Extra", "Maximum reasoning depth (supported models)."),
] as const;

const KNOWN_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const oneOfOf = (
  items: readonly { value: string; name: string; description?: string; _meta?: unknown }[],
) => items.map(({ value, name, ...rest }) => ({ const: value, title: name, ...rest }));
const sel = (configId: string, name: string, currentValue: string, options: unknown[]) =>
  ({ configId, name, type: "select", currentValue, options }) as SessionConfigOption;

export const AGY_CONFIG_SCHEMA = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      title: "Permission mode",
      default: DEFAULT_AGY_MODE,
      _meta: { [META.nextTurn]: true },
      oneOf: oneOfOf(AGY_MODES),
    },
    model: {
      type: "string",
      title: "Model",
      default: "default",
      _meta: { [META.open]: true },
      oneOf: [{ const: "default", title: "Default" }],
    },
    toolPermission: {
      type: "string",
      title: "Approvals",
      default: DEFAULT_TOOL_PERMISSION,
      oneOf: oneOfOf(TOOL_PERMISSIONS),
    },
    effort: {
      type: "string",
      title: "Effort",
      default: "default",
      oneOf: oneOfOf(AGY_EFFORT_LEVELS),
    },
  },
} as const;

export const modelEffortsFromCatalog = (
  baseModelIds: readonly string[],
  availableModels: readonly V1ModelInfo[] = [],
): Map<string, string[]> => {
  const ids = new Set(availableModels.map((m) => m.modelId));
  return new Map(baseModelIds.map((b) => [b, KNOWN_EFFORTS.filter((l) => ids.has(`${b}-${l}`))]));
};

export type ConfigSelectionState = {
  defaultModel?: string | undefined;
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  toolPermission?: ToolPermission | undefined;
  allowedToolPermissions?: readonly ToolPermission[] | undefined;
};

export const toV2ConfigOptions = (
  v1Options: readonly V1ConfigOption[] | undefined,
  availableModels: readonly V1ModelInfo[] = [],
  selection?: ConfigSelectionState,
): SessionConfigOption[] => {
  const opts = v1Options ?? [];
  const find = (id: string) => opts.find((o) => o.id === id || o.category === id);
  const [modelOpt, thoughtOpt, modeOpt] = [find("model"), find("thought_level"), find("mode")];
  const effortsByModel = modelEffortsFromCatalog(
    (modelOpt?.options ?? []).map((o) => o.value),
    availableModels,
  );
  if (modelOpt)
    effortsByModel.set(
      modelOpt.currentValue,
      (thoughtOpt?.options ?? []).map((o) => o.value),
    );

  const out: SessionConfigOption[] = [];
  if (modeOpt) {
    const choices = (modeOpt.options ?? []).map((c) => ({
      value: c.value,
      name: c.name,
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.value === DEFAULT_AGY_MODE ? { _meta: { [META.recommended]: true } } : {}),
    }));
    out.push(sel("mode", "Permission mode", modeOpt.currentValue, choices));
  }
  if (modelOpt) {
    const def = selection?.defaultModel ?? modelOpt.currentValue;
    const defEfforts = effortsByModel.get(def);
    const isDef =
      (!selection?.requestedModel || selection.requestedModel === "default") &&
      modelOpt.currentValue === def;
    const defMeta = {
      [META.open]: true,
      ...(defEfforts !== undefined ? { [META.efforts]: defEfforts } : {}),
    };
    const choices = (modelOpt.options ?? []).map((c) => {
      const efforts = effortsByModel.get(c.value);
      return {
        value: c.value,
        name: c.name,
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(efforts !== undefined ? { _meta: { [META.efforts]: efforts } } : {}),
      };
    });
    out.push(
      sel("model", "Model", isDef ? "default" : modelOpt.currentValue, [
        { value: "default", name: "Default", _meta: defMeta },
        ...choices,
      ]),
    );
  }
  if (selection?.toolPermission !== undefined) {
    const choices = selection.allowedToolPermissions
      ? TOOL_PERMISSIONS.filter((e) => selection.allowedToolPermissions?.includes(e.value))
      : TOOL_PERMISSIONS;
    const mapped = choices.map(({ value, name, description, ...rest }) => ({
      value,
      name,
      description,
      ...("_meta" in rest ? { _meta: rest._meta } : {}),
    }));
    out.push(sel("toolPermission", "Approvals", selection.toolPermission, mapped));
  }
  const curEfforts = thoughtOpt?.options ?? [];
  const curEffortVal =
    !curEfforts.length || !selection?.requestedEffort || selection.requestedEffort === "default"
      ? "default"
      : (thoughtOpt?.currentValue ?? "default");
  const effortChoices = curEfforts.map((c) => ({
    value: c.value,
    name: c.name,
    ...(c.description !== undefined ? { description: c.description } : {}),
  }));
  out.push(
    sel("effort", "Effort", curEffortVal, [
      { value: "default", name: "Default" },
      ...effortChoices,
    ]),
  );
  return out;
};
