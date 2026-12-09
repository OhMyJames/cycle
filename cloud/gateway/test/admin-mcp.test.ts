import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminMcp } from "../src/admin-mcp.ts";
import { createAuthenticator } from "../src/auth.ts";
import { generateSigningKey } from "../src/keys.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const BASE = "https://cycle.test/gateway";
let store: SqliteGatewayStore;
let mcp: ReturnType<typeof createAdminMcp>;

beforeEach(() => {
  store = new SqliteGatewayStore(":memory:");
  mcp = createAdminMcp({
    store,
    auth: createAuthenticator({ store, key: generateSigningKey(), baseUrl: BASE }),
  });
});
afterEach(() => store.close());

const mk = (sub: string, adminEmails: string[] = []) =>
  store.upsertIdentityUser({
    provider: "authentik",
    subject: sub,
    email: `${sub}@x.io`,
    name: sub,
    adminEmails,
  });

let n = 0;
const gwToken = (userId: string, label = "env") => {
  const token = `cyc_gw_test${n++}`;
  const { token: rec } = store.mintGatewayTokenReplacingLabel({
    userId,
    label,
    tokenHash: sha256Hex(token),
    scopes: [],
  });
  return { token, id: rec.id };
};

const rpc = (bearer: string | undefined, body: unknown, method = "POST") =>
  mcp.handle(
    new Request(`${BASE}/mcp`, {
      method,
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: method === "POST" ? JSON.stringify(body) : null,
    }),
    "/mcp",
  ) as Promise<Response>;

type RpcBody = {
  result: {
    serverInfo: { name: string };
    capabilities: unknown;
    tools: { name: string; inputSchema: { type: string } }[];
  };
  error: { code: number };
};
let id = 0;
const call = async (bearer: string, name: string, args: unknown = {}) => {
  const res = await rpc(bearer, {
    jsonrpc: "2.0",
    id: ++id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return {
    isError: body.result.isError === true,
    data: JSON.parse(body.result.content[0]?.text ?? "null") as Record<string, unknown> & {
      users: { id: string; activeTokenCount: number }[];
      tokens: unknown[];
      logs: { actorUserId: string }[];
      revokedSessions: number;
      revokedTokens: number;
    },
  };
};

describe("access control", () => {
  test("401 unauthenticated, member sees only project tools and gets 403 on admin tools", async () => {
    const member = mk("m");
    const t = gwToken(member.id);
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await rpc(undefined, list)).status).toBe(401);
    const res = await rpc(t.token, list);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RpcBody;
    expect(body.result.tools.map((x) => x.name).sort()).toEqual([
      "create_project",
      "delete_project",
      "update_project",
    ]);
    expect(JSON.stringify(body)).not.toContain("list_users");
    const callAdmin = await rpc(t.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_users", arguments: {} },
    });
    expect(callAdmin.status).toBe(403);
  });

  test("non-POST is 405, non-/mcp path is null", async () => {
    expect((await rpc("x", {}, "GET")).status).toBe(405);
    expect(await mcp.handle(new Request(`${BASE}/x`), "/x")).toBeNull();
  });

  test("403 when an admin's loop:executor token is used on /mcp", async () => {
    const admin = mk("a", ["a@x.io"]);
    const execToken = "cyc_gw_admin_exec_for_mcp";
    store.mintGatewayTokenReplacingLabel({
      userId: admin.id,
      label: "mac-mini",
      tokenHash: sha256Hex(execToken),
      scopes: ["loop:executor"],
    });
    const listRes = await rpc(execToken, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes.status).toBe(403);
    expect(await listRes.text()).not.toContain("list_users");
    const callRes = await rpc(execToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "mint_executor_token", arguments: { label: "escalated" } },
    });
    expect(callRes.status).toBe(403);
  });
});

