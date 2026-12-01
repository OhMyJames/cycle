// The forge over the GitLab REST API v4 (CYC-397): `fetch` with a `PRIVATE-TOKEN` header, no `glab`. The instance and
// the project path come from the configured `repo.url`, never from a hardcoded host. The token lives only in this
// closure: it is not put into any environment, error text or log, and outbound text goes through `redactSecrets`.
import { readFileSync } from "node:fs";
import { redactSecrets, type SecretKind } from "../secrets.ts";
import {
  type At,
  type CiCheckItem,
  type CiCheckStatus,
  DEFAULT_CI_CHECKS,
  type Failed,
  type Forge,
  type MergeMethod,
  type OpenPr,
  type PrMergeStatus,
  type PrState,
} from "./forge.ts";

/** The instance base URL and project path a repository URL names. */
export type GitlabRepo = { baseUrl: string; projectPath: string };

const clean = (path: string): string | null => {
  const p = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return p.includes("/") && !p.split("/").includes("") ? p : null;
};

/** Parses `https://host[:port]/group/project(.git)`, `ssh://git@host[:port]/group/project.git` and `git@host:group/project.git`. */
export const parseGitlabUrl = (url: string): GitlabRepo | null => {
  const trimmed = url.trim();
  const scp = trimmed.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/);
  if (scp !== null && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const projectPath = clean(scp[2] as string);
    return projectPath === null ? null : { baseUrl: `https://${scp[1]}`, projectPath };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    return null;
  }
  const projectPath = clean(decoded);
  if (projectPath === null || u.hostname === "") return null;
  if (u.protocol === "https:" || u.protocol === "http:")
    return { baseUrl: `${u.protocol}//${u.host}`, projectPath };
  // ssh: the SSH port is not the web port, so the web instance is on the default https port.
  if (u.protocol === "ssh:") return { baseUrl: `https://${u.hostname}`, projectPath };
  return null;
};

const MAX_LOG = 4000;
const PAGE = 100;
const OPEN_LIMIT = 1000;

type Mr = {
  iid: number;
  state: string;
  web_url: string;
  sha: string | null;
  draft?: boolean;
  source_branch: string;
  target_branch: string;
  has_conflicts?: boolean;
  detailed_merge_status?: string | null;
  merge_when_pipeline_succeeds?: boolean;
  head_pipeline?: { id: number; sha?: string; source_sha?: string } | null;
  diff_refs?: { head_sha?: string } | null;
  source_project_id?: number;
  target_project_id?: number;
  author?: { username?: string } | null;
  title?: string;
  description?: string | null;
};

type Job = {
  id: number;
  name: string;
  status: string;
  web_url?: string | null;
  allow_failure?: boolean;
};

const jobStatus = (job: Job, options: { allowManual?: boolean } = {}): CiCheckStatus => {
  switch (job.status) {
    case "success":
      return "passed";
    case "failed":
      return job.allow_failure === true ? "passed" : "failed";
    case "skipped":
      // Skipped by rules: not a failure, and nothing to retry.
      return "passed";
    case "manual":
      // Loop cannot trigger manual jobs (e.g. a deploy gate): only a required manual job without
      // `allow_failure` holds CI pending.
      return job.allow_failure === true || options.allowManual === true ? "passed" : "pending";
    case "canceled":
    case "canceling":
      return "failed";
    default:
      return "pending";
  }
};

/** Detailed statuses that mean the MR cannot merge yet, so it is not `mergeable`. */
const BLOCKED = new Set([
  "ci_must_pass",
  "ci_still_running",
  "not_approved",
  "discussions_not_resolved",
  "draft_status",
  "blocked_status",
  "external_status_checks",
  "jira_association",
  "requested_changes",
  "locked_paths",
  "locked_lfs_files",
  "merge_request_blocked",
  "security_policy_violations",
  "title_regex",
]);

const PERMISSIONS: [number, string][] = [
  [50, "admin"],
  [40, "maintain"],
  [30, "write"],
  [20, "triage"],
  [10, "read"],
];

