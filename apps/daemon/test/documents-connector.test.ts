import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import * as P from "@cycle/protocol";
import { LOOP_API_PROJECTS_LIST } from "@cycle/protocol/loop";
import { DOCUMENTS_CONNECTOR_ID, DOCUMENTS_SERVER_NAME } from "../src/connectors/documents-mcp.ts";
import {
  type CloudProjectEntry,
  DocumentProjectResolver,
  matchProjectForRepo,
  normalizeRepoUrl,
  type ProjectFetch,
  resolveRepoIdentityFromCwd,
} from "../src/documents/project-resolver.ts";
import { gitEnv } from "../src/git.ts";
import {
  Daemon,
  DocumentProjectResolver as ExportedDocumentProjectResolver,
  matchProjectForRepo as exportedMatchProjectForRepo,
  normalizeRepoUrl as exportedNormalizeRepoUrl,
  resolveRepoIdentityFromCwd as exportedResolveRepoIdentityFromCwd,
} from "../src/index.ts";
import { connectClient, until } from "./client.ts";
import { InMemoryDocumentStore } from "./document-store-fake.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness } from "./support.ts";

let dir: string;
const open = daemonHarness<Daemon>((made) => {
  dir = made;
});

type HttpMcpServer = {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
};

const start = async (opts: { mcpHttp?: boolean; documentStore?: InMemoryDocumentStore } = {}) => {
  const fake = fakeAgent({}, { mcpHttp: opts.mcpHttp ?? true });
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [fake.definition],
    ...(opts.documentStore ? { documentStore: opts.documentStore } : {}),
  });
  open.push(daemon);
  return { daemon, fake };
};

const mcpServersOf = (record: Record<string, unknown> | undefined): HttpMcpServer[] =>
  ((record?.mcpServers as HttpMcpServer[] | undefined) ?? []).filter(
    (s): s is HttpMcpServer => typeof s === "object" && s !== null,
  );

const findDocsServer = (record: Record<string, unknown> | undefined): HttpMcpServer | undefined =>
  mcpServersOf(record).find((s) => s.name === DOCUMENTS_SERVER_NAME);

const mcpCall = async (
  server: HttpMcpServer,
  method: string,
  params: Record<string, unknown> = {},
) => {
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
  const res = await fetch(server.url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) return { status: res.status, body: await res.text() };
  return {
    status: res.status,
    json: (await res.json()) as {
      result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: unknown[] };
      error?: { code: number; message: string };
    },
  };
};

const parseToolJson = (res: Awaited<ReturnType<typeof mcpCall>>) => {
  expect(res.status).toBe(200);
  expect(res.json?.error).toBeUndefined();
  expect(res.json?.result?.isError).toBeUndefined();
  return JSON.parse(res.json?.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
};

const watchDocumentChanges = async (daemon: Daemon) => {
  const notifications: P.DocumentChanged[] = [];
  const { client } = await import("@agentclientprotocol/sdk/experimental/v2");
  let agent: Awaited<ReturnType<typeof connectClient>>["agent"] | undefined;
  const app = client({ name: "doc-watcher" })
    .onConnect((conn) => {
      agent = conn.agent;
    })
    .onNotification(
      P.DOCUMENT_CHANGED,
      (p: unknown) => P.DocumentChangedSchema.parse(p),
      ({ params }) => {
        notifications.push(params);
      },
    );
  const handle = daemon.acceptApp(app);
  if (!agent) throw new Error("watcher client did not connect");
  const init = await agent.request(methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "doc-watcher", version: "0" },
  });
  return { agent, init, notifications, close: () => handle.close() };
};

test("mcpHttp agent receives cycle-documents on new and resume, emits notifications on both, and capability bit reflects store", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);
  const watcher = await watchDocumentChanges(daemon);
  try {
    const caps = c.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
    expect(caps?.documents).toBe(true);

    const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: dir });
    const onNew = findDocsServer(fake.log.news[0]);
    expect(onNew).toBeDefined();
    expect(onNew?.type).toBe("http");
    expect(onNew?.url).toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);

    const created = parseToolJson(
      await mcpCall(onNew as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Plan", content: "# v1" },
      }),
    );
    expect(created).toMatchObject({ title: "Plan", version: 1 });
    await until(() => watcher.notifications.length === 1, "created notification on new");
    expect(watcher.notifications[0]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Plan",
      version: 1,
      kind: "created",
    });

    const announced = c.listChanged();
    fake.crash();
    await until(() => c.listChanged() > announced, "the agent exit to be announced");
    await c.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "revise" }],
    });
    await until(() => fake.log.resumes.length === 1, "the session to resume");

    const onResume = findDocsServer(fake.log.resumes[0]);
    expect(onResume).toBeDefined();
    expect(onResume?.url).toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);

    const updated = parseToolJson(
      await mcpCall(onResume as HttpMcpServer, "tools/call", {
        name: "update_document",
        arguments: {
          documentId: created.documentId,
          content: "# v2",
          baseVersion: 1,
        },
      }),
    );
    expect(updated).toEqual({ documentId: created.documentId, version: 2 });
    await until(() => watcher.notifications.length === 2, "updated notification on resume");
    expect(watcher.notifications[1]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Plan",
      version: 2,
      kind: "updated",
    });
  } finally {
    await watcher.close();
  }
});

