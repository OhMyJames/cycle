import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitlabForge, parseGitlabUrl } from "../src/ports/gitlab.ts";

const TOKEN = "glpat-SECRETSECRET1234";
const SHA = "a".repeat(40);
type Req = { method: string; path: string; query: string; body: unknown; token: string | null };
let reqs: Req[] = [];
let routes: Record<string, (r: Req) => Response> = {};
const J = (v: unknown, status = 200) => Response.json(v, { status });
let server: ReturnType<typeof Bun.serve>;
let dir: string;
const at = { cwd: "/x", timeoutMs: 3000 };
const P = "/api/v4/projects/g%2Fp";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gl-"));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const text = await req.text();
      const r: Req = {
        method: req.method,
        // the router sees the raw path, so %2F stays encoded
        path: req.url.slice(u.origin.length).split("?")[0] as string,
        query: u.search,
        body: text === "" ? null : JSON.parse(text),
        token: req.headers.get("private-token"),
      };
      reqs.push(r);
      const h = routes[`${r.method} ${r.path}`];
      return h ? h(r) : J({ message: "404 Not Found" }, 404);
    },
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const setup = (
  routesIn: typeof routes,
  opts: { mergeMethod?: "squash" | "ff"; ciChecks?: string[] } = {},
) => {
  reqs = [];
  routes = routesIn;
  const redacted: string[][] = [];
  const forge = gitlabForge({
    url: `http://localhost:${server.port}/g/p.git`,
    token: TOKEN,
    onRedact: (k) => redacted.push(k),
    ...opts,
  });
  return { forge, redacted };
};
const file = (text: string) => {
  const p = join(dir, `${Math.random()}.md`);
  writeFileSync(p, text);
  return p;
};
const mr = (over: Record<string, unknown> = {}) => ({
  iid: 7,
  state: "opened",
  web_url: "https://gl/g/p/-/merge_requests/7",
  sha: SHA,
  source_branch: "feat",
  target_branch: "main",
  head_pipeline: { id: 99, sha: SHA },
  ...over,
});

test("parses https, ssh and scp-style URLs without assuming gitlab.com", () => {
  expect(parseGitlabUrl("https://code.example.com/grp/sub/proj.git")).toEqual({
    baseUrl: "https://code.example.com",
    projectPath: "grp/sub/proj",
  });
  expect(parseGitlabUrl("https://h:8443/g/p")).toEqual({
    baseUrl: "https://h:8443",
    projectPath: "g/p",
  });
  expect(parseGitlabUrl("ssh://git@code.example.com:2222/g/p.git")).toEqual({
    baseUrl: "https://code.example.com",
    projectPath: "g/p",
  });
  expect(parseGitlabUrl("git@code.example.com:g/sub/p.git")).toEqual({
    baseUrl: "https://code.example.com",
    projectPath: "g/sub/p",
  });
  expect(parseGitlabUrl("nonsense")).toBeNull();
  expect(() => gitlabForge({ url: "nonsense", token: TOKEN })).toThrow();
});

test("prFor, createPr and editPr send the token and redacted text", async () => {
  const { forge, redacted } = setup({
    [`GET ${P}/merge_requests`]: () => J([mr()]),
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`POST ${P}/merge_requests`]: () => J(mr(), 201),
    [`PUT ${P}/merge_requests/7`]: () => J(mr()),
  });
  expect(await forge.prFor(at, "feat")).toEqual({ ok: true, url: mr().web_url });
  expect(reqs[0]?.query).toContain("source_branch=feat");
  expect(reqs[0]?.token).toBe(TOKEN);
  const body = file("body ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  expect(
    await forge.createPr(at, { base: "main", head: "feat", title: "T", bodyPath: body }),
  ).toEqual({ ok: true, url: mr().web_url });
  const created = reqs.at(-1)?.body as Record<string, string>;
  expect(created).toMatchObject({ source_branch: "feat", target_branch: "main", title: "T" });
  expect(created.description).not.toContain("ghp_");
  expect(redacted.length).toBe(1);
  expect(await forge.editPr(at, "feat", { title: "T2", bodyPath: file("ok") })).toEqual({
    ok: true,
  });
  expect(reqs.at(-1)?.body).toEqual({ title: "T2", description: "ok" });
  expect(await forge.prFor(at, "feat")).toBeTruthy();
});

