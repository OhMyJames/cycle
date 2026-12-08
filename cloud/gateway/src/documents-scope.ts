import type { GatewayStore, User } from "./store/types.ts";

export type ProjectScope = {
  readonly kind: "project";
  readonly userId: string;
  readonly admin: boolean;
  readonly projectKeys: ReadonlySet<string>;
};

export type PersonalScope = {
  readonly kind: "personal";
  readonly userId: string;
  readonly admin: boolean;
  readonly projectKeys: ReadonlySet<string>;
  readonly ownerUserId: string;
};

export type DocumentScope = ProjectScope | PersonalScope;

export type ScopeTarget =
  | { readonly projectKey: string; readonly ownerUserId?: undefined }
  | { readonly projectKey?: undefined; readonly ownerUserId: string };

export function isVisibleInScope(scope: DocumentScope, target: ScopeTarget): boolean {
  if (target.projectKey !== undefined) {
    if (scope.kind === "personal") return false;
    return scope.admin || scope.projectKeys.has(target.projectKey);
  }
  return scope.kind === "personal" && scope.ownerUserId === target.ownerUserId;
}

export function buildProjectScope(
  store: Pick<GatewayStore, "listProjectKeysOfMember">,
  user: Pick<User, "id" | "role">,
): ProjectScope {
  const admin = user.role === "admin";
  const projectKeys = admin
    ? new Set<string>()
    : new Set<string>(store.listProjectKeysOfMember(user.id));
  return { kind: "project", userId: user.id, admin, projectKeys };
}

export function buildPersonalScope(userId: string, admin = false): PersonalScope {
  return { kind: "personal", userId, admin, projectKeys: new Set<string>(), ownerUserId: userId };
}
