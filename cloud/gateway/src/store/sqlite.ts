import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AuditFilter,
  AuditLog,
  AuthSession,
  DisableUserCascadeResult,
  Forge,
  GatewayStore,
  GatewayTokenRecord,
  GuardError,
  ProjectInput,
  ProjectMember,
  ProjectRecord,
  Role,
  RotateRefreshResult,
  TokenListFilter,
  UpsertIdentityInput,
  User,
  UserListFilter,
  UserStatus,
  UserSummary,
} from "./types.ts";

const MIGRATIONS: string[] = [
  `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_users_email ON users(lower(email));

CREATE TABLE user_identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX idx_user_identities_user_id ON user_identities(user_id);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_auth_sessions_family ON auth_sessions(family_id);
CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE gateway_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_gateway_tokens_user_label ON gateway_tokens(user_id, label);

CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_logs_created ON audit_logs(created_at DESC);
`,
  // CYC-610: Projects and their members live in cloud.
  `
CREATE TABLE projects (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  plan_url TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  repo_forge TEXT NOT NULL CHECK (repo_forge IN ('github', 'gitlab')),
  repo_url TEXT NOT NULL,
  repo_default_branch TEXT NOT NULL,
  repo_token TEXT,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE project_members (
  project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_key, user_id)
);
CREATE INDEX idx_project_members_user ON project_members(user_id);
`,
];

type Row = Record<string, string | number | null>;

const toUser = (r: Row): User => ({
  id: r.id as string,
  email: r.email as string,
  name: r.name as string,
  role: r.role as Role,
  status: r.status as UserStatus,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
  lastSeenAt: r.last_seen_at as string,
});

const toSession = (r: Row): AuthSession => ({
  id: r.id as string,
  userId: r.user_id as string,
  familyId: r.family_id as string,
  refreshTokenHash: r.refresh_token_hash as string,
  expiresAt: r.expires_at as string,
  rotatedAt: r.rotated_at as string | null,
  revokedAt: r.revoked_at as string | null,
  createdAt: r.created_at as string,
});

const toToken = (r: Row): GatewayTokenRecord => ({
  id: r.id as number,
  userId: r.user_id as string,
  label: r.label as string,
  tokenHash: r.token_hash as string,
  scopes: JSON.parse(r.scopes_json as string) as string[],
  createdAt: r.created_at as string,
  lastUsedAt: r.last_used_at as string | null,
  revokedAt: r.revoked_at as string | null,
});

const toAudit = (r: Row): AuditLog => ({
  id: r.id as number,
  actorUserId: r.actor_user_id as string | null,
  action: r.action as string,
  targetType: r.target_type as string,
  targetId: r.target_id as string,
  meta: JSON.parse(r.meta_json as string) as Record<string, unknown>,
  createdAt: r.created_at as string,
});

const toProject = (r: Row): ProjectRecord => ({
  key: r.key as string,
  name: r.name as string,
  planUrl: r.plan_url as string,
  planKey: r.plan_key as string,
  repo: {
    forge: r.repo_forge as Forge,
    url: r.repo_url as string,
    defaultBranch: r.repo_default_branch as string,
    token: r.repo_token as string | null,
  },
  settings: JSON.parse(r.settings_json as string) as Record<string, unknown>,
  createdAt: r.created_at as string,
  updatedAt: r.updated_at as string,
});

export class SqliteGatewayStore implements GatewayStore {
  readonly #db: Database;
  readonly #now: () => Date;

  /** `path` may be ":memory:". */
  constructor(path: string, opts: { now?: () => Date } = {}) {
    this.#now = opts.now ?? (() => new Date());
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA foreign_keys = ON");
    this.#db.run("PRAGMA busy_timeout = 5000");
    this.#migrate();
  }

