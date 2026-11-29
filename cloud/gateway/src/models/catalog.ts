import type { BifrostConfig } from "../config.ts";
import type { BrokerFetch } from "../oidc-broker.ts";
import { MAX_UPSTREAM_ERROR_BYTES, readBoundedText, readErrorTextSafe } from "./compat.ts";

export type ModelApi = "openai-responses" | "openai-completions";
export type ModelInputModality = "text" | "image";

export type CycleModelMeta = {
  vendor: string;
  vendorName: string;
  api: ModelApi;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  efforts: string[];
  input: ModelInputModality[];
};

export type NormalizedModel = {
  id: string;
  object: "model";
  name: string;
  owned_by?: string;
  context_length: number;
  max_output_tokens: number;
  cycle: CycleModelMeta;
};

export type ModelListResponse = {
  object: "list";
  data: NormalizedModel[];
};

export type ModelsCatalog = {
  getModels(opts?: { refresh?: boolean }): Promise<NormalizedModel[]>;
};

export class CatalogUpstreamError extends Error {
  readonly status: number | undefined;
  readonly bodyText: string;
  readonly network: boolean;
  readonly traceId: string | undefined;
  readonly retryAfter: string | undefined;

  constructor(
    message: string,
    opts: {
      status?: number | undefined;
      bodyText?: string | undefined;
      network?: boolean | undefined;
      traceId?: string | undefined;
      retryAfter?: string | undefined;
    } = {},
  ) {
    super(message);
    this.name = "CatalogUpstreamError";
    this.status = opts.status;
    this.bodyText = opts.bodyText ?? "";
    this.network = opts.network ?? false;
    this.traceId = opts.traceId;
    this.retryAfter = opts.retryAfter;
  }
}

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const MAX_CATALOG_BODY_BYTES = 4 * 1024 * 1024;

const STANDARD_EFFORTS: readonly string[] = ["low", "medium", "high"];
const OPUS_EFFORTS: readonly string[] = ["low", "medium", "high", "max"];
const TEXT_ONLY: readonly ModelInputModality[] = ["text"];
const TEXT_AND_IMAGE: readonly ModelInputModality[] = ["text", "image"];

/** Maps Bifrost `owned_by` values to canonical vendor ids; unknown values stay as-is. */
const MAKERS: Readonly<Record<string, string>> = {
  openai: "openai",
  codex: "openai",
  zcode: "zai",
  deepseek: "deepseek",
};

/** Maps supplier route prefixes to canonical vendor ids when `owned_by` is absent. */
const ROUTE_VENDORS: Readonly<Record<string, string>> = {
  sub2api: "openai",
  "magpie-anthropic": "anthropic",
  "magpie-claude-code": "anthropic",
};

const VENDOR_NAMES: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  zai: "Z.AI",
};

type ModelHints = {
  name?: string;
  reasoning: boolean;
  efforts: readonly string[];
  input: readonly ModelInputModality[];
};

const KNOWN_EXACT: Readonly<Record<string, ModelHints>> = {
  "deepseek-flash": {
    name: "DeepSeek Flash",
    reasoning: false,
    efforts: [],
    input: TEXT_ONLY,
  },
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    reasoning: true,
    efforts: STANDARD_EFFORTS,
    input: TEXT_ONLY,
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const asPositiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(asNonEmptyString).filter((item): item is string => item !== undefined);
  return items.length > 0 ? [...new Set(items)] : undefined;
};

const asInputModalities = (entry: Record<string, unknown>): ModelInputModality[] | undefined => {
  const raw = entry.input_modalities ?? entry.input;
  if (Array.isArray(raw)) {
    const out: ModelInputModality[] = [];
    for (const item of raw) {
      if ((item === "text" || item === "image") && !out.includes(item)) out.push(item);
    }
    if (out.length > 0) return out;
  }
  const vision = asBoolean(entry.supports_vision);
  if (vision !== undefined) return vision ? ["text", "image"] : ["text"];
  return undefined;
};

