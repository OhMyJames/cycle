import {
  CUSTOM_PROVIDER_KIND,
  type ModelProvider,
  type ProviderKind,
  type ProviderModel,
} from "@cycle/protocol";
import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { CompanyModel, Effort } from "./team/portal-models.ts";
import { EFFORTS, isEffort, TEAM_MODEL_PREFIX, vendorName } from "./team/portal-models.ts";

export { type Effort, isEffort };

export interface ProviderConfig extends Omit<ModelProvider, "hasKey"> {
  apiKey: string | null;
}

export const CUSTOM_PI_PROVIDER = "cycle-custom";

const NOT_BY_KEY = new Set(["amazon-bedrock", "github-copilot", "google-vertex", "radius"]);

let builtin: Map<string, Provider> | null = null;

function services(): Map<string, Provider> {
  builtin ??= new Map(
    builtinProviders()
      .filter((provider) => {
        const models = provider.getModels();
        return (
          provider.auth.apiKey !== undefined &&
          !NOT_BY_KEY.has(provider.id) &&
          models.length > 0 &&
          models.every((model) => model.baseUrl && !model.baseUrl.includes("{"))
        );
      })
      .map((provider) => [provider.id, provider]),
  );
  return builtin;
}

function toProviderModel(model: Model<Api>): ProviderModel {
  return {
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    images: model.input.includes("image"),
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

export function providerKinds(): ProviderKind[] {
  return [...services().values()]
    .map((provider) => ({ id: provider.id, name: provider.name }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

export function isProviderKind(kind: string): boolean {
  return kind === CUSTOM_PROVIDER_KIND || services().has(kind);
}

export function catalogModels(kind: string): ProviderModel[] {
  return (services().get(kind)?.getModels() ?? []).map(toProviderModel);
}

export function piModel(config: ProviderConfig, modelId: string): Model<Api> | null {
  const chosen = config.models.find((model) => model.id === modelId);
  if (!chosen) return null;
  if (config.kind !== CUSTOM_PROVIDER_KIND) {
    const known = services()
      .get(config.kind)
      ?.getModels()
      .find((model) => model.id === modelId);
    if (!known) return null;
    return config.baseUrl ? { ...known, baseUrl: config.baseUrl } : known;
  }
  if (!config.api || !config.baseUrl) return null;
  return {
    id: chosen.id,
    name: chosen.name,
    api: config.api,
    provider: CUSTOM_PI_PROVIDER,
    baseUrl: config.baseUrl,
    reasoning: chosen.reasoning,
    input: chosen.images ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: chosen.contextWindow,
    maxTokens: chosen.maxTokens,
  };
}

export function modelRef(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`;
}

export function splitModelRef(ref: string): { providerId: string; modelId: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { providerId: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export interface ProviderModelInfo {
  id: string;
  name: string;
  description: string;
  efforts: { id: Effort; description: string }[];
  defaultEffort: Effort | null;
  images: boolean;
  contextWindow: number;
  provider: { id: string; name: string };
}

export function modelInfos(config: ProviderConfig): ProviderModelInfo[] {
  return config.models.flatMap((chosen) => {
    const model = piModel(config, chosen.id);
    if (!model) return [];
    const levels = model.reasoning ? getSupportedThinkingLevels(model) : [];
    const efforts = EFFORTS.filter((effort) => levels.includes(effort));
    return [
      {
        id: modelRef(config.id, chosen.id),
        name: chosen.name || chosen.id,
        description: config.name,
        efforts: efforts.map((id) => ({ id, description: "" })),
        defaultEffort: efforts.includes("medium") ? "medium" : (efforts[0] ?? null),
        images: chosen.images,
        contextWindow: chosen.contextWindow,
        provider: { id: config.id, name: config.name },
      },
    ];
  });
}

export function teamModelInfo(model: CompanyModel): ProviderModelInfo {
  const vendor = model.vendor ?? "team";
  const name = model.vendorName ?? vendorName(vendor);
  const compat = model.compat as { supportsReasoningEffort?: boolean } | undefined;
  const levels =
    !model.reasoning || compat?.supportsReasoningEffort === false
      ? []
      : model.efforts !== undefined
        ? model.efforts
        : getSupportedThinkingLevels(model);
  const efforts = EFFORTS.filter((effort) => levels.includes(effort));
  return {
    id: modelRef(TEAM_MODEL_PREFIX, model.id),
    name: model.name,
    description: name,
    efforts: efforts.map((id) => ({ id, description: "" })),
    defaultEffort: efforts.includes("medium") ? "medium" : (efforts[0] ?? null),
    images: model.input.includes("image"),
    contextWindow: model.contextWindow,
    provider: { id: `team:${vendor}`, name },
  };
}
