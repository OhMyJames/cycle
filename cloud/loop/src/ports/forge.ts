import { z } from "zod";
import { redactSecrets, type SecretKind } from "../secrets.ts";

export type At = { cwd: string; timeoutMs: number };
export type Failed = { ok: false; error: string };
export type Res<T> = ({ ok: true } & T) | Failed;
export const OK = { ok: true } as const;
export const fail = (error: string): Failed => ({ ok: false, error });
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const zodFields = <K extends string, S extends z.ZodTypeAny>(ks: readonly K[], s: S) =>
  Object.fromEntries(ks.map((k) => [k, s])) as { [P in K]: S };
export const DEFAULT_CI_CHECKS = ["check", "browser", "integration"] as const;
export const MAX_CI_LOG_CHARS = 4000;
export const CI_SETTLE_WINDOW_MS = 30_000;
export const HEX_SHA = /^[0-9a-f]{40,64}$/i;
export type CiCheckStatus = "passed" | "failed" | "pending";
type CheckCore = { name: string; status: CiCheckStatus; rawState: string };
export type CiCheckItem = CheckCore & { detailsUrl: string | null };
type CiCore = { state: CiCheckStatus; headSha: string | null; checks: CiCheckItem[] };
export type CiStatus = CiCore & { failed: CiCheckItem[]; pending: CiCheckItem[] };
export type PrState = "OPEN" | "CLOSED" | "MERGED";
export type PrMergeStatus = "merged" | "mergeable" | "conflicting" | "closed" | "unknown";
type OpenPrRefs = { number: number; headBranch: string; headSha: string; baseBranch: string };
type OpenPrMeta = { isDraft: boolean; crossRepository: boolean; author: string; title: string };
export type OpenPr = OpenPrRefs & OpenPrMeta & { body: string };
export type MergeMethod = "squash" | "ff";
export type ReadCiStatusResult = Res<{ status: CiStatus }>;
export type RerunBudget = { ciRound: number; maxCiRetries: number };
type CreatePrInput = { base: string; head: string; title: string; bodyPath: string };
type EditPrInput = { title: string; bodyPath: string };
type PrHeadInfo = { sha: string; state: PrState; isDraft: boolean; baseBranch: string };
type CiOpts = { sinceMs?: number };
export interface Forge {
  prFor(at: At, branch: string): Promise<Res<{ url: string }>>;
  createPr(at: At, input: CreatePrInput): Promise<Res<{ url: string }>>;
  editPr(at: At, pr: string, input: EditPrInput): Promise<Res<object>>;
  prState(at: At, pr: string): Promise<Res<{ state: PrState }>>;
  prMergeStatus(at: At, pr: string): Promise<Res<{ status: PrMergeStatus }>>;
  ciStatus(
    at: At,
    pr: string,
    sha?: string,
    req?: readonly string[],
    o?: CiOpts,
  ): Promise<ReadCiStatusResult>;
  failedLogs(at: At, failed: readonly CiCheckItem[], maxLogChars?: number): Promise<string>;
  rerunFailed(
    at: At,
    failed: readonly CiCheckItem[],
    b: RerunBudget,
  ): Promise<Res<{ runIds: string[] }>>;
  comment(at: At, pr: string, bodyOrPath: string | { body: string }): Promise<Res<object>>;
  autoMerge(at: At, pr: string, on: boolean): Promise<Res<object>>;
  autoMergeOn(at: At, pr: string): Promise<Res<{ enabled: boolean }>>;
  changedPaths(at: At, pr: string): Promise<Res<{ paths: string[] }>>;
  openPrs(at: At): Promise<Res<{ prs: OpenPr[] }>>;
  authorPermission(at: At, login: string): Promise<Res<{ permission: string }>>;
  mergeAt(at: At, pr: string, sha: string): Promise<Res<object>>;
  prHead(at: At, pr: string): Promise<Res<PrHeadInfo>>;
  cancelPipeline(at: At, pr: string): Promise<Res<object>>;
}
export const okHead = (sha: string, state: PrState, isDraft: boolean, baseBranch: string) => ({
  ok: true as const,
  sha,
  state,
  isDraft,
  baseBranch,
});
export const openPr = (
  number: number,
  headBranch: string,
  headSha: string,
  baseBranch: string,
  isDraft: boolean,
  crossRepository: boolean,
  author: string,
  title: string,
  body: string,
): OpenPr => ({
  number,
  headBranch,
  headSha,
  baseBranch,
  isDraft,
  crossRepository,
  author,
  title,
  body,
});
export const tailLog = (text: string, max = MAX_CI_LOG_CHARS): string => {
  const t = text.trim();
  return t.length <= max ? t : `…\n${t.slice(t.length - max).trim()}`;
};
export const formatLogFence = (text: string, max = MAX_CI_LOG_CHARS): string =>
  `\`\`\`\n${tailLog(text, max)}\n\`\`\``;