test("prFor with no MR is a structured failure", async () => {
  const { forge } = setup({ [`GET ${P}/merge_requests`]: () => J([]) });
  const r = await forge.prFor(at, "none");
  expect(r.ok).toBe(false);
});

test("state, merge status and head", async () => {
  let cur = mr();
  const { forge } = setup({ [`GET ${P}/merge_requests/7`]: () => J(cur) });
  const url = mr().web_url;
  expect(await forge.prState(at, url)).toEqual({ ok: true, state: "OPEN" });
  expect(await forge.prMergeStatus(at, "7")).toEqual({ ok: true, status: "mergeable" });
  cur = mr({ has_conflicts: true });
  expect(await forge.prMergeStatus(at, url)).toEqual({ ok: true, status: "conflicting" });
  cur = mr({ detailed_merge_status: "checking" });
  expect(await forge.prMergeStatus(at, url)).toEqual({ ok: true, status: "unknown" });
  cur = mr({ state: "merged" });
  expect(await forge.prMergeStatus(at, url)).toEqual({ ok: true, status: "merged" });
  expect(await forge.prState(at, url)).toEqual({ ok: true, state: "MERGED" });
  cur = mr({ state: "closed", draft: true });
  expect(await forge.prMergeStatus(at, url)).toEqual({ ok: true, status: "closed" });
  expect(await forge.prHead(at, url)).toEqual({
    ok: true,
    sha: SHA,
    state: "CLOSED",
    isDraft: true,
    baseBranch: "main",
  });
});

const jobs = (list: [number, string, string][]) =>
  list.map(([id, name, status]) => ({ id, name, status, web_url: `https://gl/g/p/-/jobs/${id}` }));

