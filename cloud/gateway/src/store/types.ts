import type { SqliteGatewayStore } from "./sqlite.ts";

export type Role = "admin" | "member";
export type UserStatus = "active" | "disabled";
export type Forge = "github" | "gitlab";
export type GuardError = "not_found" | "last_admin";
type Stamped = { createdAt: string; updatedAt: string };
type UserCore = { id: string; email: string; name: string; role: Role; status: UserStatus };
export type User = Stamped & UserCore & { lastSeenAt: string };
type SessCore = { id: string; userId: string; familyId: string; refreshTokenHash: string };
type SessDates = { expiresAt: string; rotatedAt: string | null; revokedAt: string | null };
export type AuthSession = SessCore & SessDates & { createdAt: string };
type TokCore = { id: number; userId: string; label: string; tokenHash: string; scopes: string[] };
type TokDates = { createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
export type GatewayTokenRecord = TokCore & TokDates;
type AuditCore = { id: number; actorUserId: string | null; action: string; targetType: string };
export type AuditLog = AuditCore & {
  targetId: string;
  meta: Record<string, unknown>;
  createdAt: string;
};
export type AuditInput = Omit<AuditLog, "id" | "meta" | "createdAt"> & {
  meta?: Record<string, unknown>;
};
export type RepoSpec = { forge: Forge; url: string; defaultBranch: string; token: string | null };
type ProjCore = { key: string; name: string; planUrl: string; planKey: string; repo: RepoSpec };
export type ProjectRecord = Stamped & ProjCore & { settings: Record<string, unknown> };
export type ProjectInput = Omit<ProjectRecord, "createdAt" | "updatedAt">;
export type ProjectMemberDetail = { userId: string; email: string | null; name: string | null };
type RotFail = { ok: false; reason: "invalid" | "replay" | "user_inactive" };
export type RotateRefreshResult = { ok: true; user: User; session: AuthSession } | RotFail;
export type GatewayStore = SqliteGatewayStore;
