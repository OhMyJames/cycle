import { randomBytes } from "node:crypto";
import {
  catalogModels,
  type Gateway,
  isProviderKind,
  modelInfos,
  type ProviderConfig,
  type ProviderModelInfo,
  piModel,
  providerKinds,
  splitModelRef,
  startGateway,
  TEAM_MODEL_PREFIX,
} from "@cycle/model-gateway";
import {
  CUSTOM_PROVIDER_KIND,
  META,
  type ModelProvider,
  type ModelProviderDraft,
  ModelProviderDraftSchema,
  type ProviderKind,
  type ProviderModel,
} from "@cycle/protocol";
import { type CycleDb, ProvidersUnreadableError, resolveDb } from "./db.ts";
import { INVALID_PARAMS, RpcError } from "./errors.ts";
import type { TeamProvider } from "./team-provider.ts";

export { ProvidersUnreadableError };

export type AdapterProviders = {
  url: string;
  token: string;
  models: ProviderModelInfo[];
};

const MAX_MODELS = 200;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;

const refuse = (message: string): never => {
  throw new RpcError(INVALID_PARAMS, message);
};

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);

const positive = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

const cleanUrl = (value: string | null): string | null => {
  const trimmed = value?.trim().replace(/\/+$/, "") ?? "";
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return refuse("The address is not a URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    refuse("The address must begin with http:// or https://.");
  if (url.username || url.password) refuse("Put the key in its own field, not in the address.");
  return trimmed;
};

const cleanModels = (kind: string, models: ProviderModel[]): ProviderModel[] => {
  const known = new Map(catalogModels(kind).map((model) => [model.id, model]));
  const seen = new Set<string>();
  const clean: ProviderModel[] = [];
  for (const model of models.slice(0, MAX_MODELS)) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (kind !== CUSTOM_PROVIDER_KIND) {
      const entry = known.get(id);
      if (entry) clean.push(entry);
      continue;
    }
    clean.push({
      id,
      name: model.name.trim() || id,
      reasoning: model.reasoning,
      images: model.images,
      contextWindow: positive(model.contextWindow, DEFAULT_CONTEXT_WINDOW),
      maxTokens: positive(model.maxTokens, DEFAULT_MAX_TOKENS),
    });
  }
  if (!clean.length) refuse("Choose at least one model.");
  return clean;
};

const toView = (config: ProviderConfig): ModelProvider => {
  const { apiKey, ...shown } = config;
  return { ...shown, hasKey: Boolean(apiKey) };
};

export class ModelProviders {
  readonly #db: CycleDb;
  #providers: readonly ProviderConfig[];
  readonly #listeners = new Set<() => void>();
  #gateway: Gateway | undefined;
  #token: string | undefined;
  #closed = false;
  readonly team: TeamProvider | undefined;

