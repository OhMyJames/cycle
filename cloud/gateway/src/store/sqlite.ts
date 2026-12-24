import { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { type DocumentScope, isVisibleInScope } from "../documents-scope.ts";
import type * as T from "./types.ts";

const MIGRATIONS = [
  "CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'member')), status TEXT NOT NULL CHECK (status IN ('active', 'disabled')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seen_at TEXT NOT NULL); CREATE INDEX idx_users_email ON users(lower(email)); CREATE TABLE user_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (provider, subject)); CREATE INDEX idx_user_identities_user_id ON user_identities(user_id); CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, family_id TEXT NOT NULL, refresh_token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, rotated_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL); CREATE INDEX idx_auth_sessions_family ON auth_sessions(family_id); CREATE INDEX idx_auth_sessions_user ON auth_sessions(user_id); CREATE TABLE gateway_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, scopes_json TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT); CREATE INDEX idx_gateway_tokens_user_label ON gateway_tokens(user_id, label); CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_user_id TEXT, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, meta_json TEXT NOT NULL, created_at TEXT NOT NULL); CREATE INDEX idx_audit_logs_created ON audit_logs(created_at DESC);",
  "CREATE TABLE projects (key TEXT PRIMARY KEY, name TEXT NOT NULL, plan_url TEXT NOT NULL, plan_key TEXT NOT NULL, repo_forge TEXT NOT NULL CHECK (repo_forge IN ('github', 'gitlab')), repo_url TEXT NOT NULL, repo_default_branch TEXT NOT NULL, repo_token TEXT, settings_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE project_members (project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY (project_key, user_id)); CREATE INDEX idx_project_members_user ON project_members(user_id);",
  "CREATE INDEX IF NOT EXISTS idx_gateway_tokens_active_user ON gateway_tokens(user_id) WHERE revoked_at IS NULL; CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_id ON audit_logs(actor_user_id, id DESC); CREATE INDEX IF NOT EXISTS idx_audit_logs_action_id ON audit_logs(action, id DESC);",
  "CREATE TABLE documents (id TEXT PRIMARY KEY, project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, path TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, latest_version INTEGER NOT NULL CHECK (latest_version >= 1), UNIQUE (project_key, path)); CREATE INDEX idx_documents_project_path ON documents(project_key, path); CREATE TABLE document_versions (document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK (version >= 1), size INTEGER NOT NULL CHECK (size >= 0), sha256 TEXT NOT NULL, content_type TEXT NOT NULL DEFAULT 'application/octet-stream', created_by TEXT NOT NULL, session_id TEXT, created_at TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'api', PRIMARY KEY (document_id, version));",
  "CREATE TABLE web_sessions (id TEXT PRIMARY KEY, session_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf_token TEXT NOT NULL, expires_at TEXT NOT NULL, max_expires_at TEXT NOT NULL, created_at TEXT NOT NULL); CREATE INDEX idx_web_sessions_user ON web_sessions(user_id); CREATE INDEX idx_web_sessions_expires ON web_sessions(expires_at);",
  "ALTER TABLE projects ADD COLUMN created_by_user_id TEXT; CREATE INDEX idx_projects_created_by ON projects(created_by_user_id);",
  "CREATE TABLE document_ticket_links (project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, ticket_key TEXT NOT NULL, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, created_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (project_key, ticket_key, document_id), UNIQUE (document_id, ticket_key));",
  "CREATE TABLE document_ticket_pins (project_key TEXT NOT NULL REFERENCES projects(key) ON DELETE CASCADE, ticket_key TEXT NOT NULL, document_id TEXT NOT NULL, pinned_version INTEGER NOT NULL CHECK (pinned_version >= 1), pinned_by TEXT NOT NULL, pinned_at TEXT NOT NULL, PRIMARY KEY (project_key, ticket_key, document_id), FOREIGN KEY (project_key, ticket_key, document_id) REFERENCES document_ticket_links(project_key, ticket_key, document_id) ON DELETE CASCADE, FOREIGN KEY (document_id, pinned_version) REFERENCES document_versions(document_id, version) ON DELETE CASCADE);",
  "ALTER TABLE auth_sessions ADD COLUMN client_id TEXT NOT NULL DEFAULT 'cycle-desktop';",
  "CREATE TABLE mcp_grants (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, revoked_at TEXT); CREATE INDEX idx_mcp_grants_user ON mcp_grants(user_id); CREATE TABLE mcp_session_grants (family_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE);",
];
const pfx = (p: string, s: string) => p + s.replaceAll(",", `,${p}`);
const UC = `id,email,name,role,status,created_at createdAt,updated_at updatedAt,last_seen_at lastSeenAt`;
const UP = pfx("u.", UC);
const SC = `id,user_id userId,family_id familyId,refresh_token_hash refreshTokenHash,client_id clientId,expires_at expiresAt,rotated_at rotatedAt,revoked_at revokedAt,created_at createdAt`;
const WSC = `id,session_hash sessionHash,user_id userId,csrf_token csrfToken,expires_at expiresAt,max_expires_at maxExpiresAt,created_at createdAt`;
const GC = `id,user_id userId,label,token_hash tokenHash,scopes_json,created_at createdAt,last_used_at lastUsedAt,revoked_at revokedAt`;
const AC = `id,actor_user_id actorUserId,action,target_type targetType,target_id targetId,meta_json,created_at createdAt`;
const PC = `key,name,plan_url planUrl,plan_key planKey,repo_forge forge,repo_url url,repo_default_branch defaultBranch,repo_token token,settings_json,created_by_user_id createdByUserId,created_at createdAt,updated_at updatedAt`;
const DC = `id,project_key projectKey,path,created_by createdBy,created_at createdAt,latest_version latestVersion`;
const VC = `document_id documentId,version,size,sha256,content_type contentType,created_by createdBy,session_id sessionId,created_at createdAt,via`;
const DTL = `project_key projectKey,ticket_key ticketKey,document_id documentId,created_by createdBy,created_at createdAt`;
const DTP_SELECT = `p.project_key projectKey,p.ticket_key ticketKey,p.document_id documentId,d.path path,p.pinned_version pinnedVersion,d.latest_version latestVersion,p.pinned_by pinnedBy,p.pinned_at pinnedAt`;
const generateDocumentId = () => randomBytes(16).toString("base64url");
const AUTH_SQL = `SELECT t.id tid,t.user_id userId,t.label,t.token_hash tokenHash,t.scopes_json,t.created_at tca,t.last_used_at lastUsedAt,t.revoked_at revokedAt,${UP} FROM gateway_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=?`;
const WEB_AUTH_SQL = `SELECT s.id sid,s.session_hash sessionHash,s.user_id userId,s.csrf_token csrfToken,s.expires_at expiresAt,s.max_expires_at maxExpiresAt,s.created_at sca,${UP} FROM web_sessions s JOIN users u ON u.id=s.user_id WHERE s.session_hash=?`;
const EXEC_SQL = `SELECT ${pfx("t.", GC)},u.email ownerEmail,u.role ownerRole,u.status ownerStatus FROM gateway_tokens t LEFT JOIN users u ON u.id=t.user_id WHERE instr(t.scopes_json,'"loop:executor"')>0 AND (?=1 OR t.revoked_at IS NULL) ORDER BY t.id`;
const UPD_PROJ = `UPDATE projects SET name=?,plan_url=?,plan_key=?,repo_forge=?,repo_url=?,repo_default_branch=?,repo_token=?,settings_json=?,updated_at=? WHERE key=? RETURNING ${PC}`;
const MEM_BASE = `SELECT pm.project_key k,pm.user_id userId,u.email,u.name FROM project_members pm LEFT JOIN users u ON u.id=pm.user_id`;
const Q_LIKE = "(lower(u.email) LIKE ? ESCAPE '\\' OR lower(u.name) LIKE ? ESCAPE '\\')";
const REV_S = "UPDATE auth_sessions SET revoked_at=? WHERE ";
const REV_T = "UPDATE gateway_tokens SET revoked_at=? WHERE ";
type Arg = string | number | null;
type TokRow = Omit<T.GatewayTokenRecord, "scopes"> & { scopes_json: string };
type ProjRow = Omit<T.ProjectRecord, "repo" | "settings"> & T.RepoSpec & { settings_json: string };
type Own0 = { ownerEmail: string | null; ownerRole: T.Role | null };
type Owner = Own0 & { ownerStatus: T.UserStatus | null };
type Id0 = { provider: string; subject: string; email: string; name: string };
type IdIn = Id0 & { adminEmails: readonly string[] };
type SessIn = {
  userId: string;
  refreshTokenHash: string;
  expiresAt: string;
  familyId?: string;
  clientId?: string;
};
type RotIn = {
  refreshTokenHash: string;
  newRefreshTokenHash: string;
  newExpiresAt: string;
  clientId?: string;
};
type MintIn = { userId: string; label: string; tokenHash: string; scopes: string[] };
const isExec = (s: readonly string[]) => s.some((x) => x.trim().toLowerCase().startsWith("loop:"));
const toTok = ({ scopes_json, ...r }: TokRow): T.GatewayTokenRecord => ({
  ...r,
  scopes: JSON.parse(scopes_json) as string[],
});
const toProj = (r: ProjRow): T.ProjectRecord => {
  const { forge, url, defaultBranch, token, settings_json, ...p } = r;
  return { ...p, repo: { forge, url, defaultBranch, token }, settings: JSON.parse(settings_json) };
};
const addW = (w: string[], a: Arg[], ok: unknown, s: string, ...v: Arg[]) => {
  if (ok) {
    w.push(s);
    a.push(...v);
  }
};
const where = (w: string[]) => (w.length ? `WHERE ${w.join(" AND ")}` : "");
export class SqliteGatewayStore {
  readonly #db: Database;
  readonly #now: () => Date;
  readonly #stmts = new Map<string, ReturnType<Database["prepare"]>>();
  readonly #tx: ReturnType<Database["transaction"]>;
  constructor(path: string, opts: { now?: () => Date } = {}) {
    this.#now = opts.now ?? (() => new Date());
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    const uv = (this.#db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    if (
      uv === 9 &&
      !this.#db
        .query("SELECT 1 FROM pragma_table_info('auth_sessions') WHERE name = 'client_id'")
        .get()
    ) {
      this.#db.close();
      throw new Error(
        "Gateway schema v9 is not the released client-bound schema; restore a supported backup",
      );
    }
    for (let v = uv; v < MIGRATIONS.length; v++) {
      const m = `${MIGRATIONS[v]}; PRAGMA user_version=${v + 1}`;
      this.#db.transaction(() => this.#db.run(m)).immediate();
    }
    this.#tx = this.#db.transaction((fn: () => unknown) => fn());
  }
  #q(sql: string) {
    const s = this.#stmts.get(sql) ?? this.#db.prepare(sql);
    if (!this.#stmts.has(sql)) this.#stmts.set(sql, s);
    return s;
  }
  #ts = () => this.#now().toISOString();
  #chg = (sql: string, ...a: Arg[]) => this.#q(sql).run(...a).changes;
  #get = <R>(sql: string, ...a: Arg[]) => (this.#q(sql).get(...a) as R | null) ?? null;
  #must = <R>(sql: string, ...a: Arg[]) => this.#q(sql).get(...a) as R;
  #uRet = (sql: string, ...a: Arg[]) => this.#must<T.User>(`${sql} RETURNING ${UC}`, ...a);
  #all = <R>(sql: string, ...a: Arg[]) => this.#q(sql).all(...a) as R[];
  #map = <I, O>(sql: string, fn: (r: I) => O, ...a: Arg[]) => {
    const r = this.#get<I>(sql, ...a);
    return r ? fn(r) : null;
  };
  close() {
    this.#stmts.clear();
    this.#db.close(false);
  }
  transaction = <R>(fn: () => R): R =>
    this.#db.inTransaction ? fn() : (this.#tx.immediate(fn) as R);
  getUserById = (id: string) => this.#get<T.User>(`SELECT ${UC} FROM users WHERE id=?`, id);
  listUsers(f: { status?: T.UserStatus; q?: string } = {}) {
    const [w, a]: [string[], Arg[]] = [[], []];
    addW(w, a, f.status, "u.status=?", f.status ?? null);
    if (f.q) {
      const q = `%${f.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      addW(w, a, 1, Q_LIKE, q, q);
    }
    const cnt = `(SELECT count(*) FROM gateway_tokens t WHERE t.user_id=u.id AND t.revoked_at IS NULL)`;
    const sql = `SELECT ${UP},${cnt} activeTokenCount FROM users u ${where(w)} ORDER BY u.created_at,u.id`;
    return this.#all<T.User & { activeTokenCount: number }>(sql, ...a);
  }
  upsertIdentityUser(i: IdIn): T.User {
    return this.transaction(() => {
      const [now, adm] = [this.#ts(), i.adminEmails.includes(i.email.trim().toLowerCase())];
      const fSql = `SELECT ${UP} FROM user_identities x JOIN users u ON u.id=x.user_id WHERE x.provider=? AND x.subject=?`;
      const prev = this.#get<T.User>(fSql, i.provider, i.subject);
      if (prev) {
        const uSql = `UPDATE users SET email=?,name=?,role=?,last_seen_at=?,updated_at=? WHERE id=?`;
        return this.#uRet(uSql, i.email, i.name, adm ? "admin" : prev.role, now, now, prev.id);
      }
      const [id, role] = [randomUUID(), (adm ? "admin" : "member") as T.Role];
      const v: Arg[] = [id, i.email, i.name, role, now, now, now];
      const u = this.#uRet("INSERT INTO users VALUES (?,?,?,?,'active',?,?,?)", ...v);
      this.#chg("INSERT INTO user_identities VALUES (?,?,?,?)", i.provider, i.subject, id, now);
      return u;
    });
  }
  #guardUser(uid: string, checkLastAdmin: boolean): T.User | T.GuardError {
    const u = this.getUserById(uid);
    if (!u) return "not_found";
    if (!checkLastAdmin || u.role !== "admin" || u.status !== "active") return u;
    const sql = "SELECT count(*) n FROM users WHERE role='admin' AND status='active'";
    return (this.#get<{ n: number }>(sql)?.n ?? 0) <= 1 ? "last_admin" : u;
  }
  setUserStatus(uid: string, status: T.UserStatus) {
    return this.transaction(() => {
      const g = this.#guardUser(uid, status === "disabled");
      if (typeof g === "string") return g;
      const [now, uSql] = [this.#ts(), "UPDATE users SET status=?,updated_at=? WHERE id=?"];
      const user = this.#uRet(uSql, status, now, uid);
      const revokedSessions = status === "disabled" ? this.revokeUserSessions(uid, now) : 0;
      const revokedTokens = status === "disabled" ? this.revokeUserGatewayTokens(uid, now) : 0;
      if (status === "disabled") this.deleteUserWebSessions(uid);
      return { user, revokedSessions, revokedTokens };
    });
  }
  setUserRole(uid: string, role: T.Role): T.User | T.GuardError {
    return this.transaction(() => {
      const g = this.#guardUser(uid, role === "member");
      return typeof g === "string"
        ? g
        : this.#uRet("UPDATE users SET role=?,updated_at=? WHERE id=?", role, this.#ts(), uid);
    });
  }
  #putSess(
    uid: string,
    h: string,
    exp: string,
    now: string,
    fam: string = randomUUID(),
    clientId = "cycle-desktop",
  ) {
    const sql = `INSERT INTO auth_sessions (id,user_id,family_id,refresh_token_hash,client_id,expires_at,rotated_at,revoked_at,created_at) VALUES (?,?,?,?,?,?,NULL,NULL,?) RETURNING ${SC}`;
    return this.#must<T.AuthSession>(sql, randomUUID(), uid, fam, h, clientId, exp, now);
  }
  createSession(i: SessIn) {
    const { userId, refreshTokenHash: h, expiresAt, familyId, clientId } = i;
    return this.transaction(() =>
      this.#putSess(userId, h, expiresAt, this.#ts(), familyId, clientId),
    );
  }
  putMcpGrant(id: string, userId: string, data: string) {
    this.#chg("INSERT INTO mcp_grants(id,user_id,data) VALUES(?,?,?)", id, userId, data);
  }
  getMcpGrant(id: string) {
    return this.#get<{ id: string; userId: string; data: string; revokedAt: string | null }>(
      "SELECT id,user_id userId,data,revoked_at revokedAt FROM mcp_grants WHERE id=?",
      id,
    );
  }
  listMcpGrants(uid: string) {
    return this.#all<{ id: string; data: string; revokedAt: string | null }>(
      "SELECT id,data,revoked_at revokedAt FROM mcp_grants WHERE user_id=?",
      uid,
    );
  }
  bindMcpFamily(family: string, grant: string) {
    this.#chg("INSERT INTO mcp_session_grants VALUES(?,?)", family, grant);
  }
  mcpGrantOfFamily(family: string) {
    return this.#get<{ id: string }>(
      "SELECT grant_id id FROM mcp_session_grants WHERE family_id=?",
      family,
    )?.id;
  }
  hasActiveMcpFamily(grant: string) {
    return !!this.#get(
      "SELECT s.id FROM auth_sessions s JOIN mcp_session_grants m ON s.family_id=m.family_id WHERE m.grant_id=? AND s.revoked_at IS NULL AND s.rotated_at IS NULL AND s.expires_at>? LIMIT 1",
      grant,
      this.#ts(),
    );
  }
  revokeMcpGrant(id: string, uid: string) {
    return this.transaction(() => {
      const grant = this.getMcpGrant(id);
      if (!grant || grant.userId !== uid) return false;
      this.#chg("UPDATE mcp_grants SET revoked_at=? WHERE id=?", this.#ts(), id);
      this.#chg(
        "UPDATE auth_sessions SET revoked_at=? WHERE family_id IN (SELECT family_id FROM mcp_session_grants WHERE grant_id=?)",
        this.#ts(),
        id,
      );
      return true;
    });
  }
  getSessionByHash = (h: string) =>
    this.#get<T.AuthSession>(`SELECT ${SC} FROM auth_sessions WHERE refresh_token_hash=?`, h);
  rotateRefreshSession(i: RotIn): T.RotateRefreshResult {
    return this.transaction((): T.RotateRefreshResult => {
      const [old, now] = [this.getSessionByHash(i.refreshTokenHash), this.#ts()];
      if (!old || old.revokedAt !== null || old.expiresAt <= now)
        return { ok: false, reason: "invalid" };
      if (i.clientId !== undefined && old.clientId !== i.clientId)
        return { ok: false, reason: "invalid" };
      if (old.rotatedAt !== null) {
        this.#chg(`${REV_S}family_id=? AND revoked_at IS NULL`, now, old.familyId);
        const a = { actorUserId: old.userId, action: "session.replay_revoked" };
        this.addAuditLog({ ...a, targetType: "auth_session_family", targetId: old.familyId });
        return { ok: false, reason: "replay" };
      }
      const u = this.getUserById(old.userId);
      if (u?.status !== "active") {
        this.#chg(`${REV_S}family_id=? AND revoked_at IS NULL`, now, old.familyId);
        return { ok: false, reason: "user_inactive" };
      }
      this.#chg("UPDATE auth_sessions SET rotated_at=? WHERE id=?", now, old.id);
      const { userId, familyId } = old;
      const session = this.#putSess(
        userId,
        i.newRefreshTokenHash,
        i.newExpiresAt,
        now,
        familyId,
        old.clientId,
      );
      const user = this.#uRet("UPDATE users SET last_seen_at=? WHERE id=?", now, u.id);
      return { ok: true, user, session };
    });
  }
  revokeSessionByHash(h: string) {
    return this.transaction(() => {
      const s = this.getSessionByHash(h);
      if (s && s.revokedAt === null) this.#chg(`${REV_S}id=?`, this.#ts(), s.id);
      return s;
    });
  }
  revokeUserSessions = (uid: string, now = this.#ts()) =>
    this.#chg(`${REV_S}user_id=? AND revoked_at IS NULL`, now, uid);
  createWebSession(i: T.WebSessionInput): T.WebSession {
    const sql = `INSERT INTO web_sessions VALUES (?,?,?,?,?,?,?) RETURNING ${WSC}`;
    return this.#must<T.WebSession>(
      sql,
      randomUUID(),
      i.sessionHash,
      i.userId,
      i.csrfToken,
      i.expiresAt,
      i.maxExpiresAt,
      this.#ts(),
    );
  }
  getWebSessionAuthByHash(hash: string): { session: T.WebSession; user: T.User } | null {
    type Row = T.User & {
      sid: string;
      sessionHash: string;
      userId: string;
      csrfToken: string;
      expiresAt: string;
      maxExpiresAt: string;
      sca: string;
    };
    const r = this.#get<Row>(WEB_AUTH_SQL, hash);
    if (!r) return null;
    const { sid, sessionHash, userId, csrfToken, expiresAt, maxExpiresAt, sca, ...user } = r;
    return {
      session: {
        id: sid,
        sessionHash,
        userId,
        csrfToken,
        expiresAt,
        maxExpiresAt,
        createdAt: sca,
      },
      user,
    };
  }
  touchWebSession = (id: string, expiresAt: string) =>
    void this.#chg(
      "UPDATE web_sessions SET expires_at=? WHERE id=? AND expires_at<?",
      expiresAt,
      id,
      expiresAt,
    );
  deleteWebSessionByHash = (hash: string) =>
    this.#get<T.WebSession>(`DELETE FROM web_sessions WHERE session_hash=? RETURNING ${WSC}`, hash);
  deleteUserWebSessions = (uid: string) =>
    this.#chg("DELETE FROM web_sessions WHERE user_id=?", uid);
  pruneExpiredWebSessions = (now = this.#ts()) =>
    this.#chg("DELETE FROM web_sessions WHERE expires_at<=?", now);
  mintGatewayTokenReplacingLabel(i: MintIn) {
    return this.transaction(() => {
      const [now, label, exec] = [this.#ts(), i.label.trim(), isExec(i.scopes)];
      const fSql = `SELECT id,scopes_json FROM gateway_tokens WHERE user_id=? AND label=? AND revoked_at IS NULL`;
      let revokedCount = 0;
      for (const r of this.#all<{ id: number; scopes_json: string }>(fSql, i.userId, label))
        if (isExec(JSON.parse(r.scopes_json) as string[]) === exec)
          revokedCount += this.#chg(`${REV_T}id=? AND revoked_at IS NULL`, now, r.id);
      const ins = `INSERT INTO gateway_tokens VALUES (NULL,?,?,?,?,?,NULL,NULL) RETURNING ${GC}`;
      const v: Arg[] = [i.userId, label, i.tokenHash, JSON.stringify(i.scopes), now];
      return { token: toTok(this.#must<TokRow>(ins, ...v)), revokedCount };
    });
  }
  getGatewayTokenByHash = (h: string) =>
    this.#map(`SELECT ${GC} FROM gateway_tokens WHERE token_hash=?`, toTok, h);
  getGatewayToken = (id: number) =>
    this.#map(`SELECT ${GC} FROM gateway_tokens WHERE id=?`, toTok, id);
  touchGatewayToken = (id: number) =>
    void this.#chg("UPDATE gateway_tokens SET last_used_at=? WHERE id=?", this.#ts(), id);
  getGatewayTokenAuthByHash(hash: string) {
    const r = this.#get<T.User & TokRow & { tid: number; tca: string }>(AUTH_SQL, hash);
    if (!r) return null;
    const { tid, userId, label, tokenHash, scopes_json, tca, lastUsedAt, revokedAt, ...user } = r;
    const t0 = { id: tid, userId, label, tokenHash, scopes_json, createdAt: tca };
    return { token: toTok({ ...t0, lastUsedAt, revokedAt }), user };
  }
  listGatewayTokens(f: { userId?: string; includeRevoked?: boolean } = {}) {
    const [w, a]: [string[], Arg[]] = [[], []];
    addW(w, a, f.userId, "user_id=?", f.userId ?? null);
    if (!f.includeRevoked) w.push("revoked_at IS NULL");
    const sql = `SELECT ${GC} FROM gateway_tokens ${where(w)} ORDER BY id`;
    return this.#all<TokRow>(sql, ...a).map(toTok);
  }
  listExecutorTokens(inc = false) {
    const mapRow = (r: TokRow & Owner) => {
      const { ownerEmail, ownerRole, ownerStatus, ...t } = r;
      return { ...toTok(t), ownerEmail, ownerRole, ownerStatus };
    };
    return this.#all<TokRow & Owner>(EXEC_SQL, inc ? 1 : 0)
      .map(mapRow)
      .filter((t) => t.scopes.includes("loop:executor"));
  }
  revokeGatewayToken = (id: number, uid?: string) =>
    (uid === undefined
      ? this.#chg(`${REV_T}id=? AND revoked_at IS NULL`, this.#ts(), id)
      : this.#chg(`${REV_T}id=? AND user_id=? AND revoked_at IS NULL`, this.#ts(), id, uid)) > 0;
  revokeUserGatewayTokens = (uid: string, now = this.#ts()) =>
    this.#chg(`${REV_T}user_id=? AND revoked_at IS NULL`, now, uid);
  addAuditLog(i: T.AuditInput) {
    const meta = JSON.stringify(i.meta ?? {});
    const v: Arg[] = [i.actorUserId, i.action, i.targetType, i.targetId, meta, this.#ts()];
    this.#chg("INSERT INTO audit_logs VALUES (NULL,?,?,?,?,?,?)", ...v);
  }
  listProjects(f?: { createdByUserId?: string }) {
    const sql =
      f?.createdByUserId !== undefined
        ? `SELECT ${PC} FROM projects WHERE created_by_user_id=? ORDER BY key`
        : `SELECT ${PC} FROM projects ORDER BY key`;
    const args: Arg[] = f?.createdByUserId !== undefined ? [f.createdByUserId] : [];
    return this.#all<ProjRow>(sql, ...args).map(toProj);
  }
  getProject = (k: string) => this.#map(`SELECT ${PC} FROM projects WHERE key=?`, toProj, k);
  #projCols(i: T.ProjectInput): Arg[] {
    const { forge, url, defaultBranch: br, token } = i.repo;
    return [i.name, i.planUrl, i.planKey, forge, url, br, token, JSON.stringify(i.settings)];
  }
  createProject(i: T.ProjectInput) {
    const sql = `INSERT OR IGNORE INTO projects (key,name,plan_url,plan_key,repo_forge,repo_url,repo_default_branch,repo_token,settings_json,created_by_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${PC}`;
    const now = this.#ts();
    return (
      this.#map(sql, toProj, i.key, ...this.#projCols(i), i.createdByUserId ?? null, now, now) ??
      ("exists" as const)
    );
  }
  updateProject = (i: T.ProjectInput) =>
    this.#map(UPD_PROJ, toProj, ...this.#projCols(i), this.#ts(), i.key) ?? ("not_found" as const);
  updateProjectByCreator(
    i: T.ProjectInput,
    userId: string,
  ): T.ProjectRecord | "not_found" | "forbidden" {
    return this.transaction(() => {
      const cur = this.getProject(i.key);
      if (!cur) return "not_found";
      if (cur.createdByUserId !== userId) return "forbidden";
      return this.updateProject(i);
    });
  }
  deleteProject = (k: string) => this.#chg("DELETE FROM projects WHERE key=?", k) > 0;
  deleteProjectByCreator(k: string, userId: string): "deleted" | "not_found" | "forbidden" {
    return this.transaction(() => {
      const cur = this.getProject(k);
      if (!cur) return "not_found";
      if (cur.createdByUserId !== userId) return "forbidden";
      return this.#chg("DELETE FROM projects WHERE key=? AND created_by_user_id=?", k, userId) > 0
        ? "deleted"
        : "not_found";
    });
  }
  listProjectMembers(k: string) {
    const sql = `SELECT user_id userId,created_at addedAt FROM project_members WHERE project_key=? ORDER BY created_at,user_id`;
    return this.#all<{ userId: string; addedAt: string }>(sql, k);
  }
  listProjectMemberDetails(key?: string) {
    const sql = `${MEM_BASE}${key === undefined ? "" : " WHERE pm.project_key=?"} ORDER BY pm.created_at,pm.user_id`;
    const args = key === undefined ? [] : [key];
    const out = new Map<string, T.ProjectMemberDetail[]>();
    for (const { k, userId, email, name } of this.#all<T.ProjectMemberDetail & { k: string }>(
      sql,
      ...args,
    )) {
      const list = out.get(k) ?? [];
      if (!list.length) out.set(k, list);
      list.push({ userId, email, name });
    }
    return out;
  }
  addProjectMember(k: string, uid: string) {
    return this.transaction(() => {
      if (!this.getProject(k)) return "project_not_found" as const;
      if (!this.getUserById(uid)) return "user_not_found" as const;
      this.#chg("INSERT OR IGNORE INTO project_members VALUES (?,?,?)", k, uid, this.#ts());
      return "ok" as const;
    });
  }
  removeProjectMember = (k: string, uid: string) =>
    this.#chg("DELETE FROM project_members WHERE project_key=? AND user_id=?", k, uid) > 0;
  listProjectKeysOfMember(uid: string) {
    const sql = "SELECT project_key k FROM project_members WHERE user_id=? ORDER BY project_key";
    return this.#all<{ k: string }>(sql, uid).map((r) => r.k);
  }
  listAuditLogs(f: { userId?: string; action?: string; limit?: number } = {}): T.AuditLog[] {
    const [w, a]: [string[], Arg[]] = [[], []];
    const uid = f.userId ?? null;
    addW(w, a, f.userId, "(actor_user_id=? OR (target_type='user' AND target_id=?))", uid, uid);
    addW(w, a, f.action, "action=?", f.action ?? null);
    a.push(Math.min(Math.max(Math.trunc(f.limit ?? 50), 1), 200));
    const sql = `SELECT ${AC} FROM audit_logs ${where(w)} ORDER BY id DESC LIMIT ?`;
    type ARow = Omit<T.AuditLog, "meta"> & { meta_json: string };
    return this.#all<ARow>(sql, ...a).map(({ meta_json, ...r }) => ({
      ...r,
      meta: JSON.parse(meta_json),
    }));
  }
  #findDocumentPathConflict(projectKey: string, path: string): "exists" | "path_conflict" | null {
    const pSlash = `${path}/`;
    const hit = this.#get<{ path: string }>(
      "SELECT path FROM documents WHERE project_key=? AND (path=? OR substr(path,1,length(?))=? OR substr(?,1,length(path)+1)=path||'/') LIMIT 1",
      projectKey,
      path,
      pSlash,
      pSlash,
      path,
    );
    if (!hit) return null;
    return hit.path === path ? "exists" : "path_conflict";
  }
  prepareDocumentCreate(
    scope: DocumentScope,
    projectKey: string,
    path: string,
  ): T.PrepareDocumentCreateResult {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey))
      return { ok: false, reason: "not_found" };
    const conflict = this.#findDocumentPathConflict(projectKey, path);
    return conflict ? { ok: false, reason: conflict } : { ok: true, id: generateDocumentId() };
  }
  #insertDocument(scope: DocumentScope, input: T.CreateDocumentInput): T.CreateDocumentResult {
    if (!this.getProject(input.projectKey)) return { ok: false, reason: "not_found" };
    const conflict = this.#findDocumentPathConflict(input.projectKey, input.path);
    if (conflict) return { ok: false, reason: conflict };
    const id = input.id ?? generateDocumentId();
    const now = this.#ts();
    const createdBy = input.createdBy ?? scope.userId;
    const contentType = input.contentType ?? "application/octet-stream";
    const sessionId = input.sessionId ?? null;
    const via = input.via ?? "api";
    const docSql = `INSERT INTO documents VALUES (?,?,?,?,?,1) RETURNING ${DC}`;
    const document = this.#must<T.DocumentRecord>(
      docSql,
      id,
      input.projectKey,
      input.path,
      createdBy,
      now,
    );
    const verSql = `INSERT INTO document_versions VALUES (?,1,?,?,?,?,?,?,?) RETURNING ${VC}`;
    const version = this.#must<T.DocumentVersionRecord>(
      verSql,
      id,
      input.size,
      input.sha256,
      contentType,
      createdBy,
      sessionId,
      now,
      via,
    );
    return { ok: true, document, version };
  }
  createDocument(scope: DocumentScope, input: T.CreateDocumentInput): T.CreateDocumentResult {
    if (!isVisibleInScope(scope, { projectKey: input.projectKey }))
      return { ok: false, reason: "not_found" };
    return this.transaction(() => this.#insertDocument(scope, input));
  }
  createDocumentForTicket(
    scope: DocumentScope,
    ticketKey: string,
    input: T.CreateDocumentInput,
  ): T.CreateTicketDocumentResult {
    if (!isVisibleInScope(scope, { projectKey: input.projectKey }))
      return { ok: false, reason: "not_found" };
    return this.transaction((): T.CreateTicketDocumentResult => {
      const created = this.#insertDocument(scope, input);
      if (!created.ok) return created;
      const link = this.#must<T.DocumentTicketLinkRecord>(
        `INSERT INTO document_ticket_links (project_key,ticket_key,document_id,created_by,created_at) VALUES (?,?,?,?,?) RETURNING ${DTL}`,
        input.projectKey,
        ticketKey,
        created.document.id,
        created.document.createdBy,
        created.document.createdAt,
      );
      return { ok: true, document: created.document, version: created.version, link };
    });
  }
  getDocument(
    scope: DocumentScope,
    documentId: string,
    projectKey?: string,
  ): T.DocumentRecord | null {
    const doc = this.#get<T.DocumentRecord>(`SELECT ${DC} FROM documents WHERE id=?`, documentId);
    if (!doc) return null;
    if (projectKey !== undefined && doc.projectKey !== projectKey) return null;
    return isVisibleInScope(scope, { projectKey: doc.projectKey }) ? doc : null;
  }
  getDocumentByPath(
    scope: DocumentScope,
    projectKey: string,
    path: string,
  ): T.DocumentRecord | null {
    if (!isVisibleInScope(scope, { projectKey })) return null;
    return this.#get<T.DocumentRecord>(
      `SELECT ${DC} FROM documents WHERE project_key=? AND path=?`,
      projectKey,
      path,
    );
  }
  listDocuments(
    scope: DocumentScope,
    projectKey: string,
    prefix?: string,
  ): T.DocumentRecord[] | null {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) return null;
    const norm = prefix?.replace(/\/+$/, "") ?? "";
    if (!norm) {
      return this.#all<T.DocumentRecord>(
        `SELECT ${DC} FROM documents WHERE project_key=? ORDER BY path`,
        projectKey,
      );
    }
    const pSlash = `${norm}/`;
    return this.#all<T.DocumentRecord>(
      `SELECT ${DC} FROM documents WHERE project_key=? AND (path=? OR substr(path,1,length(?))=?) ORDER BY path`,
      projectKey,
      norm,
      pSlash,
      pSlash,
    );
  }
  getDocumentVersion(
    scope: DocumentScope,
    documentId: string,
    opts?: { version?: number; projectKey?: string },
  ): { document: T.DocumentRecord; version: T.DocumentVersionRecord } | null {
    const document = this.getDocument(scope, documentId, opts?.projectKey);
    if (!document) return null;
    const target = opts?.version ?? document.latestVersion;
    const version = this.#get<T.DocumentVersionRecord>(
      `SELECT ${VC} FROM document_versions WHERE document_id=? AND version=?`,
      document.id,
      target,
    );
    return version ? { document, version } : null;
  }
  listDocumentVersions(
    scope: DocumentScope,
    documentId: string,
    projectKey?: string,
  ): T.DocumentVersionRecord[] | null {
    const document = this.getDocument(scope, documentId, projectKey);
    if (!document) return null;
    return this.#all<T.DocumentVersionRecord>(
      `SELECT ${VC} FROM document_versions WHERE document_id=? ORDER BY version ASC`,
      document.id,
    );
  }
  prepareDocumentVersion(
    scope: DocumentScope,
    documentId: string,
    baseVersion: number,
    projectKey?: string,
  ): T.PrepareDocumentVersionResult {
    const document = this.getDocument(scope, documentId, projectKey);
    if (!document) return { ok: false, reason: "not_found" };
    if (document.latestVersion !== baseVersion)
      return { ok: false, reason: "conflict", latestVersion: document.latestVersion };
    return { ok: true, document, nextVersion: baseVersion + 1 };
  }
  appendDocumentVersion(
    scope: DocumentScope,
    input: T.AppendDocumentVersionInput,
  ): T.AppendDocumentVersionResult {
    return this.transaction((): T.AppendDocumentVersionResult => {
      const doc = this.getDocument(scope, input.documentId, input.projectKey);
      if (!doc) return { ok: false, reason: "not_found" };
      if (doc.latestVersion !== input.baseVersion)
        return { ok: false, reason: "conflict", latestVersion: doc.latestVersion };
      const nextVersion = input.baseVersion + 1;
      const now = this.#ts();
      const createdBy = input.createdBy ?? scope.userId;
      const contentType = input.contentType ?? "application/octet-stream";
      const sessionId = input.sessionId ?? null;
      const via = input.via ?? "api";
      const verSql = `INSERT INTO document_versions VALUES (?,?,?,?,?,?,?,?,?) RETURNING ${VC}`;
      const version = this.#must<T.DocumentVersionRecord>(
        verSql,
        doc.id,
        nextVersion,
        input.size,
        input.sha256,
        contentType,
        createdBy,
        sessionId,
        now,
        via,
      );
      const updSql = `UPDATE documents SET latest_version=? WHERE id=? AND latest_version=? RETURNING ${DC}`;
      const document = this.#must<T.DocumentRecord>(updSql, nextVersion, doc.id, input.baseVersion);
      return { ok: true, document, version };
    });
  }
  attachDocumentToTicket(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    documentId: string,
    createdBy?: string,
  ): T.AttachDocumentToTicketResult {
    return this.transaction((): T.AttachDocumentToTicketResult => {
      const document = this.getDocument(scope, documentId, projectKey);
      if (!document) return { ok: false, reason: "not_found" };
      const existing = this.#get<T.DocumentTicketLinkRecord>(
        `SELECT ${DTL} FROM document_ticket_links WHERE project_key=? AND ticket_key=? AND document_id=?`,
        projectKey,
        ticketKey,
        document.id,
      );
      if (existing) return { ok: true, link: existing, document, created: false };
      const link = this.#must<T.DocumentTicketLinkRecord>(
        `INSERT INTO document_ticket_links (project_key,ticket_key,document_id,created_by,created_at) VALUES (?,?,?,?,?) RETURNING ${DTL}`,
        projectKey,
        ticketKey,
        document.id,
        createdBy ?? scope.userId,
        this.#ts(),
      );
      return { ok: true, link, document, created: true };
    });
  }
  detachDocumentFromTicket(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    documentId: string,
  ): T.DetachDocumentFromTicketResult {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey))
      return { ok: false, reason: "not_found" };
    const changes = this.#chg(
      "DELETE FROM document_ticket_links WHERE project_key=? AND ticket_key=? AND document_id=?",
      projectKey,
      ticketKey,
      documentId,
    );
    return { ok: true, detached: changes > 0 };
  }
  listTicketDocuments(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ): T.TicketDocumentRecord[] | null {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) return null;
    return this.#all<T.TicketDocumentRecord>(
      `SELECT ${pfx("d.", DC)},l.created_by linkedBy,l.created_at linkedAt FROM document_ticket_links l JOIN documents d ON d.id=l.document_id AND d.project_key=l.project_key WHERE l.project_key=? AND l.ticket_key=? ORDER BY d.path,d.id`,
      projectKey,
      ticketKey,
    );
  }
  listDocumentTickets(
    scope: DocumentScope,
    projectKey: string,
    documentId: string,
  ): T.DocumentTicketLinkRecord[] | null {
    const document = this.getDocument(scope, documentId, projectKey);
    if (!document) return null;
    return this.#all<T.DocumentTicketLinkRecord>(
      `SELECT ${DTL} FROM document_ticket_links WHERE project_key=? AND document_id=? ORDER BY ticket_key`,
      projectKey,
      document.id,
    );
  }
  #listTicketDocumentPinsUnchecked(
    projectKey: string,
    ticketKey: string,
  ): T.TicketDocumentPinRecord[] {
    type PinRow = Omit<T.TicketDocumentPinRecord, "updatedAfterPin">;
    return this.#all<PinRow>(
      `SELECT ${DTP_SELECT} FROM document_ticket_pins p JOIN documents d ON d.id=p.document_id AND d.project_key=p.project_key WHERE p.project_key=? AND p.ticket_key=? ORDER BY d.path,d.id`,
      projectKey,
      ticketKey,
    ).map((r) => ({ ...r, updatedAfterPin: r.latestVersion > r.pinnedVersion }));
  }
  listTicketDocumentPins(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ): T.TicketDocumentPinRecord[] | null {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) return null;
    return this.#listTicketDocumentPinsUnchecked(projectKey, ticketKey);
  }
  pinTicketDocuments(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    pins?: readonly T.DocumentPinInput[],
    pinnedBy?: string,
  ): T.PinTicketDocumentsResult {
    return this.transaction((): T.PinTicketDocumentsResult => {
      if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) {
        return { ok: false, reason: "not_found" };
      }
      const targetPins =
        pins === undefined
          ? this.#all<T.DocumentPinInput>(
              "SELECT d.id documentId,d.latest_version version FROM document_ticket_links l JOIN documents d ON d.id=l.document_id AND d.project_key=l.project_key WHERE l.project_key=? AND l.ticket_key=?",
              projectKey,
              ticketKey,
            )
          : pins;
      if (pins !== undefined) {
        for (const pin of pins) {
          const linked = this.#get<{ ok: number }>(
            "SELECT 1 ok FROM document_ticket_links WHERE project_key=? AND ticket_key=? AND document_id=?",
            projectKey,
            ticketKey,
            pin.documentId,
          );
          if (!linked) return { ok: false, reason: "not_linked", documentId: pin.documentId };
          const ver = this.#get<{ ok: number }>(
            "SELECT 1 ok FROM document_versions WHERE document_id=? AND version=?",
            pin.documentId,
            pin.version,
          );
          if (!ver) {
            return {
              ok: false,
              reason: "version_not_found",
              documentId: pin.documentId,
              version: pin.version,
            };
          }
        }
      }
      this.#chg(
        "DELETE FROM document_ticket_pins WHERE project_key=? AND ticket_key=?",
        projectKey,
        ticketKey,
      );
      const actor = pinnedBy ?? scope.userId;
      const now = this.#ts();
      for (const pin of targetPins) {
        this.#chg(
          "INSERT INTO document_ticket_pins (project_key,ticket_key,document_id,pinned_version,pinned_by,pinned_at) VALUES (?,?,?,?,?,?) ON CONFLICT(project_key,ticket_key,document_id) DO UPDATE SET pinned_version=excluded.pinned_version,pinned_by=excluded.pinned_by,pinned_at=excluded.pinned_at",
          projectKey,
          ticketKey,
          pin.documentId,
          pin.version,
          actor,
          now,
        );
      }
      return { ok: true, pins: this.#listTicketDocumentPinsUnchecked(projectKey, ticketKey) };
    });
  }
  releaseTicketDocumentPins(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
  ): T.ReleaseTicketDocumentPinsResult {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) {
      return { ok: false, reason: "not_found" };
    }
    const released = this.#chg(
      "DELETE FROM document_ticket_pins WHERE project_key=? AND ticket_key=?",
      projectKey,
      ticketKey,
    );
    return { ok: true, released };
  }
  getTicketPinnedDocumentVersion(
    scope: DocumentScope,
    projectKey: string,
    ticketKey: string,
    documentId: string,
    version?: number,
  ): T.GetTicketPinnedDocumentVersionResult {
    if (!isVisibleInScope(scope, { projectKey }) || !this.getProject(projectKey)) {
      return { ok: false, reason: "not_found" };
    }
    type PinRow = Omit<T.TicketDocumentPinRecord, "updatedAfterPin">;
    const pinRow = this.#get<PinRow>(
      `SELECT ${DTP_SELECT} FROM document_ticket_pins p JOIN documents d ON d.id=p.document_id AND d.project_key=p.project_key WHERE p.project_key=? AND p.ticket_key=? AND p.document_id=?`,
      projectKey,
      ticketKey,
      documentId,
    );
    if (!pinRow) return { ok: false, reason: "not_found" };
    const targetVersion = version ?? pinRow.pinnedVersion;
    if (targetVersion !== pinRow.pinnedVersion) {
      return { ok: false, reason: "version_not_found", documentId, version: targetVersion };
    }
    const document = this.getDocument(scope, documentId, projectKey);
    if (!document) return { ok: false, reason: "not_found" };
    const ver = this.#get<T.DocumentVersionRecord>(
      `SELECT ${VC} FROM document_versions WHERE document_id=? AND version=?`,
      document.id,
      targetVersion,
    );
    if (!ver) {
      return { ok: false, reason: "version_not_found", documentId, version: targetVersion };
    }
    return {
      ok: true,
      pin: { ...pinRow, updatedAfterPin: pinRow.latestVersion > pinRow.pinnedVersion },
      document,
      version: ver,
    };
  }
}
