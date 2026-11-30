import type { Api, Model } from "@earendil-works/pi-ai";
import { type BuiltinProvider, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { GatewayModel } from "./portal-client.ts";

/** The efforts codex can ask for that pi-ai has a thinking level of the same name for. */
export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(value: unknown): value is Effort {
  return EFFORTS.includes(value as Effort);
}

/** The pi-ai provider id the team models are routed by. */
export const TEAM_PI_PROVIDER = "cycle-team";

/** The first segment of a team model's reference (`team/<gateway model id>`). */
export const TEAM_MODEL_PREFIX = "team";

/**
 * The pi-ai providers whose models a gateway route serves, best first. A route is an upstream supplier, not a vendor:
 * `sub2api` sells OpenAI's models, `magpie` sells two makers' (so it is left out on purpose; its entries say who made them).
 */
const ROUTES: Readonly<Record<string, readonly BuiltinProvider[]>> = {
  deepseek: ["deepseek"],
  zai_coding_cn: ["zai-coding-cn", "zai"],
  sub2api: ["openai"],
  "magpie-anthropic": ["anthropic"],
  "magpie-claude-code": ["anthropic"],
};

/** The maker a route's models are, for a route that sells one maker's. */
const ROUTE_VENDORS: Readonly<Record<string, string>> = {
  sub2api: "openai",
  "magpie-anthropic": "anthropic",
  "magpie-claude-code": "anthropic",
};

interface Maker {
  vendor: string;
  providers: readonly BuiltinProvider[];
}

/** What the gateway's `owned_by` means. Anything not here is shown as it is. */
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

/** The name a person sees for a vendor; an unknown vendor keeps its own id. */
export function vendorName(vendor: string): string {
  return VENDOR_NAMES[vendor] ?? vendor;
}

/** A team model: pi-ai's definition plus what the gateway said, and the vendor that made it. */
export interface CompanyModel extends Model<Api> {
  vendor?: string;
  vendorName?: string;
  efforts?: readonly string[];
}

/**
 * What a request says so that the gateway adds no MCP tools of its own. Bifrost attaches the tools of the MCP clients a
 * key may use to every chat request unless either header is empty; the model would call tools this app does not have.
 */
export const NO_GATEWAY_TOOLS: Readonly<Record<string, string>> = {
  "x-bf-mcp-include-clients": "",
  "x-bf-mcp-include-tools": "",
};

/** The thinking level stays a `reasoning.effort`, not `configuration_update` input items the gateway may not pass on. */
export const NO_MID_CONVERSATION_EFFORT = { supportsMidConvoEffort: false } as const;

/** A system prompt section that changed mid-conversation goes as a system message where it changed (keeps the cache). */
const MID_CONVERSATION_SYSTEM = { supportsMidConvoSystemMessages: true } as const;

/** No `store` on chat completions: not every server behind the gateway takes it. */
const NO_STORE = { supportsStore: false } as const;

/** Mark the prompt's cache breakpoints the way Anthropic's API takes them; the gateway caches nothing without them. */
const ANTHROPIC_CACHE = { cacheControlFormat: "anthropic" } as const;

/** An OpenAI-compatible server behind a proxy, for a model pi-ai does not define. */
const PROXY_COMPAT = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
} as const;

/** What is assumed of a model pi-ai does not define: small, text only, no thinking. */
const UNKNOWN = { contextWindow: 128_000, maxTokens: 16_384 };

/** The gateway's models that are not chat models (Jev classifies structured state). */
const isChat = (id: string): boolean => !id.startsWith("typesafe/");

const routeOf = (id: string): string => id.split("/")[0] ?? "";
const makerOf = (entry: Pick<GatewayModel, "ownedBy">): Maker | undefined =>
  entry.ownedBy === undefined ? undefined : MAKERS[entry.ownedBy];

/** Whether a team model answers on OpenAI's own API, the one sign that survives onto the model. */
export const isOpenAiModel = (model: Pick<Model<Api>, "api">): boolean =>
  model.api === "openai-responses";

/**
 * The model's maker: what the gateway's `owned_by` maps to, else `owned_by` itself, else the route (a route that sells one
 * maker's models, else its own name). Nothing is guessed from a model's name.
 */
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

/** The gateway's name, unless it is empty or only the bare model id (Claude's entries do that). */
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

/**
 * The chat models of `entries` as pi-ai models of the team provider, whose id is the gateway's own (route and slash
 * included). Uses standardized `cycle` metadata from `cloud/gateway` when present, falling back to pi-ai / route
 * heuristics otherwise.
 */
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
          // pi-ai's own compat is for its own api (an Anthropic model's is for `anthropic-messages`), not ours.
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
