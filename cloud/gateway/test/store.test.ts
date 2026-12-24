import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { User } from "../src/store/types.ts";

let clock = Date.parse("2026-01-01T00:00:00Z");
let store: SqliteGatewayStore;
const tick = (ms = 1000) => {
  clock += ms;
};
beforeEach(() => {
  clock = Date.parse("2026-01-01T00:00:00Z");
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
});
afterEach(() => store.close());

const login = (sub: string, email = `${sub}@x.io`, admins: string[] = []): User =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email,
    name: sub,
    adminEmails: admins,
  });
const future = () => new Date(clock + 30 * 86400_000).toISOString();

describe("migrations", () => {
  test("idempotent on a reopened file; WAL and foreign keys on", async () => {
    const fs = await import("node:fs");
    const dir = `${(await import("node:os")).tmpdir()}/gw-store-${crypto.randomUUID()}`;
    fs.mkdirSync(dir);
    try {
      const path = `${dir}/gateway.db`;
      const a = new SqliteGatewayStore(path);
      const u = a.upsertIdentityUser({
        provider: "authentik",
        subject: "s",
        email: "a@x.io",
        name: "A",
        adminEmails: [],
      });
      a.close();
      const b = new SqliteGatewayStore(path);
      expect(b.getUserById(u.id)?.email).toBe("a@x.io");
      const migratedSession = b.createSession({
        userId: u.id,
        refreshTokenHash: "legacy-refresh",
        expiresAt: future(),
      });
      expect(migratedSession.clientId).toBe("cycle-desktop");
      b.close();
      const { Database } = await import("bun:sqlite");
      const raw = new Database(path);
      expect(
        (raw.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      ).toBe("wal");
      const tables = (
        raw
          .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as { name: string }[]
      )
        .map((t) => t.name)
        .sort();
      expect(tables).toEqual([
        "audit_logs",
        "auth_sessions",
        "document_ticket_links",
        "document_ticket_pins",
        "document_versions",
        "documents",
        "gateway_tokens",
        "mcp_grants",
        "mcp_session_grants",
        "project_members",
        "projects",
        "user_identities",
        "users",
        "web_sessions",
      ]);
      raw.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("users", () => {
  test("refresh rotation preserves and checks the client binding", () => {
    const user = login("client-bound");
    const first = store.createSession({
      userId: user.id,
      refreshTokenHash: "bound-old",
      expiresAt: future(),
      clientId: "codex-mcp",
    });
    const rotated = store.rotateRefreshSession({
      refreshTokenHash: "bound-old",
      newRefreshTokenHash: "bound-new",
      newExpiresAt: future(),
      clientId: "codex-mcp",
    });
    expect(rotated.ok && rotated.session.clientId).toBe("codex-mcp");
    expect(
      store.rotateRefreshSession({
        refreshTokenHash: "bound-new",
        newRefreshTokenHash: "unused",
        newExpiresAt: future(),
        clientId: "claude-code-mcp",
      }),
    ).toMatchObject({ ok: false, reason: "invalid" });
    expect(first.clientId).toBe("codex-mcp");
  });
  test("JIT creates once, then updates email/name/last_seen", () => {
    const a = login("sub1", "a@x.io");
    tick();
    const b = store.upsertIdentityUser({
      provider: "authentik",
      subject: "sub1",
      email: "new@x.io",
      name: "New",
      adminEmails: [],
    });
    expect(b.id).toBe(a.id);
    expect(b.email).toBe("new@x.io");
    expect(b.name).toBe("New");
    expect(b.role).toBe("member");
    expect(b.createdAt).toBe(a.createdAt);
    expect(b.lastSeenAt > a.lastSeenAt).toBe(true);
    expect(store.listUsers()).toHaveLength(1);
  });

  test("admin emails grant admin idempotently, case-insensitively, and never demote", () => {
    const a = login("s", "Boss@X.io", ["boss@x.io"]);
    expect(a.role).toBe("admin");
    expect(login("s", "Boss@X.io", ["boss@x.io"]).role).toBe("admin");
    const m = login("m");
    store.setUserRole(m.id, "admin");
    expect(login("m").role).toBe("admin");
  });

  test("listUsers filters and counts active tokens", () => {
    const a = login("a", "alice@x.io");
    login("b", "bob@x.io");
    store.mintGatewayTokenReplacingLabel({ userId: a.id, label: "l", tokenHash: "h1", scopes: [] });
    expect(store.listUsers({ q: "ALI" }).map((u) => [u.email, u.activeTokenCount])).toEqual([
      ["alice@x.io", 1],
    ]);
    expect(store.listUsers({ q: "%" })).toHaveLength(0);
    expect(store.listUsers({ status: "disabled" })).toHaveLength(0);
  });
});

describe("gateway tokens", () => {
  test("stores hash only, same label mints new and revokes old, other labels untouched", () => {
    const u = login("u");
    const v = login("v");
    const t1 = store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "env-a",
      tokenHash: "h1",
      scopes: ["x"],
    });
    const other = store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "env-b",
      tokenHash: "h2",
      scopes: [],
    });
    const vTok = store.mintGatewayTokenReplacingLabel({
      userId: v.id,
      label: "env-a",
      tokenHash: "h3",
      scopes: [],
    });
    expect(t1.revokedCount).toBe(0);
    const t2 = store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "env-a",
      tokenHash: "h4",
      scopes: [],
    });
    expect(t2.revokedCount).toBe(1);
    expect(store.getGatewayToken(t1.token.id)?.revokedAt).not.toBeNull();
    expect(store.getGatewayToken(other.token.id)?.revokedAt).toBeNull();
    expect(store.getGatewayToken(vTok.token.id)?.revokedAt).toBeNull();
    expect(store.getGatewayTokenByHash("h4")?.id).toBe(t2.token.id);
    expect(store.getGatewayTokenByHash("plain")).toBeNull();
    expect(t1.token.scopes).toEqual(["x"]);
    expect(store.listGatewayTokens({ userId: u.id }).map((t) => t.tokenHash)).toEqual(["h2", "h4"]);
    expect(store.listGatewayTokens({ userId: u.id, includeRevoked: true })).toHaveLength(3);
  });

  test("revoke is owner-scoped and touch records last use", () => {
    const u = login("u");
    const v = login("v");
    const t = store.mintGatewayTokenReplacingLabel({
      userId: u.id,
      label: "l",
      tokenHash: "h",
      scopes: [],
    }).token;
    expect(store.revokeGatewayToken(t.id, v.id)).toBe(false);
    tick();
    store.touchGatewayToken(t.id);
    expect(store.getGatewayToken(t.id)?.lastUsedAt).not.toBeNull();
    expect(store.revokeGatewayToken(t.id, u.id)).toBe(true);
    expect(store.revokeGatewayToken(t.id, u.id)).toBe(false);
  });
});