export const sanitizeOutbound = (text: string, onRedact?: (kinds: SecretKind[]) => void) => {
  const res = redactSecrets(text);
  if (res.kinds.length === 0) return { text, redacted: false };
  onRedact?.(res.kinds);
  return { text: res.text, redacted: true };
};
export const failedCheckSection = (check: CiCheckItem, body: string): string =>
  `### CI check \`${check.name}\` failed (${check.rawState})${check.detailsUrl !== null ? `\nURL: ${check.detailsUrl}` : ""}\n${body}`;
export const collectFailedLogs = async (
  failed: readonly CiCheckItem[],
  renderOne: (check: CiCheckItem) => Promise<string>,
): Promise<string> => {
  const out: string[] = [];
  for (const c of failed) out.push(failedCheckSection(c, await renderOne(c)));
  return out.join("\n\n");
};
export const checkRerunBudget = (budget: RerunBudget): Failed | undefined =>
  budget.ciRound > budget.maxCiRetries
    ? fail(`已达重试上限（${budget.maxCiRetries}），不再重新运行 CI。`)
    : undefined;
export const runReruns = async (
  failed: readonly CiCheckItem[],
  budget: RerunBudget,
  idOf: (url: string | null) => string | undefined,
  emptyError: string,
  rerunOne: (id: string) => Promise<Res<{ runId?: string }>>,
): Promise<Res<{ runIds: string[] }>> => {
  const over = checkRerunBudget(budget);
  if (over) return over;
  const ids = [...new Set(failed.flatMap((c) => idOf(c.detailsUrl) ?? []))];
  if (ids.length === 0) return fail(emptyError);
  const runIds: string[] = [];
  for (const id of ids) {
    const r = await rerunOne(id);
    if (!r.ok) return r;
    runIds.push(r.runId ?? id);
  }
  return { ok: true, runIds };
};
export const checkSha = (sha: string): Failed | undefined =>
  HEX_SHA.test(sha) ? undefined : fail(`不是有效的提交：${sha}`);
export const pendingChecks = (names: readonly string[], rawState: string): CiCheckItem[] =>
  names.map((name) => ({ name, status: "pending", rawState, detailsUrl: null }));