test("loop sessions, non-mcpHttp agents, and daemons without a store do not get cycle-documents", async () => {
  const store = new InMemoryDocumentStore();

  const withStore = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(withStore.daemon);
  await c1.agent.request(methods.agent.session.new, {
    cwd: dir,
    _meta: {
      [P.META.origin]: {
        kind: "loop",
        runId: "run-1",
        itemId: "CYC-633",
        role: "dev",
      },
    },
  });
  expect(findDocsServer(withStore.fake.log.news[0])).toBeUndefined();

  const noHttp = await start({ mcpHttp: false, documentStore: store });
  const c2 = await connectClient(noHttp.daemon);
  await c2.agent.request(methods.agent.session.new, { cwd: dir });
  expect(findDocsServer(noHttp.fake.log.news[0])).toBeUndefined();

  const noStore = await start({ mcpHttp: true });
  const c3 = await connectClient(noStore.daemon);
  const caps = c3.init._meta?.[P.META.capabilities] as Record<string, unknown> | undefined;
  expect(caps?.documents).toBeUndefined();
  await c3.agent.request(methods.agent.session.new, { cwd: dir });
  expect(findDocsServer(noStore.fake.log.news[0])).toBeUndefined();
});

test("user-configured server named cycle-documents is not overwritten", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);

  // Case 1: passed directly in session/new mcpServers
  await c.agent.request(methods.agent.session.new, {
    cwd: dir,
    mcpServers: [
      {
        type: "http",
        name: DOCUMENTS_SERVER_NAME,
        url: "https://user.example/mcp",
        headers: [],
      },
    ],
  } as never);
  const sessionMatches = mcpServersOf(fake.log.news[0]).filter(
    (s) => s.name === DOCUMENTS_SERVER_NAME,
  );
  expect(sessionMatches).toHaveLength(1);
  expect(sessionMatches[0]?.url).toBe("https://user.example/mcp");

  // Case 2: configured in the daemon's connector catalog
  await c.agent.request(P.connectorsAdd.name, {
    name: DOCUMENTS_SERVER_NAME,
    transport: { type: "http", url: "https://catalog.example/mcp" },
    auth: { type: "none" },
  });
  await c.agent.request(methods.agent.session.new, { cwd: dir });
  const catalogMatches = mcpServersOf(fake.log.news[1]).filter(
    (s) => s.name === DOCUMENTS_SERVER_NAME,
  );
  expect(catalogMatches).toHaveLength(1);
  expect(catalogMatches[0]?.url).not.toContain(`/mcp/${DOCUMENTS_CONNECTOR_ID}`);
});

test("create and update emit _cycle/documents/changed notifications; failures emit none", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const watcher = await watchDocumentChanges(daemon);
  try {
    const { sessionId } = await watcher.agent.request(methods.agent.session.new, { cwd: dir });
    const docsServer = findDocsServer(fake.log.news[0]);
    expect(docsServer).toBeDefined();

    const created = parseToolJson(
      await mcpCall(docsServer as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Design Doc", content: "# Hello" },
      }),
    );
    await until(() => watcher.notifications.length === 1, "created notification");
    expect(watcher.notifications[0]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Design Doc",
      version: 1,
      kind: "created",
    });

    const updated = parseToolJson(
      await mcpCall(docsServer as HttpMcpServer, "tools/call", {
        name: "update_document",
        arguments: {
          documentId: created.documentId,
          content: "# Hello v2",
          baseVersion: 1,
        },
      }),
    );
    expect(updated.version).toBe(2);
    await until(() => watcher.notifications.length === 2, "updated notification");
    expect(watcher.notifications[1]).toEqual({
      sessionId,
      documentId: created.documentId as string,
      title: "Design Doc",
      version: 2,
      kind: "updated",
    });

    // Stale baseVersion fails and emits no notification.
    const stale = await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "update_document",
      arguments: {
        documentId: created.documentId,
        content: "# Stale",
        baseVersion: 1,
      },
    });
    expect(stale.json?.result?.isError).toBe(true);

    // Unavailable store fails and emits no notification.
    store.setFailure({ code: "unavailable" });
    const failedCreate = await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Offline", content: "# Offline" },
    });
    expect(failedCreate.json?.result?.isError).toBe(true);

    await Bun.sleep(30);
    expect(watcher.notifications).toHaveLength(2);
  } finally {
    await watcher.close();
  }
});

