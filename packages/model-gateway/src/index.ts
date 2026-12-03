import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import * as P from "@cycle/protocol";
import * as pi from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  type BuiltinProvider,
  builtinProviders,
  getBuiltinModels,
} from "@earendil-works/pi-ai/providers/all";
import * as R from "./responses.ts";

export const TEAM_PI_PROVIDER = "cycle-team";
export const TEAM_MODEL_PREFIX = "team";
const CUSTOM_PI_PROVIDER = "cycle-custom";
export const NO_GATEWAY_TOOLS: Readonly<Record<string, string>> = {
  "x-bf-mcp-include-clients": "",
  "x-bf-mcp-include-tools": "",
};

const fieldOf = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null && k in v ? Reflect.get(v, k) : undefined;
const recordOf = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v === undefined ? ({} as Record<never, never>) : ({ [k]: v } as { [Q in K]: V });

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
export class InvalidGatewayUrl extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidGatewayUrl";
  }
}

export function validateGatewayUrl(given: string): string {
  let u: URL;
  try {
    u = new URL(given);
  } catch {
    throw new InvalidGatewayUrl("the gateway address is not a URL");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname)))
    throw new InvalidGatewayUrl(
      "the gateway address must use HTTPS (HTTP only on a loopback address)",
    );
  if (u.username !== "" || u.password !== "")
    throw new InvalidGatewayUrl("the gateway address must not hold a user name or password");
  return given.replace(/\/+$/, "");
}

export class PortalError extends Error {
  readonly status: number | undefined;
  readonly type: string | undefined;
  readonly traceId: string | undefined;
  readonly network: boolean;
  constructor(
    msg: string,
    o: { status?: number; type?: string; traceId?: string; network?: boolean } = {},
  ) {
    super(msg);
    this.name = "PortalError";
    [this.status, this.type, this.traceId, this.network] = [
      o.status,
      o.type,
      o.traceId,
      o.network ?? false,
    ];
  }
}

export interface GatewayModelCycle {
  vendor?: string;
  vendorName?: string;
  api?: "openai-responses" | "openai-completions";
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  efforts?: readonly string[];
  input?: readonly ("text" | "image")[];
}
export interface GatewayModel {
  id: string;
  name?: string;
  ownedBy?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  cycle?: GatewayModelCycle;
}
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

const asPosInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const asText = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asTrimmed = (v: unknown): string | undefined =>
  typeof v === "string" ? v.trim() || undefined : undefined;

function parseCycleMeta(raw: unknown): GatewayModelCycle | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const [api, rawEff, rawIn, r] = ["api", "efforts", "input", "reasoning"].map((k) =>
    fieldOf(raw, k),
  );
  const modalities = Array.isArray(rawIn)
    ? [...new Set(rawIn.filter((x): x is "text" | "image" => x === "text" || x === "image"))]
    : [];
  const efforts = Array.isArray(rawEff)
    ? [...new Set(rawEff.map(asTrimmed).filter((x): x is string => x !== undefined))]
    : undefined;
  const cycle: GatewayModelCycle = {
    ...opt("vendor", asTrimmed(fieldOf(raw, "vendor"))),
    ...opt("vendorName", asTrimmed(fieldOf(raw, "vendorName"))),
    ...opt("api", api === "openai-responses" || api === "openai-completions" ? api : undefined),
    ...opt("contextWindow", asPosInt(fieldOf(raw, "contextWindow"))),
    ...opt("maxTokens", asPosInt(fieldOf(raw, "maxTokens"))),
    ...opt("reasoning", typeof r === "boolean" ? r : undefined),
    ...opt("efforts", efforts),
    ...opt("input", modalities.length > 0 ? modalities : undefined),
  };
  return Object.keys(cycle).length > 0 ? cycle : undefined;
}

function describeBody(text: string): { message: string; type: string | undefined } {
  try {
    const body: unknown = JSON.parse(text);
    const [err, extra] = [fieldOf(body, "error"), fieldOf(body, "extra_fields")];
    const message =
      asText(fieldOf(err, "message")) ?? asText(err) ?? asText(fieldOf(body, "message")) ?? text;
    const type = [fieldOf(err, "type"), fieldOf(extra, "error_type"), fieldOf(err, "code")]
      .map(asText)
      .find((v) => v !== undefined);
    return { message, type };
  } catch {
    return { message: text, type: undefined };
  }
}

