import type { SqliteGatewayStore } from "./sqlite.ts";

export type Role = "admin" | "member";
export type UserStatus = "active" | "disabled";
export type Forge = "github" | "gitlab";
export type GuardError = "not_found" | "last_admin";
type Stamped = { createdAt: string; updatedAt: string };
type UserCore = { id: string; email: string; name: string; role: Role; status: UserStatus };
export type User = Stamped & UserCore & { lastSeenAt: string };
type SessCore = {
  id: string;
  userId: string;
  familyId: string;
  refreshTokenHash: string;
  clientId: string;
};
type SessDates = { expiresAt: string; rotatedAt: string | null; revokedAt: string | null };
export type AuthSession = SessCore & SessDates & { createdAt: string };
export type WebSession = {
  id: string;
  sessionHash: string;
  userId: string;
  csrfToken: string;
  expiresAt: string;
  maxExpiresAt: string;
  createdAt: string;
};
export type WebSessionInput = {
  userId: string;
  sessionHash: string;
  csrfToken: string;
  expiresAt: string;
  maxExpiresAt: string;
};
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
export type ProjectRecord = Stamped &
  ProjCore & { settings: Record<string, unknown>; createdByUserId: string | null };
export type ProjectInput = Omit<ProjectRecord, "createdAt" | "updatedAt" | "createdByUserId"> & {
  createdByUserId?: string | null;
};
export type ProjectMemberDetail = { userId: string; email: string | null; name: string | null };
type RotFail = { ok: false; reason: "invalid" | "replay" | "user_inactive" };
export type RotateRefreshResult = { ok: true; user: User; session: AuthSession } | RotFail;
export type DocumentRecord = {
  id: string;
  projectKey: string;
  path: string;
  createdBy: string;
  createdAt: string;
  latestVersion: number;
};
export type DocumentVersionRecord = {
  documentId: string;
  version: number;
  size: number;
  sha256: string;
  contentType: string;
  createdBy: string;
  sessionId: string | null;
  createdAt: string;
  via: string;
};
export type CreateDocumentInput = {
  id?: string;
  projectKey: string;
  path: string;
  size: number;
  sha256: string;
  contentType?: string;
  createdBy?: string;
  sessionId?: string | null;
  via?: string;
};
export type PrepareDocumentCreateResult =
  | { ok: true; id: string }
  | { ok: false; reason: "not_found" | "exists" | "path_conflict" };
export type CreateDocumentResult =
  | { ok: true; document: DocumentRecord; version: DocumentVersionRecord }
  | { ok: false; reason: "not_found" | "exists" | "path_conflict" };
export type AppendDocumentVersionInput = {
  documentId: string;
  projectKey?: string;
  baseVersion: number;
  size: number;
  sha256: string;
  contentType?: string;
  createdBy?: string;
  sessionId?: string | null;
  via?: string;
};
export type PrepareDocumentVersionResult =
  | { ok: true; document: DocumentRecord; nextVersion: number }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; latestVersion: number };
export type AppendDocumentVersionResult =
  | { ok: true; document: DocumentRecord; version: DocumentVersionRecord }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; latestVersion: number };
export type DocumentTicketLinkRecord = {
  projectKey: string;
  ticketKey: string;
  documentId: string;
  createdBy: string;
  createdAt: string;
};
export type TicketDocumentRecord = DocumentRecord & {
  linkedBy: string;
  linkedAt: string;
};
export type AttachDocumentToTicketResult =
  | { ok: true; link: DocumentTicketLinkRecord; document: DocumentRecord; created: boolean }
  | { ok: false; reason: "not_found" };
export type DetachDocumentFromTicketResult =
  | { ok: true; detached: boolean }
  | { ok: false; reason: "not_found" };
export type CreateTicketDocumentResult =
  | {
      ok: true;
      document: DocumentRecord;
      version: DocumentVersionRecord;
      link: DocumentTicketLinkRecord;
    }
  | { ok: false; reason: "not_found" | "exists" | "path_conflict" };
export type DocumentPinInput = {
  documentId: string;
  version: number;
};
export type TicketDocumentPinRecord = {
  projectKey: string;
  ticketKey: string;
  documentId: string;
  path: string;
  pinnedVersion: number;
  latestVersion: number;
  updatedAfterPin: boolean;
  pinnedBy: string;
  pinnedAt: string;
};
export type PinTicketDocumentsResult =
  | { ok: true; pins: TicketDocumentPinRecord[] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "not_linked"; documentId: string }
  | { ok: false; reason: "version_not_found"; documentId: string; version: number };
export type ReleaseTicketDocumentPinsResult =
  | { ok: true; released: number }
  | { ok: false; reason: "not_found" };
export type GetTicketPinnedDocumentVersionResult =
  | {
      ok: true;
      pin: TicketDocumentPinRecord;
      document: DocumentRecord;
      version: DocumentVersionRecord;
    }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "version_not_found"; documentId: string; version: number };
export type GatewayStore = SqliteGatewayStore;