test("closing a session revokes its gateway grant and rejects subsequent requests", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c = await connectClient(daemon);
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: dir });
  const docsServer = findDocsServer(fake.log.news[0]) as HttpMcpServer;
  expect(docsServer).toBeDefined();

  const beforeClose = await mcpCall(docsServer, "tools/list", {});
  expect(beforeClose.status).toBe(200);
  expect(beforeClose.json?.result?.tools).toHaveLength(3);

  const announced = c.listChanged();
  await c.agent.request(methods.agent.session.close, { sessionId });
  await until(() => c.listChanged() > announced, "the session close to be announced");

  const afterClose = await mcpCall(docsServer, "tools/list", {});
  expect(afterClose.status).toBe(401);
});

const initGitRepoWithRemote = async (
  repoDir: string,
  remoteUrl?: string,
  remoteName = "origin",
) => {
  await mkdir(repoDir, { recursive: true });
  const env = gitEnv();
  const run = async (args: string[]) => {
    const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
      stdout: "ignore",
      stderr: "ignore",
      env,
    });
    expect(await proc.exited).toBe(0);
  };
  await run(["init"]);
  if (remoteUrl !== undefined) {
    await run(["remote", "add", remoteName, remoteUrl]);
  }
};

const fakeProjectsFetch =
  (
    projects: CloudProjectEntry[],
    opts: { onCall?: (url: string, init?: RequestInit) => void; delayMs?: number } = {},
  ): ProjectFetch =>
  async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    opts.onCall?.(url, init);
    if (opts.delayMs) await Bun.sleep(opts.delayMs);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { projects },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

test("normalizeRepoUrl normalizes ssh, https, .git suffix, trailing slash, ports, and case", () => {
  expect(normalizeRepoUrl("https://GitHub.com/OhMyJames/Cycle.git")).toEqual({
    host: "github.com",
    path: "ohmyjames/cycle",
    canonical: "github.com/ohmyjames/cycle",
  });
  expect(normalizeRepoUrl("git@github.com:OhMyJames/Cycle.git")).toEqual({
    host: "github.com",
    path: "ohmyjames/cycle",
    canonical: "github.com/ohmyjames/cycle",
  });
  expect(normalizeRepoUrl("ssh://git@GitHub.COM:22/OhMyJames/Cycle/")).toEqual({
    host: "github.com",
    path: "ohmyjames/cycle",
    canonical: "github.com/ohmyjames/cycle",
  });
  expect(normalizeRepoUrl("https://token@gitlab.corp.internal:8443/Team/Sub/Repo.GIT")).toEqual({
    host: "gitlab.corp.internal",
    path: "team/sub/repo",
    canonical: "gitlab.corp.internal/team/sub/repo",
  });
  expect(normalizeRepoUrl("git@gitlab.corp.internal:Team/Sub/Repo")).toEqual({
    host: "gitlab.corp.internal",
    path: "team/sub/repo",
    canonical: "gitlab.corp.internal/team/sub/repo",
  });
  expect(normalizeRepoUrl("git://github.com/owner/repo.git")).toEqual({
    host: "github.com",
    path: "owner/repo",
    canonical: "github.com/owner/repo",
  });

  expect(normalizeRepoUrl("")).toBeUndefined();
  expect(normalizeRepoUrl("/local/path/repo")).toBeUndefined();
  expect(normalizeRepoUrl("file:///tmp/repo")).toBeUndefined();
  expect(normalizeRepoUrl("https://github.com/only-owner")).toBeUndefined();
});

test("resolveRepoIdentityFromCwd reads git remote from temp repo and subdirectories", async () => {
  const repoDir = join(dir, "sample-repo");
  const subDir = join(repoDir, "packages", "sub");
  await initGitRepoWithRemote(repoDir, "git@github.com:OhMyJames/Cycle.git");
  await mkdir(subDir, { recursive: true });

  const fromRoot = await resolveRepoIdentityFromCwd(repoDir);
  expect(fromRoot).toEqual({
    host: "github.com",
    path: "ohmyjames/cycle",
    canonical: "github.com/ohmyjames/cycle",
  });

  const fromSub = await resolveRepoIdentityFromCwd(subDir);
  expect(fromSub).toEqual(fromRoot);

  const nonGitDir = join(dir, "not-a-repo");
  await mkdir(nonGitDir, { recursive: true });
  expect(await resolveRepoIdentityFromCwd(nonGitDir)).toBeUndefined();
});