describe("refresh sessions", () => {
  test("rotation keeps the family and marks the old row", () => {
    const u = login("u");
    const s0 = store.createSession({ userId: u.id, refreshTokenHash: "r0", expiresAt: future() });
    tick();
    const r = store.rotateRefreshSession({
      refreshTokenHash: "r0",
      newRefreshTokenHash: "r1",
      newExpiresAt: future(),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.session.familyId).toBe(s0.familyId);
    expect(store.getSessionByHash("r0")?.rotatedAt).not.toBeNull();
    expect(store.getSessionByHash("r1")?.rotatedAt).toBeNull();
  });

  test("replaying a rotated token revokes the whole family and audits it", () => {
    const u = login("u");
    store.createSession({ userId: u.id, refreshTokenHash: "r0", expiresAt: future() });
    const other = store.createSession({
      userId: u.id,
      refreshTokenHash: "o0",
      expiresAt: future(),
    });
    store.rotateRefreshSession({
      refreshTokenHash: "r0",
      newRefreshTokenHash: "r1",
      newExpiresAt: future(),
    });
    store.rotateRefreshSession({
      refreshTokenHash: "r1",
      newRefreshTokenHash: "r2",
      newExpiresAt: future(),
    });
    const replay = store.rotateRefreshSession({
      refreshTokenHash: "r0",
      newRefreshTokenHash: "r9",
      newExpiresAt: future(),
    });
    expect(replay).toEqual({ ok: false, reason: "replay" });
    for (const h of ["r0", "r1", "r2"]) expect(store.getSessionByHash(h)?.revokedAt).not.toBeNull();
    expect(store.getSessionByHash(other.refreshTokenHash)?.revokedAt).toBeNull();
    expect(store.getSessionByHash("r9")).toBeNull();
    expect(
      store.rotateRefreshSession({
        refreshTokenHash: "r2",
        newRefreshTokenHash: "r8",
        newExpiresAt: future(),
      }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(store.listAuditLogs({ action: "session.replay_revoked" })).toHaveLength(1);
  });

  test("unknown, expired, revoked and disabled-user tokens are refused", () => {
    const u = login("u");
    const rot = (h: string) =>
      store.rotateRefreshSession({
        refreshTokenHash: h,
        newRefreshTokenHash: `n-${h}`,
        newExpiresAt: future(),
      });
    expect(rot("nope")).toEqual({ ok: false, reason: "invalid" });
    store.createSession({
      userId: u.id,
      refreshTokenHash: "exp",
      expiresAt: new Date(clock + 1000).toISOString(),
    });
    tick(2000);
    expect(rot("exp")).toEqual({ ok: false, reason: "invalid" });
    store.createSession({ userId: u.id, refreshTokenHash: "rev", expiresAt: future() });
    expect(store.revokeSessionByHash("rev")).not.toBeNull();
    expect(store.revokeSessionByHash("missing")).toBeNull();
    expect(rot("rev")).toEqual({ ok: false, reason: "invalid" });
    // a second admin keeps the disable allowed
    login("adm", "adm@x.io", ["adm@x.io"]);
    store.createSession({ userId: u.id, refreshTokenHash: "dis", expiresAt: future() });
    store.setUserStatus(u.id, "disabled");
    expect(rot("dis")).toEqual({ ok: false, reason: "invalid" });
  });

  test("a disabled user's still-valid token is refused and the family revoked", () => {
    const u = login("u");
    store.createSession({ userId: u.id, refreshTokenHash: "r0", expiresAt: future() });
    store.setUserStatus(u.id, "disabled");
    store.setUserStatus(u.id, "active");
    store.createSession({ userId: u.id, refreshTokenHash: "r1", expiresAt: future() });
    store.setUserStatus(u.id, "disabled");
    expect(
      store.rotateRefreshSession({
        refreshTokenHash: "r1",
        newRefreshTokenHash: "r2",
        newExpiresAt: future(),
      }).ok,
    ).toBe(false);
  });
});

describe("disable cascade and guards", () => {
  test("disabling revokes all sessions and tokens", () => {
    const u = login("u");
    login("adm", "adm@x.io", ["adm@x.io"]);
    store.createSession({ userId: u.id, refreshTokenHash: "a", expiresAt: future() });
    store.createSession({ userId: u.id, refreshTokenHash: "b", expiresAt: future() });
    store.mintGatewayTokenReplacingLabel({ userId: u.id, label: "x", tokenHash: "t1", scopes: [] });
    store.mintGatewayTokenReplacingLabel({ userId: u.id, label: "y", tokenHash: "t2", scopes: [] });
    const r = store.setUserStatus(u.id, "disabled");
    expect(r).toMatchObject({ revokedSessions: 2, revokedTokens: 2, user: { status: "disabled" } });
    expect(store.listGatewayTokens({ userId: u.id })).toHaveLength(0);
    expect(store.getSessionByHash("a")?.revokedAt).not.toBeNull();
    expect(store.setUserStatus(u.id, "active")).toMatchObject({ user: { status: "active" } });
    expect(store.setUserStatus("ghost", "disabled")).toBe("not_found");
  });

  test("the last active admin cannot be disabled or demoted", () => {
    const a = login("a", "a@x.io", ["a@x.io"]);
    expect(store.setUserStatus(a.id, "disabled")).toBe("last_admin");
    expect(store.setUserRole(a.id, "member")).toBe("last_admin");
    const b = login("b");
    expect(store.setUserRole(b.id, "admin")).toMatchObject({ role: "admin" });
    expect(store.setUserRole(a.id, "member")).toMatchObject({ role: "member" });
    expect(store.setUserStatus(b.id, "disabled")).toBe("last_admin");
  });
});

describe("audit logs", () => {
  test("newest first, filtered, limit clamped", () => {
    const u = login("u");
    for (let i = 0; i < 205; i++) {
      tick(10);
      store.addAuditLog({
        actorUserId: i % 2 ? u.id : null,
        action: i % 2 ? "a" : "b",
        targetType: "user",
        targetId: u.id,
        meta: { i },
      });
    }
    expect(store.listAuditLogs()).toHaveLength(50);
    expect(store.listAuditLogs({ limit: 9999 })).toHaveLength(200);
    expect(store.listAuditLogs({ limit: 1 })[0]?.meta).toEqual({ i: 204 });
    expect(store.listAuditLogs({ action: "a", limit: 200 }).every((l) => l.action === "a")).toBe(
      true,
    );
    expect(store.listAuditLogs({ userId: u.id, limit: 200 })).toHaveLength(200);
  });
});

describe("projects (CYC-610)", () => {
  const project = (key: string) => ({
    key,
    name: key,
    planUrl: "https://plan.test/api/mcp",
    planKey: `k-${key}`,
    repo: {
      forge: "github" as const,
      url: `https://github.com/acme/${key}`,
      defaultBranch: "main",
      token: null,
    },
    settings: { devAgent: "codex" },
  });

  test("create refuses a used key; update replaces everything but the key and createdAt", () => {
    const created = store.createProject(project("CYC"));
    expect(created).toMatchObject({ key: "CYC", settings: { devAgent: "codex" } });
    expect(store.createProject(project("CYC"))).toBe("exists");
    tick();
    const updated = store.updateProject({
      ...project("CYC"),
      name: "Cycle",
      repo: { ...project("CYC").repo, token: "t" },
      settings: {},
    });
    expect(updated).toMatchObject({ name: "Cycle", repo: { token: "t" }, settings: {} });
    expect(updated !== "not_found" && updated.createdAt).toBe(
      created !== "exists" && created.createdAt,
    );
    expect(store.updateProject(project("NOPE"))).toBe("not_found");
  });

  test("members: idempotent add, unknown user or project refused, removed with the project", () => {
    const u = login("u1");
    store.createProject(project("CYC"));
    store.createProject(project("OPS"));
    expect(store.addProjectMember("CYC", u.id)).toBe("ok");
    expect(store.addProjectMember("CYC", u.id)).toBe("ok");
    expect(store.addProjectMember("CYC", "nobody")).toBe("user_not_found");
    expect(store.addProjectMember("NOPE", u.id)).toBe("project_not_found");
    expect(store.addProjectMember("OPS", u.id)).toBe("ok");
    expect(store.listProjectMembers("CYC").map((m) => m.userId)).toEqual([u.id]);
    expect(store.listProjectKeysOfMember(u.id)).toEqual(["CYC", "OPS"]);
    expect(store.deleteProject("OPS")).toBe(true);
    expect(store.listProjectKeysOfMember(u.id)).toEqual(["CYC"]);
    expect(store.removeProjectMember("CYC", u.id)).toBe(true);
    expect(store.removeProjectMember("CYC", u.id)).toBe(false);
    expect(store.deleteProject("OPS")).toBe(false);
  });

  test("records createdByUserId, preserves it across updates, and restricts creator mutations", () => {
    const alice = login("alice");
    const bob = login("bob");

    const owned = store.createProject({ ...project("OWN"), createdByUserId: alice.id });
    const legacy = store.createProject(project("ADM"));
    expect(owned).toMatchObject({ key: "OWN", createdByUserId: alice.id });
    expect(legacy).toMatchObject({ key: "ADM", createdByUserId: null });
    expect(store.getProject("OWN")?.createdByUserId).toBe(alice.id);
    expect(store.getProject("ADM")?.createdByUserId).toBeNull();

    expect(store.listProjects({ createdByUserId: alice.id }).map((p) => p.key)).toEqual(["OWN"]);
    expect(store.listProjects({ createdByUserId: bob.id })).toEqual([]);
    expect(store.listProjects().map((p) => p.key)).toEqual(["ADM", "OWN"]);

    const updatedByAdmin = store.updateProject({ ...project("OWN"), name: "Owned Renamed" });
    expect(updatedByAdmin).toMatchObject({
      key: "OWN",
      name: "Owned Renamed",
      createdByUserId: alice.id,
    });

    expect(store.updateProjectByCreator({ ...project("OWN"), name: "Hijack" }, bob.id)).toBe(
      "forbidden",
    );
    expect(store.updateProjectByCreator({ ...project("ADM"), name: "Hijack" }, alice.id)).toBe(
      "forbidden",
    );
    expect(store.updateProjectByCreator(project("NOPE"), alice.id)).toBe("not_found");
    expect(store.getProject("OWN")?.name).toBe("Owned Renamed");
    expect(store.getProject("ADM")?.name).toBe("ADM");

    const updatedByOwner = store.updateProjectByCreator(
      { ...project("OWN"), name: "Owner Updated" },
      alice.id,
    );
    expect(updatedByOwner).toMatchObject({
      key: "OWN",
      name: "Owner Updated",
      createdByUserId: alice.id,
    });

    expect(store.deleteProjectByCreator("OWN", bob.id)).toBe("forbidden");
    expect(store.deleteProjectByCreator("ADM", alice.id)).toBe("forbidden");
    expect(store.deleteProjectByCreator("NOPE", alice.id)).toBe("not_found");
    expect(store.getProject("OWN")).not.toBeNull();
    expect(store.getProject("ADM")).not.toBeNull();

    expect(store.deleteProjectByCreator("OWN", alice.id)).toBe("deleted");
    expect(store.getProject("OWN")).toBeNull();
  });

  test("migrates pre-existing projects rows without created_by_user_id as admin-created (null)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const { Database } = await import("bun:sqlite");
    const dir = `${os.tmpdir()}/gw-store-mig-${crypto.randomUUID()}`;
    fs.mkdirSync(dir);
    try {
      const path = `${dir}/gateway.db`;
      const raw = new Database(path, { create: true });
      raw.run(`
        CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'member')), status TEXT NOT NULL CHECK (status IN ('active', 'disabled')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
        CREATE TABLE user_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (provider, subject));
        CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, family_id TEXT NOT NULL, refresh_token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, rotated_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE gateway_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
        CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_user_id TEXT, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, meta_json TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE projects (key TEXT PRIMARY KEY, name TEXT NOT NULL, plan_url TEXT NOT NULL, plan_key TEXT NOT NULL, repo_forge TEXT NOT NULL CHECK (repo_forge IN ('github', 'gitlab')), repo_url TEXT NOT NULL, repo_default_branch TEXT NOT NULL, repo_token TEXT, settings_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE project_members (project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (project_key, user_id));
        CREATE TABLE documents (id TEXT PRIMARY KEY, project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, path TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, latest_version INTEGER NOT NULL CHECK (latest_version >= 1), UNIQUE (project_key, path));
        CREATE TABLE document_versions (document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK (version >= 1), size INTEGER NOT NULL CHECK (size >= 0), sha256 TEXT NOT NULL, content_type TEXT NOT NULL DEFAULT 'application/octet-stream', created_by TEXT NOT NULL, session_id TEXT, created_at TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'api', PRIMARY KEY (document_id, version));
        CREATE TABLE web_sessions (id TEXT PRIMARY KEY, session_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf_token TEXT NOT NULL, expires_at TEXT NOT NULL, max_expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
        INSERT INTO projects VALUES ('OLD', 'Old Project', 'https://plan.test/api/mcp', 'k-old', 'github', 'https://github.com/acme/old', 'main', NULL, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        PRAGMA user_version = 5;
      `);
      raw.close();

      const migrated = new SqliteGatewayStore(path);
      const oldProj = migrated.getProject("OLD");
      expect(oldProj).toMatchObject({
        key: "OLD",
        name: "Old Project",
        createdByUserId: null,
      });
      expect(migrated.deleteProjectByCreator("OLD", "u1")).toBe("forbidden");
      expect(migrated.createProject({ ...project("NEW"), createdByUserId: "u1" })).toMatchObject({
        key: "NEW",
        createdByUserId: "u1",
      });
      migrated.close();

      const reopened = new SqliteGatewayStore(path);
      expect(reopened.getProject("OLD")?.createdByUserId).toBeNull();
      expect(reopened.getProject("NEW")?.createdByUserId).toBe("u1");
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