export class PortalClient {
  readonly baseUrl: string;
  readonly #fetch: Fetcher;
  constructor(baseUrl: string, options: { fetch?: Fetcher } = {}) {
    this.baseUrl = validateGatewayUrl(baseUrl);
    this.#fetch = options.fetch ?? fetch;
  }

  async models(token: string, options: { force?: boolean } = {}): Promise<GatewayModel[]> {
    const path = options.force === true ? "/v1/models?refresh=1" : "/v1/models";
    const list = fieldOf(await this.#getJson(path, token), "data");
    if (!Array.isArray(list))
      throw new PortalError("the gateway's list of models is not a list", { status: 200 });
    return list.flatMap((e: unknown) => {
      const id = fieldOf(e, "id");
      if (typeof id !== "string" || id === "") return [];
      const ctx =
        asPosInt(fieldOf(e, "context_length")) ?? asPosInt(fieldOf(e, "max_input_tokens"));
      return [
        {
          id,
          ...opt("name", asText(fieldOf(e, "name"))),
          ...opt("ownedBy", asText(fieldOf(e, "owned_by"))),
          ...opt("contextLength", ctx),
          ...opt("maxOutputTokens", asPosInt(fieldOf(e, "max_output_tokens"))),
          ...opt("cycle", parseCycleMeta(fieldOf(e, "cycle"))),
        },
      ];
    });
  }

  async #getJson(path: string, token: string): Promise<unknown> {
    let res: Response;
    try {
      const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
      const init: RequestInit = {
        method: "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      };
      res = await this.#fetch(`${this.baseUrl}${path}`, init);
    } catch (cause) {
      const found = fieldOf(fieldOf(cause, "cause"), "code") ?? fieldOf(cause, "code");
      throw new PortalError(
        `no answer from the gateway${typeof found === "string" ? ` (${found})` : ""}`,
        { network: true },
      );
    }
    const trace = opt("traceId", res.headers.get("x-bifrost-trace-id") ?? undefined);
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const { message, type } = describeBody(text);
      const scrubbed = token.length > 0 ? message.split(token).join("***") : message;
      throw new PortalError(scrubbed, { status: res.status, ...opt("type", type), ...trace });
    }
    try {
      return text === "" ? {} : (JSON.parse(text) as unknown);
    } catch {
      throw new PortalError("the gateway's answer is not JSON", { status: res.status, ...trace });
    }
  }
}

export type PortalFailureReason =
  | "unauthorized"
  | "account_disabled"
  | "unreachable"
  | "rate_limited"
  | "budget_exceeded"
  | "not_configured"
  | "gateway_error"
  | "other";