test("DocumentProjectResolver: match beats config, no match falls back to config, neither gives undefined", async () => {
  const repoDir = join(dir, "matched-repo");
  await initGitRepoWithRemote(repoDir, "https://github.com/OhMyJames/cycle.git");

  const unmatchedDir = join(dir, "unmatched-repo");
  await initGitRepoWithRemote(unmatchedDir, "https://github.com/other/repo.git");

  const calls: Array<{
    url: string;
    method: string | undefined;
    auth: string | null;
    rpcMethod: unknown;
  }> = [];
  const fetchFn = fakeProjectsFetch(
    [
      {
        projectKey: "infra.CYC",
        name: "Cycle",
        repo: { displayName: "OhMyJames/cycle", forge: "github" },
      },
    ],
    {
      onCall: (url, init) => {
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({
          url,
          method: init?.method,
          auth: headers.get("authorization"),
          rpcMethod: body?.method,
        });
      },
    },
  );

  const resolverWithFallback = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test/",
    getToken: () => "tok-secret-123",
    fallbackProjectKey: "fallback.PROJ",
    fetch: fetchFn,
  });

  expect(await resolverWithFallback.resolve({ cwd: repoDir })).toBe("infra.CYC");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    url: "https://gateway.example.test/loop/rpc",
    method: "POST",
    auth: "Bearer tok-secret-123",
    rpcMethod: LOOP_API_PROJECTS_LIST,
  });

  expect(await resolverWithFallback.resolve({ cwd: unmatchedDir })).toBe("fallback.PROJ");

  const resolverNoFallback = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-secret-123",
    fetch: fetchFn,
  });
  expect(await resolverNoFallback.resolve({ cwd: unmatchedDir })).toBeUndefined();
});

test("matchProjectForRepo requires strict forge host match and chooses deterministically on multiple matches", () => {
  const ghRepo = normalizeRepoUrl("https://github.com/org/repo.git");
  const glRepo = normalizeRepoUrl("https://gitlab.com/org/repo.git");
  const corpGlRepo = normalizeRepoUrl("https://gitlab.corp/org/repo.git");
  const fakeGhRepo = normalizeRepoUrl("https://mygithub.example.com/org/repo.git");
  expect(ghRepo).toBeDefined();
  expect(glRepo).toBeDefined();
  expect(corpGlRepo).toBeDefined();
  expect(fakeGhRepo).toBeDefined();
  if (!ghRepo || !glRepo || !corpGlRepo || !fakeGhRepo) return;

  // Same host and path: lexicographically smallest projectKey wins regardless of input order.
  expect(
    matchProjectForRepo(
      [
        {
          projectKey: "team.ZETA",
          name: "Zeta",
          repo: { displayName: "org/repo", forge: "github" },
        },
        {
          projectKey: "team.ALPHA",
          name: "Alpha",
          repo: { displayName: "ORG/REPO", forge: "github" },
        },
        {
          projectKey: "team.BETA",
          name: "Beta",
          repo: { displayName: "org/repo", forge: "github" },
        },
      ],
      ghRepo,
    ),
  ).toBe("team.ALPHA");

  // Strict forge host match: gitlab project never matches github.com, and github project never matches gitlab.com.
  expect(
    matchProjectForRepo(
      [{ projectKey: "a.GITLAB", name: "GL", repo: { displayName: "org/repo", forge: "gitlab" } }],
      ghRepo,
    ),
  ).toBeUndefined();
  expect(
    matchProjectForRepo(
      [{ projectKey: "a.GITHUB", name: "GH", repo: { displayName: "org/repo", forge: "github" } }],
      glRepo,
    ),
  ).toBeUndefined();
  expect(
    matchProjectForRepo(
      [{ projectKey: "a.GITLAB", name: "GL", repo: { displayName: "org/repo", forge: "gitlab" } }],
      glRepo,
    ),
  ).toBe("a.GITLAB");

  // Non-canonical hosts that merely contain "github" or "gitlab" never match.
  const bothForges: CloudProjectEntry[] = [
    { projectKey: "a.GITHUB", name: "GH", repo: { displayName: "org/repo", forge: "github" } },
    { projectKey: "b.GITLAB", name: "GL", repo: { displayName: "org/repo", forge: "gitlab" } },
  ];
  expect(matchProjectForRepo(bothForges, corpGlRepo)).toBeUndefined();
  expect(matchProjectForRepo(bothForges, fakeGhRepo)).toBeUndefined();

  // Direct RepoIdentity inputs with mixed case or .git suffix still normalize cleanly.
  expect(
    matchProjectForRepo(bothForges, {
      host: "GitHub.COM",
      path: "/ORG/Repo.git/",
      canonical: "GitHub.COM/ORG/Repo.git",
    }),
  ).toBe("a.GITHUB");
});