const capitalize = (word: string): string =>
  word.length === 0 ? word : `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`;

function titleRest(rest: string): string {
  return rest
    .split("-")
    .filter((part) => part !== "")
    .map(capitalize)
    .join(" ");
}

/** Infers readable name and capability defaults for mainstream model families from the bare id. */
function inferModelHints(bareId: string): ModelHints {
  const lower = bareId.toLowerCase();
  const exact = KNOWN_EXACT[lower];
  if (exact) return exact;

  // OpenAI GPT-5 / GPT-6 family (e.g. gpt-6.1-sol, gpt-6-luna, gpt-5.2, gpt-5.2-codex)
  const gptMatch = /^gpt-([56](?:\.\d+)?)(?:-(.+))?$/.exec(lower);
  if (gptMatch) {
    const ver = gptMatch[1];
    const rest = gptMatch[2];
    const suffix = rest ? ` ${titleRest(rest)}` : "";
    const isChatVariant = rest !== undefined && /(?:^|-)chat(?:$|-)/.test(rest);
    return {
      name: `GPT-${ver}${suffix}`,
      reasoning: !isChatVariant,
      efforts: isChatVariant ? [] : STANDARD_EFFORTS,
      input: TEXT_AND_IMAGE,
    };
  }

  // OpenAI o1 / o3 / o4 / codex reasoning models
  if (/^(?:o[134](?:$|[-.])|codex(?:$|[-.])|.*-codex(?:$|[-.]))/.test(lower)) {
    const textOnly = lower.startsWith("o3-mini") || lower.startsWith("o1-mini");
    return {
      reasoning: true,
      efforts: STANDARD_EFFORTS,
      input: textOnly ? TEXT_ONLY : TEXT_AND_IMAGE,
    };
  }

  // OpenAI GPT-4o / GPT-4.1 multimodal non-reasoning models
  if (/^gpt-4(?:o|\.1)(?:$|[-.])/.test(lower)) {
    return { reasoning: false, efforts: [], input: TEXT_AND_IMAGE };
  }

  // Anthropic Claude family (e.g. claude-opus-5-5, claude-sonnet-4-5, claude-sonnet-4-20250514)
  const claudeMatch = /^claude-(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2})(?=$|-))?(?:-(.+))?$/.exec(
    lower,
  );
  if (claudeMatch) {
    const tier = claudeMatch[1] as string;
    const major = claudeMatch[2] as string;
    const minor = claudeMatch[3];
    const extra = claudeMatch[4];
    const version = minor ? `${major}.${minor}` : major;
    // Ignore trailing date stamps like 20250514 in readable names
    const suffix = extra && !/^\d{8}$/.test(extra) ? ` ${titleRest(extra)}` : "";
    const isLegacy = Number(major) <= 3 && !(major === "3" && tier === "sonnet" && minor === "7");
    return {
      name: `Claude ${capitalize(tier)} ${version}${suffix}`,
      reasoning: !isLegacy,
      efforts: isLegacy ? [] : tier === "opus" ? OPUS_EFFORTS : STANDARD_EFFORTS,
      input: TEXT_AND_IMAGE,
    };
  }
  if (lower.startsWith("claude-")) {
    const isClaude3 = /^claude-3(?:[-.]|$)/.test(lower);
    const isClaude37Sonnet = /^claude-3[-.]7-sonnet(?:[-.]|$)/.test(lower);
    if (isClaude3 && !isClaude37Sonnet) {
      return { reasoning: false, efforts: [], input: TEXT_AND_IMAGE };
    }
    return {
      reasoning: true,
      efforts: lower.includes("opus") ? OPUS_EFFORTS : STANDARD_EFFORTS,
      input: TEXT_AND_IMAGE,
    };
  }

  // DeepSeek reasoning families (deepseek-r1*, deepseek-reasoner*, deepseek-v4*)
  if (/^deepseek-(?:r1|reasoner|v4)/.test(lower)) {
    return { reasoning: true, efforts: STANDARD_EFFORTS, input: TEXT_ONLY };
  }

  // Z.AI GLM-5 family (e.g. glm-5.3, glm-5.3-flash)
  const glmMatch = /^glm-(5(?:\.\d+)?)(?:-(.+))?$/.exec(lower);
  if (glmMatch) {
    const ver = glmMatch[1];
    const suffix = glmMatch[2] ? ` ${titleRest(glmMatch[2])}` : "";
    return {
      name: `GLM-${ver}${suffix}`,
      reasoning: true,
      efforts: STANDARD_EFFORTS,
      input: TEXT_ONLY,
    };
  }

  return { reasoning: false, efforts: [], input: TEXT_ONLY };
}

