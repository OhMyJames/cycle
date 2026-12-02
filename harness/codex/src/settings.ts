import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2";
import { META } from "@cycle/protocol";
import { WORKSPACE_NETWORK } from "./sandbox.ts";
import type { Model } from "./wire.generated.ts";
export const modes = [
  {
    value: "default",
    name: "Ask when leaving the sandbox",
    description: "Write in the workspace and ask before going beyond it.",
  },
  {
    value: "untrusted",
    name: "Ask before commands",
    description: "Ask before running commands outside the trusted set.",
  },
  {
    value: "read-only",
    name: "Read only",
    description: "Read files and ask before making changes.",
  },
  {
    value: "auto-review",
    name: "Auto review",
    description: "Let Codex review requests to go beyond the sandbox.",
  },
  {
    value: "plan",
    name: "Plan mode",
    description: "Create a plan and wait before making changes.",
  },
  {
    value: "full-access",
    name: "Full access",
    description: "Run without sandbox restrictions or approval prompts.",
    _meta: { "cycle/danger": true },
  },
] as const;
export type Mode = (typeof modes)[number]["value"];
/** What a menu of models needs of one: Codex's own (`model/list`), or one of the owner's (providers.ts). */
export type CatalogModel = Pick<
  Model,
  "model" | "displayName" | "description" | "hidden" | "supportedReasoningEfforts"
> & {
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  /** The owner's model provider that serves it. Absent on Codex's own. */
  provider?: { id: string; name: string };
};
export type Catalog = readonly CatalogModel[];
export function policy(mode: Mode) {
  return {
    approvalPolicy:
      mode === "full-access" ? "never" : mode === "untrusted" ? "untrusted" : "on-request",
    approvalsReviewer: mode === "auto-review" ? "auto_review" : "user",
    sandbox:
      mode === "full-access"
        ? "danger-full-access"
        : mode === "read-only"
          ? "read-only"
          : "workspace-write",
  } as const;
}
export function turnPolicy(mode: Mode, writableRoots: string[] = []) {
  const { sandbox, ...rest } = policy(mode);
  const sandboxPolicy =
    sandbox === "workspace-write"
      ? {
          type: "workspaceWrite",
          writableRoots,
          networkAccess: WORKSPACE_NETWORK,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        }
      : sandbox === "read-only"
        ? { type: "readOnly", networkAccess: false }
        : { type: "dangerFullAccess" };
  return { ...rest, sandboxPolicy };
}
/** What "default" runs: the model the thread was opened with, else the one Codex's catalog marks. */
export const defaultModelOf = (catalog: Catalog, threadModel?: string) =>
  catalog.find((item) => item.model === threadModel) ?? catalog.find((item) => item.isDefault);
/** The efforts of the model a turn runs with: "default" is a model too, with efforts of its own. */
export const effortsOf = (catalog: Catalog, model: string, threadModel?: string) =>
  (model === "default"
    ? defaultModelOf(catalog, threadModel)
    : catalog.find((item) => item.model === model)
  )?.supportedReasoningEfforts ?? [];
const EFFORT_NAMES: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
};

/** The short tier name for buttons and compact menus; unknown ids are capitalized. */
const effortName = (id: string): string =>
  EFFORT_NAMES[id.toLowerCase()] ?? id.charAt(0).toUpperCase() + id.slice(1);

export const options = (
  mode: Mode,
  catalog: Catalog = [],
  model = "default",
  effort = "default",
  threadModel?: string,
) =>
  [
    {
      configId: "mode",
      name: "Permission mode",
      type: "select",
      currentValue: mode,
      options: [...modes],
    },
    {
      configId: "model",
      name: "Model",
      type: "select" as const,
      currentValue: model,
      options: [
        {
          value: "default",
          name: "Default",
          _meta: {
            [META.open]: true,
            ...(defaultModelOf(catalog, threadModel)
              ? {
                  [META.efforts]: effortsOf(catalog, "default", threadModel).map(
                    (item) => item.reasoningEffort,
                  ),
                }
              : {}),
          },
        },
        ...catalog
          .filter((item) => !item.hidden)
          .map((item) => ({
            value: item.model,
            name: item.displayName,
            description: item.description,
            _meta: {
              [META.efforts]: item.supportedReasoningEfforts.map((item) => item.reasoningEffort),
              ...(item.provider !== undefined ? { [META.provider]: item.provider } : {}),
            },
          })),
      ],
    },
    {
      configId: "effort",
      name: "Effort",
      type: "select" as const,
      currentValue: effort,
      options: [
        { value: "default", name: "Default" },
        ...effortsOf(catalog, model, threadModel).map((item) => {
          const name = effortName(item.reasoningEffort);
          const description = item.description.trim();
          return {
            value: item.reasoningEffort,
            name,
            ...(description && description.toLowerCase() !== name.toLowerCase()
              ? { description }
              : {}),
          };
        }),
      ],
    },
  ] satisfies SessionConfigOption[];
export const configSchema = {
  type: "object",
  properties: Object.fromEntries(
    options("default").map((opt) => {
      return [
        opt.configId,
        {
          type: "string",
          title: opt.name,
          default: "default",
          ...(opt.configId === "model" || opt.configId === "effort"
            ? { _meta: { [META.open]: true } }
            : {}),
          oneOf: opt.options.map(({ value, name, ...rest }) => ({
            const: value,
            title: name,
            ...rest,
          })),
        },
      ];
    }),
  ),
};