test("DocumentProjectResolver resolves multi-match, host/forge mismatch, scp-style, and .git-suffixed git remotes", async () => {
  const scpGitHubDir = join(dir, "scp-github-repo");
  await initGitRepoWithRemote(scpGitHubDir, "git@github.com:OhMyJames/Cycle.git");

  const scpGitLabDir = join(dir, "scp-gitlab-repo");
  await initGitRepoWithRemote(scpGitLabDir, "git@gitlab.com:Team/Sub/Service");

  const httpsNoGitDir = join(dir, "https-no-git-repo");
  await initGitRepoWithRemote(httpsNoGitDir, "https://github.com/OhMyJames/Cycle");

  const wrongForgeDir = join(dir, "wrong-forge-repo");
  await initGitRepoWithRemote(wrongForgeDir, "git@gitlab.com:OhMyJames/Cycle.git");

  const nonCanonicalHostDir = join(dir, "non-canonical-host-repo");
  await initGitRepoWithRemote(nonCanonicalHostDir, "git@github.corp.internal:OhMyJames/Cycle.git");

  const upstreamOnlyDir = join(dir, "upstream-only-repo");
  await initGitRepoWithRemote(upstreamOnlyDir, "git@github.com:OhMyJames/Cycle.git", "upstream");

  const fetchFn = fakeProjectsFetch([
    {
      projectKey: "team.ZETA",
      name: "Cycle Zeta",
      repo: { displayName: "OhMyJames/cycle", forge: "github" },
    },
    {
      projectKey: "team.ALPHA",
      name: "Cycle Alpha",
      repo: { displayName: "ohmyjames/cycle.git", forge: "github" },
    },
    {
      projectKey: "team.BETA",
      name: "Cycle Beta",
      repo: { displayName: "OHMYJAMES/CYCLE", forge: "github" },
    },
    {
      projectKey: "team.GITLAB",
      name: "Service",
      repo: { displayName: "team/sub/service", forge: "gitlab" },
    },
  ]);

  const resolverWithFallback = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-123",
    fallbackProjectKey: "cfg.FALLBACK",
    fetch: fetchFn,
  });

  expect(await resolverWithFallback.resolve({ cwd: scpGitHubDir })).toBe("team.ALPHA");
  expect(await resolverWithFallback.resolve({ cwd: httpsNoGitDir })).toBe("team.ALPHA");
  expect(await resolverWithFallback.resolve({ cwd: upstreamOnlyDir })).toBe("team.ALPHA");
  expect(await resolverWithFallback.resolve({ cwd: scpGitLabDir })).toBe("team.GITLAB");
  expect(await resolverWithFallback.resolve({ cwd: wrongForgeDir })).toBe("cfg.FALLBACK");
  expect(await resolverWithFallback.resolve({ cwd: nonCanonicalHostDir })).toBe("cfg.FALLBACK");

  const resolverNoFallback = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-123",
    fetch: fetchFn,
  });

  expect(await resolverNoFallback.resolve({ cwd: wrongForgeDir })).toBeUndefined();
  expect(await resolverNoFallback.resolve({ cwd: nonCanonicalHostDir })).toBeUndefined();
});

test("DocumentProjectResolver is a standalone @cycle/daemon export and falls through on missing/invalid/non-git cwd and missing gateway URL or token", async () => {
  expect(ExportedDocumentProjectResolver).toBe(DocumentProjectResolver);
  expect(exportedMatchProjectForRepo).toBe(matchProjectForRepo);
  expect(exportedNormalizeRepoUrl).toBe(normalizeRepoUrl);
  expect(exportedResolveRepoIdentityFromCwd).toBe(resolveRepoIdentityFromCwd);

  const nonGitDir = join(dir, "resolver-non-git");
  await mkdir(nonGitDir, { recursive: true });
  const fileAsCwd = join(nonGitDir, "plain.txt");
  await Bun.write(fileAsCwd, "not a directory");
  const missingDir = join(dir, "does-not-exist-cwd");

  let fetchCalls = 0;
  const trackingFetch = fakeProjectsFetch(
    [
      {
        projectKey: "infra.CYC",
        name: "Cycle",
        repo: { displayName: "OhMyJames/cycle", forge: "github" },
      },
    ],
    {
      onCall: () => {
        fetchCalls += 1;
      },
    },
  );

  const withFallback = new ExportedDocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-123",
    fallbackProjectKey: "cfg.FALLBACK",
    fetch: trackingFetch,
  });

  // Missing, blank, invalid, file, NUL-byte, and non-git cwds fall through without throwing or fetching.
  expect(await withFallback.resolve()).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({})).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: "" })).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: "   " })).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: missingDir })).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: fileAsCwd })).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: `${nonGitDir}\0bad` })).toBe("cfg.FALLBACK");
  expect(await withFallback.resolve({ cwd: nonGitDir })).toBe("cfg.FALLBACK");
  expect(fetchCalls).toBe(0);

  const withoutFallback = new ExportedDocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-123",
    fetch: trackingFetch,
  });
  expect(await withoutFallback.resolve({})).toBeUndefined();
  expect(await withoutFallback.resolve({ cwd: missingDir })).toBeUndefined();
  expect(await withoutFallback.resolve({ cwd: nonGitDir })).toBeUndefined();
  expect(fetchCalls).toBe(0);

  // Missing/invalid gateway URL or missing/blank/throwing token falls through without throwing or fetching.
  const repo = "https://github.com/OhMyJames/cycle.git";
  const cases = [
    { baseUrl: () => undefined, getToken: () => "tok-123" },
    { baseUrl: "", getToken: () => "tok-123" },
    { baseUrl: "not-a-url", getToken: () => "tok-123" },
    { baseUrl: "ftp://gateway.example.test", getToken: () => "tok-123" },
    {
      baseUrl: () => {
        throw new Error("gateway lookup failed");
      },
      getToken: () => "tok-123",
    },
    { baseUrl: "https://gateway.example.test", getToken: () => undefined },
    { baseUrl: "https://gateway.example.test", getToken: () => "   " },
    {
      baseUrl: "https://gateway.example.test",
      getToken: () => {
        throw new Error("token read failed");
      },
    },
  ];
  for (const c of cases) {
    const rFallback = new ExportedDocumentProjectResolver({
      baseUrl: c.baseUrl,
      getToken: c.getToken,
      fallbackProjectKey: "cfg.FALLBACK",
      fetch: trackingFetch,
    });
    expect(await rFallback.resolve({ repo })).toBe("cfg.FALLBACK");

    const rNone = new ExportedDocumentProjectResolver({
      baseUrl: c.baseUrl,
      getToken: c.getToken,
      fetch: trackingFetch,
    });
    expect(await rNone.resolve({ repo })).toBeUndefined();
  }
  expect(fetchCalls).toBe(0);
});