test("ciStatus checks jobs by name and prefix-matched shards", async () => {
  let list = jobs([
    [1, "check", "success"],
    [2, "unit-host 1/2", "success"],
    [3, "unit-host 2/2", "running"],
    [4, "unit-hostile", "failed"],
  ]);
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`GET ${P}/pipelines/99/jobs`]: () => J(list),
  });
  const pr = "7";
  let r = await forge.ciStatus(at, pr, SHA, ["check", "unit-host"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
  expect(r.status.checks.map((c) => c.name)).toEqual([
    "check",
    "unit-host 1/2",
    "unit-host 2/2",
    "unit-hostile",
  ]);
  expect(r.status.pending.map((c) => c.name)).toEqual(["unit-host 2/2"]);
  expect(r.status.failed.map((c) => c.name)).toEqual(["unit-hostile"]);
  // `unit-hostile` does not satisfy required `unit-host` when its shards are absent.
  list = jobs([
    [1, "check", "success"],
    [4, "unit-hostile", "success"],
  ]);
  r = await forge.ciStatus(at, pr, SHA, ["check", "unit-host"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
  expect(r.status.pending).toEqual([
    { name: "unit-host", status: "pending", rawState: "MISSING", detailsUrl: null },
  ]);
  expect(r.status.checks.map((c) => c.name)).toEqual(["check", "unit-host", "unit-hostile"]);
  list = jobs([
    [1, "check", "success"],
    [2, "unit-host 1/2", "failed"],
    [3, "unit-host 2/2", "success"],
  ]);
  r = await forge.ciStatus(at, pr, SHA, ["check", "unit-host"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("failed");
  expect(r.status.failed.map((c) => c.name)).toEqual(["unit-host 1/2"]);
  r = await forge.ciStatus(at, pr, SHA, ["check", "browser"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.pending[0]).toMatchObject({ name: "browser", rawState: "MISSING" });
  list = jobs([[1, "check", "success"]]);
  r = await forge.ciStatus(at, pr, SHA, ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  r = await forge.ciStatus(at, pr, "b".repeat(40), ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.pending[0]?.rawState).toBe("STALE_HEAD");
});

test("ciStatus uses configured default checks and reads pending without a pipeline", async () => {
  const { forge } = setup(
    { [`GET ${P}/merge_requests/7`]: () => J(mr({ head_pipeline: null })) },
    { ciChecks: ["lint"] },
  );
  const r = await forge.ciStatus(at, "7", undefined);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
  expect(r.status.checks.map((c) => c.name)).toEqual(["lint"]);
});

test("ciStatus counts out-of-list jobs on the pipeline (failed, pending, passed, skipped, allow_failure, rerun)", async () => {
  const listed = [
    { id: 1, name: "check", status: "success", web_url: "https://gl/g/p/-/jobs/1" },
    { id: 2, name: "browser", status: "success", web_url: "https://gl/g/p/-/jobs/2" },
    { id: 3, name: "integration", status: "success", web_url: "https://gl/g/p/-/jobs/3" },
  ];
  let list: Array<{
    id: number;
    name: string;
    status: string;
    web_url?: string | null;
    allow_failure?: boolean;
  }> = [];
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`GET ${P}/pipelines/99/jobs`]: () => J(list),
  });
  const required = ["check", "browser", "integration"];

  // Out-of-list `build` fails while required checks pass -> failed with `build` and its link.
  list = [
    ...listed,
    { id: 40, name: "build", status: "failed", web_url: "https://gl/g/p/-/jobs/40" },
  ];
  let r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("failed");
  expect(r.status.failed).toEqual([
    { name: "build", status: "failed", rawState: "FAILED", detailsUrl: "https://gl/g/p/-/jobs/40" },
  ]);
  expect(r.status.checks.map((c) => c.name)).toEqual([...required, "build"]);

  // Out-of-list `build` passes -> passed and included in `checks`.
  list = [
    ...listed,
    { id: 41, name: "build", status: "success", web_url: "https://gl/g/p/-/jobs/41" },
  ];
  r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  expect(r.status.checks.map((c) => c.name)).toEqual([...required, "build"]);

  // Out-of-list `build` running / pending / created -> pending with `build`.
  for (const status of ["running", "pending", "created"]) {
    list = [...listed, { id: 42, name: "build", status, web_url: "https://gl/g/p/-/jobs/42" }];
    r = await forge.ciStatus(at, "7", SHA, required);
    if (!r.ok) throw new Error(r.error);
    expect(r.status.state).toBe("pending");
    expect(r.status.pending.map((c) => c.name)).toEqual(["build"]);
    expect(r.status.checks.map((c) => c.name)).toEqual([...required, "build"]);
  }

  // Out-of-list skipped, allow_failure failed, or optional manual job -> passed and included in `checks`.
  list = [
    ...listed,
    { id: 50, name: "deploy", status: "skipped", web_url: "https://gl/g/p/-/jobs/50" },
    {
      id: 51,
      name: "lint-extra",
      status: "failed",
      allow_failure: true,
      web_url: "https://gl/g/p/-/jobs/51",
    },
    {
      id: 52,
      name: "manual-deploy",
      status: "manual",
      allow_failure: true,
      web_url: "https://gl/g/p/-/jobs/52",
    },
  ];
  r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  expect(r.status.failed).toEqual([]);
  expect(r.status.pending).toEqual([]);
  expect(r.status.checks.map((c) => c.name)).toEqual([
    ...required,
    "deploy",
    "lint-extra",
    "manual-deploy",
  ]);
  expect(r.status.checks.every((c) => c.status === "passed")).toBe(true);

  // Path-filtered out-of-list job absent while required checks pass -> passed (not pending).
  list = [...listed];
  r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  expect(r.status.checks.map((c) => c.name)).toEqual(required);

  // Retried out-of-list job with the same name keeps the latest attempt (highest id).
  list = [
    ...listed,
    { id: 60, name: "build", status: "failed", web_url: "https://gl/g/p/-/jobs/60" },
    { id: 61, name: "build", status: "success", web_url: "https://gl/g/p/-/jobs/61" },
  ];
  r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  expect(r.status.checks.map((c) => c.name)).toEqual([...required, "build"]);
  expect(r.status.checks.at(-1)?.detailsUrl).toBe("https://gl/g/p/-/jobs/61");

  // Unstarted out-of-list manual job without allow_failure (e.g. a deploy gate) does not hold CI pending,
  // whereas a required manual job without allow_failure still keeps CI pending.
  list = [
    ...listed,
    {
      id: 70,
      name: "deploy-prod",
      status: "manual",
      allow_failure: false,
      web_url: "https://gl/g/p/-/jobs/70",
    },
    { id: 71, name: "release-gate", status: "manual", web_url: "https://gl/g/p/-/jobs/71" },
  ];
  r = await forge.ciStatus(at, "7", SHA, required);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
  expect(r.status.pending).toEqual([]);
  expect(r.status.checks.map((c) => c.name)).toEqual([...required, "deploy-prod", "release-gate"]);

  r = await forge.ciStatus(at, "7", SHA, [...required, "deploy-prod"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
  expect(r.status.pending.map((c) => c.name)).toEqual(["deploy-prod"]);
});

test("failedLogs reads the job trace, tails it and hides the token", async () => {
  const { forge } = setup({
    [`GET ${P}/jobs/5/trace`]: () => new Response(`${"x".repeat(100)}\nboom ${TOKEN}\nlast`),
  });
  const item = {
    name: "check",
    status: "failed" as const,
    rawState: "FAILED",
    detailsUrl: "https://gl/g/p/-/jobs/5",
  };
  const out = await forge.failedLogs(at, [item], 30);
  expect(out).toContain("### CI check `check` failed (FAILED)");
  expect(out).toContain("last");
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain("x".repeat(100));
  expect(await forge.failedLogs(at, [{ ...item, detailsUrl: null }])).toContain("无法拉取日志");
});

test("rerunFailed retries the failed jobs and respects the budget", async () => {
  const { forge } = setup({
    [`POST ${P}/jobs/2/retry`]: () => J({ id: 22 }, 201),
    [`POST ${P}/jobs/3/retry`]: () => J({ id: 33 }, 201),
  });
  const f = (id: number) => ({
    name: `j${id}`,
    status: "failed" as const,
    rawState: "FAILED",
    detailsUrl: `https://gl/-/jobs/${id}`,
  });
  expect(await forge.rerunFailed(at, [f(2), f(3)], { ciRound: 1, maxCiRetries: 2 })).toEqual({
    ok: true,
    runIds: ["22", "33"],
  });
  const over = await forge.rerunFailed(at, [f(2)], { ciRound: 3, maxCiRetries: 2 });
  expect(over.ok).toBe(false);
});

test("comment posts a redacted note", async () => {
  const { forge, redacted } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`POST ${P}/merge_requests/7/notes`]: () => J({ id: 1 }, 201),
  });
  expect(await forge.comment(at, "7", file("hello"))).toEqual({ ok: true });
  expect(reqs.at(-1)?.body).toEqual({ body: "hello" });
  await forge.comment(at, "7", file(`key ${"ghp_"}${"a".repeat(36)}`));
  expect(JSON.stringify(reqs.at(-1)?.body)).not.toContain("ghp_");
  expect(redacted.length).toBe(1);
});

test("autoMerge squash and ff, off, and structured failures", async () => {
  for (const [m, squash] of [
    ["squash", true],
    ["ff", false],
  ] as const) {
    const { forge } = setup(
      {
        [`GET ${P}/merge_requests/7`]: () => J(mr()),
        [`PUT ${P}/merge_requests/7/merge`]: () => J(mr()),
      },
      { mergeMethod: m },
    );
    expect(await forge.autoMerge(at, "7", true)).toEqual({ ok: true });
    expect(reqs.at(-1)?.body).toEqual({ squash, sha: SHA, merge_when_pipeline_succeeds: true });
  }
  let s = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ head_pipeline: null })),
  });
  const noPipe = await s.forge.autoMerge(at, "7", true);
  expect(noPipe.ok).toBe(false);
  expect(reqs.some((r) => r.method === "PUT")).toBe(false);
  s = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`PUT ${P}/merge_requests/7/merge`]: () =>
      J({ message: `405 Method Not Allowed ${TOKEN}` }, 405),
  });
  const rejected = await s.forge.autoMerge(at, "7", true);
  expect(rejected.ok).toBe(false);
  expect(JSON.stringify(rejected)).toContain("405");
  expect(JSON.stringify(rejected)).not.toContain(TOKEN);
  s = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ merge_when_pipeline_succeeds: true })),
    [`POST ${P}/merge_requests/7/cancel_merge_when_pipeline_succeeds`]: () => J(mr()),
  });
  expect(await s.forge.autoMerge(at, "7", false)).toEqual({ ok: true });
  s = setup({ [`GET ${P}/merge_requests/7`]: () => J(mr()) });
  expect(await s.forge.autoMerge(at, "7", false)).toEqual({ ok: true });
  expect(reqs.some((r) => r.method === "POST")).toBe(false);
});

