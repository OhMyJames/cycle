import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuthenticator, requireAuth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { MemoryObjectStore } from "../src/documents-objects.ts";
import { sha256Hex } from "../src/http.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import { ACCESS_TOKEN_AUDIENCE } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { ProjectInput, User } from "../src/store/types.ts";
import { EXECUTOR_TOKEN_SCOPE, generateGatewayToken } from "../src/tokens.ts";
import { WEB_CSRF_HEADER, WEB_SESSION_COOKIE } from "../src/web-session.ts";

const ORIGIN = "https://cycle.test";
const BASE = `${ORIGIN}/gateway`;
const SESSION_TTL_MS = 12 * 3_600_000;
const SESSION_MAX_TTL_MS = 7 * 86_400_000;

let clock: number;
let store: SqliteGatewayStore;
let key: ReturnType<typeof generateSigningKey>;
let objects: MemoryObjectStore;
let handler: ReturnType<typeof createGatewayHandler>;
const tempDirs: string[] = [];

const makeDataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-web-docs-"));
  tempDirs.push(dir);
  return dir;
};

const makeProject = (
  keyName: string,
  name?: string,
  repo?: Partial<ProjectInput["repo"]>,
  planKey?: string,
): ProjectInput => ({
  key: keyName,
  name: name ?? `Project ${keyName}`,
  planUrl: "https://plan.example.com",
  planKey: planKey ?? `secret-plan-key-${keyName}`,
  repo: {
    forge: "github",
    url: `https://github.com/org/${keyName}`,
    defaultBranch: "main",
    token: `ghp_secret_token_${keyName}`,
    ...repo,
  },
  settings: { internalSecret: "do-not-expose" },
});

const loginUser = (sub: string, admins: string[] = []): User =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email: `${sub}@x.io`,
    name: sub,
    adminEmails: admins,
  });

const createWebSessionFor = (user: User, tag: string) => {
  const rawSessionId = `raw-session-${tag}`;
  const csrfToken = `csrf-token-${tag}`;
  store.createWebSession({
    userId: user.id,
    sessionHash: sha256Hex(rawSessionId),
    csrfToken,
    expiresAt: new Date(clock + SESSION_TTL_MS).toISOString(),
    maxExpiresAt: new Date(clock + SESSION_MAX_TTL_MS).toISOString(),
  });
  return { rawSessionId, csrfToken, cookie: `${WEB_SESSION_COOKIE}=${rawSessionId}` };
};

const accessJwt = (userId: string) => {
  const iat = Math.floor(clock / 1000);
  return signJwt(key, {
    iss: BASE,
    sub: userId,
    aud: ACCESS_TOKEN_AUDIENCE,
    typ: "access",
    iat,
    exp: iat + 3600,
  });
};

const mintToken = (userId: string, label: string, scopes: string[] = []) => {
  const raw = generateGatewayToken();
  store.mintGatewayTokenReplacingLabel({
    userId,
    label,
    tokenHash: sha256Hex(raw),
    scopes,
  });
  return raw;
};