test("DocumentProjectResolver does not cache failed fetches and refreshes cache after TTL", async () => {
  let nowMs = 1_000;
  let attempt = 0;
  const fetchFn: ProjectFetch = async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response(JSON.stringify({ error: "loop_paused" }), { status: 503 });
    }
    if (attempt === 2) {
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          projects: [
            {
              projectKey: "infra.CYC",
              name: "Cycle",
              repo: { displayName: "OhMyJames/cycle", forge: "github" },
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        projects: [
          {
            projectKey: "infra.CYC",
            name: "Cycle",
            repo: { displayName: "OhMyJames/cycle", forge: "github" },
          },
          {
            projectKey: "infra.NEW",
            name: "New",
            repo: { displayName: "OhMyJames/new-repo", forge: "github" },
          },
        ],
      },
    });
  };

  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-1",
    fetch: fetchFn,
    cacheTtlMs: 30_000,
    now: () => nowMs,
  });

  // First fetch fails -> treated as no match and NOT cached.
  expect(
    await resolver.resolve({ repo: "https://github.com/OhMyJames/cycle.git" }),
  ).toBeUndefined();
  expect(attempt).toBe(1);

  // Subsequent call retries without clearCache() and matches.
  expect(await resolver.resolve({ repo: "https://github.com/OhMyJames/cycle.git" })).toBe(
    "infra.CYC",
  );
  expect(attempt).toBe(2);

  // Within TTL: reuses cached list.
  nowMs += 10_000;
  expect(
    await resolver.resolve({ repo: "https://github.com/OhMyJames/new-repo.git" }),
  ).toBeUndefined();
  expect(attempt).toBe(2);

  // After TTL: refreshes and picks up new project membership.
  nowMs += 30_000;
  expect(await resolver.resolve({ repo: "https://github.com/OhMyJames/new-repo.git" })).toBe(
    "infra.NEW",
  );
  expect(attempt).toBe(3);
});

test("DocumentProjectResolver caches project list across sequential and concurrent calls", async () => {
  let fetchCount = 0;
  const fetchFn = fakeProjectsFetch(
    [
      {
        projectKey: "infra.CYC",
        name: "Cycle",
        repo: { displayName: "OhMyJames/cycle", forge: "github" },
      },
    ],
    {
      delayMs: 25,
      onCall: () => {
        fetchCount++;
      },
    },
  );

  let currentToken = "tok-1";
  const resolver = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => currentToken,
    fetch: fetchFn,
  });

  const [r1, r2, r3] = await Promise.all([
    resolver.resolve({ repo: "https://github.com/OhMyJames/cycle.git" }),
    resolver.resolve({ repo: "git@github.com:ohmyjames/cycle.git" }),
    resolver.resolve({ repo: "https://github.com/other/repo.git" }),
  ]);
  expect(r1).toBe("infra.CYC");
  expect(r2).toBe("infra.CYC");
  expect(r3).toBeUndefined();
  expect(fetchCount).toBe(1);

  expect(await resolver.resolve({ repo: "https://github.com/OhMyJames/cycle" })).toBe("infra.CYC");
  expect(fetchCount).toBe(1);

  resolver.clearCache();
  expect(await resolver.resolve({ repo: "https://github.com/OhMyJames/cycle" })).toBe("infra.CYC");
  expect(fetchCount).toBe(2);

  currentToken = "tok-2";
  expect(await resolver.resolve({ repo: "https://github.com/OhMyJames/cycle" })).toBe("infra.CYC");
  expect(fetchCount).toBe(3);
});