test("autoMergeOn and mergeAt", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ merge_when_pipeline_succeeds: true })),
    [`PUT ${P}/merge_requests/7/merge`]: () => J(mr()),
  });
  expect(await forge.autoMergeOn(at, "7")).toEqual({ ok: true, enabled: true });
  expect(await forge.mergeAt(at, "7", "b".repeat(40))).toEqual({ ok: true });
  expect(reqs.at(-1)?.body).toEqual({ squash: true, sha: "b".repeat(40) });
  expect((await forge.mergeAt(at, "7", "nope")).ok).toBe(false);
});

test("cancelPipeline cancels the head pipeline, and is a no-op without one", async () => {
  let cur = mr();
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(cur),
    [`POST ${P}/pipelines/99/cancel`]: () => J({ id: 99 }),
  });
  expect(await forge.cancelPipeline(at, "7")).toEqual({ ok: true });
  expect(reqs.at(-1)).toMatchObject({ method: "POST", path: `${P}/pipelines/99/cancel` });
  cur = mr({ head_pipeline: null });
  reqs.length = 0;
  expect(await forge.cancelPipeline(at, "7")).toEqual({ ok: true });
  expect(reqs.every((r) => r.method === "GET")).toBe(true);
});

test("changedPaths, openPrs and authorPermission", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`GET ${P}/merge_requests/7/diffs`]: () =>
      J([
        { new_path: "a.ts" },
        { old_path: "deploy/prod.yml", new_path: "docs/prod.yml" },
        { new_path: "b/c.ts" },
      ]),
    [`GET ${P}/merge_requests`]: () =>
      J([
        {
          ...mr(),
          draft: true,
          source_project_id: 2,
          target_project_id: 1,
          author: { username: "al" },
          title: "t",
          description: null,
        },
      ]),
    "GET /api/v4/users": (r) =>
      J(r.query.includes("username=al") ? [{ id: 5, username: "al" }] : []),
    [`GET ${P}/members/all/5`]: () => J({ access_level: 40 }),
  });
  expect(await forge.changedPaths(at, "7")).toEqual({
    ok: true,
    paths: ["a.ts", "deploy/prod.yml", "docs/prod.yml", "b/c.ts"],
  });
  expect(await forge.openPrs(at)).toEqual({
    ok: true,
    prs: [
      {
        number: 7,
        headBranch: "feat",
        headSha: SHA,
        baseBranch: "main",
        isDraft: true,
        crossRepository: true,
        author: "al",
        title: "t",
        body: "",
      },
    ],
  });
  expect(await forge.authorPermission(at, "al")).toEqual({ ok: true, permission: "maintain" });
  expect(await forge.authorPermission(at, "ghost")).toEqual({ ok: true, permission: "none" });
});

