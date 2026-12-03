import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

export const CUSTOM_PROVIDER_KIND = "custom";

export interface ProviderModel {
  id: string;
  name: string;
  reasoning: boolean;
  images: boolean;
  contextWindow: number;
  maxTokens: number;
}

export interface ProviderKind {
  id: string;
  name: string;
}

export interface ModelProvider {
  id: string;
  name: string;
  kind: string;
  api: ProviderApi | null;
  baseUrl: string | null;
  hasKey: boolean;
  models: ProviderModel[];
}

export const ProviderApiSchema = z.enum(PROVIDER_APIS);

export const ProviderModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(200),
  reasoning: z.boolean(),
  images: z.boolean(),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
});

export const ModelProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  api: ProviderApiSchema.nullable(),
  baseUrl: z.string().nullable(),
  hasKey: z.boolean(),
  models: z.array(ProviderModelSchema),
});

export const ModelProviderDraftSchema = z.object({
  id: z.string().optional(),
  name: z.string().max(200),
  kind: z.string().min(1).max(100),
  api: ProviderApiSchema.nullable(),
  baseUrl: z.string().max(2048).nullable(),
  apiKey: z.string().max(4096).optional(),
  models: z.array(ProviderModelSchema).max(200),
});

export const providersList = cycleMethod(
  "_cycle/providers/list",
  z.object({}),
  z.object({
    providers: z.array(ModelProviderSchema),
    kinds: z.array(z.object({ id: z.string(), name: z.string() })),
  }),
);

export const providersCatalog = cycleMethod(
  "_cycle/providers/catalog",
  z.object({ kind: z.string().min(1).max(100) }),
  z.object({ models: z.array(ProviderModelSchema) }),
);

export const providersSave = cycleMethod(
  "_cycle/providers/save",
  z.object({ provider: ModelProviderDraftSchema }),
  z.object({ provider: ModelProviderSchema }),
);

export const providersRemove = cycleMethod(
  "_cycle/providers/remove",
  z.object({ id: z.string().min(1) }),
  z.object({}),
);

export type ModelProviderDraft = z.input<typeof ModelProviderDraftSchema>;