describe("protocol", () => {
  test("initialize, initialized, ping, tools/list, unknown method", async () => {
    const admin = mk("a", ["a@x.io"]);
    const { token } = gwToken(admin.id);
    const init = (await (
      await rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    ).json()) as RpcBody;
    expect(init.result.serverInfo.name).toBe("cycle-gateway-admin");
    expect(init.result.capabilities).toEqual({ tools: {} });
    const note = await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    expect(
      (
        (await (await rpc(token, { jsonrpc: "2.0", id: 2, method: "ping" })).json()) as {
          result: unknown;
        }
      ).result,
    ).toEqual({});
    const list = (await (
      await rpc(token, { jsonrpc: "2.0", id: 3, method: "tools/list" })
    ).json()) as RpcBody;
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(
      [
        "add_project_member",
        "create_project",
        "delete_project",
        "list_audit_logs",
        "list_executors",
        "list_projects",
        "list_tokens",
        "list_users",
        "mint_executor_token",
        "remove_project_member",
        "revoke_token",
        "revoke_user_tokens",
        "set_user_role",
        "set_user_status",
        "update_project",
      ].sort(),
    );
    expect(list.result.tools[0]?.inputSchema.type).toBe("object");
    const bad = (await (
      await rpc(token, { jsonrpc: "2.0", id: 4, method: "nope" })
    ).json()) as RpcBody;
    expect(bad.error.code).toBe(-32601);
    expect((await rpc(token, "garbage")).status).toBe(400);
  });
});