  #migrate(): void {
    const current = (this.#db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.#db
        .transaction(() => {
          this.#db.run(MIGRATIONS[v] as string);
          this.#db.run(`PRAGMA user_version = ${v + 1}`);
        })
        .immediate();
    }
  }

  #ts(): string {
    return this.#now().toISOString();
  }

  close(): void {
    this.#db.close();
  }

  #tx<T>(fn: () => T): T {
    return this.#db.transaction(fn).immediate();
  }

  #user(id: string): User | null {
    const r = this.#db.query("SELECT * FROM users WHERE id = ?").get(id) as Row | null;
    return r ? toUser(r) : null;
  }

  getUserById(id: string): User | null {
    return this.#user(id);
  }

  listUsers(filter: UserListFilter = {}): UserSummary[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.status) {
      where.push("u.status = ?");
      args.push(filter.status);
    }
    if (filter.q) {
      where.push("(lower(u.email) LIKE ? ESCAPE '\\' OR lower(u.name) LIKE ? ESCAPE '\\')");
      const like = `%${filter.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like);
    }
    const sql = `SELECT u.*, (SELECT count(*) FROM gateway_tokens t WHERE t.user_id = u.id AND t.revoked_at IS NULL) AS active_tokens
      FROM users u ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY u.created_at, u.id`;
    return (this.#db.query(sql).all(...args) as Row[]).map((r) => ({
      ...toUser(r),
      activeTokenCount: r.active_tokens as number,
    }));
  }

  upsertIdentityUser(input: UpsertIdentityInput): User {
    return this.#tx(() => {
      const now = this.#ts();
      const isAdmin = input.adminEmails.includes(input.email.trim().toLowerCase());
      const found = this.#db
        .query("SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?")
        .get(input.provider, input.subject) as { user_id: string } | null;
      let id: string;
      if (found) {
        id = found.user_id;
        this.#db
          .query(
            "UPDATE users SET email = ?, name = ?, last_seen_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(input.email, input.name, now, now, id);
        if (isAdmin)
          this.#db
            .query("UPDATE users SET role = 'admin' WHERE id = ? AND role != 'admin'")
            .run(id);
      } else {
        id = randomUUID();
        this.#db
          .query(
            "INSERT INTO users (id, email, name, role, status, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)",
          )
          .run(id, input.email, input.name, isAdmin ? "admin" : "member", now, now, now);
        this.#db
          .query(
            "INSERT INTO user_identities (provider, subject, user_id, created_at) VALUES (?, ?, ?, ?)",
          )
          .run(input.provider, input.subject, id, now);
      }
      return this.#user(id) as User;
    });
  }

  #activeAdminCount(): number {
    return (
      this.#db
        .query("SELECT count(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")
        .get() as { n: number }
    ).n;
  }

  #revokeUserSessions(userId: string, now: string): number {
    return this.#db
      .query("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(now, userId).changes;
  }

  #revokeUserTokens(userId: string, now: string): number {
    return this.#db
      .query("UPDATE gateway_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(now, userId).changes;
  }

  setUserStatus(userId: string, status: UserStatus): DisableUserCascadeResult | GuardError {
    return this.#tx(() => {
      const user = this.#user(userId);
      if (!user) return "not_found";
      const now = this.#ts();
      if (status === "disabled") {
        if (user.role === "admin" && user.status === "active" && this.#activeAdminCount() <= 1)
          return "last_admin";
        this.#db
          .query("UPDATE users SET status = 'disabled', updated_at = ? WHERE id = ?")
          .run(now, userId);
        return {
          user: this.#user(userId) as User,
          revokedSessions: this.#revokeUserSessions(userId, now),
          revokedTokens: this.#revokeUserTokens(userId, now),
        };
      }
      this.#db
        .query("UPDATE users SET status = 'active', updated_at = ? WHERE id = ?")
        .run(now, userId);
      return { user: this.#user(userId) as User, revokedSessions: 0, revokedTokens: 0 };
    });
  }

  setUserRole(userId: string, role: Role): User | GuardError {
    return this.#tx(() => {
      const user = this.#user(userId);
      if (!user) return "not_found";
      if (
        role === "member" &&
        user.role === "admin" &&
        user.status === "active" &&
        this.#activeAdminCount() <= 1
      ) {
        return "last_admin";
      }
      this.#db
        .query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
        .run(role, this.#ts(), userId);
      return this.#user(userId) as User;
    });
  }

  #insertSession(input: {
    userId: string;
    refreshTokenHash: string;
    expiresAt: string;
    familyId?: string;
  }): AuthSession {
    const id = randomUUID();
    this.#db
      .query(
        "INSERT INTO auth_sessions (id, user_id, family_id, refresh_token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.userId,
        input.familyId ?? randomUUID(),
        input.refreshTokenHash,
        input.expiresAt,
        this.#ts(),
      );
    return toSession(this.#db.query("SELECT * FROM auth_sessions WHERE id = ?").get(id) as Row);
  }

  createSession(input: {
    userId: string;
    refreshTokenHash: string;
    expiresAt: string;
    familyId?: string;
  }): AuthSession {
    return this.#tx(() => this.#insertSession(input));
  }

  getSessionByHash(hash: string): AuthSession | null {
    const r = this.#db
      .query("SELECT * FROM auth_sessions WHERE refresh_token_hash = ?")
      .get(hash) as Row | null;
    return r ? toSession(r) : null;
  }

  #revokeFamily(familyId: string, now: string): number {
    return this.#db
      .query("UPDATE auth_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL")
      .run(now, familyId).changes;
  }

  rotateRefreshSession(input: {
    refreshTokenHash: string;
    newRefreshTokenHash: string;
    newExpiresAt: string;
  }): RotateRefreshResult {
    return this.#tx((): RotateRefreshResult => {
      const old = this.getSessionByHash(input.refreshTokenHash);
      const now = this.#ts();
      if (!old || old.revokedAt !== null || old.expiresAt <= now)
        return { ok: false, reason: "invalid" };
      if (old.rotatedAt !== null) {
        this.#revokeFamily(old.familyId, now);
        this.addAuditLog({
          actorUserId: old.userId,
          action: "session.replay_revoked",
          targetType: "auth_session_family",
          targetId: old.familyId,
        });
        return { ok: false, reason: "replay" };
      }
      const user = this.#user(old.userId);
      if (user?.status !== "active") {
        this.#revokeFamily(old.familyId, now);
        return { ok: false, reason: "user_inactive" };
      }
      this.#db.query("UPDATE auth_sessions SET rotated_at = ? WHERE id = ?").run(now, old.id);
      const session = this.#insertSession({
        userId: old.userId,
        familyId: old.familyId,
        refreshTokenHash: input.newRefreshTokenHash,
        expiresAt: input.newExpiresAt,
      });
      this.#db.query("UPDATE users SET last_seen_at = ? WHERE id = ?").run(now, user.id);
      return { ok: true, user, session };
    });
  }

  revokeSessionByHash(hash: string): AuthSession | null {
    return this.#tx(() => {
      const s = this.getSessionByHash(hash);
      if (!s) return null;
      if (s.revokedAt === null) {
        this.#db
          .query("UPDATE auth_sessions SET revoked_at = ? WHERE id = ?")
          .run(this.#ts(), s.id);
      }
      return s;
    });
  }

  revokeUserSessions(userId: string): number {
    return this.#tx(() => this.#revokeUserSessions(userId, this.#ts()));
  }

  mintGatewayTokenReplacingLabel(input: {
    userId: string;
    label: string;
    tokenHash: string;
    scopes: string[];
  }) {
    return this.#tx(() => {
      const now = this.#ts();
      const isExecutorScoped = (scopes: readonly string[]): boolean =>
        scopes.some((s) => s.trim().toLowerCase().startsWith("loop:"));
      const targetIsExecutor = isExecutorScoped(input.scopes);
      const existing = this.#db
        .query(
          "SELECT id, scopes_json FROM gateway_tokens WHERE user_id = ? AND label = ? AND revoked_at IS NULL",
        )
        .all(input.userId, input.label) as { id: number; scopes_json: string }[];
      let revokedCount = 0;
      for (const row of existing) {
        const rowScopes = JSON.parse(row.scopes_json) as string[];
        if (isExecutorScoped(rowScopes) !== targetIsExecutor) continue;
        revokedCount += this.#db
          .query("UPDATE gateway_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
          .run(now, row.id).changes;
      }
      const res = this.#db
        .query(
          "INSERT INTO gateway_tokens (user_id, label, token_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(input.userId, input.label, input.tokenHash, JSON.stringify(input.scopes), now);
      return {
        token: this.getGatewayToken(Number(res.lastInsertRowid)) as GatewayTokenRecord,
        revokedCount,
      };
    });
  }

  getGatewayTokenByHash(hash: string): GatewayTokenRecord | null {
    const r = this.#db
      .query("SELECT * FROM gateway_tokens WHERE token_hash = ?")
      .get(hash) as Row | null;
    return r ? toToken(r) : null;
  }

  getGatewayToken(id: number): GatewayTokenRecord | null {
    const r = this.#db.query("SELECT * FROM gateway_tokens WHERE id = ?").get(id) as Row | null;
    return r ? toToken(r) : null;
  }

  touchGatewayToken(id: number): void {
    this.#db.query("UPDATE gateway_tokens SET last_used_at = ? WHERE id = ?").run(this.#ts(), id);
  }

  listGatewayTokens(filter: TokenListFilter = {}): GatewayTokenRecord[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.userId) {
      where.push("user_id = ?");
      args.push(filter.userId);
    }
    if (!filter.includeRevoked) where.push("revoked_at IS NULL");
    const sql = `SELECT * FROM gateway_tokens ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id`;
    return (this.#db.query(sql).all(...args) as Row[]).map(toToken);
  }

  revokeGatewayToken(id: number, userId?: string): boolean {
    return this.#tx(() => {
      const t = this.getGatewayToken(id);
      if (!t || t.revokedAt !== null || (userId !== undefined && t.userId !== userId)) return false;
      this.#db.query("UPDATE gateway_tokens SET revoked_at = ? WHERE id = ?").run(this.#ts(), id);
      return true;
    });
  }

  revokeUserGatewayTokens(userId: string): number {
    return this.#tx(() => this.#revokeUserTokens(userId, this.#ts()));
  }

  addAuditLog(input: {
    actorUserId: string | null;
    action: string;
    targetType: string;
    targetId: string;
    meta?: Record<string, unknown>;
  }): void {
    this.#db
      .query(
        "INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.actorUserId,
        input.action,
        input.targetType,
        input.targetId,
        JSON.stringify(input.meta ?? {}),
        this.#ts(),
      );
  }

  listProjects(): ProjectRecord[] {
    return (this.#db.query("SELECT * FROM projects ORDER BY key").all() as Row[]).map(toProject);
  }

  getProject(key: string): ProjectRecord | null {
    const row = this.#db.query("SELECT * FROM projects WHERE key = ?").get(key) as Row | null;
    return row ? toProject(row) : null;
  }

  createProject(input: ProjectInput): ProjectRecord | "exists" {
    return this.#tx(() => {
      if (this.getProject(input.key) !== null) return "exists";
      const now = this.#ts();
      this.#db
        .query(
          `INSERT INTO projects (key, name, plan_url, plan_key, repo_forge, repo_url, repo_default_branch, repo_token,
             settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.key,
          input.name,
          input.planUrl,
          input.planKey,
          input.repo.forge,
          input.repo.url,
          input.repo.defaultBranch,
          input.repo.token,
          JSON.stringify(input.settings),
          now,
          now,
        );
      return this.getProject(input.key) as ProjectRecord;
    });
  }

  updateProject(input: ProjectInput): ProjectRecord | "not_found" {
    const changed = this.#db
      .query(
        `UPDATE projects SET name = ?, plan_url = ?, plan_key = ?, repo_forge = ?, repo_url = ?, repo_default_branch = ?,
           repo_token = ?, settings_json = ?, updated_at = ? WHERE key = ?`,
      )
      .run(
        input.name,
        input.planUrl,
        input.planKey,
        input.repo.forge,
        input.repo.url,
        input.repo.defaultBranch,
        input.repo.token,
        JSON.stringify(input.settings),
        this.#ts(),
        input.key,
      ).changes;
    return changed === 0 ? "not_found" : (this.getProject(input.key) as ProjectRecord);
  }

  deleteProject(key: string): boolean {
    return this.#db.query("DELETE FROM projects WHERE key = ?").run(key).changes > 0;
  }

  listProjectMembers(key: string): ProjectMember[] {
    return (
      this.#db
        .query(
          "SELECT user_id, created_at FROM project_members WHERE project_key = ? ORDER BY created_at, user_id",
        )
        .all(key) as Row[]
    ).map((r) => ({ userId: r.user_id as string, addedAt: r.created_at as string }));
  }

  addProjectMember(key: string, userId: string): "ok" | "project_not_found" | "user_not_found" {
    return this.#tx(() => {
      if (this.getProject(key) === null) return "project_not_found";
      if (this.#user(userId) === null) return "user_not_found";
      this.#db
        .query(
          "INSERT OR IGNORE INTO project_members (project_key, user_id, created_at) VALUES (?, ?, ?)",
        )
        .run(key, userId, this.#ts());
      return "ok";
    });
  }

  removeProjectMember(key: string, userId: string): boolean {
    return (
      this.#db
        .query("DELETE FROM project_members WHERE project_key = ? AND user_id = ?")
        .run(key, userId).changes > 0
    );
  }

  listProjectKeysOfMember(userId: string): string[] {
    return (
      this.#db
        .query("SELECT project_key FROM project_members WHERE user_id = ? ORDER BY project_key")
        .all(userId) as Row[]
    ).map((r) => r.project_key as string);
  }

  listAuditLogs(filter: AuditFilter = {}): AuditLog[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.userId) {
      where.push("(actor_user_id = ? OR (target_type = 'user' AND target_id = ?))");
      args.push(filter.userId, filter.userId);
    }
    if (filter.action) {
      where.push("action = ?");
      args.push(filter.action);
    }
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
    const sql = `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit}`;
    return (this.#db.query(sql).all(...args) as Row[]).map(toAudit);
  }
}