export const portalReasonOf = (e: unknown): PortalFailureReason => {
  if (!(e instanceof PortalError)) return "other";
  if (e.network) return "unreachable";
  if (e.status === 403 && e.type === "account_disabled") return "account_disabled";
  if (e.status === 401) return "unauthorized";
  if (e.status === 402 || e.type === "budget_exceeded") return "budget_exceeded";
  if (e.status === 429) return "rate_limited";
  if (e.status === 503 && e.type === "models_not_configured") return "not_configured";
  return "gateway_error";
};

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
const MAKERS: Readonly<Record<string, { vendor: string; providers: readonly BuiltinProvider[] }>> =
  {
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
export const vendorName = (v: string): string => VENDOR_NAMES[v] ?? v;

export interface CompanyModel extends pi.Model<pi.Api> {
  vendor?: string;
  vendorName?: string;
  efforts?: readonly string[];
}

export const isOpenAiModel = (m: Pick<pi.Model<pi.Api>, "api">): boolean =>
  m.api === "openai-responses";
const routeOf = (id: string): string => id.split("/")[0] ?? "";
const makerOf = (e: Pick<GatewayModel, "ownedBy">) => (e.ownedBy ? MAKERS[e.ownedBy] : undefined);

export function vendorOf(e: Pick<GatewayModel, "id" | "ownedBy">): string | undefined {
  const named = makerOf(e)?.vendor ?? e.ownedBy;
  if (named) return named;
  const r = routeOf(e.id);
  return (ROUTE_VENDORS[r] ?? r) || undefined;
}

function knownModel(e: Pick<GatewayModel, "id" | "ownedBy">): pi.Model<pi.Api> | undefined {
  const slash = e.id.indexOf("/");
  if (slash <= 0) return undefined;
  const modelId = e.id.slice(slash + 1);
  const route = ROUTES[routeOf(e.id)] ?? [];
  const maker = makerOf(e)?.providers ?? [];
  for (const p of [...route, ...maker.filter((x) => !route.includes(x))]) {
    const found = (getBuiltinModels(p) as readonly pi.Model<pi.Api>[]).find(
      (m) => m.id === modelId,
    );
    if (found) return found;
  }
  return undefined;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PROXY_COMPAT = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
} as const;

export function parsePortalModels(
  entries: readonly GatewayModel[],
  gatewayUrl: string,
): CompanyModel[] {
  const baseUrl = `${gatewayUrl.replace(/\/+$/, "")}/v1`;
  return entries
    .filter((e) => !e.id.startsWith("typesafe/"))
    .map((e): CompanyModel => {
      const c = e.cycle;
      const vendor = c?.vendor ?? vendorOf(e);
      const api: pi.Api =
        c?.api ?? (vendor === "openai" ? "openai-responses" : "openai-completions");
      const openAi = api === "openai-responses";
      const validEfforts = c?.efforts?.filter(R.isEffort);
      const entryName = e.name && e.name !== e.id.slice(e.id.indexOf("/") + 1) ? e.name : undefined;
      const common = {
        id: e.id,
        provider: TEAM_PI_PROVIDER,
        baseUrl,
        api,
        ...opt("vendor", vendor),
        ...opt("vendorName", c?.vendorName),
        ...opt("efforts", validEfforts),
      };
      const [cw, mt] = [c?.contextWindow ?? e.contextLength, c?.maxTokens ?? e.maxOutputTokens];
      const known = knownModel(e);
      const compat = {
        ...(openAi
          ? { supportsMidConvoEffort: false }
          : { supportsStore: false, supportsMidConvoSystemMessages: true }),
        ...(vendor === "anthropic" ? { cacheControlFormat: "anthropic" as const } : {}),
      };
      if (known)
        return {
          ...known,
          ...common,
          headers: { ...known.headers, ...NO_GATEWAY_TOOLS },
          name: entryName ?? known.name,
          ...opt("contextWindow", cw),
          ...opt("maxTokens", mt),
          ...opt("reasoning", c?.reasoning),
          ...(c?.input ? { input: [...c.input] } : {}),
          compat: openAi ? { ...known.compat, ...compat } : compat,
        };
      const reasoning = c?.reasoning ?? false;
      const proxy =
        reasoning && (validEfforts?.length ?? 0) > 0
          ? { ...PROXY_COMPAT, supportsReasoningEffort: true }
          : PROXY_COMPAT;
      return {
        ...common,
        name: entryName ?? e.id,
        reasoning,
        input: c?.input ? [...c.input] : ["text"],
        cost: ZERO_COST,
        contextWindow: cw ?? 128_000,
        maxTokens: mt ?? 16_384,
        compat: openAi ? compat : { ...proxy, ...compat },
        headers: { ...NO_GATEWAY_TOOLS },
      };
    });
}

const OPENAI_OUT = ["prompt_cache_options", "prompt_cache_retention", "prompt_cache_key"] as const;

export function withAnswerLogprobs(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) return undefined;
  let added = false;
  const items = input.map((item: unknown) => {
    const c = fieldOf(item, "content");
    if (
      fieldOf(item, "type") !== "message" ||
      fieldOf(item, "role") !== "assistant" ||
      !Array.isArray(c)
    )
      return item;
    const content = c.map((part: unknown) => {
      if (fieldOf(part, "type") !== "output_text" || fieldOf(part, "logprobs") !== undefined)
        return part;
      added = true;
      return { ...recordOf(part), logprobs: [] };
    });
    return { ...recordOf(item), content };
  });
  return added ? items : undefined;
}

function refusedFieldsOut(body: unknown, model: Pick<pi.Model<pi.Api>, "api">): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  const openAi = isOpenAiModel(model);
  const out = ["service_tier", ...(openAi ? OPENAI_OUT : [])].filter((f) => f in body);
  const input = openAi ? withAnswerLogprobs(fieldOf(body, "input")) : undefined;
  if (out.length === 0 && input === undefined) return undefined;
  const kept = recordOf(body);
  for (const f of out) delete kept[f];
  if (input !== undefined) kept.input = input;
  return kept;
}