function resolveVendor(id: string, ownedBy: string | undefined): string {
  if (ownedBy !== undefined) return MAKERS[ownedBy] ?? ownedBy;
  const route = id.split("/")[0] ?? "";
  return ROUTE_VENDORS[route] ?? route;
}

function resolveDisplayName(
  id: string,
  bareId: string,
  entry: Record<string, unknown>,
  hintName: string | undefined,
): string {
  for (const candidate of [asNonEmptyString(entry.name), asNonEmptyString(entry.normalized_name)]) {
    if (candidate !== undefined && candidate !== bareId) return candidate;
  }
  return hintName ?? id;
}

/**
 * Filters non-chat models (`typesafe/*`, empty ids) and normalizes raw Bifrost `/v1/models`
 * entries into Cycle's OpenAI-compatible + `cycle` metadata shape.
 */
export function normalizeBifrostModels(entries: readonly unknown[]): NormalizedModel[] {
  const out: NormalizedModel[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const id = asNonEmptyString(raw.id);
    if (id === undefined || id.startsWith("typesafe/")) continue;

    const slash = id.indexOf("/");
    const bareId = slash >= 0 ? id.slice(slash + 1) : id;
    const ownedBy = asNonEmptyString(raw.owned_by);
    const vendor = resolveVendor(id, ownedBy);
    const vendorName = VENDOR_NAMES[vendor] ?? vendor;
    const api: ModelApi = vendor === "openai" ? "openai-responses" : "openai-completions";

    const contextWindow =
      asPositiveInt(raw.context_length) ??
      asPositiveInt(raw.max_input_tokens) ??
      DEFAULT_CONTEXT_WINDOW;
    const maxTokens = asPositiveInt(raw.max_output_tokens) ?? DEFAULT_MAX_TOKENS;

    const hints = inferModelHints(bareId);
    const name = resolveDisplayName(id, bareId, raw, hints.name);

    const explicitReasoning = asBoolean(raw.reasoning) ?? asBoolean(raw.supports_reasoning);
    const explicitEfforts =
      asStringArray(raw.supported_reasoning_efforts) ??
      asStringArray(raw.reasoning_efforts) ??
      asStringArray(raw.efforts);
    const explicitInput = asInputModalities(raw);

    const reasoning = explicitReasoning ?? (explicitEfforts !== undefined ? true : hints.reasoning);
    const efforts = !reasoning
      ? []
      : explicitEfforts !== undefined
        ? [...explicitEfforts]
        : [...hints.efforts];
    const input = explicitInput !== undefined ? [...explicitInput] : [...hints.input];

    out.push({
      id,
      object: "model",
      name,
      ...(ownedBy === undefined ? {} : { owned_by: ownedBy }),
      context_length: contextWindow,
      max_output_tokens: maxTokens,
      cycle: {
        vendor,
        vendorName,
        api,
        contextWindow,
        maxTokens,
        reasoning,
        efforts,
        input,
      },
    });
  }
  return out;
}

export function toModelListResponse(data: readonly NormalizedModel[]): ModelListResponse {
  return { object: "list", data: [...data] };
}

