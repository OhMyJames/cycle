import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GIT_SAFE, gitCleanEnv } from "../env.ts";
import type { Exec } from "../types.ts";

export const hashGitConfig = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const FORBIDDEN_SECTIONS = new Set(["include", "includeif", "filter"]);
const stripUnquotedComment = (raw: string): string => {
  let [inQuotes, escaped] = [false, false];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) escaped = false;
    else if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
    } else if (ch === '"') inQuotes = true;
    else if (ch === "#" || ch === ";") return raw.slice(0, i).trim();
  }
  return raw.trim();
};
type ParsedHeader =
  | { valid: true; section: string; subsection: string | undefined; rest: string }
  | { valid: false };
const INVALID_HEADER: ParsedHeader = { valid: false };
const parseSectionHeader = (line: string): ParsedHeader => {
  if (!line.startsWith("[")) return INVALID_HEADER;
  let i = 1;
  while (i < line.length && /[A-Za-z0-9.-]/.test(line[i] ?? "")) i++;
  const rawName = line.slice(1, i);
  if (!rawName) return INVALID_HEADER;
  const dot = rawName.indexOf(".");
  const section = (dot !== -1 ? rawName.slice(0, dot) : rawName).toLowerCase();
  let subsection = dot !== -1 ? rawName.slice(dot + 1) : undefined;
  if (!section) return INVALID_HEADER;
  while (line[i] === " " || line[i] === "\t") i++;
  if (line[i] === '"') {
    if (dot !== -1) return INVALID_HEADER;
    i++;
    let [sub, closed] = ["", false];
    while (i < line.length) {
      const ch = line[i];
      if (ch === "\\") {
        if (++i >= line.length) return INVALID_HEADER;
        sub += line[i++] ?? "";
      } else if (ch === '"') {
        i++;
        closed = true;
        break;
      } else {
        sub += ch ?? "";
        i++;
      }
    }
    if (!closed) return INVALID_HEADER;
    subsection = sub;
    while (line[i] === " " || line[i] === "\t") i++;
  }
  return line[i] === "]"
    ? { valid: true, section, subsection, rest: line.slice(i + 1).trim() }
    : INVALID_HEADER;
};
const checkDirective = (section: string, entry: string, strict: boolean): string | undefined => {
  const eq = entry.indexOf("=");
  if (eq === -1) return undefined;
  const key = entry.slice(0, eq).trim().toLowerCase();
  const badKey = (k: string) => `git config contains forbidden key ${k}`;
  if (key === "sshcommand") return badKey("core.sshCommand");
  if (strict && key === "attributesfile") return badKey("core.attributesFile");
  if (key === "insteadof" || key === "pushinsteadof") return badKey(`url.*.${key}`);
  if (key === "pushurl") return badKey("remote.*.pushurl");
  if (key === "uploadpack" || key === "receivepack") return badKey(`remote.*.${key}`);
  if (FORBIDDEN_SECTIONS.has(section))
    return `git config contains forbidden directive in [${section}]`;
  if (strict && section === "merge" && key === "driver") return badKey("merge.*.driver");
  if (section === "diff" && (key === "external" || key === "textconv" || key === "command"))
    return badKey(key === "external" ? "diff.external" : `diff.*.${key}`);
  return undefined;
};
type GitConfigCheck = { ok: true; hash: string } | { ok: false; reason: string };
export const inspectGitConfig = (text: string, options?: { strict?: boolean }): GitConfigCheck => {
  const strict = options?.strict === true;
  if (text.includes("\0")) return { ok: false, reason: "git config contains NUL byte" };
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    let entry = stripUnquotedComment(raw);
    if (!entry) continue;
    while (entry.startsWith("[")) {
      const header = parseSectionHeader(entry);
      if (!header.valid)
        return { ok: false, reason: "git config contains malformed section header" };
      section = header.section;
      if (FORBIDDEN_SECTIONS.has(section))
        return { ok: false, reason: `git config contains forbidden section [${section}]` };
      entry = header.rest;
    }
    const violation = checkDirective(section, entry, strict);
    if (violation) return { ok: false, reason: violation };
  }
  return { ok: true, hash: hashGitConfig(text) };
};
export type DeliveryRepo = { dir: string; configPath: string; configHash: string };
type EnvMap = Record<string, string | undefined>;
export const initDeliveryRepo = async (
  stateDir: string,
  repoUrl: string,
  exec: Exec,
  env: EnvMap,
) => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dir = join(stateDir, "delivery.git");
  if (!existsSync(join(dir, "HEAD"))) {
    const init = await exec(["git", ...GIT_SAFE, "init", "--bare", dir], {
      cwd: stateDir,
      env: gitCleanEnv(env, stateDir),
      timeoutMs: 30_000,
    });
    if (init.code !== 0)
      throw new Error(`failed to initialize delivery.git: ${init.output.trim()}`);
  }
  const configPath = join(dir, "config");
  const configText = `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n[remote "origin"]\n\turl = ${repoUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, configText, { mode: 0o600 });
  chmodSync(configPath, 0o600);
  return { dir, configPath, configHash: hashGitConfig(configText) };
};
export const resolvePrFetch = (branch: string, localName: string, sha?: string) => {
  const source = sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : `refs/heads/${branch}`;
  if (source !== sha && (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..")))
    return { ok: false as const, error: `不支持的分支名（不重试）：${branch}` };
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(localName) || localName.includes(".."))
    return { ok: false as const, error: `本地分支名不安全：${localName}` };
  return { ok: true as const, source, stageRef: `refs/loop-pr/${localName}` };
};
const tails = new Map<string, Promise<unknown>>();
export async function withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(repoRoot) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  tails.set(repoRoot, tail);
  try {
    return await run;
  } finally {
    if (tails.get(repoRoot) === tail) tails.delete(repoRoot);
  }
}