test("DocumentProjectResolver treats fetch, HTTP, parse, and missing-credential failures as no-match", async () => {
  const repo = "https://github.com/OhMyJames/cycle.git";

  const networkFail = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-super-secret",
    fallbackProjectKey: "cfg.FALLBACK",
    fetch: async () => {
      throw new Error("connection refused with tok-super-secret");
    },
  });
  expect(await networkFail.resolve({ repo })).toBe("cfg.FALLBACK");

  const http503 = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-super-secret",
    fallbackProjectKey: "cfg.FALLBACK",
    fetch: async () =>
      new Response(JSON.stringify({ error: "loop_unconfigured" }), { status: 503 }),
  });
  expect(await http503.resolve({ repo })).toBe("cfg.FALLBACK");

  const badJson = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-super-secret",
    fetch: async () => new Response("not json", { status: 200 }),
  });
  expect(await badJson.resolve({ repo })).toBeUndefined();

  const rpcError = new DocumentProjectResolver({
    baseUrl: "https://gateway.example.test",
    getToken: () => "tok-super-secret",
    fetch: async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal" } }),
        { status: 200 },
      ),
  });
  expect(await rpcError.resolve({ repo })).toBeUndefined();

  let calledWhenUnauth = false;
  const noCreds = new DocumentProjectResolver({
    baseUrl: () => undefined,
    getToken: () => undefined,
    fallbackProjectKey: "cfg.FALLBACK",
    fetch: async () => {
      calledWhenUnauth = true;
      return new Response("{}", { status: 200 });
    },
  });
  expect(await noCreds.resolve({ repo })).toBe("cfg.FALLBACK");
  expect(calledWhenUnauth).toBe(false);
});

test("daemon exposes cycle-documents only when repo matches or config fallback exists, without interrupting unmatched sessions", async () => {
  const token = "cyc_gw_connector_gate_token";
  const createdInProjects: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url.pathname === "/loop/rpc" && req.method === "POST") {
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            projects: [
              {
                projectKey: "infra.CYC",
                name: "Cycle",
                repo: { displayName: "OhMyJames/cycle", forge: "github" },
              },
            ],
          },
        });
      }
      const match = /^\/v1\/projects\/([^/]+)\/documents$/.exec(url.pathname);
      if (match && req.method === "POST") {
        const projectKey = decodeURIComponent(match[1] as string);
        const body = (await req.json()) as {
          path: string;
          content: string;
          contentType: string;
          sessionId?: string;
        };
        createdInProjects.push(projectKey);
        const id = `doc-${createdInProjects.length}`;
        const now = new Date().toISOString();
        return Response.json(
          {
            document: {
              id,
              projectKey,
              path: body.path,
              createdBy: "user-1",
              createdAt: now,
              latestVersion: 1,
            },
            version: {
              documentId: id,
              version: 1,
              size: Buffer.byteLength(body.content, "utf8"),
              sha256: "abc",
              contentType: body.contentType,
              createdBy: "user-1",
              sessionId: body.sessionId ?? null,
              createdAt: now,
              via: "daemon",
            },
          },
          { status: 201 },
        );
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const matchedRepo = join(dir, "gate-matched");
    const unmatchedRepo = join(dir, "gate-unmatched");
    await initGitRepoWithRemote(matchedRepo, "https://github.com/OhMyJames/cycle.git");
    await initGitRepoWithRemote(unmatchedRepo, "https://github.com/other/repo.git");

    // Daemon without fallback config: matched repo gets connector, unmatched repo does not.
    const dataNoFallback = join(dir, "daemon-no-fallback");
    await mkdir(dataNoFallback, { recursive: true });
    const fakeNoFallback = fakeAgent({}, { mcpHttp: true });
    const daemonNoFallback = await Daemon.start({
      dataDir: dataNoFallback,
      agents: [fakeNoFallback.definition],
    });
    open.push(daemonNoFallback);

    const c1 = await connectClient(daemonNoFallback);
    await c1.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });

    await c1.agent.request(methods.agent.session.new, { cwd: matchedRepo });
    const matchedServer = findDocsServer(fakeNoFallback.log.news[0]);
    expect(matchedServer).toBeDefined();
    parseToolJson(
      await mcpCall(matchedServer as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Matched", content: "# ok" },
      }),
    );

    const { sessionId: unmatchedSid } = await c1.agent.request(methods.agent.session.new, {
      cwd: unmatchedRepo,
    });
    expect(findDocsServer(fakeNoFallback.log.news[1])).toBeUndefined();
    await c1.agent.request(methods.agent.session.resume, {
      sessionId: unmatchedSid,
      cwd: unmatchedRepo,
    });
    await c1.agent.request(methods.agent.session.prompt, {
      sessionId: unmatchedSid,
      prompt: [{ type: "text", text: "hi" }],
    });
    await until(() => c1.ended() >= 1, "unmatched session prompt to finish");
    expect(fakeNoFallback.log.prompts).toEqual(["hi"]);

    // Daemon with fallback config: matched repo beats config, unmatched repo uses config fallback.
    const dataWithFallback = join(dir, "daemon-with-fallback");
    await mkdir(dataWithFallback, { recursive: true });
    const fakeWithFallback = fakeAgent({}, { mcpHttp: true });
    const daemonWithFallback = await Daemon.start({
      dataDir: dataWithFallback,
      agents: [fakeWithFallback.definition],
      documentProjectKey: "cfg.FALLBACK",
    });
    open.push(daemonWithFallback);

    const c2 = await connectClient(daemonWithFallback);
    await c2.agent.request(P.gatewaySet.name as `_${string}`, {
      baseUrl,
      token,
      userId: "user-1",
      label: "desktop",
    });

    await c2.agent.request(methods.agent.session.new, { cwd: matchedRepo });
    parseToolJson(
      await mcpCall(findDocsServer(fakeWithFallback.log.news[0]) as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Beats Config", content: "# matched" },
      }),
    );

    await c2.agent.request(methods.agent.session.new, { cwd: unmatchedRepo });
    parseToolJson(
      await mcpCall(findDocsServer(fakeWithFallback.log.news[1]) as HttpMcpServer, "tools/call", {
        name: "create_document",
        arguments: { title: "Uses Fallback", content: "# fallback" },
      }),
    );

    expect(createdInProjects).toEqual(["infra.CYC", "infra.CYC", "cfg.FALLBACK"]);
  } finally {
    server.stop(true);
  }
});