describe("tools", () => {
  test("list_users with filters and token counts", async () => {
    const admin = mk("a", ["a@x.io"]);
    const m = mk("m");
    gwToken(m.id);
    const { token } = gwToken(admin.id, "adm");
    const all = (await call(token, "list_users")).data.users;
    expect(all).toHaveLength(2);
    expect(all.find((u) => u.id === m.id)?.activeTokenCount).toBe(1);
    expect((await call(token, "list_users", { q: "m@" })).data.users).toHaveLength(1);
    expect((await call(token, "list_users", { status: "disabled" })).data.users).toHaveLength(0);
  });

  test("set_user_status disables with cascade, audits, and guards the last admin", async () => {
    const admin = mk("a", ["a@x.io"]);
    const m = mk("m");
    const mt = gwToken(m.id);
    store.createSession({
      userId: m.id,
      refreshTokenHash: "h1",
      expiresAt: new Date(Date.now() + 1e6).toISOString(),
    });
    const { token } = gwToken(admin.id, "adm");

    const r = await call(token, "set_user_status", { userId: m.id, status: "disabled" });
    expect(r.isError).toBe(false);
    expect(r.data.revokedSessions).toBe(1);
    expect(r.data.revokedTokens).toBe(1);
    expect(store.getGatewayTokenByHash(sha256Hex(mt.token))?.revokedAt).not.toBeNull();
    expect(store.getSessionByHash("h1")?.revokedAt).not.toBeNull();
    expect(store.listAuditLogs({ action: "user.status_set" })).toHaveLength(1);

    const self = await call(token, "set_user_status", { userId: admin.id, status: "disabled" });
    expect(self.isError).toBe(true);
    expect(store.getUserById(admin.id)?.status).toBe("active");

    expect((await call(token, "set_user_status", { userId: m.id, status: "active" })).isError).toBe(
      false,
    );
    expect(
      (await call(token, "set_user_status", { userId: "nope", status: "active" })).isError,
    ).toBe(true);
  });

  test("set_user_role promotes, demotes, and refuses the last admin", async () => {
    const admin = mk("a", ["a@x.io"]);
    const m = mk("m");
    const { token } = gwToken(admin.id, "adm");
    expect((await call(token, "set_user_role", { userId: admin.id, role: "member" })).isError).toBe(
      true,
    );
    expect((await call(token, "set_user_role", { userId: m.id, role: "admin" })).isError).toBe(
      false,
    );
    expect(store.getUserById(m.id)?.role).toBe("admin");
    expect((await call(token, "set_user_role", { userId: admin.id, role: "member" })).isError).toBe(
      false,
    );
    expect(store.listAuditLogs({ action: "user.role_set" })).toHaveLength(2);
  });

  test("list_tokens never leaks hashes; revoke_token and revoke_user_tokens work", async () => {
    const admin = mk("a", ["a@x.io"]);
    const m = mk("m");
    const t1 = gwToken(m.id, "one");
    gwToken(m.id, "two");
    const { token } = gwToken(admin.id, "adm");

    const listed = await call(token, "list_tokens", { userId: m.id });
    expect(listed.data.tokens).toHaveLength(2);
    expect(JSON.stringify(listed.data)).not.toContain("tokenHash");
    expect(JSON.stringify(listed.data)).not.toContain("cyc_gw_");

    expect((await call(token, "revoke_token", { tokenId: t1.id })).isError).toBe(false);
    expect((await call(token, "revoke_token", { tokenId: t1.id })).isError).toBe(true);
    expect((await call(token, "list_tokens", { userId: m.id })).data.tokens).toHaveLength(1);
    expect(
      (await call(token, "list_tokens", { userId: m.id, includeRevoked: true })).data.tokens,
    ).toHaveLength(2);

    store.createSession({
      userId: m.id,
      refreshTokenHash: "h2",
      expiresAt: new Date(Date.now() + 1e6).toISOString(),
    });
    const all = await call(token, "revoke_user_tokens", { userId: m.id });
    expect(all.data.revokedTokens).toBe(1);
    expect(all.data.revokedSessions).toBe(1);
    expect((await call(token, "revoke_user_tokens", { userId: "nope" })).isError).toBe(true);
    expect(store.listAuditLogs({ action: "token.revoked" })).toHaveLength(1);
    expect(store.listAuditLogs({ action: "user.tokens_revoked" })).toHaveLength(1);
  });

  test("list_audit_logs filters and caps limit; invalid args are tool errors", async () => {
    const admin = mk("a", ["a@x.io"]);
    const m = mk("m");
    const { token } = gwToken(admin.id, "adm");
    await call(token, "set_user_role", { userId: m.id, role: "admin" });
    const logs = (await call(token, "list_audit_logs", { action: "user.role_set" })).data.logs;
    expect(logs).toHaveLength(1);
    expect(logs[0]?.actorUserId).toBe(admin.id);
    expect((await call(token, "list_audit_logs", { limit: 500 })).isError).toBe(true);
    expect((await call(token, "list_audit_logs", { userId: admin.id })).data.logs).toHaveLength(1);
    expect((await call(token, "set_user_role", { userId: m.id, role: "root" })).isError).toBe(true);
    const unknown = (await (
      await rpc(token, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "nope" },
      })
    ).json()) as RpcBody;
    expect(unknown.error.code).toBe(-32602);
  });

  test("mint_executor_token mints, replaces by label, audits without leaking secrets, and rejects non-admins", async () => {
    const admin = mk("a", ["a@x.io"]);
    const member = mk("m");
    const adminTok = gwToken(admin.id, "adm");
    const memberTok = gwToken(member.id, "mem");

    // Non-admin is refused with 403 for both tools.
    expect(
      (
        await rpc(memberTok.token, {
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: { name: "mint_executor_token", arguments: { label: "mac-mini" } },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await rpc(memberTok.token, {
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: { name: "list_executors", arguments: {} },
        })
      ).status,
    ).toBe(403);

    // Invalid labels fail validation.
    expect((await call(adminTok.token, "mint_executor_token", { label: "   " })).isError).toBe(
      true,
    );
    expect(
      (await call(adminTok.token, "mint_executor_token", { label: "x".repeat(101) })).isError,
    ).toBe(true);

    // Mint first executor token.
    const first = await call(adminTok.token, "mint_executor_token", { label: "mac-mini" });
    expect(first.isError).toBe(false);
    const firstToken = first.data.token as string;
    const firstId = first.data.id as number;
    expect(firstToken).toMatch(/^cyc_gw_[A-Za-z0-9_-]{43}$/);
    expect(first.data.label).toBe("mac-mini");
    expect(first.data.scopes).toEqual(["loop:executor"]);
    expect(first.data.replaced).toBe(0);
    const storedFirst = store.getGatewayToken(firstId);
    expect(storedFirst?.tokenHash).toBe(sha256Hex(firstToken));
    expect(storedFirst?.scopes).toEqual(["loop:executor"]);
    expect(storedFirst?.userId).toBe(admin.id);

    // Minting again with the same label replaces the previous executor token.
    const second = await call(adminTok.token, "mint_executor_token", { label: "mac-mini" });
    expect(second.isError).toBe(false);
    const secondToken = second.data.token as string;
    const secondId = second.data.id as number;
    expect(secondId).not.toBe(firstId);
    expect(secondToken).not.toBe(firstToken);
    expect(second.data.replaced).toBe(1);
    expect(store.getGatewayToken(firstId)?.revokedAt).not.toBeNull();
    expect(store.getGatewayToken(secondId)?.revokedAt).toBeNull();

    // Audit logs record both mints without leaking plaintext tokens.
    const logs = store.listAuditLogs({ action: "token.executor_minted" });
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.actorUserId === admin.id)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(firstToken);
    expect(JSON.stringify(logs)).not.toContain(secondToken);
  });

  test("list_executors filters to loop:executor tokens, tracks eligibility and connection status, and never leaks secrets", async () => {
    const admin1 = mk("a1", ["a1@x.io"]);
    const admin2 = mk("a2", ["a2@x.io"]);
    const a1Tok = gwToken(admin1.id, "adm1");
    const a2Tok = gwToken(admin2.id, "adm2");

    const connected: { tokenId: number; connectedAt: string }[] = [];
    const wiredMcp = createAdminMcp({
      store,
      auth: createAuthenticator({ store, key: generateSigningKey(), baseUrl: BASE }),
      listConnectedExecutors: () => connected,
    });
    const callWired = async (bearer: string, name: string, args: unknown = {}) => {
      const res = (await wiredMcp.handle(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        "/mcp",
      )) as Response;
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: { content: { text: string }[]; isError?: boolean };
      };
      return {
        isError: body.result.isError === true,
        data: JSON.parse(body.result.content[0]?.text ?? "null") as {
          executors: {
            id: number;
            userId: string;
            ownerEmail: string | null;
            ownerRole: string | null;
            ownerStatus: string | null;
            eligible: boolean;
            label: string;
            scopes: string[];
            revokedAt: string | null;
            connected: boolean;
            connectedAt?: string;
          }[];
          id?: number;
          token?: string;
        },
      };
    };

    const minted1 = await callWired(a1Tok.token, "mint_executor_token", { label: "mac-mini" });
    const minted2 = await callWired(a2Tok.token, "mint_executor_token", { label: "linux-box" });
    const id1 = minted1.data.id as number;
    const id2 = minted2.data.id as number;
    connected.push({ tokenId: id1, connectedAt: "2026-11-30T00:00:00.000Z" });

    // Only executor tokens appear (adm1 & adm2 normal tokens are excluded).
    const active = await callWired(a1Tok.token, "list_executors", {});
    expect(active.isError).toBe(false);
    expect(active.data.executors).toHaveLength(2);
    expect(JSON.stringify(active.data)).not.toContain("tokenHash");
    expect(JSON.stringify(active.data)).not.toContain("cyc_gw_");

    const e1 = active.data.executors.find((e) => e.id === id1);
    const e2 = active.data.executors.find((e) => e.id === id2);
    expect(e1).toMatchObject({
      id: id1,
      userId: admin1.id,
      ownerEmail: "a1@x.io",
      ownerRole: "admin",
      ownerStatus: "active",
      eligible: true,
      label: "mac-mini",
      scopes: ["loop:executor"],
      connected: true,
      connectedAt: "2026-11-30T00:00:00.000Z",
    });
    expect(e2).toMatchObject({
      id: id2,
      userId: admin2.id,
      ownerEmail: "a2@x.io",
      ownerRole: "admin",
      ownerStatus: "active",
      eligible: true,
      label: "linux-box",
      scopes: ["loop:executor"],
      connected: false,
    });

    // Demoting admin2 marks their executor token as not eligible.
    store.setUserRole(admin2.id, "member");
    const afterDemote = await callWired(a1Tok.token, "list_executors", {});
    expect(afterDemote.data.executors.find((e) => e.id === id2)?.eligible).toBe(false);

    // Revoking id2 hides it by default, shows it with includeRevoked: true.
    store.revokeGatewayToken(id2);
    expect((await callWired(a1Tok.token, "list_executors", {})).data.executors).toHaveLength(1);
    const withRevoked = await callWired(a1Tok.token, "list_executors", { includeRevoked: true });
    expect(withRevoked.data.executors).toHaveLength(2);
    expect(withRevoked.data.executors.find((e) => e.id === id2)?.revokedAt).not.toBeNull();
  });
});