  constructor(db: CycleDb, team?: TeamProvider) {
    this.#db = db;
    const raw = db.kvGet("providers", "list");
    this.#providers = raw !== undefined ? (JSON.parse(raw.valueJson) as ProviderConfig[]) : [];
    this.team = team;
    team?.onModelsChange(() => this.#changed());
  }

  static async load(dbOrPath: CycleDb | string, team?: TeamProvider): Promise<ModelProviders> {
    return new ModelProviders(resolveDb(dbOrPath).db, team);
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  list(): ModelProvider[] {
    return this.#providers.map(toView);
  }

  kinds(): ProviderKind[] {
    return providerKinds();
  }

  catalog(kind: string): ProviderModel[] {
    return catalogModels(kind);
  }

  models(): ProviderModelInfo[] {
    return [...this.#providers.flatMap(modelInfos), ...(this.team?.models() ?? [])];
  }

  async save(draftInput: ModelProviderDraft): Promise<ModelProvider> {
    const draft = ModelProviderDraftSchema.parse(draftInput);
    const providers = this.#providers;
    const existing = draft.id ? providers.find((provider) => provider.id === draft.id) : undefined;
    if (draft.id && !existing) refuse("That provider is gone.");
    const kind = existing?.kind ?? draft.kind;
    if (!isProviderKind(kind)) refuse("That kind of provider is not known.");
    const custom = kind === CUSTOM_PROVIDER_KIND;
    const baseUrl = cleanUrl(draft.baseUrl);
    if (custom && !baseUrl) refuse("A custom provider needs an address.");
    if (custom && draft.api === null) refuse("Choose the protocol the endpoint speaks.");
    const name =
      draft.name.trim().slice(0, 60) ||
      this.kinds().find((known) => known.id === kind)?.name ||
      "Custom";
    const key = draft.apiKey?.trim();
    const config: ProviderConfig = {
      id: existing?.id ?? this.#newId(providers, custom ? name : kind),
      name,
      kind,
      api: custom ? draft.api : null,
      baseUrl,
      apiKey:
        key === undefined
          ? existing && existing.baseUrl === baseUrl
            ? existing.apiKey
            : null
          : key || null,
      models: cleanModels(kind, draft.models),
    };
    const next = existing
      ? providers.map((provider) => (provider.id === config.id ? config : provider))
      : [...providers, config];
    this.#db.kvSet("providers", "list", JSON.stringify(next));
    this.#providers = next;
    this.#changed();
    return toView(config);
  }

  async remove(id: string): Promise<void> {
    if (!this.#providers.some((provider) => provider.id === id)) return;
    const next = this.#providers.filter((provider) => provider.id !== id);
    this.#db.kvSet("providers", "list", JSON.stringify(next));
    this.#providers = next;
    this.#changed();
  }

  adapterConfig(): AdapterProviders | undefined {
    const models = this.models();
    if (this.#closed || !models.length) return undefined;
    this.#token ??= randomBytes(32).toString("base64url");
    const token = this.#token;
    this.#gateway ??= startGateway({
      token,
      resolve: (ref) => {
        const parts = splitModelRef(ref);
        if (parts?.providerId === TEAM_MODEL_PREFIX)
          return this.team?.resolve(parts.modelId) ?? null;
        const config = parts && this.#providers.find(({ id }) => id === parts.providerId);
        const model = config && parts ? piModel(config, parts.modelId) : null;
        return config && model ? { model, apiKey: config.apiKey } : null;
      },
      onUnauthorized: async (ref, failedApiKey) => {
        const parts = splitModelRef(ref);
        if (parts?.providerId !== TEAM_MODEL_PREFIX || this.team === undefined) return false;
        return this.team.recoverAuth(
          "inference",
          failedApiKey !== null ? { token: failedApiKey } : undefined,
        );
      },
      onAccountDisabled: (ref, failedApiKey) => {
        const parts = splitModelRef(ref);
        if (parts?.providerId === TEAM_MODEL_PREFIX) {
          this.team?.reportAccountDisabled(
            "inference",
            failedApiKey !== null ? { token: failedApiKey } : undefined,
          );
        }
      },
    });
    return { url: this.#gateway.url, token, models };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#gateway?.stop();
    this.#gateway = undefined;
    await this.team?.close();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  #newId(providers: readonly ProviderConfig[], from: string): string {
    const base = slug(from) || "provider";
    const taken = new Set([TEAM_MODEL_PREFIX, ...providers.map((provider) => provider.id)]);
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id;
  }
}

export const isGoneOwnModel = (value: string | undefined, offered: readonly { id: string }[]) =>
  (value?.includes("/") ?? false) && !offered.some((info) => info.id === value);

export const withProviderModels = (
  schema: Record<string, unknown>,
  models: readonly {
    id: string;
    name: string;
    description: string;
    efforts: readonly { id: string }[];
    provider: { id: string; name: string };
  }[],
): Record<string, unknown> => {
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  const model = properties?.model;
  if (models.length === 0 || model === undefined || !Array.isArray(model.oneOf)) return schema;
  const added = models.map((info) => ({
    const: info.id,
    title: info.name,
    description: info.description,
    _meta: {
      [META.efforts]: info.efforts.map((effort) => effort.id),
      [META.provider]: info.provider,
    },
  }));
  return {
    ...schema,
    properties: { ...properties, model: { ...model, oneOf: [...model.oneOf, ...added] } },
  };
};