test("create and update persist document notifications in session log for replay on resume", async () => {
  const store = new InMemoryDocumentStore();
  const { daemon, fake } = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(daemon);
  const { sessionId } = await c1.agent.request(methods.agent.session.new, { cwd: dir });
  const docsServer = findDocsServer(fake.log.news[0]) as HttpMcpServer;
  expect(docsServer).toBeDefined();

  const created = parseToolJson(
    await mcpCall(docsServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Replay Spec", content: "# v1" },
    }),
  );
  const updated = parseToolJson(
    await mcpCall(docsServer, "tools/call", {
      name: "update_document",
      arguments: {
        documentId: created.documentId,
        content: "# v2",
        baseVersion: 1,
      },
    }),
  );
  expect(updated.version).toBe(2);

  const c2 = await connectClient(daemon);
  await c2.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: dir,
    replayFrom: { type: "start" },
  });
  await until(
    () =>
      c2.seen.some(
        (u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "replay_complete",
      ),
    "replay_complete after resume",
  );

  const docUpdates = c2.seen
    .map((u) => u.update as Record<string, unknown>)
    .filter((u) => u.sessionUpdate === P.DOCUMENT_CHANGED);
  expect(docUpdates).toEqual([
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Replay Spec",
      version: 1,
      kind: "created",
    },
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Replay Spec",
      version: 2,
      kind: "updated",
    },
  ]);
});

test("document notification persists even when session is not yet loaded in memory", async () => {
  const { ConnectorService } = await import("../src/connectors/service.ts");
  const store = new InMemoryDocumentStore();
  const { daemon: firstDaemon } = await start({ mcpHttp: true, documentStore: store });
  const c1 = await connectClient(firstDaemon);
  const { sessionId } = await c1.agent.request(methods.agent.session.new, { cwd: dir });
  await firstDaemon.close();
  open.pop();

  // Restart daemon on the same dataDir: session exists on disk, NOT loaded in #sessions.
  const connectors = await ConnectorService.load(dir);
  const fake = fakeAgent({}, { mcpHttp: true });
  const restarted = await Daemon.start({
    dataDir: dir,
    agents: [fake.definition],
    connectors,
    documentStore: store,
  });
  open.push(restarted);

  const servers = (await connectors.serversFor(sessionId, dir, new Set())) as HttpMcpServer[];
  const docsServer = servers.find((s) => s.name === DOCUMENTS_SERVER_NAME);
  expect(docsServer).toBeDefined();

  const created = parseToolJson(
    await mcpCall(docsServer as HttpMcpServer, "tools/call", {
      name: "create_document",
      arguments: { title: "Unloaded Session Doc", content: "# v1" },
    }),
  );

  const c2 = await connectClient(restarted);
  await c2.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: dir,
    replayFrom: { type: "start" },
  });
  await until(
    () =>
      c2.seen.some(
        (u) => (u.update as { sessionUpdate?: string }).sessionUpdate === "replay_complete",
      ),
    "replay_complete after resume",
  );

  const docUpdates = c2.seen
    .map((u) => u.update as Record<string, unknown>)
    .filter((u) => u.sessionUpdate === P.DOCUMENT_CHANGED);
  expect(docUpdates).toEqual([
    {
      sessionUpdate: P.DOCUMENT_CHANGED,
      documentId: created.documentId as string,
      title: "Unloaded Session Doc",
      version: 1,
      kind: "created",
    },
  ]);
});
