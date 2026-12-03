import { readFileSync } from "node:fs";
import type { SecretKind } from "../secrets.ts";
import * as F from "./forge.ts";

export type GitlabRepo = { baseUrl: string; projectPath: string };
const cleanProjectPath = (path: string): string | null => {
  const p = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return p.includes("/") && !p.split("/").includes("") ? p : null;
};
export const parseGitlabUrl = (url: string): GitlabRepo | null => {
  const trimmed = url.trim();
  const scp = trimmed.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const projectPath = cleanProjectPath(scp[2] as string);
    return projectPath === null ? null : { baseUrl: `https://${scp[1]}`, projectPath };
  }
  try {
    const u = new URL(trimmed);
    const projectPath = cleanProjectPath(decodeURIComponent(u.pathname));
    if (projectPath === null || !u.hostname) return null;
    if (u.protocol === "https:" || u.protocol === "http:")
      return { baseUrl: `${u.protocol}//${u.host}`, projectPath };
    return u.protocol === "ssh:" ? { baseUrl: `https://${u.hostname}`, projectPath } : null;
  } catch {
    return null;
  }
};
const BLOCKED = new Set(
  "ci_must_pass ci_still_running not_approved discussions_not_resolved draft_status blocked_status external_status_checks jira_association requested_changes locked_paths locked_lfs_files merge_request_blocked security_policy_violations title_regex".split(
    " ",
  ),
);
const PERMISSIONS: [number, string][] = [
  [50, "admin"],
  [40, "maintain"],
  [30, "write"],
  [20, "triage"],
  [10, "read"],
];
type MrCore = { iid: number; state: string; web_url: string; sha: string | null; draft?: boolean };
type MrBranches = { source_branch: string; target_branch: string; source_project_id?: number };
type MrFlags = {
  target_project_id?: number;
  has_conflicts?: boolean;
  merge_when_pipeline_succeeds?: boolean;
};
type PipelineRef = { id: number; sha?: string; source_sha?: string };
type MrMeta = { detailed_merge_status?: string | null; head_pipeline?: PipelineRef | null };
type MrAuthor = {
  author?: { username?: string } | null;
  title?: string;
  description?: string | null;
};
type Mr = MrCore & MrBranches & MrFlags & MrMeta & MrAuthor;
type JobBase = { id: number; name: string; status: string };
type Job = JobBase & { web_url?: string | null; allow_failure?: boolean };
const jobStatus = (job: Job, allowManual = false): F.CiCheckStatus => {
  if (job.status === "success" || job.status === "skipped") return "passed";
  if (job.status === "failed") return job.allow_failure ? "passed" : "failed";
  if (job.status === "manual") return job.allow_failure || allowManual ? "passed" : "pending";
  return job.status === "canceled" || job.status === "canceling" ? "failed" : "pending";
};
type GitlabTarget = {
  url: string;
  token: string;
  mergeMethod?: F.MergeMethod;
  fetch?: typeof fetch;
};
export type GitlabDeps = GitlabTarget & {
  ciChecks?: readonly string[];
  onRedact?: (kinds: SecretKind[]) => void;
};
export const gitlabForge = (deps: GitlabDeps): F.Forge => {
  const repo = parseGitlabUrl(deps.url);
  if (!repo)
    throw new Error(
      `repo.url is not a GitLab project URL: ${deps.url.replace(/\/\/[^/@]*@/, "//")}`,
    );
  const { token, onRedact, mergeMethod = "squash", fetch: doFetch = fetch } = deps;
  const project = `${repo.baseUrl}/api/v4/projects/${encodeURIComponent(repo.projectPath)}`;
  const scrub = (t: string): string => (token === "" ? t : t.split(token).join("[token]"));
  const sanitize = (t: string): string => F.sanitizeOutbound(scrub(t), onRedact).text;
  const readBody = (p: string) => {
    try {
      return { ok: true as const, text: readFileSync(p, "utf8") };
    } catch {
      return F.fail(`无法读取正文文件：${p}`);
    }
  };
  const mrPayload = (title: string, bodyPath: string) => {
    const b = readBody(bodyPath);
    return b.ok
      ? { ok: true as const, data: { title: sanitize(title), description: sanitize(b.text) } }
      : b;
  };
  const call = async (at: F.At, verb: string, path: string, body?: unknown) => {
    const label = `GitLab ${verb} ${path.split("?")[0]}`;
    try {
      const headers = {
        "PRIVATE-TOKEN": token,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      };
      const init = {
        method: verb,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error" as const,
        signal: AbortSignal.timeout(at.timeoutMs),
      };
      const res = await doFetch(path.startsWith("http") ? path : `${project}${path}`, init);
      const text = await res.text();
      if (res.ok) return { ok: true as const, status: res.status, text };
      let detail = text;
      try {
        const j = JSON.parse(text) as { message?: unknown; error?: unknown };
        const m = j.message ?? j.error;
        if (m !== undefined) detail = typeof m === "string" ? m : JSON.stringify(m);
      } catch {}
      return F.fail(scrub(`${label} 失败（HTTP ${res.status}）：${detail.trim().slice(0, 500)}`));
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))
        return F.fail(`${label} 超时。`);
      return F.fail(scrub(`${label} 失败：${F.errMsg(e)}`));
    }
  };
  const callOk = async (at: F.At, verb: string, path: string, body?: unknown) => {
    const r = await call(at, verb, path, body);
    return r.ok ? F.OK : r;
  };
  const json = async <T>(at: F.At, verb: string, path: string, body?: unknown) => {
    const r = await call(at, verb, path, body);
    if (!r.ok) return r;
    try {
      return { ok: true as const, value: JSON.parse(r.text) as T };
    } catch {
      return F.fail(`GitLab ${verb} ${path.split("?")[0]} 返回无法解析的 JSON`);
    }
  };
  const pages = async <T>(at: F.At, path: string, limit = Number.POSITIVE_INFINITY) => {
    const [items, sep] = [[] as T[], path.includes("?") ? "&" : "?"];
    for (let page = 1; ; page++) {
      const r = await json<T[]>(at, "GET", `${path}${sep}per_page=100&page=${page}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.value)) return F.fail(`GitLab GET ${path.split("?")[0]} 返回的不是列表`);
      items.push(...r.value);
      if (r.value.length < 100 || items.length >= limit) return { ok: true as const, items };
    }
  };
  const listByBranch = (at: F.At, b: string) =>
    json<Mr[]>(
      at,
      "GET",
      `/merge_requests?source_branch=${encodeURIComponent(b)}&order_by=updated_at&sort=desc&per_page=20`,
    );
  const getMr = (at: F.At, iid: string | number) =>
    json<Mr>(at, "GET", `/merge_requests/${iid}`).then((r) =>
      r.ok ? { ok: true as const, mr: r.value } : r,
    );
  const resolve = async (at: F.At, pr: string) => {
    const m = pr.match(/\/merge_requests\/(\d+)/) ?? pr.match(/^!?(\d+)$/);
    if (m) return getMr(at, m[1] as string);
    const list = await listByBranch(at, pr);
    if (!list.ok) return list;
    const found = list.value.find((x) => x.state === "opened") ?? list.value[0];
    return found ? getMr(at, found.iid) : F.fail(`no merge request for ${pr}`);
  };
  const withMr = async <T>(at: F.At, pr: string, fn: (mr: Mr) => Promise<T> | T) => {
    const r = await resolve(at, pr);
    return r.ok ? fn(r.mr) : r;
  };
  const stateOf = (mr: Mr): F.PrState =>
    mr.state === "merged" ? "MERGED" : mr.state === "closed" ? "CLOSED" : "OPEN";
  const merge = (at: F.At, mr: Mr, extra: Record<string, unknown>) =>
    callOk(at, "PUT", `/merge_requests/${mr.iid}/merge`, {
      squash: mergeMethod === "squash",
      ...(mr.sha ? { sha: mr.sha } : {}),
      ...extra,
    });
  return {
    async prFor(at, branch) {
      const r = await listByBranch(at, branch);
      if (!r.ok) return r;
      const mr = r.value.find((x) => x.state === "opened") ?? r.value[0];
      return mr ? { ok: true, url: mr.web_url } : F.fail(`no merge request for ${branch}`);
    },
    async createPr(at, input) {
      const payload = mrPayload(input.title, input.bodyPath);
      if (!payload.ok) return payload;
      const body = { source_branch: input.head, target_branch: input.base, ...payload.data };
      const r = await json<Mr>(at, "POST", "/merge_requests", body);
      return r.ok ? { ok: true, url: r.value.web_url } : r;
    },
    editPr: (at, pr, input) =>
      withMr(at, pr, async (mr) => {
        const payload = mrPayload(input.title, input.bodyPath);
        return payload.ok ? callOk(at, "PUT", `/merge_requests/${mr.iid}`, payload.data) : payload;
      }),
    prState: (at, pr) => withMr(at, pr, (mr) => ({ ok: true as const, state: stateOf(mr) })),
    prMergeStatus: (at, pr) =>
      withMr(at, pr, (mr) => {
        const d = mr.detailed_merge_status ?? "";
        const status: F.PrMergeStatus =
          mr.state === "merged"
            ? "merged"
            : mr.state === "closed"
              ? "closed"
              : mr.has_conflicts || d === "conflict" || d === "need_rebase"
                ? "conflicting"
                : d === "checking" || d === "unchecked" || d === "preparing" || BLOCKED.has(d)
                  ? "unknown"
                  : "mergeable";
        return { ok: true as const, status };
      }),
    async ciStatus(at, pr, headSha, required) {
      const [names, r] = [deps.ciChecks ?? required ?? F.DEFAULT_CI_CHECKS, await resolve(at, pr)];
      if (!r.ok) return r;
      const [mr, head] = [r.mr, r.mr.sha ?? null];
      const finish = (checks: F.CiCheckItem[]) => ({
        ok: true as const,
        status: F.buildCiStatus(head, checks),
      });
      if (headSha && head !== headSha) return finish(F.pendingChecks(names, "STALE_HEAD"));
      const pipeline = mr.head_pipeline;
      if (!pipeline) return finish(F.pendingChecks(names, "MISSING"));
      if (head !== null) {
        let { sha, source_sha } = pipeline;
        if (sha === undefined && source_sha === undefined) {
          const full = await json<PipelineRef>(at, "GET", `/pipelines/${pipeline.id}`);
          if (!full.ok) return full;
          ({ sha, source_sha } = full.value);
        }
        if (sha !== head && source_sha !== head)
          return finish(F.pendingChecks(names, "STALE_PIPELINE"));
      }
      const jobs = await pages<Job>(at, `/pipelines/${pipeline.id}/jobs`);
      if (!jobs.ok) return jobs;
      const latest = new Map<string, Job>();
      for (const j of jobs.items) {
        const ex = latest.get(j.name);
        if (!ex || j.id >= ex.id) latest.set(j.name, j);
      }
      const allJobs = [...latest.values()];
      const toCheck = (j: Job, allowManual = false): F.CiCheckItem => ({
        name: j.name,
        status: jobStatus(j, allowManual),
        rawState: j.status.toUpperCase(),
        detailsUrl: j.web_url ?? null,
      });
      const [matchedNames, checks] = [new Set<string>(), [] as F.CiCheckItem[]];
      for (const name of names) {
        const matched = allJobs.filter(
          (j) =>
            j.name === name ||
            (j.name.startsWith(`${name} `) && /^\d+\/\d+$/.test(j.name.slice(name.length + 1))),
        );
        if (matched.length === 0)
          checks.push({ name, status: "pending", rawState: "MISSING", detailsUrl: null });
        for (const j of matched) {
          matchedNames.add(j.name);
          checks.push(toCheck(j));
        }
      }
      for (const j of allJobs) if (!matchedNames.has(j.name)) checks.push(toCheck(j, true));
      return finish(checks);
    },
    failedLogs: (at, failed, maxLogChars) =>
      F.collectFailedLogs(failed, async (check) => {
        const id = check.detailsUrl?.match(/\/jobs\/(\d+)/)?.[1];
        if (!id) return "（无 GitLab job 链接，无法拉取日志）";
        const r = await call(at, "GET", `/jobs/${id}/trace`);
        if (!r.ok) return `（获取失败日志失败：${r.error}）`;
        const t = sanitize(r.text).trim();
        return t ? F.formatLogFence(t, maxLogChars ?? F.MAX_CI_LOG_CHARS) : "（日志为空）";
      }),
    rerunFailed: (at, failed, budget) =>
      F.runReruns(
        failed,
        budget,
        (url) => url?.match(/\/jobs\/(\d+)/)?.[1],
        "失败项没有 GitLab job 链接，无法重新运行。",
        (id) =>
          json<{ id: number }>(at, "POST", `/jobs/${id}/retry`).then((r) =>
            r.ok ? { ok: true as const, runId: String(r.value.id ?? id) } : r,
          ),
      ),
    comment: (at, pr, bodyOrPath) =>
      withMr(at, pr, async (mr) => {
        const text =
          typeof bodyOrPath === "string"
            ? readBody(bodyOrPath)
            : { ok: true as const, text: bodyOrPath.body };
        return text.ok
          ? callOk(at, "POST", `/merge_requests/${mr.iid}/notes`, { body: sanitize(text.text) })
          : text;
      }),
    autoMerge: (at, pr, on) =>
      withMr(at, pr, async (mr) => {
        if (!on)
          return mr.merge_when_pipeline_succeeds
            ? callOk(at, "POST", `/merge_requests/${mr.iid}/cancel_merge_when_pipeline_succeeds`)
            : F.OK;
        return mr.head_pipeline == null
          ? F.fail("merge request has no pipeline; cannot merge when pipeline succeeds")
          : merge(at, mr, { merge_when_pipeline_succeeds: true });
      }),
    autoMergeOn: (at, pr) =>
      withMr(at, pr, (mr) => ({
        ok: true as const,
        enabled: mr.merge_when_pipeline_succeeds === true,
      })),
    changedPaths: (at, pr) =>
      withMr(at, pr, async (mr) => {
        const r = await pages<{ old_path?: string; new_path: string }>(
          at,
          `/merge_requests/${mr.iid}/diffs`,
        );
        if (!r.ok) return r;
        const seen = new Set<string>();
        for (const d of r.items) {
          if (d.old_path) seen.add(d.old_path);
          if (d.new_path) seen.add(d.new_path);
        }
        return { ok: true as const, paths: [...seen] };
      }),
    async openPrs(at) {
      const r = await pages<Mr>(at, "/merge_requests?state=opened&scope=all", 1000);
      if (!r.ok) return r;
      if (r.items.length >= 1000)
        return F.fail("GitLab merge request list reached its limit of 1000");
      const prs = r.items.map((m) =>
        F.openPr(
          m.iid,
          m.source_branch,
          m.sha ?? "",
          m.target_branch,
          m.draft === true,
          m.source_project_id !== undefined && m.source_project_id !== m.target_project_id,
          m.author?.username ?? "",
          m.title ?? "",
          m.description ?? "",
        ),
      );
      return { ok: true, prs };
    },
    async authorPermission(at, login) {
      const url = `${repo.baseUrl}/api/v4/users?username=${encodeURIComponent(login)}`;
      const users = await json<{ id: number; username: string }[]>(at, "GET", url);
      if (!users.ok) return users;
      const user = users.value.find((u) => u.username === login);
      if (!user) return { ok: true, permission: "none" };
      const mem = await call(at, "GET", `/members/all/${user.id}`);
      if (!mem.ok) return /HTTP 404/.test(mem.error) ? { ok: true, permission: "none" } : mem;
      try {
        const level = (JSON.parse(mem.text) as { access_level?: number }).access_level ?? 0;
        return { ok: true, permission: PERMISSIONS.find(([min]) => level >= min)?.[1] ?? "none" };
      } catch {
        return F.fail("GitLab GET /members/all 返回无法解析的 JSON");
      }
    },
    mergeAt: (at, pr, sha) =>
      withMr(at, pr, async (mr) => F.checkSha(sha) ?? merge(at, { ...mr, sha }, {})),
    prHead: (at, pr) =>
      withMr(at, pr, (mr) =>
        mr.sha
          ? F.okHead(mr.sha, stateOf(mr), mr.draft === true, mr.target_branch)
          : F.fail("merge request has no head commit"),
      ),
    cancelPipeline: (at, pr) =>
      withMr(at, pr, async (mr) =>
        mr.head_pipeline ? callOk(at, "POST", `/pipelines/${mr.head_pipeline.id}/cancel`) : F.OK,
      ),
  };
};
