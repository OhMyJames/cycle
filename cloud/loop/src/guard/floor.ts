export const FLOOR = [
  "cloud/loop/src/supervisor/",
  "cloud/loop/src/guard/",
  "cloud/loop/roles/",
  "cloud/gateway/",
  "packages/clawdot-plugins/session-plugins/",
  "REVIEW.md",
  ".github/",
  ".gitlab-ci.yml",
  "deploy/",
] as const;

const ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
};
const ENC = new TextEncoder();
const DEC = new TextDecoder();

export const unquoteGitPath = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] as string;
    if (ch !== "\\") {
      bytes.push(...ENC.encode(ch));
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next >= "0" && next <= "7") {
      let oct = next;
      for (let k = 0; k < 2 && (inner[i + 1] ?? "") >= "0" && (inner[i + 1] ?? "") <= "7"; k++)
        oct += inner[++i];
      bytes.push(Number.parseInt(oct, 8) & 0xff);
    } else if (ESCAPES[next] !== undefined) bytes.push(ESCAPES[next] as number);
    else bytes.push(...ENC.encode(next));
  }
  return DEC.decode(new Uint8Array(bytes));
};

export const floorHits = (changed: readonly string[]): string[] => {
  const seen = new Set<string>();
  for (const raw of changed) {
    const clean = unquoteGitPath(raw)
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/|\/)+/, "");
    if (
      clean &&
      !seen.has(clean) &&
      FLOOR.some((e) => (e.endsWith("/") ? clean.startsWith(e) : clean === e))
    )
      seen.add(clean);
  }
  return [...seen];
};

export type GateVerdict = "merge" | "reject" | "escalate" | "system_error";
export type GateCi = "passed" | "failed" | "pending" | "unreadable";
export type MergeGateInput = {
  verdict: GateVerdict;
  reviewedSha: string;
  headNow: string;
  ciAtHead: GateCi;
  changedPaths: string[] | null;
  author?: { permission: string; crossRepository: boolean };
};
export type MergeGateResult = { ok: true } | { ok: false; reasons: string[]; floorHits: string[] };
const WRITE_PERMISSIONS = new Set(["write", "maintain", "admin"]);

export const mayMerge = (input: MergeGateInput): MergeGateResult => {
  const reasons: string[] = [];
  let hits: string[] = [];
  if (input.verdict !== "merge") reasons.push(`review verdict is ${input.verdict}, not merge`);
  if (!input.reviewedSha || input.reviewedSha !== input.headNow)
    reasons.push(`reviewed commit ${input.reviewedSha} is not the current head ${input.headNow}`);
  if (input.ciAtHead !== "passed")
    reasons.push(`required CI at the head is ${input.ciAtHead}, not passed`);
  if (input.changedPaths === null) reasons.push("changed paths could not be read");
  else {
    hits = floorHits(input.changedPaths);
    if (hits.length) reasons.push(`touches the path floor: ${hits.join(", ")}`);
  }
  if (input.author) {
    if (input.author.crossRepository) reasons.push("PR comes from a fork");
    if (!WRITE_PERMISSIONS.has(input.author.permission))
      reasons.push(`author permission is ${input.author.permission || "none"}, needs write`);
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons, floorHits: hits };
};