test("errors never carry the token: HTTP errors, unreachable server, bad JSON", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J({ message: `401 Unauthorized ${TOKEN}` }, 401),
  });
  const r = await forge.prState(at, "7");
  expect(r.ok).toBe(false);
  expect(JSON.stringify(r)).not.toContain(TOKEN);
  const dead = gitlabForge({ url: "http://127.0.0.1:1/g/p", token: TOKEN });
  const d = await dead.prState(at, "7");
  expect(d.ok).toBe(false);
  expect(JSON.stringify(d)).not.toContain(TOKEN);
  const bad = setup({ [`GET ${P}/merge_requests/7`]: () => new Response("<html>") });
  expect((await bad.forge.prState(at, "7")).ok).toBe(false);
});

test("a slow server is a timeout, not a hang", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => new Response(new ReadableStream({ start() {} })),
  });
  const r = await forge.prState({ cwd: "/x", timeoutMs: 100 }, "7");
  expect(r).toMatchObject({ ok: false });
});

test("configured ciChecks win over the caller's list", async () => {
  const { forge } = setup(
    {
      [`GET ${P}/merge_requests/7`]: () => J(mr()),
      [`GET ${P}/pipelines/99/jobs`]: () => J(jobs([[1, "lint", "success"]])),
    },
    { ciChecks: ["lint"] },
  );
  const r = await forge.ciStatus(at, "7", SHA, ["check", "browser", "integration"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
});

test("a merged-results pipeline matches by source_sha", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () =>
      J(mr({ head_pipeline: { id: 99, sha: "c".repeat(40), source_sha: SHA } })),
    [`GET ${P}/pipelines/99/jobs`]: () => J(jobs([[1, "check", "success"]])),
  });
  const r = await forge.ciStatus(at, "7", SHA, ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
});