export const gitlabForge = (deps: {
  /** The project's `repo.url`. */
  url: string;
  token: string;
  mergeMethod?: MergeMethod;
  /** Required CI job names when the caller names none. */
  ciChecks?: readonly string[];
  onRedact?: (kinds: SecretKind[]) => void;
  fetch?: typeof fetch;
}): Forge => {
  const repo = parseGitlabUrl(deps.url);
  if (repo === null)
    throw new Error(
      `repo.url is not a GitLab project URL: ${deps.url.replace(/\/\/[^/@]*@/, "//")}`,
    );
  const { token, onRedact } = deps;
  const method: MergeMethod = deps.mergeMethod ?? "squash";
  const doFetch = deps.fetch ?? fetch;
  const project = `${repo.baseUrl}/api/v4/projects/${encodeURIComponent(repo.projectPath)}`;

  const scrub = (text: string): string => (token === "" ? text : text.split(token).join("[token]"));
  const sanitize = (text: string): string => {
    const r = redactSecrets(scrub(text));
    if (r.kinds.length > 0) onRedact?.(r.kinds);
    return r.text;
  };
  const readBody = (path: string): { ok: true; text: string } | Failed => {
    try {
      return { ok: true, text: readFileSync(path, "utf8") };
    } catch {
      return { ok: false, error: `无法读取正文文件：${path}` };
    }
  };

  type Res = { ok: true; status: number; text: string } | Failed;
  const call = async (at: At, verb: string, path: string, body?: unknown): Promise<Res> => {
    const label = `GitLab ${verb} ${path.split("?")[0]}`;
    try {
      const res = await doFetch(path.startsWith("http") ? path : `${project}${path}`, {
        method: verb,
        headers: {
          "PRIVATE-TOKEN": token,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // The token header would follow a cross-origin redirect, so a redirect is an error.
        redirect: "error",
        signal: AbortSignal.timeout(at.timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return { ok: true, status: res.status, text };
      let detail = text;
      try {
        const j = JSON.parse(text) as { message?: unknown; error?: unknown };
        const m = j.message ?? j.error;
        if (m !== undefined) detail = typeof m === "string" ? m : JSON.stringify(m);
      } catch {}
      return {
        ok: false,
        error: scrub(`${label} 失败（HTTP ${res.status}）：${detail.trim().slice(0, 500)}`),
      };
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
        return { ok: false, error: `${label} 超时。` };
      return {
        ok: false,
        error: scrub(`${label} 失败：${error instanceof Error ? error.message : String(error)}`),
      };
    }
  };
  const json = async <T>(
    at: At,
    verb: string,
    path: string,
    body?: unknown,
  ): Promise<{ ok: true; value: T } | Failed> => {
    const r = await call(at, verb, path, body);
    if (!r.ok) return r;
    try {
      return { ok: true, value: JSON.parse(r.text) as T };
    } catch {
      return { ok: false, error: `GitLab ${verb} ${path.split("?")[0]} 返回无法解析的 JSON` };
    }
  };
  const pages = async <T>(
    at: At,
    path: string,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ ok: true; items: T[] } | Failed> => {
    const items: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const r = await json<T[]>(at, "GET", `${path}${sep}per_page=${PAGE}&page=${page}`);
      if (!r.ok) return r;
      if (!Array.isArray(r.value))
        return { ok: false, error: `GitLab GET ${path.split("?")[0]} 返回的不是列表` };
      items.push(...r.value);
      if (r.value.length < PAGE) return { ok: true, items };
      if (items.length >= limit) return { ok: true, items };
    }
  };

  /** `pr` is an MR URL, an iid, or a source branch. */
  const resolve = async (at: At, pr: string): Promise<{ ok: true; mr: Mr } | Failed> => {
    // A bare number is an iid; `!12` also. A digit-only branch name must be passed as a URL or looked up by prFor.
    const m = pr.match(/\/merge_requests\/(\d+)/) ?? pr.match(/^!?(\d+)$/);
    if (m !== null)
      return json<Mr>(at, "GET", `/merge_requests/${m[1]}`).then((r) =>
        r.ok ? { ok: true, mr: r.value } : r,
      );
    const list = await json<Mr[]>(
      at,
      "GET",
      `/merge_requests?source_branch=${encodeURIComponent(pr)}&order_by=updated_at&sort=desc&per_page=20`,
    );
    if (!list.ok) return list;
    const found = list.value.find((x) => x.state === "opened") ?? list.value[0];
    if (found === undefined) return { ok: false, error: `no merge request for ${pr}` };
    // The list is a summary; re-read for `head_pipeline` and merge status.
    return json<Mr>(at, "GET", `/merge_requests/${found.iid}`).then((r) =>
      r.ok ? { ok: true, mr: r.value } : r,
    );
  };
  const withMr = async <T>(
    at: At,
    pr: string,
    f: (mr: Mr) => Promise<T> | T,
  ): Promise<T | Failed> => {
    const r = await resolve(at, pr);
    return r.ok ? f(r.mr) : r;
  };

  const stateOf = (mr: Mr): PrState =>
    mr.state === "merged" ? "MERGED" : mr.state === "closed" ? "CLOSED" : "OPEN";

  const merge = async (at: At, mr: Mr, extra: Record<string, unknown>) => {
    const r = await call(at, "PUT", `/merge_requests/${mr.iid}/merge`, {
      // `ff` only turns squash off: GitLab's merge method itself (merge commit / fast-forward) is a project setting.
      squash: method === "squash",
      ...(mr.sha ? { sha: mr.sha } : {}),
      ...extra,
    });
    return r.ok ? ({ ok: true } as const) : r;
  };

  return {
    async prFor(at, branch) {
      const r = await json<Mr[]>(
        at,
        "GET",
        `/merge_requests?source_branch=${encodeURIComponent(branch)}&order_by=updated_at&sort=desc&per_page=20`,
      );
      if (!r.ok) return r;
      const mr = r.value.find((x) => x.state === "opened") ?? r.value[0];
      return mr === undefined
        ? { ok: false, error: `no merge request for ${branch}` }
        : { ok: true, url: mr.web_url };
    },
    async createPr(at, input) {
      const body = readBody(input.bodyPath);
      if (!body.ok) return body;
      const r = await json<Mr>(at, "POST", "/merge_requests", {
        source_branch: input.head,
        target_branch: input.base,
        title: sanitize(input.title),
        description: sanitize(body.text),
      });
      return r.ok ? { ok: true, url: r.value.web_url } : r;
    },
    editPr: (at, pr, input) =>
      withMr(at, pr, async (mr) => {
        const body = readBody(input.bodyPath);
        if (!body.ok) return body;
        const r = await call(at, "PUT", `/merge_requests/${mr.iid}`, {
          title: sanitize(input.title),
          description: sanitize(body.text),
        });
        return r.ok ? ({ ok: true } as const) : r;
      }),
    prState: (at, pr) => withMr(at, pr, (mr) => ({ ok: true as const, state: stateOf(mr) })),
    prMergeStatus: (at, pr) =>
      withMr(at, pr, (mr) => {
        let status: PrMergeStatus;
        const d = mr.detailed_merge_status ?? "";
        if (mr.state === "merged") status = "merged";
        else if (mr.state === "closed") status = "closed";
        else if (mr.has_conflicts === true || d === "conflict" || d === "need_rebase")
          status = "conflicting";
        else if (d === "checking" || d === "unchecked" || d === "preparing") status = "unknown";
        else if (BLOCKED.has(d)) status = "unknown";
        else status = "mergeable";
        return { ok: true as const, status };
      }),
    async ciStatus(at, pr, headSha, required) {
      // A project-configured list wins over the caller's (engine default) list.
      const names = deps.ciChecks ?? required ?? DEFAULT_CI_CHECKS;
      const r = await resolve(at, pr);
      if (!r.ok) return r;
      const mr = r.mr;
      const head = mr.sha ?? null;
      const pending = (rawState: string): CiCheckItem[] =>
        names.map((name) => ({ name, status: "pending", rawState, detailsUrl: null }));
      const finish = (checks: CiCheckItem[]) => {
        const p = checks.filter((c) => c.status === "pending");
        const f = checks.filter((c) => c.status === "failed");
        const state: CiCheckStatus = p.length > 0 ? "pending" : f.length > 0 ? "failed" : "passed";
        return {
          ok: true as const,
          status: { state, headSha: head, checks, failed: f, pending: p },
        };
      };
      if (headSha !== undefined && headSha !== "" && head !== headSha)
        return finish(pending("STALE_HEAD"));
      const pipeline = mr.head_pipeline;
      if (pipeline == null) return finish(pending("MISSING"));
      if (head !== null) {
        let { sha, source_sha } = pipeline;
        if (sha === undefined && source_sha === undefined) {
          const full = await json<{ sha?: string; source_sha?: string }>(
            at,
            "GET",
            `/pipelines/${pipeline.id}`,
          );
          if (!full.ok) return full;
          ({ sha, source_sha } = full.value);
        }
        // Only a pipeline that names the head (directly or as its merged-results source) counts.
        if (sha !== head && source_sha !== head) return finish(pending("STALE_PIPELINE"));
      }
      const jobs = await pages<Job>(at, `/pipelines/${pipeline.id}/jobs`);
      if (!jobs.ok) return jobs;
      const latestByName = new Map<string, Job>();
      for (const j of jobs.items) {
        const existing = latestByName.get(j.name);
        if (existing === undefined || j.id >= existing.id) latestByName.set(j.name, j);
      }
      const allJobs = [...latestByName.values()];
      const toCheck = (j: Job, options?: { allowManual?: boolean }): CiCheckItem => ({
        name: j.name,
        status: jobStatus(j, options),
        rawState: j.status.toUpperCase(),
        detailsUrl: j.web_url ?? null,
      });
      const matchedNames = new Set<string>();
      const checks: CiCheckItem[] = [];
      for (const name of names) {
        // A required name is a job of that name or a parallel shard of it: `unit-host 1/2`.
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
      // Any other job present in the head pipeline also counts: absent path-filtered jobs never wait,
      // passed/skipped/allow_failure/unstarted-manual jobs pass, unfinished jobs wait, and failures fail.
      for (const j of allJobs) {
        if (matchedNames.has(j.name)) continue;
        checks.push(toCheck(j, { allowManual: true }));
      }
      return finish(checks);
    },
    async failedLogs(at, failed, maxLogChars) {
      const max = maxLogChars ?? MAX_LOG;
      const sections: string[] = [];
      for (const check of failed) {
        const id = check.detailsUrl?.match(/\/jobs\/(\d+)/)?.[1];
        let body = "（无 GitLab job 链接，无法拉取日志）";
        if (id !== undefined) {
          const r = await call(at, "GET", `/jobs/${id}/trace`);
          if (!r.ok) body = `（获取失败日志失败：${r.error}）`;
          else {
            const t = sanitize(r.text).trim();
            body =
              t === ""
                ? "（日志为空）"
                : `\`\`\`\n${t.length <= max ? t : `…\n${t.slice(t.length - max).trim()}`}\n\`\`\``;
          }
        }
        const urlLine = check.detailsUrl !== null ? `\nURL: ${check.detailsUrl}` : "";
        sections.push(
          `### CI check \`${check.name}\` failed (${check.rawState})${urlLine}\n${body}`,
        );
      }
      return sections.join("\n\n");
    },
    async rerunFailed(at, failed, budget) {
      if (budget.ciRound > budget.maxCiRetries)
        return { ok: false, error: `已达重试上限（${budget.maxCiRetries}），不再重新运行 CI。` };
      const ids = [
        ...new Set(failed.flatMap((c) => c.detailsUrl?.match(/\/jobs\/(\d+)/)?.[1] ?? [])),
      ];
      if (ids.length === 0)
        return { ok: false, error: "失败项没有 GitLab job 链接，无法重新运行。" };
      const runIds: string[] = [];
      for (const id of ids) {
        const r = await json<{ id: number }>(at, "POST", `/jobs/${id}/retry`);
        if (!r.ok) return r;
        runIds.push(String(r.value.id ?? id));
      }
      return { ok: true, runIds };
    },
    async comment(at, pr, bodyPath) {
      return withMr(at, pr, async (mr) => {
        const body = readBody(bodyPath);
        if (!body.ok) return body;
        const r = await call(at, "POST", `/merge_requests/${mr.iid}/notes`, {
          body: sanitize(body.text),
        });
        return r.ok ? ({ ok: true } as const) : r;
      });
    },
    autoMerge: (at, pr, on) =>
      withMr(at, pr, async (mr) => {
        if (!on) {
          if (mr.merge_when_pipeline_succeeds !== true) return { ok: true } as const;
          const r = await call(
            at,
            "POST",
            `/merge_requests/${mr.iid}/cancel_merge_when_pipeline_succeeds`,
          );
          return r.ok ? ({ ok: true } as const) : r;
        }
        if (mr.head_pipeline == null)
          return {
            ok: false,
            error: "merge request has no pipeline; cannot merge when pipeline succeeds",
          } as Failed;
        return merge(at, mr, { merge_when_pipeline_succeeds: true });
      }),
    autoMergeOn: (at, pr) =>
      withMr(at, pr, (mr) => ({
        ok: true as const,
        enabled: mr.merge_when_pipeline_succeeds === true,
      })),
    async changedPaths(at, pr) {
      return withMr(at, pr, async (mr) => {
        const r = await pages<{ new_path: string }>(at, `/merge_requests/${mr.iid}/diffs`);
        return r.ok ? { ok: true as const, paths: r.items.map((d) => d.new_path) } : r;
      });
    },
    async openPrs(at) {
      const r = await pages<Mr>(at, "/merge_requests?state=opened&scope=all", OPEN_LIMIT);
      if (!r.ok) return r;
      if (r.items.length >= OPEN_LIMIT)
        return { ok: false, error: `GitLab merge request list reached its limit of ${OPEN_LIMIT}` };
      const prs: OpenPr[] = r.items.map((m) => ({
        number: m.iid,
        headBranch: m.source_branch,
        headSha: m.sha ?? "",
        baseBranch: m.target_branch,
        isDraft: m.draft === true,
        crossRepository:
          m.source_project_id !== undefined && m.source_project_id !== m.target_project_id,
        author: m.author?.username ?? "",
        title: m.title ?? "",
        body: m.description ?? "",
      }));
      return { ok: true, prs };
    },
    async authorPermission(at, login) {
      const users = await json<{ id: number; username: string }[]>(
        at,
        "GET",
        `${repo.baseUrl}/api/v4/users?username=${encodeURIComponent(login)}`,
      );
      if (!users.ok) return users;
      const user = users.value.find((u) => u.username === login);
      if (user === undefined) return { ok: true, permission: "none" };
      const mem = await call(at, "GET", `/members/all/${user.id}`);
      if (!mem.ok) return /HTTP 404/.test(mem.error) ? { ok: true, permission: "none" } : mem;
      try {
        const level = (JSON.parse(mem.text) as { access_level?: number }).access_level ?? 0;
        return { ok: true, permission: PERMISSIONS.find(([min]) => level >= min)?.[1] ?? "none" };
      } catch {
        return { ok: false, error: "GitLab GET /members/all 返回无法解析的 JSON" };
      }
    },
    mergeAt: (at, pr, sha) =>
      withMr(at, pr, async (mr) => {
        if (!/^[0-9a-f]{40,64}$/i.test(sha))
          return { ok: false, error: `不是有效的提交：${sha}` } as Failed;
        return merge(at, { ...mr, sha }, {});
      }),
    prHead: (at, pr) =>
      withMr(at, pr, (mr) =>
        mr.sha
          ? {
              ok: true as const,
              sha: mr.sha,
              state: stateOf(mr),
              isDraft: mr.draft === true,
              baseBranch: mr.target_branch,
            }
          : ({ ok: false, error: "merge request has no head commit" } as Failed),
      ),
    cancelPipeline: (at, pr) =>
      withMr(at, pr, async (mr) => {
        if (mr.head_pipeline == null) return { ok: true } as const;
        const r = await call(at, "POST", `/pipelines/${mr.head_pipeline.id}/cancel`);
        return r.ok ? ({ ok: true } as const) : r;
      }),
  };
};
