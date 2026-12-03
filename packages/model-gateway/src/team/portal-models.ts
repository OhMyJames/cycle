import type { Api, Model } from "@earendil-works/pi-ai";
import { type BuiltinProvider, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { GatewayModel } from "./portal-client.ts";

export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(value: unknown): value is Effort {
  return EFFORTS.includes(value as Effort);
}

export const TEAM_PI_PROVIDER = "cycle-team";

export const TEAM_MODEL_PREFIX = "team";

const ROUTES: Readonly<Record<string, readonly BuiltinProvider[]>> = {
  deepseek: ["deepseek"],
  zai_coding_cn: ["zai-coding-cn", "zai"],
  sub2api: ["openai"],
  "magpie-anthropic": ["anthropic"],
  "magpie-claude-code": ["anthropic"],
};

const ROUTE_VENDORS: Readonly<Record<string, string>> = {
  sub2api: "openai",
  "magpie-anthropic": "anthropic",
  "magpie-claude-code": "anthropic",
};

interface Maker {
  vendor: string;
  providers: readonly BuiltinProvider[];
}

const MAKERS: Readonly<Record<string, Maker>> = {
  openai: { vendor: "openai", providers: ["openai"] },
  codex: { vendor: "openai", providers: ["openai"] },
  zcode: { vendor: "zai", providers: ["zai-coding-cn", "zai"] },
  deepseek: { vendor: "deepseek", providers: ["deepseek"] },
};

const VENDOR_NAMES: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  zai: "Z.AI",
};

export function vendorName(vendor: string): string {
  return VENDOR_NAMES[vendor] ?? vendor;
}

export interface CompanyModel extends Model<Api> {
  vendor?: string;
  vendorName?: string;
  efforts?: readonly string[];
}

export const NO_GATEWAY_TOOLS: Readonly<Record<string, string>> = {
  "x-bf-mcp-include-clients": "",
  "x-bf-mcp-include-tools": "",
};

export const NO_MID_CONVERSATION_EFFORT = { supportsMidConvoEffort: false } as const;

const MID_CONVERSATION_SYSTEM = { supportsMidConvoSystemMessages: true } as const;

const NO_STORE = { supportsStore: false } as const;

const ANTHROPIC_CACHE = { cacheControlFormat: "anthropic" } as const;

const PROXY_COMPAT = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
} as const;

const UNKNOWN = { contextWindow: 128_000, maxTokens: 16_384 };

const isChat = (id: string): boolean => !id.startsWith("typesafe/");

const routeOf = (id: string): string => id.split("/")[0] ?? "";
const makerOf = (entry: Pick<GatewayModel, "ownedBy">): Maker | undefined =>
  entry.ownedBy === undefined ? undefined : MAKERS[entry.ownedBy];

export const isOpenAiModel = (model: Pick<Model<Api>, "api">): boolean =>
  model.api === "openai-responses";

export function vendorOf(entry: Pick<GatewayModel, "id" | "ownedBy">): string | undefined {
  const named = makerOf(entry)?.vendor ?? entry.ownedBy;
  if (named !== undefined && named !== "") return named;
  const route = routeOf(entry.id);
  const vendor = ROUTE_VENDORS[route] ?? route;
  return vendor === "" ? undefined : vendor;
}

function providersFor(entry: Pick<GatewayModel, "id" | "ownedBy">): readonly BuiltinProvider[] {
  const route = ROUTES[routeOf(entry.id)] ?? [];
  const maker = makerOf(entry)?.providers ?? [];
  return [...route, ...maker.filter((provider) => !route.includes(provider))];
}

function nameOf(entry: Pick<GatewayModel, "id" | "name">): string | undefined {
  const bare = entry.id.slice(entry.id.indexOf("/") + 1);
  return entry.name === undefined || entry.name === "" || entry.name === bare
    ? undefined
    : entry.name;
}

function knownModel(id: string, providers: readonly BuiltinProvider[]): Model<Api> | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0) return undefined;
  const modelId = id.slice(slash + 1);
  for (const provider of providers) {
    const models: readonly Model<Api>[] = getBuiltinModels(provider);
    const found = models.find((model) => model.id === modelId);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function parsePortalModels(
  entries: readonly GatewayModel[],
  gatewayUrl: string,
): CompanyModel[] {
  const base = gatewayUrl.replace(/\/+$/, "");
  return entries
    .filter((entry) => isChat(entry.id))
    .map((entry): CompanyModel => {
      const cycle = entry.cycle;
      const vendor = cycle?.vendor ?? vendorOf(entry);
      const api: Api =
        cycle?.api ?? (vendor === "openai" ? "openai-responses" : "openai-completions");
      const openAi = api === "openai-responses";
      const validEfforts = cycle?.efforts?.filter((effort): effort is Effort => isEffort(effort));
      const common = {
        id: entry.id,
        provider: TEAM_PI_PROVIDER,
        baseUrl: `${base}/v1`,
        api,
        ...(vendor === undefined ? {} : { vendor }),
        ...(cycle?.vendorName === undefined ? {} : { vendorName: cycle.vendorName }),
        ...(validEfforts === undefined ? {} : { efforts: validEfforts }),
      };
      const contextWindow = cycle?.contextWindow ?? entry.contextLength;
      const maxTokens = cycle?.maxTokens ?? entry.maxOutputTokens;
      const reported = {
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(cycle?.reasoning === undefined ? {} : { reasoning: cycle.reasoning }),
        ...(cycle?.input === undefined ? {} : { input: [...cycle.input] }),
      };
      const known = knownModel(entry.id, providersFor(entry));
      const compat = {
        ...(openAi ? NO_MID_CONVERSATION_EFFORT : { ...NO_STORE, ...MID_CONVERSATION_SYSTEM }),
        ...(vendor === "anthropic" ? ANTHROPIC_CACHE : {}),
      };
      if (known !== undefined) {
        return {
          ...known,
          ...common,
          headers: { ...known.headers, ...NO_GATEWAY_TOOLS },
          name: nameOf(entry) ?? known.name,
          ...reported,
          compat: openAi ? { ...known.compat, ...compat } : compat,
        };
      }
      const reasoning = cycle?.reasoning ?? false;
      const supportsReasoningEffort = reasoning && (validEfforts?.length ?? 0) > 0;
      const proxyCompat = supportsReasoningEffort
        ? { ...PROXY_COMPAT, supportsReasoningEffort: true }
        : PROXY_COMPAT;
      return {
        ...common,
        name: nameOf(entry) ?? entry.id,
        reasoning,
        input: cycle?.input ? [...cycle.input] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: contextWindow ?? UNKNOWN.contextWindow,
        maxTokens: maxTokens ?? UNKNOWN.maxTokens,
        compat: openAi ? compat : { ...proxyCompat, ...compat },
        headers: { ...NO_GATEWAY_TOOLS },
      };
    });
}