/**
 * Fetches, normalizes, and caches the Bifrost `/v1/models` catalog with single-flight coalescing
 * and `?refresh=1` bypass support.
 */
export function createModelsCatalog(deps: {
  config: BifrostConfig;
  fetch?: BrokerFetch;
  now?: () => number;
}): ModelsCatalog {
  const { config } = deps;
  const doFetch: BrokerFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const modelsUrl = `${config.url.replace(/\/+$/, "")}/v1/models`;

  let cache: { entries: NormalizedModel[]; expiresAt: number; seq: number } | null = null;
  let inflight: Promise<NormalizedModel[]> | null = null;
  let refreshInflight: Promise<NormalizedModel[]> | null = null;
  let nextSeq = 0;

  const fetchUpstream = async (): Promise<NormalizedModel[]> => {
    const signal = AbortSignal.timeout(config.modelsTimeoutMs);
    const headers: Record<string, string> = { accept: "application/json" };
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;

    let response: Response;
    try {
      response = await doFetch(modelsUrl, {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      });
    } catch {
      throw new CatalogUpstreamError("failed to reach upstream model catalog", { network: true });
    }

    const traceId = response.headers.get("x-bifrost-trace-id") ?? undefined;
    const retryAfter = response.headers.get("retry-after") ?? undefined;

    if (!response.ok) {
      const safeText = await readErrorTextSafe(response, MAX_UPSTREAM_ERROR_BYTES, [config.apiKey]);
      throw new CatalogUpstreamError("upstream model catalog returned an error", {
        status: response.status,
        bodyText: safeText,
        traceId,
        retryAfter,
      });
    }

    let read: { text: string; truncated: boolean };
    try {
      read = await readBoundedText(response, MAX_CATALOG_BODY_BYTES);
    } catch {
      throw new CatalogUpstreamError("failed while reading upstream model catalog", {
        network: true,
        traceId,
      });
    }
    if (read.truncated) {
      throw new CatalogUpstreamError("upstream model catalog exceeded size limit", {
        status: 502,
        traceId,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      throw new CatalogUpstreamError("upstream model catalog returned invalid JSON", {
        status: 502,
        traceId,
      });
    }

    const data = isRecord(parsed) ? parsed.data : undefined;
    if (!Array.isArray(data)) {
      throw new CatalogUpstreamError("upstream model catalog response is missing data array", {
        status: 502,
        traceId,
      });
    }

    return normalizeBifrostModels(data);
  };

  const runSingleFlight = async (slot: "normal" | "refresh"): Promise<NormalizedModel[]> => {
    const seq = ++nextSeq;
    const ttlMs = config.modelsTtlMs;
    // Do not bind a shared single-flight fetch to one caller's abort signal, so a
    // disconnecting client cannot cancel the fetch for other coalesced callers.
    const pending = fetchUpstream().then((entries) => {
      if (ttlMs > 0 && (cache === null || seq > cache.seq)) {
        cache = { entries, expiresAt: now() + ttlMs, seq };
      }
      return entries;
    });
    if (slot === "refresh") {
      refreshInflight = pending;
    } else {
      inflight = pending;
    }
    try {
      return await pending;
    } finally {
      if (slot === "refresh" && refreshInflight === pending) refreshInflight = null;
      if (slot === "normal" && inflight === pending) inflight = null;
    }
  };

  return {
    async getModels(opts = {}) {
      const refresh = opts.refresh === true;
      const ttlMs = config.modelsTtlMs;

      if (!refresh && ttlMs > 0 && cache !== null && now() < cache.expiresAt) {
        return cache.entries;
      }

      if (refresh) {
        if (refreshInflight !== null) return refreshInflight;
        return runSingleFlight("refresh");
      }

      const active = refreshInflight ?? inflight;
      if (active !== null) return active;
      return runSingleFlight("normal");
    },
  };
}
