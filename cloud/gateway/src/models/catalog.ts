import type { BifrostConfig } from "../config.ts";
import { isRecord, kv, trimStr as str } from "../http.ts";
import type { BrokerFetch } from "../oidc-broker.ts";
import { MAX_UPSTREAM_ERROR_BYTES, readBoundedText, readErrorTextSafe } from "./compat.ts";

export type ModelApi = "openai-responses" | "openai-completions";
export type ModelInputModality = "text" | "image";
type Meta0 = { vendor: string; vendorName: string; api: ModelApi };
type Meta1 = { contextWindow: number; maxTokens: number; reasoning: boolean };
export type CycleModelMeta = Meta0 & Meta1 & { efforts: string[]; input: ModelInputModality[] };
type Norm0 = { id: string; object: "model"; name: string; owned_by?: string };
type Norm1 = { context_length: number; max_output_tokens: number; cycle: CycleModelMeta };
export type NormalizedModel = Norm0 & Norm1;
export type ModelListResponse = { object: "list"; data: NormalizedModel[] };
export type ModelsCatalog = { getModels(opts?: { refresh?: boolean }): Promise<NormalizedModel[]> };
type CatErr0 = { status?: number; bodyText?: string; network?: boolean };
type CatErr = CatErr0 & { traceId?: string; retryAfter?: string };
export class CatalogUpstreamError extends Error {
  override name = "CatalogUpstreamError";
  status: number | undefined;
  bodyText = "";
  network = false;
  traceId: string | undefined;
  retryAfter: string | undefined;
  constructor(msg: string, o: CatErr = {}) {
    super(msg);
    Object.assign(this, o);
  }
}
const [MAX_CAT_BYTES, STD] = [4 * 1024 * 1024, ["low", "medium", "high"] as const];
const OPUS = ["low", "medium", "high", "max"] as const;
const TEXT: readonly ModelInputModality[] = ["text"];
const MULTI: readonly ModelInputModality[] = ["text", "image"];
const MAKERS = kv("openai:openai,codex:openai,zcode:zai,deepseek:deepseek");
const ROUTES = kv("sub2api:openai,magpie-anthropic:anthropic,magpie-claude-code:anthropic");
const VENDORS = kv("openai:OpenAI,anthropic:Anthropic,deepseek:DeepSeek,zai:Z.AI");
type Hints0 = { name?: string; reasoning: boolean; efforts: readonly string[] };
type Hints = Hints0 & { input: readonly ModelInputModality[] };
const EXACT: Record<string, Hints> = {
  "deepseek-flash": { name: "DeepSeek Flash", reasoning: false, efforts: [], input: TEXT },
  "deepseek-v4-pro": { name: "DeepSeek V4 Pro", reasoning: true, efforts: STD, input: TEXT },
};
const posInt = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const cap = (w: string) => (w ? `${w[0]?.toUpperCase() ?? ""}${w.slice(1)}` : w);
const title = (s: string) => s.split("-").filter(Boolean).map(cap).join(" ");
const strArr = (v: unknown) => {
  const xs = Array.isArray(v) ? v.map(str).filter((x): x is string => x !== undefined) : [];
  return xs.length ? [...new Set(xs)] : undefined;
};
function inferHints(bareId: string): Hints {
  const s = bareId.toLowerCase();
  if (EXACT[s]) return EXACT[s];
  const gpt = /^gpt-([56](?:\.\d+)?)(?:-(.+))?$/.exec(s);
  if (gpt) {
    const chat = gpt[2] !== undefined && /(?:^|-)chat(?:$|-)/.test(gpt[2]);
    const name = `GPT-${gpt[1]}${gpt[2] ? ` ${title(gpt[2])}` : ""}`;
    return { name, reasoning: !chat, efforts: chat ? [] : STD, input: MULTI };
  }
  if (/^(?:o[134](?:$|[-.])|codex(?:$|[-.])|.*-codex(?:$|[-.]))/.test(s))
    return { reasoning: true, efforts: STD, input: /^o[13]-mini/.test(s) ? TEXT : MULTI };
  if (/^gpt-4(?:o|\.1)(?:$|[-.])/.test(s)) return { reasoning: false, efforts: [], input: MULTI };
  const cl = /^claude-(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2})(?=$|-))?(?:-(.+))?$/.exec(s);
  if (cl) {
    const [, tier = "", maj = "", min, extra] = cl;
    const old = Number(maj) <= 3 && !(maj === "3" && tier === "sonnet" && min === "7");
    const suf = extra && !/^\d{8}$/.test(extra) ? ` ${title(extra)}` : "";
    const name = `Claude ${cap(tier)} ${min ? `${maj}.${min}` : maj}${suf}`;
    const eff = old ? [] : tier === "opus" ? OPUS : STD;
    return { name, reasoning: !old, efforts: eff, input: MULTI };
  }
  if (s.startsWith("claude-")) {
    const old3 = /^claude-3(?:[-.]|$)/.test(s) && !/^claude-3[-.]7-sonnet(?:[-.]|$)/.test(s);
    return { reasoning: !old3, efforts: old3 ? [] : s.includes("opus") ? OPUS : STD, input: MULTI };
  }
  if (/^deepseek-(?:r1|reasoner|v4)/.test(s)) return { reasoning: true, efforts: STD, input: TEXT };
  const glm = /^glm-(5(?:\.\d+)?)(?:-(.+))?$/.exec(s);
  if (glm) {
    const name = `GLM-${glm[1]}${glm[2] ? ` ${title(glm[2])}` : ""}`;
    return { name, reasoning: true, efforts: STD, input: TEXT };
  }
  return { reasoning: false, efforts: [], input: TEXT };
}
export function normalizeBifrostModels(entries: readonly unknown[]): NormalizedModel[] {
  const out: NormalizedModel[] = [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const id = str(raw.id);
    if (!id || id.startsWith("typesafe/")) continue;
    const [slash, owned, route] = [id.indexOf("/"), str(raw.owned_by), id.split("/")[0] ?? ""];
    const bare = slash >= 0 ? id.slice(slash + 1) : id;
    const vendor = owned ? (MAKERS[owned] ?? owned) : (ROUTES[route] ?? route);
    const contextWindow = posInt(raw.context_length) ?? posInt(raw.max_input_tokens) ?? 128_000;
    const maxTokens = posInt(raw.max_output_tokens) ?? 16_384;
    const h = inferHints(bare);
    const nCand = [str(raw.name), str(raw.normalized_name)].find((c) => c && c !== bare);
    const e0 = strArr(raw.supported_reasoning_efforts) ?? strArr(raw.reasoning_efforts);
    const expEff = e0 ?? strArr(raw.efforts);
    const r0 = bool(raw.reasoning) ?? bool(raw.supports_reasoning);
    const reasoning = r0 ?? (expEff ? true : h.reasoning);
    const rawIn = raw.input_modalities ?? raw.input;
    const isMod = (m: unknown): m is ModelInputModality => m === "text" || m === "image";
    const mods = Array.isArray(rawIn) ? [...new Set(rawIn)].filter(isMod) : [];
    const vis = bool(raw.supports_vision);
    const input = mods.length ? mods : [...(vis === undefined ? h.input : vis ? MULTI : TEXT)];
    const api: ModelApi = vendor === "openai" ? "openai-responses" : "openai-completions";
    const c0 = { vendor, vendorName: VENDORS[vendor] ?? vendor, api, contextWindow, maxTokens };
    const efforts = reasoning ? [...(expEff ?? h.efforts)] : [];
    const cycle: CycleModelMeta = { ...c0, reasoning, efforts, input };
    const m0 = { id, object: "model" as const, name: nCand ?? h.name ?? id };
    const nums = { context_length: contextWindow, max_output_tokens: maxTokens, cycle };
    out.push({ ...m0, ...(owned ? { owned_by: owned } : {}), ...nums });
  }
  return out;
}
export function toModelListResponse(data: readonly NormalizedModel[]): ModelListResponse {
  return { object: "list", data: [...data] };
}
type CatDeps = { config: BifrostConfig; fetch?: BrokerFetch; now?: () => number };
export function createModelsCatalog(deps: CatDeps): ModelsCatalog {
  const { config, fetch: doFetch = (u, i) => fetch(u, i), now = Date.now } = deps;
  const url = `${config.url.replace(/\/+$/, "")}/v1/models`;
  let cache: { entries: NormalizedModel[]; expiresAt: number; seq: number } | null = null;
  const flights: [Promise<NormalizedModel[]> | null, Promise<NormalizedModel[]> | null] = [
    null,
    null,
  ];
  let nextSeq = 0;
  const netFail = (): never => {
    throw new CatalogUpstreamError("failed to reach upstream model catalog", { network: true });
  };
  const fetchUpstream = async (): Promise<NormalizedModel[]> => {
    const authH = config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
    const headers = { accept: "application/json", ...authH };
    const sig = AbortSignal.timeout(config.modelsTimeoutMs);
    const res = await doFetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: sig,
    }).catch(netFail);
    const traceId = res.headers.get("x-bifrost-trace-id") ?? undefined;
    const retryAfter = res.headers.get("retry-after") ?? undefined;
    const bad = (msg: string, o: CatErr): never => {
      throw new CatalogUpstreamError(msg, { ...(traceId ? { traceId } : {}), ...o });
    };
    if (!res.ok) {
      const bodyText = await readErrorTextSafe(res, MAX_UPSTREAM_ERROR_BYTES, [config.apiKey]);
      const rOpt = retryAfter ? { retryAfter } : {};
      bad("upstream model catalog returned an error", { status: res.status, bodyText, ...rOpt });
    }
    const read = await readBoundedText(res, MAX_CAT_BYTES).catch(() =>
      bad("failed while reading upstream model catalog", { network: true }),
    );
    if (read.truncated) bad("upstream model catalog exceeded size limit", { status: 502 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      bad("upstream model catalog returned invalid JSON", { status: 502 });
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.data))
      bad("upstream model catalog response is missing data array", { status: 502 });
    return normalizeBifrostModels((parsed as { data: unknown[] }).data);
  };
  const singleFlight = async (i: 0 | 1): Promise<NormalizedModel[]> => {
    const [seq, ttl] = [++nextSeq, config.modelsTtlMs];
    const p = fetchUpstream().then((entries) => {
      if (ttl > 0 && (!cache || seq > cache.seq)) cache = { entries, expiresAt: now() + ttl, seq };
      return entries;
    });
    flights[i] = p;
    try {
      return await p;
    } finally {
      if (flights[i] === p) flights[i] = null;
    }
  };
  return {
    async getModels(opts = {}) {
      const ref = opts.refresh === true;
      if (!ref && config.modelsTtlMs > 0 && cache && now() < cache.expiresAt) return cache.entries;
      return (ref ? flights[1] : (flights[1] ?? flights[0])) ?? singleFlight(ref ? 1 : 0);
    },
  };
}
