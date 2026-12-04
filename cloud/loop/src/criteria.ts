import { z } from "zod";
import type { Exec, ExecResult } from "./types.ts";
import * as V from "./verify-rules.ts";

type Ver = V.Verification | null | undefined;

export const CriterionSchema = z.object({
  id: z.number().int().positive(),
  text: z.string(),
  verify: z.array(z.array(z.string()).min(1)).min(1),
  status: z.enum(["pending", "passed", "failed"]),
  evidence: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type Criterion = z.infer<typeof CriterionSchema>;
export type CriterionSpec = { text: string; verify: string[][] };
export type ParsedCriterion = { text: string; commands: string[] };
export type ListItem = { text: string; numbered: boolean };
export type FenceState = { char: string; len: number } | undefined;
export const stepFence = (
  line: string,
  fence: FenceState,
): { fence: FenceState; fenced: boolean } => {
  if (!fence) {
    const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      const delim = open[1] as string;
      const ch = delim[0] as string;
      if (ch !== "`" || !(open[2] ?? "").includes("`"))
        return { fence: { char: ch, len: delim.length }, fenced: true };
    }
    return { fence: undefined, fenced: false };
  }
  const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (close) {
    const delim = close[1] as string;
    if (delim[0] === fence.char && delim.length >= fence.len)
      return { fence: undefined, fenced: true };
  }
  return { fence, fenced: true };
};
export const headingNamePattern = (name: string, flags = ""): RegExp =>
  new RegExp(
    `^(#{1,6})\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s*(?:[:：（(#]|$)|\\s+[—–-])`,
    flags,
  );
const scanFencedSection = (lines: string[], pattern: RegExp, stopAtAny = false, fromIdx = 0) => {
  let fence: FenceState;
  for (let i = 0; i < lines.length; i++) {
    const step = stepFence(lines[i] ?? "", fence);
    fence = step.fence;
    if (i < fromIdx || step.fenced) continue;
    const match = pattern.exec((lines[i] ?? "").trim());
    if (!match) continue;
    const maxLevel = stopAtAny ? 6 : (match[1] ?? "").length;
    let end = i + 1;
    let inner: FenceState;
    while (end < lines.length) {
      const nextStep = stepFence(lines[end] ?? "", inner);
      inner = nextStep.fence;
      if (!nextStep.fenced) {
        const next = /^(#{1,6})\s/.exec((lines[end] ?? "").trim());
        if (next && (next[1] ?? "").length <= maxLevel) break;
      }
      end++;
    }
    return { heading: i, end };
  }
  return undefined;
};
export const findHeadingSection = (markdown: string, name: string) =>
  scanFencedSection(markdown.split("\n"), headingNamePattern(name));
export const headingBody = (markdown: string, name: string): string | undefined => {
  const clean = markdown.replace(/\r\n/g, "\n");
  const sec = findHeadingSection(clean, name);
  return sec
    ? clean
        .split("\n")
        .slice(sec.heading + 1, sec.end)
        .join("\n")
    : undefined;
};
export const hasHeadingSection = (markdown: string, name: string): boolean => {
  const lines = markdown.split("\n");
  const pattern = headingNamePattern(name);
  let from = 0;
  while (from < lines.length) {
    const sec = scanFencedSection(lines, pattern, false, from);
    if (!sec) return false;
    let inner: FenceState;
    for (let j = sec.heading + 1; j < sec.end; j++) {
      const line = lines[j] ?? "";
      const st = stepFence(line, inner);
      inner = st.fence;
      const t = line.trim();
      if (st.fenced ? t !== "" : t !== "" && !/^#{1,6}\s/.test(t)) return true;
    }
    from = sec.heading + 1;
  }
  return false;
};
export const hasHeadingMatching = (markdown: string, pattern: RegExp): boolean => {
  let fence: FenceState;
  for (const line of markdown.split("\n")) {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (!st.fenced && pattern.test(line.trim())) return true;
  }
  return false;
};
const HEADING =
  /^(#{1,6})\s*(?:验收标准|验收|acceptance criteria|acceptance)(?=\s*(?:[:：（(#]|$)|\s+[—–-])/i;
const ITEM = /^([ \t]*)(\d+[.)]|[-*+])\s+(?:\[[ xX]\]\s+)?(.+)$/;
const MARKER = /(?:验证|verify)\s*[:：]/gi;
const indentOf = (prefix: string): number => {
  let w = 0;
  for (const ch of prefix) w = ch === "\t" ? w + 4 - (w % 4) : w + 1;
  return w;
};
export const listUnder = (description: string, heading: RegExp): ListItem[] => {
  const lines = description.split("\n");
  const sec = scanFencedSection(lines, heading, true);
  if (!sec) return [];
  const items: ListItem[] = [];
  let baseIndent: number | undefined;
  let fence: FenceState;
  for (const line of lines.slice(sec.heading + 1, sec.end)) {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (!st.fenced) {
      const item = ITEM.exec(line);
      if (item) {
        const indent = indentOf(item[1] ?? "");
        if (baseIndent === undefined || indent <= baseIndent) {
          baseIndent ??= indent;
          items.push({ text: (item[3] ?? "").trim(), numbered: /^\d/.test(item[2] ?? "") });
          continue;
        }
      }
    }
    const last = items.at(-1);
    if (line.trim() !== "" && /^\s+/.test(line) && last) last.text += ` ${line.trim()}`;
  }
  return items;
};
export const criteriaSection = (description: string) => {
  const lines = description.split("\n");
  const sec = scanFencedSection(lines, HEADING, true);
  return sec
    ? { from: sec.heading + 1, to: sec.end, body: lines.slice(sec.heading + 1, sec.end).join("\n") }
    : undefined;
};
export const withCriteriaSection = (description: string, body: string): string | undefined => {
  const sec = criteriaSection(description);
  if (!sec) return undefined;
  const lines = description.split("\n");
  const tail = lines.slice(sec.to);
  const next = [...lines.slice(0, sec.from), ...body.replace(/\n+$/, "").split("\n")];
  return [...next, ...(tail.length > 0 ? ["", ...tail] : [])].join("\n");
};
const extractCommandsAfterMarker = (rest: string): string[] => {
  const commands: string[] = [];
  let parenDepth = 0;
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i] as string;
    if (ch === "`") {
      let len = 1;
      while (rest[i + len] === "`") len++;
      const end = rest.indexOf("`".repeat(len), i + len);
      if (end === -1) break;
      const code = rest.slice(i + len, end).trim();
      if (code && (parenDepth === 0 || commands.length === 0)) commands.push(code);
      i = end + len;
      continue;
    }
    if (ch === "(" || ch === "（") parenDepth++;
    else if ((ch === ")" || ch === "）") && parenDepth > 0) parenDepth--;
    i++;
  }
  return commands;
};
export const parseCriteria = (description: string): ParsedCriterion[] =>
  listUnder(description, HEADING).map(({ text }) => {
    const masked = text.replace(/(`+)[\s\S]*?\1/g, (m) => " ".repeat(m.length));
    const marker = Array.from(masked.matchAll(MARKER)).at(-1);
    const commands = marker
      ? extractCommandsAfterMarker(text.slice(marker.index + marker[0].length))
      : [];
    return { text, commands };
  });
export const parseVerify = (command: string, v?: Ver): string[] | undefined => {
  if (v) return V.parseProjectVerify(command, v);
  const words = command.trim().split(/\s+/);
  if (words.length === 0 || words.some((w) => !V.SAFE_WORD.test(w))) return undefined;
  const [bun, verb, ...rest] = words;
  if (bun !== "bun") return undefined;
  if (verb === "run") {
    const [script, ...more] = rest;
    if (script === "check" || script === "test:browser")
      return more.length === 0 ? words : undefined;
    if (script === "test:integration")
      return more.length <= 1 && more.every((w) => /^[\w.-]+$/.test(w)) ? words : undefined;
    return undefined;
  }
  return verb === "test" && rest.length > 0 && rest.every(V.pathInRepo) ? words : undefined;
};
export const verifyArgv = (commands: string[], v?: Ver) => {
  const argv: string[][] = [];
  const rejected: string[] = [];
  for (const cmd of commands) {
    const p = parseVerify(cmd, v);
    if (p) argv.push(p);
    else rejected.push(cmd);
  }
  return rejected.length > 0 ? { ok: false as const, rejected } : { ok: true as const, argv };
};
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
export const readSummary = (raw: string) => {
  const output = raw.replace(ANSI, "");
  const count = (w: string): number | undefined => {
    const last = [...output.matchAll(new RegExp(`^\\s*(\\d+) ${w}\\s*$`, "gm"))].at(-1);
    return last ? Number(last[1]) : undefined;
  };
  return { pass: count("pass"), skip: count("skip") ?? 0, fail: count("fail") ?? 0 };
};
export function verifyOutcome(
  argv: string[],
  result: ExecResult,
  v?: Ver,
): { failed: boolean; note: string } {
  if (result.code !== 0 || result.timedOut) return { failed: true, note: "" };
  if (v)
    return V.needsPytestEvidence(argv, v) ? V.pytestOutcome(result) : { failed: false, note: "" };
  if (argv[0] !== "bun" || argv[1] !== "test") return { failed: false, note: "" };
  const { pass, skip } = readSummary(result.output);
  if (pass === undefined)
    return { failed: true, note: "no test summary in the output: cannot tell that any test ran\n" };
  if (pass === 0) return { failed: true, note: `${pass} pass, ${skip} skip: no test passed\n` };
  return { failed: false, note: skip > 0 ? `${pass} pass, ${skip} skip\n` : "" };
}
export const withStrict = (argv: string[], v?: Ver): string[] =>
  !v &&
  argv.length === 4 &&
  argv[0] === "bun" &&
  argv[1] === "run" &&
  argv[2] === "test:integration"
    ? [...argv, "--strict"]
    : argv;
type VerifyRunBase = { exec: Exec; cwd: string; env: Record<string, string>; timeoutMs: number };
export type VerifyRunEnv = VerifyRunBase & { now: () => Date; verification?: Ver };
export class CriteriaBook {
  #items: Criterion[];
  private constructor(items: Criterion[]) {
    this.#items = items;
  }
  static fromSpecs(specs: CriterionSpec[]): CriteriaBook {
    return new CriteriaBook(
      specs.map((s, i) => ({
        id: i + 1,
        text: s.text,
        verify: s.verify,
        status: "pending",
        evidence: null,
        checkedAt: null,
      })),
    );
  }
  static restore(json: unknown): CriteriaBook {
    return new CriteriaBook(z.array(CriterionSchema).parse(json));
  }
  get items(): Criterion[] {
    return structuredClone(this.#items);
  }
  get allPassed(): boolean {
    return this.#items.length > 0 && this.#items.every((i) => i.status === "passed");
  }
  async verify(id: number, run: VerifyRunEnv): Promise<Criterion> {
    const item = this.#items.find((c) => c.id === id);
    if (!item) throw new Error(`no criterion ${id}`);
    const evidence: string[] = [];
    let passed = true;
    for (const stored of item.verify) {
      const argv = withStrict(stored, run.verification);
      const res = await run.exec(argv, { cwd: run.cwd, env: run.env, timeoutMs: run.timeoutMs });
      const outcome = res.timedOut ? "timed out" : `exit ${res.code}`;
      const { failed, note } = verifyOutcome(argv, res, run.verification);
      const shown = failed
        ? summarizeFailure(res.output)
        : res.output.length <= 1500
          ? res.output
          : `…${res.output.slice(res.output.length - 1500)}`;
      evidence.push(`$ ${argv.join(" ")}\n${outcome}\n${note}${shown}`);
      if (failed) {
        passed = false;
        break;
      }
    }
    item.status = passed ? "passed" : "failed";
    item.evidence = evidence.join("\n\n");
    item.checkedAt = run.now().toISOString();
    return structuredClone(item);
  }
  reset(): void {
    for (const item of this.#items) {
      item.status = "pending";
      item.evidence = null;
      item.checkedAt = null;
    }
  }
}
export const ALLOWED_COMMANDS =
  "bun run check, bun run test:browser, bun run test:integration [suite], bun test <path>";
export const allowedCommands = (v?: Ver): string =>
  v ? V.projectAllowedText(v) : ALLOWED_COMMANDS;
const CORE_PREFIXES =
  "packages/protocol/ packages/client/ packages/harness/ apps/daemon/ harness/".split(" ");
export const testLayers = (changedFiles: string[], v?: Ver): string[][] => {
  if (v) return v.gate.map((g) => [...g]);
  const layers: string[][] = [["bun", "run", "check"]];
  if (
    changedFiles.some(
      (f) => f.startsWith("packages/ui/") || f.startsWith("apps/desktop/src/renderer/"),
    )
  )
    layers.push(["bun", "run", "test:browser"]);
  if (
    changedFiles.some(
      (f) =>
        CORE_PREFIXES.some((p) => f.startsWith(p)) ||
        (f.startsWith("apps/desktop/") && !f.startsWith("apps/desktop/src/renderer/")),
    )
  )
    layers.push(["bun", "run", "test:integration"]);
  return layers;
};
const FAIL_MARKER = /error:|AssertionError|Expected:|Received:|\(fail\)|✗|^\s+at |^\s*\^$/;
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const FAIL_ANSI = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  "g",
);
export const summarizeFailure = (raw: string, max = 3000): string => {
  const output = raw.replace(FAIL_ANSI, "");
  if (output.length <= max) return output;
  const tailBudget = Math.min(800, Math.floor(max / 3));
  const tailStart = output.length - tailBudget;
  const lines = output.split("\n");
  const offsets: number[] = [];
  let at = 0;
  for (const line of lines) {
    offsets.push(at);
    at += line.length + 1;
  }
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (!FAIL_MARKER.test(line)) return;
    for (let j = Math.max(0, i - 8); j <= Math.min(lines.length - 1, i + 3); j++) keep[j] = true;
  });
  const blocks: string[] = [];
  let current: string[] = [];
  lines.forEach((line, i) => {
    if ((offsets[i] ?? 0) >= tailStart) return;
    if (keep[i]) current.push(line);
    else if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  });
  if (current.length > 0) blocks.push(current.join("\n"));
  const headBudget = max - tailBudget - 8;
  let head = "";
  for (const block of blocks) {
    const next = head === "" ? block : `${head}\n…\n${block}`;
    if (next.length > headBudget) {
      if (head === "") head = block.slice(0, headBudget);
      break;
    }
    head = next;
  }
  if (head === "") return `…${output.slice(output.length - Math.max(0, max - 1))}`;
  return `${head}\n…\n${output.slice(tailStart).trimStart()}`;
};