test("a stale pipeline (old sha, no source_sha) is not accepted for a new head", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ head_pipeline: { id: 99, sha: "c".repeat(40) } })),
    [`GET ${P}/pipelines/99/jobs`]: () => J(jobs([[1, "check", "success"]])),
  });
  const r = await forge.ciStatus(at, "7", SHA, ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
});

test("a pipeline without sha fields is resolved via /pipelines/:id", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ head_pipeline: { id: 99 } })),
    [`GET ${P}/pipelines/99`]: () => J({ id: 99, sha: "c".repeat(40) }),
    [`GET ${P}/pipelines/99/jobs`]: () => J(jobs([[1, "check", "success"]])),
  });
  const r = await forge.ciStatus(at, "7", SHA, ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("pending");
});

test("a skipped job is not a failure", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr()),
    [`GET ${P}/pipelines/99/jobs`]: () => J(jobs([[1, "check", "skipped"]])),
  });
  const r = await forge.ciStatus(at, "7", SHA, ["check"]);
  if (!r.ok) throw new Error(r.error);
  expect(r.status.state).toBe("passed");
});

test("an unparseable percent-escape in a url returns null", () => {
  expect(parseGitlabUrl("https://h/%E0%A4%A")).toBeNull();
});

test("an unreadable body file fails instead of sending an empty text", async () => {
  const { forge } = setup({ [`GET ${P}/merge_requests/7`]: () => J(mr()) });
  const bad = join(dir, "missing.md");
  expect((await forge.editPr(at, "7", { title: "T", bodyPath: bad })).ok).toBe(false);
  expect((await forge.comment(at, "7", bad)).ok).toBe(false);
  expect((await forge.createPr(at, { base: "m", head: "f", title: "T", bodyPath: bad })).ok).toBe(
    false,
  );
  expect(reqs.some((r) => r.method !== "GET")).toBe(false);
});

test("blocked detailed statuses are not mergeable", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () => J(mr({ detailed_merge_status: "not_approved" })),
  });
  expect(await forge.prMergeStatus(at, "7")).toEqual({ ok: true, status: "unknown" });
});

test("a redirect is an error and the token is not forwarded", async () => {
  const { forge } = setup({
    [`GET ${P}/merge_requests/7`]: () =>
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/x" } }),
  });
  const r = await forge.prState(at, "7");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error).not.toContain(TOKEN);
});
