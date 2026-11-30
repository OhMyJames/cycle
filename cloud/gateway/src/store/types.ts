export type Role = "admin" | "member";
export type UserStatus = "active" | "disabled";

export type User = {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
};

export type AuthSession = {
  id: string;
  userId: string;
  familyId: string;
  refreshTokenHash: string;
  expiresAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type GatewayTokenRecord = {
  id: number;
  userId: string;
  label: string;
  tokenHash: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type AuditLog = {
  id: number;
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  meta: Record<string, unknown>;
  createdAt: string;
};

export type AuditInput = {
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  meta?: Record<string, unknown>;
};

export type UpsertIdentityInput = {
  provider: string;
  subject: string;
  email: string;
  name: string;
  /** Emails (lowercase) that get the admin role; applied idempotently, never demotes. */
  adminEmails: readonly string[];
};

export type RotateRefreshResult =
  | { ok: true; user: User; session: AuthSession }
  | { ok: false; reason: "invalid" | "replay" | "user_inactive" };

export type DisableUserCascadeResult = {
  user: User;
  revokedSessions: number;
  revokedTokens: number;
};

/** Why a guarded user change was refused. */
export type GuardError = "not_found" | "last_admin";

export type UserListFilter = { status?: UserStatus; q?: string };
export type TokenListFilter = { userId?: string; includeRevoked?: boolean };
export type AuditFilter = { userId?: string; action?: string; limit?: number };

export type UserSummary = User & { activeTokenCount: number };

export type Forge = "github" | "gitlab";

/**
 * A Project as cloud keeps it (CYC-610): the itsaplan project it is linked to, its repository, and every other loop
 * setting as one JSON object. `planKey` and `repo.token` are secrets: only the loop reads them, no API returns them.
 */
export type ProjectRecord = {
  /** itsaplan project key (`CYC`, or `<team>.KEY`); also the Loop's `project_key`, so it never changes. */
  key: string;
  name: string;
  planUrl: string;
  planKey: string;
  repo: { forge: Forge; url: string; defaultBranch: string; token: string | null };
  settings: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type ProjectInput = Omit<ProjectRecord, "createdAt" | "updatedAt">;

export type ProjectMember = { userId: string; addedAt: string };

/**
 * Persistence for the gateway. Multi-step operations are single atomic methods so a later PostgreSQL
 * implementation only has to honour the same contract. Timestamps are ISO-8601 strings; `now` is injectable.
 */
export interface GatewayStore {
  close(): void;

  getUserById(id: string): User | null;
  listUsers(filter?: UserListFilter): UserSummary[];
  /** Find or create the user for (provider, subject); refresh email/name/last_seen; grant admin for adminEmails. */
  upsertIdentityUser(input: UpsertIdentityInput): User;
  /** Disabling revokes all the user's sessions and gateway tokens atomically. Refuses to leave zero active admins. */
  setUserStatus(userId: string, status: UserStatus): DisableUserCascadeResult | GuardError;
  setUserRole(userId: string, role: Role): User | GuardError;

  createSession(input: {
    userId: string;
    refreshTokenHash: string;
    expiresAt: string;
    familyId?: string;
  }): AuthSession;
  getSessionByHash(hash: string): AuthSession | null;
  /**
   * Atomic refresh rotation. Unknown/expired/revoked -> invalid. Already rotated -> revoke the whole family
   * (replay). Disabled user -> revoke the family. Otherwise mark the old row rotated and insert the next one.
   */
  rotateRefreshSession(input: {
    refreshTokenHash: string;
    newRefreshTokenHash: string;
    newExpiresAt: string;
  }): RotateRefreshResult;
  /** Revoke the session matching the hash (RFC 7009). Returns it if it existed. */
  revokeSessionByHash(hash: string): AuthSession | null;
  revokeUserSessions(userId: string): number;

  /** Mint a token, revoking the user's other un-revoked tokens with the same label. Returns the revoked count. */
  mintGatewayTokenReplacingLabel(input: {
    userId: string;
    label: string;
    tokenHash: string;
    scopes: string[];
  }): { token: GatewayTokenRecord; revokedCount: number };
  getGatewayTokenByHash(hash: string): GatewayTokenRecord | null;
  touchGatewayToken(id: number): void;
  listGatewayTokens(filter?: TokenListFilter): GatewayTokenRecord[];
  getGatewayToken(id: number): GatewayTokenRecord | null;
  /** Revoke one token; false if missing or already revoked. When userId is given it must own the token. */
  revokeGatewayToken(id: number, userId?: string): boolean;
  revokeUserGatewayTokens(userId: string): number;

  listProjects(): ProjectRecord[];
  getProject(key: string): ProjectRecord | null;
  /** Refuses a key that is already used. */
  createProject(input: ProjectInput): ProjectRecord | "exists";
  /** Replaces everything but the key and `createdAt`. */
  updateProject(input: ProjectInput): ProjectRecord | "not_found";
  /** Removes the Project and its members; the Loop's history (in `loop.db`) is not touched. */
  deleteProject(key: string): boolean;
  listProjectMembers(key: string): ProjectMember[];
  /** Idempotent: adding a member twice is fine. */
  addProjectMember(key: string, userId: string): "ok" | "project_not_found" | "user_not_found";
  removeProjectMember(key: string, userId: string): boolean;
  /** Keys of the Projects that list the user as a member. */
  listProjectKeysOfMember(userId: string): string[];

  addAuditLog(input: AuditInput): void;
  listAuditLogs(filter?: AuditFilter): AuditLog[];
}