export function withoutRefusedFields(api: pi.ProviderStreams): pi.ProviderStreams {
  const strip = <O extends pi.StreamOptions>(o: O | undefined): O => ({
    ...(o as O),
    onPayload: async (payload: unknown, model: pi.Model<pi.Api>) => {
      const replaced = await o?.onPayload?.(payload, model);
      return refusedFieldsOut(replaced ?? payload, model) ?? replaced;
    },
  });
  return {
    ...api,
    stream: (m, c, o) => api.stream(m, c, strip(o)),
    streamSimple: (m, c, o) => api.streamSimple(m, c, strip(o)),
  };
}

export type ProviderConfig = Omit<P.ModelProvider, "hasKey"> & { apiKey: string | null };

const NOT_BY_KEY = new Set(["amazon-bedrock", "github-copilot", "google-vertex", "radius"]);
let builtin: Map<string, pi.Provider> | null = null;

function services(): Map<string, pi.Provider> {
  builtin ??= new Map(
    builtinProviders()
      .filter((p) => {
        const ms = p.getModels();
        return (
          p.auth.apiKey !== undefined &&
          !NOT_BY_KEY.has(p.id) &&
          ms.length > 0 &&
          ms.every((m) => m.baseUrl && !m.baseUrl.includes("{"))
        );
      })
      .map((p) => [p.id, p]),
  );
  return builtin;
}

export const providerKinds = (): P.ProviderKind[] =>
  [...services().values()]
    .map((p) => ({ id: p.id, name: p.name }))
    .toSorted((a, b) => a.name.localeCompare(b.name));

export const isProviderKind = (k: string): boolean =>
  k === P.CUSTOM_PROVIDER_KIND || services().has(k);