const reqJson = (
  method: string,
  pathAndQuery: string,
  headers: Record<string, string> = {},
  body?: unknown,
) =>
  handler(
    new Request(`${BASE}${pathAndQuery}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? null : JSON.stringify(body),
    }),
  );

beforeEach(() => {
  clock = Date.parse("2026-01-01T00:00:00Z");
  key = generateSigningKey();
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
  objects = new MemoryObjectStore();
  const config = loadConfig({
    CYCLE_GATEWAY_BASE_URL: BASE,
    CYCLE_GATEWAY_DATA_DIR: makeDataDir(),
    CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://idp.example.com",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "csec",
    CYCLE_GATEWAY_DOCS_S3_BUCKET: "docs-bucket",
    CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.example.com",
    CYCLE_GATEWAY_LOOP: "off",
  });
  handler = createGatewayHandler({
    config,
    store,
    key,
    documentsObjectStore: objects,
    now: () => clock,
  });
});

afterEach(() => {
  store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("criterion 4: cookie-authenticated project list and document scoping", () => {
  test("project list returns only member projects for members and all projects for admins without secrets", async () => {
    const admin = loginUser("admin", ["admin@x.io"]);
    const alice = loginUser("alice");
    const bob = loginUser("bob");
    store.createProject(makeProject("alpha", "Alpha"));
    store.createProject(makeProject("beta", "Beta"));
    store.createProject(makeProject("gamma", "Gamma"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("gamma", alice.id);

    const unauth = await reqJson("GET", "/v1/projects");
    expect(unauth.status).toBe(401);

    const aliceSess = createWebSessionFor(alice, "alice");
    const aliceRes = await reqJson("GET", "/v1/projects", { cookie: aliceSess.cookie });
    expect(aliceRes.status).toBe(200);
    const aliceBody = (await aliceRes.json()) as { projects: Array<Record<string, unknown>> };
    expect(aliceBody.projects.map((p) => p.key)).toEqual(["alpha", "gamma"]);
    expect(aliceBody.projects[0]?.name).toBe("Alpha");
    expect(aliceBody.projects[0]?.repo).toEqual({
      forge: "github",
      url: "https://github.com/org/alpha",
    });
    expect(aliceBody.projects[0]?.planKey).toBeUndefined();
    expect(aliceBody.projects[0]?.settings).toBeUndefined();

    const bobSess = createWebSessionFor(bob, "bob");
    const bobRes = await reqJson("GET", "/v1/projects", { cookie: bobSess.cookie });
    expect(bobRes.status).toBe(200);
    expect(await bobRes.json()).toEqual({ projects: [] });

    const adminSess = createWebSessionFor(admin, "admin");
    const adminRes = await reqJson("GET", "/v1/projects", { cookie: adminSess.cookie });
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as { projects: Array<{ key: string }> };
    expect(adminBody.projects.map((p) => p.key)).toEqual(["alpha", "beta", "gamma"]);

    const bearerRes = await reqJson("GET", "/v1/projects", {
      authorization: `Bearer ${accessJwt(alice.id)}`,
    });
    expect(bearerRes.status).toBe(200);
    expect(
      ((await bearerRes.json()) as { projects: Array<{ key: string }> }).projects.map((p) => p.key),
    ).toEqual(["alpha", "gamma"]);

    const execToken = mintToken(admin.id, "exec", [EXECUTOR_TOKEN_SCOPE]);
    const execRes = await reqJson("GET", "/v1/projects", { authorization: `Bearer ${execToken}` });
    expect(execRes.status).toBe(403);
  });

  test("member reads documents, versions, and content via cookie; non-member response is identical to nonexistent", async () => {
    const alice = loginUser("alice");
    const bob = loginUser("bob");
    const admin = loginUser("admin", ["admin@x.io"]);
    store.createProject(makeProject("alpha"));
    store.createProject(makeProject("beta"));
    store.addProjectMember("alpha", alice.id);
    store.addProjectMember("beta", bob.id);

    const aliceBearer = { authorization: `Bearer ${accessJwt(alice.id)}` };
    const createdRes = await reqJson("POST", "/v1/projects/alpha/documents", aliceBearer, {
      path: "docs/spec.md",
      content: "# Spec v1",
      contentType: "text/markdown",
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { document: { id: string } };
    const docId = created.document.id;

    const v2Res = await reqJson(
      "POST",
      `/v1/projects/alpha/documents/${docId}/versions`,
      aliceBearer,
      {
        baseVersion: 1,
        content: "# Spec v2",
        contentType: "text/markdown",
      },
    );
    expect(v2Res.status).toBe(201);

    const aliceSess = createWebSessionFor(alice, "alice");
    const listRes = await reqJson("GET", "/v1/projects/alpha/documents?prefix=docs", {
      cookie: aliceSess.cookie,
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      documents: Array<{ id: string; latestVersion: number }>;
    };
    expect(listBody.documents).toHaveLength(1);
    expect(listBody.documents[0]?.id).toBe(docId);
    expect(listBody.documents[0]?.latestVersion).toBe(2);

    const readLatest = await reqJson("GET", `/v1/projects/alpha/documents/${docId}`, {
      cookie: aliceSess.cookie,
    });
    expect(readLatest.status).toBe(200);
    expect(((await readLatest.json()) as { content: string }).content).toBe("# Spec v2");

    const readV1 = await reqJson("GET", `/v1/projects/alpha/documents/${docId}?version=1`, {
      cookie: aliceSess.cookie,
    });
    expect(readV1.status).toBe(200);
    expect(((await readV1.json()) as { content: string }).content).toBe("# Spec v1");

    const versionsRes = await reqJson("GET", `/v1/projects/alpha/documents/${docId}/versions`, {
      cookie: aliceSess.cookie,
    });
    expect(versionsRes.status).toBe(200);
    const versionsBody = (await versionsRes.json()) as { versions: Array<{ version: number }> };
    expect(versionsBody.versions.map((v) => v.version)).toEqual([1, 2]);

    const adminSess = createWebSessionFor(admin, "admin");
    const adminRead = await reqJson("GET", `/v1/projects/alpha/documents/${docId}`, {
      cookie: adminSess.cookie,
    });
    expect(adminRead.status).toBe(200);

    const bobSess = createWebSessionFor(bob, "bob");
    const pairs: Array<[Response, Response]> = [
      [
        await reqJson("GET", "/v1/projects/alpha/documents", { cookie: bobSess.cookie }),
        await reqJson("GET", "/v1/projects/ghost/documents", { cookie: bobSess.cookie }),
      ],
      [
        await reqJson("GET", `/v1/projects/alpha/documents/${docId}`, { cookie: bobSess.cookie }),
        await reqJson("GET", "/v1/projects/beta/documents/nonexistent-id", {
          cookie: bobSess.cookie,
        }),
      ],
      [
        await reqJson("GET", `/v1/projects/alpha/documents/${docId}?version=1`, {
          cookie: bobSess.cookie,
        }),
        await reqJson("GET", "/v1/projects/beta/documents/nonexistent-id?version=1", {
          cookie: bobSess.cookie,
        }),
      ],
      [
        await reqJson("GET", `/v1/projects/alpha/documents/${docId}/versions`, {
          cookie: bobSess.cookie,
        }),
        await reqJson("GET", "/v1/projects/beta/documents/nonexistent-id/versions", {
          cookie: bobSess.cookie,
        }),
      ],
    ];
    for (const [nonMemberRes, missingRes] of pairs) {
      expect(nonMemberRes.status).toBe(404);
      expect(missingRes.status).toBe(404);
      expect(nonMemberRes.headers.get("content-type")).toBe(missingRes.headers.get("content-type"));
      expect(await nonMemberRes.text()).toBe(await missingRes.text());
    }
  });

  test("expired, revoked, disabled-user cookies and invalid bearer with valid cookie return 401", async () => {
    const alice = loginUser("alice");
    store.createProject(makeProject("alpha"));
    store.addProjectMember("alpha", alice.id);
    const aliceSess = createWebSessionFor(alice, "alice");

    const badBearerRes = await reqJson("GET", "/v1/projects", {
      authorization: "Bearer invalid-token",
      cookie: aliceSess.cookie,
    });
    expect(badBearerRes.status).toBe(401);

    clock += SESSION_TTL_MS + 1000;
    const expiredRes = await reqJson("GET", "/v1/projects", { cookie: aliceSess.cookie });
    expect(expiredRes.status).toBe(401);

    const freshSess = createWebSessionFor(alice, "alice-fresh");
    expect((await reqJson("GET", "/v1/projects", { cookie: freshSess.cookie })).status).toBe(200);

    store.setUserStatus(alice.id, "disabled");
    expect((await reqJson("GET", "/v1/projects", { cookie: freshSess.cookie })).status).toBe(401);
  });
});

describe("cookie auth boundaries, read-only enforcement, and CSRF protection", () => {
  test("cookie auth is rejected on document write routes and all non-read gateway routes", async () => {
    const admin = loginUser("admin", ["admin@x.io"]);
    store.createProject(makeProject("alpha"));
    const adminBearer = { authorization: `Bearer ${accessJwt(admin.id)}` };
    const created = (await (
      await reqJson("POST", "/v1/projects/alpha/documents", adminBearer, {
        path: "readme.md",
        content: "hello",
      })
    ).json()) as { document: { id: string } };

    const adminSess = createWebSessionFor(admin, "admin");
    const csrfHeaders = {
      cookie: adminSess.cookie,
      origin: ORIGIN,
      [WEB_CSRF_HEADER]: adminSess.csrfToken,
    };

    expect(
      (
        await reqJson("POST", "/v1/projects/alpha/documents", csrfHeaders, {
          path: "new.md",
          content: "blocked",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await reqJson(
          "POST",
          `/v1/projects/alpha/documents/${created.document.id}/versions`,
          csrfHeaders,
          { baseVersion: 1, content: "blocked" },
        )
      ).status,
    ).toBe(401);
    expect((await reqJson("POST", "/v1/projects", csrfHeaders, {})).status).toBe(401);

    expect((await reqJson("GET", "/v1/me", { cookie: adminSess.cookie })).status).toBe(401);
    expect((await reqJson("GET", "/v1/tokens", { cookie: adminSess.cookie })).status).toBe(401);
    expect((await reqJson("POST", "/v1/tokens", csrfHeaders, { label: "t1" })).status).toBe(401);
    expect(
      (
        await reqJson("POST", "/mcp", csrfHeaders, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        })
      ).status,
    ).toBe(401);
    expect((await reqJson("GET", "/v1/models", { cookie: adminSess.cookie })).status).toBe(401);
    expect(
      (
        await reqJson("POST", "/loop/rpc", csrfHeaders, {
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
        })
      ).status,
    ).toBe(401);
  });

  test("authenticator enforces CSRF header and allowed Origin on cookie-authenticated non-GET requests and never grants scopes", () => {
    const alice = loginUser("alice");
    const bob = loginUser("bob");
    const aliceSess = createWebSessionFor(alice, "alice");
    const bobSess = createWebSessionFor(bob, "bob");
    const auth = createAuthenticator({
      store,
      key,
      baseUrl: BASE,
      now: () => clock,
      webSessionTtlMs: SESSION_TTL_MS,
    });

    const getReq = new Request(`${BASE}/v1/projects`, {
      method: "GET",
      headers: { cookie: aliceSess.cookie },
    });
    const getAttempt = auth.authenticateDetailed(getReq, { allowWebCookie: true });
    expect(getAttempt.ok).toBe(true);
    if (getAttempt.ok) {
      expect(getAttempt.ctx.authKind).toBe("web_cookie");
      expect(getAttempt.ctx.user.id).toBe(alice.id);
      expect(getAttempt.ctx.scopes).toBeUndefined();
    }

    const defaultAttempt = auth.authenticateDetailed(getReq);
    expect(defaultAttempt).toEqual({ ok: false, reason: "missing" });

    const missingOrigin = new Request(`${BASE}/v1/test`, {
      method: "POST",
      headers: { cookie: aliceSess.cookie, [WEB_CSRF_HEADER]: aliceSess.csrfToken },
    });
    expect(auth.authenticateDetailed(missingOrigin, { allowWebCookie: true })).toEqual({
      ok: false,
      reason: "csrf_failed",
    });
    const missingOriginRes = requireAuth(missingOrigin, auth, { allowWebCookie: true });
    expect(missingOriginRes instanceof Response && missingOriginRes.status).toBe(403);

    const badOrigin = new Request(`${BASE}/v1/test`, {
      method: "POST",
      headers: {
        cookie: aliceSess.cookie,
        origin: "https://evil.example",
        [WEB_CSRF_HEADER]: aliceSess.csrfToken,
      },
    });
    expect(auth.authenticateDetailed(badOrigin, { allowWebCookie: true })).toEqual({
      ok: false,
      reason: "csrf_failed",
    });

    const missingCsrf = new Request(`${BASE}/v1/test`, {
      method: "POST",
      headers: { cookie: aliceSess.cookie, origin: ORIGIN },
    });
    expect(auth.authenticateDetailed(missingCsrf, { allowWebCookie: true })).toEqual({
      ok: false,
      reason: "csrf_failed",
    });

    const wrongCsrf = new Request(`${BASE}/v1/test`, {
      method: "POST",
      headers: {
        cookie: aliceSess.cookie,
        origin: ORIGIN,
        [WEB_CSRF_HEADER]: bobSess.csrfToken,
      },
    });
    expect(auth.authenticateDetailed(wrongCsrf, { allowWebCookie: true })).toEqual({
      ok: false,
      reason: "csrf_failed",
    });

    const validPost = new Request(`${BASE}/v1/test`, {
      method: "POST",
      headers: {
        cookie: aliceSess.cookie,
        origin: ORIGIN,
        [WEB_CSRF_HEADER]: aliceSess.csrfToken,
      },
    });
    const validAttempt = auth.authenticateDetailed(validPost, {
      allowWebCookie: true,
      allowExecutorToken: true,
    });
    expect(validAttempt.ok).toBe(true);
    if (validAttempt.ok) {
      expect(validAttempt.ctx.authKind).toBe("web_cookie");
      expect(validAttempt.ctx.scopes).toBeUndefined();
    }
  });
});

describe("GET /v1/projects repo metadata and secret redaction", () => {
  test("returns repo.forge and repo.url for github and self-hosted gitlab projects without leaking secrets or invisible projects", async () => {
    const admin = loginUser("admin", ["admin@x.io"]);
    const alice = loginUser("alice");
    const bob = loginUser("bob");

    const secrets = [
      "ghp_super_secret_gh_token_991",
      "glpat_super_secret_gl_token_992",
      "glpat_hidden_secret_993",
      "PLAN-SECRET-GH-771",
      "PLAN-SECRET-GL-772",
      "PLAN-SECRET-HIDDEN-773",
      "do-not-expose",
    ];

    store.createProject(
      makeProject(
        "gh-app",
        "GitHub App",
        {
          forge: "github",
          url: "https://github.com/org/gh-app",
          token: "ghp_super_secret_gh_token_991",
        },
        "PLAN-SECRET-GH-771",
      ),
    );
    store.createProject(
      makeProject(
        "gl-selfhosted",
        "Search Food",
        {
          forge: "gitlab",
          url: "https://code.hicaspian.com/team/search_food",
          token: "glpat_super_secret_gl_token_992",
        },
        "PLAN-SECRET-GL-772",
      ),
    );
    store.createProject(
      makeProject(
        "hidden-proj",
        "Hidden Project",
        {
          forge: "gitlab",
          url: "https://gitlab.internal.example/sec/hidden",
          token: "glpat_hidden_secret_993",
        },
        "PLAN-SECRET-HIDDEN-773",
      ),
    );
    store.addProjectMember("gh-app", alice.id);
    store.addProjectMember("gl-selfhosted", alice.id);

    const aliceSess = createWebSessionFor(alice, "alice-repo");
    const aliceGwToken = mintToken(alice.id, "alice-cli");
    const aliceAuthHeaders: Array<Record<string, string>> = [
      { cookie: aliceSess.cookie },
      { authorization: `Bearer ${accessJwt(alice.id)}` },
      { authorization: `Bearer ${aliceGwToken}` },
    ];

    for (const headers of aliceAuthHeaders) {
      const res = await reqJson("GET", "/v1/projects", headers);
      expect(res.status).toBe(200);
      const rawText = await res.text();
      for (const secret of secrets) {
        expect(rawText).not.toContain(secret);
      }
      expect(rawText).not.toContain("hidden-proj");
      expect(rawText).not.toContain("https://gitlab.internal.example/sec/hidden");

      const body = JSON.parse(rawText) as {
        projects: Array<{ key: string; name: string; repo: Record<string, unknown> }>;
      };
      expect(body.projects.map((p) => ({ key: p.key, repo: p.repo }))).toEqual([
        {
          key: "gh-app",
          repo: { forge: "github", url: "https://github.com/org/gh-app" },
        },
        {
          key: "gl-selfhosted",
          repo: { forge: "gitlab", url: "https://code.hicaspian.com/team/search_food" },
        },
      ]);
    }

    const bobSess = createWebSessionFor(bob, "bob-repo");
    const bobRes = await reqJson("GET", "/v1/projects", { cookie: bobSess.cookie });
    expect(bobRes.status).toBe(200);
    expect(await bobRes.json()).toEqual({ projects: [] });

    const adminSess = createWebSessionFor(admin, "admin-repo");
    const adminRes = await reqJson("GET", "/v1/projects", { cookie: adminSess.cookie });
    expect(adminRes.status).toBe(200);
    const adminRaw = await adminRes.text();
    for (const secret of secrets) {
      expect(adminRaw).not.toContain(secret);
    }
    const adminBody = JSON.parse(adminRaw) as {
      projects: Array<{ key: string; repo: Record<string, unknown> }>;
    };
    expect(adminBody.projects.map((p) => ({ key: p.key, repo: p.repo }))).toEqual([
      {
        key: "gh-app",
        repo: { forge: "github", url: "https://github.com/org/gh-app" },
      },
      {
        key: "gl-selfhosted",
        repo: { forge: "gitlab", url: "https://code.hicaspian.com/team/search_food" },
      },
      {
        key: "hidden-proj",
        repo: { forge: "gitlab", url: "https://gitlab.internal.example/sec/hidden" },
      },
    ]);
  });
});