export const buildCiStatus = (
  headSha: string | null,
  checks: CiCheckItem[],
  settling = false,
): CiStatus => {
  const pending = checks.filter((c) => c.status === "pending");
  const failed = checks.filter((c) => c.status === "failed");
  const state =
    pending.length > 0 || settling ? "pending" : failed.length > 0 ? "failed" : "passed";
  return { state, headSha, checks, failed, pending };
};
const optS = z.string().optional();
const optN = z.string().nullable().optional();
const ROLLUP_STR = ["__typename", "name", "status", "context", "state"] as const;
const ROLLUP_NUL = ["conclusion", "detailsUrl", "startedAt", "completedAt", "targetUrl"] as const;
export const RollupEntrySchema = z.object({
  ...zodFields(ROLLUP_STR, optS),
  ...zodFields(ROLLUP_NUL, optN),
});
export const PrChecksViewSchema = z.object({
  headRefOid: optN,
  statusCheckRollup: z.array(RollupEntrySchema).nullable().optional(),
});
type RollupEntry = z.infer<typeof RollupEntrySchema>;
const classifyEntry = (name: string, e: RollupEntry, allowSkip = false): CiCheckItem => {
  const detailsUrl = e.detailsUrl ?? e.targetUrl ?? null;
  if (e.__typename === "StatusContext" || (e.state !== undefined && e.status === undefined)) {
    const s = (e.state ?? "").toUpperCase();
    if (s === "SUCCESS") return { name, status: "passed", rawState: s, detailsUrl };
    if (s === "PENDING" || s === "EXPECTED" || s === "")
      return { name, status: "pending", rawState: s || "PENDING", detailsUrl };
    return { name, status: "failed", rawState: s, detailsUrl };
  }
  const status = (e.status ?? "").toUpperCase();
  const conclusion = (e.conclusion ?? "").toUpperCase();
  if (status !== "COMPLETED")
    return { name, status: "pending", rawState: status || "PENDING", detailsUrl };
  const ok =
    conclusion === "SUCCESS" ||
    (allowSkip && (conclusion === "SKIPPED" || conclusion === "NEUTRAL"));
  return { name, status: ok ? "passed" : "failed", rawState: conclusion || "UNKNOWN", detailsUrl };
};
type SettlePrev = { previousCheckCount?: number | undefined; pushedAtMs?: number | undefined };
type SettleClock = { nowMs?: number | undefined; windowMs?: number | undefined };
export type CiSettleOptions = SettlePrev & SettleClock;
const isCheckCountSettling = (count: number, s: CiSettleOptions | undefined): boolean => {
  if (!s) return false;
  const windowMs = s.windowMs ?? CI_SETTLE_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs <= 0) return false;
  const nowMs = s.nowMs ?? Date.now();
  if (
    s.pushedAtMs !== undefined &&
    (!Number.isFinite(s.pushedAtMs) ||
      !Number.isFinite(nowMs) ||
      nowMs < s.pushedAtMs ||
      nowMs - s.pushedAtMs >= windowMs)
  )
    return false;
  return s.previousCheckCount !== undefined
    ? s.previousCheckCount !== count
    : s.pushedAtMs !== undefined;
};
export const countDistinctChecks = (view: z.infer<typeof PrChecksViewSchema>): number => {
  const names = new Set<string>();
  for (const e of view.statusCheckRollup ?? []) {
    const n = e.name ?? e.context;
    if (n) names.add(n);
  }
  return names.size;
};
const isNewerEntry = (cand: RollupEntry, cur: RollupEntry): boolean => {
  const [cs, us] = [cand.startedAt ?? "", cur.startedAt ?? ""];
  if (cs && us) {
    if (cs !== us) return cs > us;
    const [ce, ue] = [cand.completedAt ?? "", cur.completedAt ?? ""];
    return ce !== ue ? ce > ue : true;
  }
  if (!cs && us) return (cand.status ?? "").toUpperCase() !== "COMPLETED";
  return cs && !us ? (cur.status ?? "").toUpperCase() === "COMPLETED" : true;
};
export const evaluateCiStatus = (
  view: z.infer<typeof PrChecksViewSchema>,
  requiredChecks: readonly string[] = DEFAULT_CI_CHECKS,
  expectedHeadSha?: string,
  settle?: CiSettleOptions,
): CiStatus => {
  const headSha = view.headRefOid ?? null;
  if (expectedHeadSha && headSha !== expectedHeadSha)
    return buildCiStatus(headSha, pendingChecks(requiredChecks, "STALE_HEAD"));
  const latest = new Map<string, RollupEntry>();
  for (const e of view.statusCheckRollup ?? []) {
    const n = e.name ?? e.context;
    if (!n) continue;
    const ex = latest.get(n);
    if (!ex || isNewerEntry(e, ex)) latest.set(n, e);
  }
  const checks: CiCheckItem[] = requiredChecks.map((name) => {
    const e = latest.get(name);
    return e
      ? classifyEntry(name, e)
      : { name, status: "pending", rawState: "MISSING", detailsUrl: null };
  });
  const req = new Set(requiredChecks);
  for (const [name, e] of latest) if (!req.has(name)) checks.push(classifyEntry(name, e, true));
  return buildCiStatus(headSha, checks, isCheckCountSettling(latest.size, settle));
};