export const catalogModels = (kind: string): P.ProviderModel[] =>
  (services().get(kind)?.getModels() ?? []).map((m) => ({
    id: m.id,
    name: m.name,
    reasoning: m.reasoning,
    images: m.input.includes("image"),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));

export function piModel(c: ProviderConfig, modelId: string): pi.Model<pi.Api> | null {
  const chosen = c.models.find((m) => m.id === modelId);
  if (!chosen) return null;
  if (c.kind !== P.CUSTOM_PROVIDER_KIND) {
    const known = services()
      .get(c.kind)
      ?.getModels()
      .find((m) => m.id === modelId);
    return !known ? null : c.baseUrl ? { ...known, baseUrl: c.baseUrl } : known;
  }
  if (!c.api || !c.baseUrl) return null;
  return {
    id: chosen.id,
    name: chosen.name,
    api: c.api,
    provider: CUSTOM_PI_PROVIDER,
    baseUrl: c.baseUrl,
    reasoning: chosen.reasoning,
    input: chosen.images ? ["text", "image"] : ["text"],
    cost: ZERO_COST,
    contextWindow: chosen.contextWindow,
    maxTokens: chosen.maxTokens,
  };
}

export const modelRef = (providerId: string, modelId: string): string => `${providerId}/${modelId}`;
export function splitModelRef(ref: string): { providerId: string; modelId: string } | null {
  const slash = ref.indexOf("/");
  return slash <= 0 || slash === ref.length - 1
    ? null
    : { providerId: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export interface ProviderModelInfo {
  id: string;
  name: string;
  description: string;
  efforts: { id: R.Effort; description: string }[];
  defaultEffort: R.Effort | null;
  images: boolean;
  contextWindow: number;
  provider: { id: string; name: string };
}

const buildInfo = (
  base: Omit<ProviderModelInfo, "efforts" | "defaultEffort">,
  levels: readonly string[],
): ProviderModelInfo => {
  const effs = R.EFFORTS.filter((e) => levels.includes(e));
  const defaultEffort = effs.includes("medium") ? "medium" : (effs[0] ?? null);
  return { ...base, efforts: effs.map((id) => ({ id, description: "" })), defaultEffort };
};

export const modelInfos = (c: ProviderConfig): ProviderModelInfo[] =>
  c.models.flatMap((m) => {
    const pm = piModel(c, m.id);
    if (!pm) return [];
    const base = {
      id: modelRef(c.id, m.id),
      name: m.name || m.id,
      description: c.name,
      images: m.images,
      contextWindow: m.contextWindow,
      provider: { id: c.id, name: c.name },
    };
    return [buildInfo(base, pm.reasoning ? pi.getSupportedThinkingLevels(pm) : [])];
  });

export function teamModelInfo(m: CompanyModel): ProviderModelInfo {
  const vendor = m.vendor ?? "team";
  const name = m.vendorName ?? vendorName(vendor);
  const compat = m.compat as { supportsReasoningEffort?: boolean } | undefined;
  const levels =
    !m.reasoning || compat?.supportsReasoningEffort === false
      ? []
      : (m.efforts ?? pi.getSupportedThinkingLevels(m));
  return buildInfo(
    {
      id: modelRef(TEAM_MODEL_PREFIX, m.id),
      name: m.name,
      description: name,
      images: m.input.includes("image"),
      contextWindow: m.contextWindow,
      provider: { id: `team:${vendor}`, name },
    },
    levels,
  );
}

type StreamRequest = {
  apiKey: string | null;
  effort: R.Effort | null;
  sessionId: string | null;
  signal: AbortSignal;
};
export type ModelStream = (
  model: pi.Model<pi.Api>,
  context: pi.Context,
  request: StreamRequest,
) => AsyncIterable<pi.AssistantMessageEvent>;

export interface GatewayOptions {
  token: string;
  resolve(model: string): { model: pi.Model<pi.Api>; apiKey: string | null } | null;
  onUnauthorized?: (modelRef: string, failedApiKey: string | null) => Promise<boolean>;
  onAccountDisabled?: (modelRef: string, failedApiKey: string | null) => void;
  stream?: ModelStream;
  port?: number;
}
export type Gateway = { readonly url: string; stop(): void };

let shared: pi.Models | null = null;
function piModels(): pi.Models {
  if (shared) return shared;
  const models = pi.createModels();
  for (const p of builtinProviders()) models.setProvider(p);
  const auth = { apiKey: { name: "Cycle", resolve: async () => ({ auth: {} }) } };
  const [comp, resp, anth] = [openAICompletionsApi(), openAIResponsesApi(), anthropicMessagesApi()];
  const customApi = {
    "openai-completions": comp,
    "openai-responses": resp,
    "anthropic-messages": anth,
  };
  const teamApi = {
    "openai-completions": withoutRefusedFields(openAICompletionsApi()),
    "openai-responses": withoutRefusedFields(openAIResponsesApi()),
  };
  models.setProvider(
    pi.createProvider({ id: CUSTOM_PI_PROVIDER, auth, models: [], api: customApi }),
  );
  models.setProvider(pi.createProvider({ id: TEAM_PI_PROVIDER, auth, models: [], api: teamApi }));
  shared = models;
  return models;
}

const piStream: ModelStream = (m, c, r) =>
  piModels().streamSimple(m, c, {
    signal: r.signal,
    ...(r.apiKey ? { apiKey: r.apiKey } : {}),
    ...(r.effort && m.reasoning ? { reasoning: r.effort } : {}),
    ...(r.sessionId ? { sessionId: r.sessionId } : {}),
  });

const LEADING_STATUS = /^(?:[\w -]+ API error \((\d{3})\):|(\d{3})(?:\s|:|$))/i;
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 422]);

function errorStatusOf(msg: string): number | null {
  const m = LEADING_STATUS.exec(msg);
  const c = m ? Number(m[1] ?? m[2]) : Number.NaN;
  return Number.isInteger(c) ? c : null;
}

function isAccountDisabled(status: number | null, msg: string): boolean {
  if (status !== 403) return false;
  const i = msg.indexOf("{");
  if (i !== -1) {
    try {
      const p = JSON.parse(msg.slice(i)) as Record<string, unknown>;
      const nested = p.error as Record<string, unknown> | undefined;
      if (p.type === "account_disabled" || nested?.type === "account_disabled") return true;
    } catch {}
  }
  return /\baccount_disabled\b/.test(msg);
}

const missingModelMessage = (ref: string): string =>
  ref.startsWith(`${TEAM_MODEL_PREFIX}/`)
    ? `The team model "${ref.slice(TEAM_MODEL_PREFIX.length + 1) || ref}" is no longer available from the company gateway. Switch to another model in session settings.`
    : `No provider in Cycle's settings offers the model "${ref}". Choose another model.`;

const digest = (v: string): Buffer => createHash("sha256").update(v).digest();
const refuse = (status: number, message: string): Response =>
  Response.json({ error: { message } }, { status });
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function firstEvents(events: AsyncGenerator<R.ResponseEvent>) {
  const head: R.ResponseEvent[] = [];
  const ok = () => ({ head, refused: null, unauthorized: false, accountDisabled: false });
  for (;;) {
    const next = await events.next();
    if (next.done) return ok();
    head.push(next.value);
    if (next.value.type === "response.failed") {
      const { code, message } = (
        next.value.response as { error: { code: string; message: string } }
      ).error;
      const [status, ovf] = [errorStatusOf(message), code === "context_length_exceeded"];
      return {
        head,
        refused: status !== null && REFUSAL_STATUSES.has(status) && !ovf ? message : null,
        unauthorized: status === 401 && !ovf,
        accountDisabled: !ovf && isAccountDisabled(status, message),
      };
    }
    if (next.value.type !== "response.created") return ok();
  }
}

export function startGateway(options: GatewayOptions): Gateway {
  const stream = options.stream ?? piStream;
  const expected = digest(`Bearer ${options.token}`);
  const signatures: R.CallSignatures = new Map();
  const originOf = (m: pi.Model<pi.Api>) => ({
    api: m.api,
    provider: m.provider,
    model: m.id,
    contextWindow: m.contextWindow,
  });

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    async fetch(request, bunServer) {
      const host = request.headers.get("host") ?? "";
      if (host !== `127.0.0.1:${bunServer.port}` && host !== `localhost:${bunServer.port}`)
        return refuse(403, "forbidden");
      if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), expected))
        return refuse(401, "unauthorized");
      if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/responses"))
        return refuse(404, "not found");

      let body: R.ResponsesRequest;
      try {
        body = (await request.json()) as R.ResponsesRequest;
      } catch {
        return refuse(400, "The request is not JSON.");
      }
      if (!Array.isArray(body?.input)) return refuse(400, "The request has no input.");
      const target = options.resolve(body.model);
      if (!target) return refuse(400, missingModelMessage(body.model));

      const initOrigin = originOf(target.model);
      const initTrans = R.toContext(body, Date.now(), initOrigin, signatures);
      const open = (
        res: { model: pi.Model<pi.Api>; apiKey: string | null },
        id: string,
        reused?: R.Translated,
      ) => {
        const orig = originOf(res.model);
        const tr = reused ?? R.toContext(body, Date.now(), orig, signatures);
        const sReq = {
          apiKey: res.apiKey,
          effort: tr.effort,
          sessionId: tr.sessionId,
          signal: request.signal,
        };
        return R.toResponseEvents(
          stream(res.model, tr.context, sReq),
          id,
          tr.names,
          orig,
          signatures,
        );
      };

      let [responseId, activeApiKey] = [`resp_${randomUUID()}`, target.apiKey];
      let events = open(target, responseId, initTrans);
      let first: Awaited<ReturnType<typeof firstEvents>>;
      try {
        first = await firstEvents(events);
        if (first.unauthorized && options.onUnauthorized && !request.signal.aborted) {
          void events.return(undefined);
          if (
            (await options.onUnauthorized(body.model, activeApiKey).catch(() => false)) &&
            !request.signal.aborted
          ) {
            const retried = options.resolve(body.model);
            if (!retried) return refuse(400, missingModelMessage(body.model));
            [responseId, activeApiKey] = [`resp_${randomUUID()}`, retried.apiKey];
            const same = JSON.stringify(initOrigin) === JSON.stringify(originOf(retried.model));
            events = open(retried, responseId, same ? initTrans : undefined);
            first = await firstEvents(events);
          }
        }
      } catch (e) {
        return refuse(502, errMsg(e));
      }

      if (first.accountDisabled && options.onAccountDisabled && !request.signal.aborted) {
        try {
          options.onAccountDisabled(body.model, activeApiKey);
        } catch {}
      }
      if (first.refused !== null) {
        void events.return(undefined);
        return refuse(400, first.refused);
      }

      const enc = new TextEncoder();
      const frame = (ev: R.ResponseEvent) =>
        enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      const [activeEvents, activeId] = [events, responseId];
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(ctrl) {
            try {
              for (const ev of first.head) ctrl.enqueue(frame(ev));
              for await (const ev of activeEvents) ctrl.enqueue(frame(ev));
            } catch (e) {
              ctrl.enqueue(frame(R.failure(activeId, errMsg(e))));
            }
            ctrl.close();
          },
          cancel: () => void activeEvents.return(undefined),
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => void server.stop(true) };
}
