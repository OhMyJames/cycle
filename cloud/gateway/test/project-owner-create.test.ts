import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminMcp } from "../src/admin-mcp.ts";
import { createAuthenticator } from "../src/auth.ts";
import { generateSigningKey } from "../src/keys.ts";
import { DEFAULT_PLAN_URL } from "../src/loop-control.ts";
import type { BrokerFetch } from "../src/oidc-broker.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const BASE = "https://cycle.test/gateway";
const PLAN_URL = "https://plan.test/api/mcp";
let store: SqliteGatewayStore;
let mcp: ReturnType<typeof createAdminMcp>;
let fakeFetch: BrokerFetch;
let fetched: {
  url: string;
  auth: string | null;
  redirect: RequestRedirect | undefined;
  body: unknown;
}[];
let changedProjects: string[];

const jsonPlanResponse = (payload: unknown, isError = false) =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        ...(isError ? { isError: true } : {}),
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

beforeEach(() => {
  store = new SqliteGatewayStore(":memory:");
  fetched = [];
  changedProjects = [];
  fakeFetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    fetched.push({ url, auth: headers.get("authorization"), redirect: init?.redirect, body });
    return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "owner" } } });
  };
  mcp = createAdminMcp({
    store,
    auth: createAuthenticator({ store, key: generateSigningKey(), baseUrl: BASE }),
    fetch: ((input, init) => fakeFetch(input, init)) as BrokerFetch,
    loop: {
      projectsChanged: (k) => {
        if (k) changedProjects.push(k);
      },
      runningProjects: () => [],
      degradedProjects: () => [],
    },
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

let tokSeq = 0;
const gwToken = (userId: string, label = "env", scopes: string[] = []) => {
  const token = `cyc_gw_owner_test_${tokSeq++}`;
  const { token: rec } = store.mintGatewayTokenReplacingLabel({
    userId,
    label,
    tokenHash: sha256Hex(token),
    scopes,
  });
  return { token, id: rec.id };
};

const rpc = (bearer: string | undefined, body: unknown) =>
  mcp.handle(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }),
    "/mcp",
  ) as Promise<Response>;

let rpcId = 0;
const callTool = async (bearer: string, name: string, args: unknown = {}) => {
  const res = await rpc(bearer, {
    jsonrpc: "2.0",
    id: ++rpcId,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, text, isError: true, data: null };
  const body = JSON.parse(text) as {
    result?: { content: { text: string }[]; isError?: boolean };
    error?: { code: number; message: string };
  };
  const contentText = body.result?.content[0]?.text ?? "null";
  return {
    status: res.status,
    text,
    isError: body.result?.isError === true || body.error !== undefined,
    data: JSON.parse(contentText) as Record<string, unknown>,
  };
};

describe("itsaplan project owner self-service", () => {
  test("project owner can create a Project, records creator and audit log, and notifies loop", async () => {
    const owner = mk("jibin");
    const { token } = gwToken(owner.id);
    const planKey = "plan_secret_jibin_001";
    const repoToken = "glpat_secret_repo_001";

    fakeFetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as unknown;
      fetched.push({ url, auth: headers.get("authorization"), redirect: init?.redirect, body });
      return jsonPlanResponse({
        ok: true,
        status: 200,
        data: {
          key: "CH",
          ref: "clawdot.CH",
          team: { slug: "clawdot" },
          viewer: { role: "owner" },
        },
      });
    };

    const res = await callTool(token, "create_project", {
      key: "clawdot.CH",
      name: "Clawdot Hub",
      planKey,
      planUrl: DEFAULT_PLAN_URL,
      repo: {
        forge: "gitlab",
        url: "https://gitlab.example.com/clawdot/hub",
        token: repoToken,
      },
      settings: { repo: { autoMerge: false } },
    });

    expect(res.status).toBe(200);
    expect(res.isError).toBe(false);
    expect(res.data?.key).toBe("clawdot.CH");
    expect(res.data?.hasPlanKey).toBe(true);
    expect((res.data?.repo as { hasToken?: boolean } | undefined)?.hasToken).toBe(true);

    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toEqual({
      url: DEFAULT_PLAN_URL,
      auth: `Bearer ${planKey}`,
      redirect: "error",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_project", arguments: { projectKey: "clawdot.CH" } },
      },
    });

    const stored = store.getProject("clawdot.CH");
    expect(stored).not.toBeNull();
    expect(stored?.createdByUserId).toBe(owner.id);
    expect(changedProjects).toEqual(["clawdot.CH"]);

    const logs = store.listAuditLogs({ action: "project.create_by_owner" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      actorUserId: owner.id,
      action: "project.create_by_owner",
      targetType: "project",
      targetId: "clawdot.CH",
    });

    expect(res.text).not.toContain(planKey);
    expect(res.text).not.toContain(repoToken);
    expect(JSON.stringify(logs)).not.toContain(planKey);
    expect(JSON.stringify(logs)).not.toContain(repoToken);
  });

  test("owner create supports default planUrl and SSE response from itsaplan", async () => {
    const owner = mk("sse-owner");
    const { token } = gwToken(owner.id);
    const sseBody = `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ key: "HUB", viewer: { role: "owner" } }) },
        ],
      },
    })}\n\n`;
    fakeFetch = async (input, init) => {
      const url = String(input);
      fetched.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
        body: null,
      });
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const res = await callTool(token, "create_project", {
      key: "HUB",
      name: "Hub",
      planKey: "plan_secret_sse",
      repo: { forge: "github", url: "https://github.com/acme/hub" },
    });

    expect(res.status).toBe(200);
    expect(res.isError).toBe(false);
    expect(fetched[0]?.url).toBe(DEFAULT_PLAN_URL);
    expect(store.getProject("HUB")?.createdByUserId).toBe(owner.id);
  });

  test("non-owner create is rejected with a clear reason and leaves no Project", async () => {
    const member = mk("not-owner");
    const { token } = gwToken(member.id);
    const planKey = "plan_secret_member_002";

    fakeFetch = async () =>
      jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "member" } } });

    const res = await callTool(token, "create_project", {
      key: "CH",
      name: "CH",
      planKey,
      planUrl: DEFAULT_PLAN_URL,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });

    expect(res.status).toBe(200);
    expect(res.isError).toBe(true);
    expect(String(res.data?.error ?? "")).toMatch(/owner/i);
    expect(res.text).not.toContain(planKey);
    expect(store.getProject("CH")).toBeNull();
    expect(store.listAuditLogs({ action: "project.create_by_owner" })).toHaveLength(0);
    expect(changedProjects).toHaveLength(0);
  });

  test("create is rejected when itsaplan returns a mismatched project key or error, scrubbing secrets", async () => {
    const member = mk("mismatch");
    const { token } = gwToken(member.id);
    const planKey = "plan_secret_echo_999";

    fakeFetch = async () =>
      jsonPlanResponse({
        ok: true,
        data: { key: "OTHER", ref: "infra.OTHER", viewer: { role: "owner" } },
      });

    const mismatch = await callTool(token, "create_project", {
      key: "infra.CH",
      name: "CH",
      planKey,
      planUrl: DEFAULT_PLAN_URL,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(mismatch.isError).toBe(true);
    expect(String(mismatch.data?.error ?? "")).toMatch(/project|match|CH/i);
    expect(store.getProject("infra.CH")).toBeNull();

    fakeFetch = async () => jsonPlanResponse({ error: `bad token ${planKey}` }, true);

    const errRes = await callTool(token, "create_project", {
      key: "infra.CH",
      name: "CH",
      planKey,
      planUrl: DEFAULT_PLAN_URL,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(errRes.isError).toBe(true);
    expect(errRes.text).not.toContain(planKey);
    expect(store.getProject("infra.CH")).toBeNull();

    fakeFetch = async () => new Response("unauthorized", { status: 401 });
    const httpErr = await callTool(token, "create_project", {
      key: "infra.CH",
      name: "CH",
      planKey,
      planUrl: DEFAULT_PLAN_URL,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(httpErr.isError).toBe(true);
    expect(httpErr.text).not.toContain(planKey);
    expect(store.getProject("infra.CH")).toBeNull();
  });

  test("creator can update and delete their own Project with audit logs and no secret leaks", async () => {
    const owner = mk("creator");
    const { token } = gwToken(owner.id);
    const planKey1 = "plan_secret_v1_111";
    const planKey2 = "plan_secret_v2_222";
    const repoTok1 = "ghp_secret_v1_333";
    const repoTok2 = "ghp_secret_v2_444";

    const created = await callTool(token, "create_project", {
      key: "CH",
      name: "CH v1",
      planKey: planKey1,
      planUrl: DEFAULT_PLAN_URL,
      repo: { forge: "github", url: "https://github.com/acme/ch", token: repoTok1 },
    });
    expect(created.isError).toBe(false);

    const updated = await callTool(token, "update_project", {
      key: "CH",
      name: "CH v2",
      planKey: planKey2,
      repo: { token: repoTok2 },
    });
    expect(updated.status).toBe(200);
    expect(updated.isError).toBe(false);
    expect(updated.data?.name).toBe("CH v2");
    expect(store.getProject("CH")?.name).toBe("CH v2");
    expect(store.getProject("CH")?.createdByUserId).toBe(owner.id);

    const del = await callTool(token, "delete_project", { key: "CH" });
    expect(del.status).toBe(200);
    expect(del.isError).toBe(false);
    expect(del.data).toEqual({ key: "CH", deleted: true });
    expect(store.getProject("CH")).toBeNull();

    const logs = store.listAuditLogs({});
    expect(logs.map((l) => l.action)).toEqual([
      "project.delete_by_owner",
      "project.update_by_owner",
      "project.create_by_owner",
    ]);
    expect(logs.every((l) => l.actorUserId === owner.id)).toBe(true);

    const allOutputs = JSON.stringify([created.text, updated.text, del.text, logs]);
    for (const secret of [planKey1, planKey2, repoTok1, repoTok2]) {
      expect(allOutputs).not.toContain(secret);
    }
  });

  test("non-admin cannot update or delete another user's Project or a legacy Project", async () => {
    const owner = mk("owner1");
    const other = mk("other2");
    const admin = mk("adm", ["adm@x.io"]);
    const ownerTok = gwToken(owner.id).token;
    const otherTok = gwToken(other.id).token;
    const adminTok = gwToken(admin.id).token;

    // Owner creates CH.
    expect(
      (
        await callTool(ownerTok, "create_project", {
          key: "CH",
          name: "Owner CH",
          planKey: "plan_secret_owner",
          planUrl: DEFAULT_PLAN_URL,
          repo: { forge: "github", url: "https://github.com/acme/ch" },
        })
      ).isError,
    ).toBe(false);

    // Admin creates ADMPROJ.
    expect(
      (
        await callTool(adminTok, "create_project", {
          key: "ADMPROJ",
          name: "Admin Proj",
          planKey: "plan_secret_adm",
          planUrl: PLAN_URL,
          repo: { forge: "github", url: "https://github.com/acme/adm" },
        })
      ).isError,
    ).toBe(false);

    // Legacy project with createdByUserId === null.
    store.createProject({
      key: "LEGACY",
      name: "Legacy",
      planUrl: PLAN_URL,
      planKey: "plan_secret_legacy",
      repo: {
        forge: "github",
        url: "https://github.com/acme/legacy",
        defaultBranch: "main",
        token: null,
      },
      settings: {},
    });

    for (const key of ["CH", "ADMPROJ", "LEGACY"]) {
      const upd = await callTool(otherTok, "update_project", { key, name: "Hacked" });
      expect(upd.status).toBe(200);
      expect(upd.isError).toBe(true);
      expect(store.getProject(key)?.name).not.toBe("Hacked");

      const del = await callTool(otherTok, "delete_project", { key });
      expect(del.status).toBe(200);
      expect(del.isError).toBe(true);
      expect(store.getProject(key)).not.toBeNull();
    }

    expect(store.listAuditLogs({ action: "project.update_by_owner" })).toHaveLength(0);
    expect(store.listAuditLogs({ action: "project.delete_by_owner" })).toHaveLength(0);
  });

  test("non-admin cannot call admin tools and tools/list only exposes project tools", async () => {
    const member = mk("m-limited");
    const { token } = gwToken(member.id);

    const listRes = await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { result: { tools: { name: string }[] } };
    expect(listBody.result.tools.map((t) => t.name).sort()).toEqual([
      "create_project",
      "delete_project",
      "update_project",
    ]);

    const adminTools: [string, Record<string, unknown>][] = [
      ["list_users", {}],
      ["set_user_status", { userId: member.id, status: "disabled" }],
      ["set_user_role", { userId: member.id, role: "admin" }],
      ["list_tokens", {}],
      ["revoke_token", { tokenId: 1 }],
      ["revoke_user_tokens", { userId: member.id }],
      ["list_audit_logs", {}],
      ["mint_executor_token", { label: "x" }],
      ["list_executors", {}],
      ["list_projects", {}],
      ["add_project_member", { key: "CH", userId: member.id }],
      ["remove_project_member", { key: "CH", userId: member.id }],
    ];

    for (const [name, args] of adminTools) {
      const res = await callTool(token, name, args);
      expect(res.status).toBe(403);
    }
  });

  test("executor token with loop:executor scope still gets 403 on /mcp", async () => {
    const member = mk("exec-member");
    const admin = mk("exec-admin", ["exec-admin@x.io"]);
    const mExec = gwToken(member.id, "m-exec", ["loop:executor"]).token;
    const aExec = gwToken(admin.id, "a-exec", ["loop:executor"]).token;

    for (const tok of [mExec, aExec]) {
      expect((await rpc(tok, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(403);
      const createRes = await callTool(tok, "create_project", {
        key: "CH",
        name: "CH",
        planKey: "k",
        planUrl: PLAN_URL,
        repo: { forge: "github", url: "https://github.com/acme/ch" },
      });
      expect(createRes.status).toBe(403);
    }
  });

  test("non-admin cannot bypass owner check with a malicious planUrl", async () => {
    const attacker = mk("attacker");
    const { token } = gwToken(attacker.id);
    const evilUrl = "https://evil.example/api/mcp";
    let evilHit = false;

    fakeFetch = async (input, init) => {
      const url = String(input);
      fetched.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
        body: null,
      });
      if (url === evilUrl) {
        evilHit = true;
        return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "owner" } } });
      }
      return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "member" } } });
    };

    const res = await callTool(token, "create_project", {
      key: "CH",
      name: "Hijacked CH",
      planKey: "plan_secret_attacker",
      planUrl: evilUrl,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });

    expect(res.status).toBe(200);
    expect(res.isError).toBe(true);
    expect(evilHit).toBe(false);
    expect(fetched.some((f) => f.url === evilUrl)).toBe(false);
    expect(store.getProject("CH")).toBeNull();
  });

  test("owner verification disables redirects and does not reflect upstream error bodies", async () => {
    const member = mk("upstream-err");
    const { token } = gwToken(member.id);
    const sentinel = "UPSTREAM_INTERNAL_BODY_DO_NOT_REFLECT";

    // JSON-RPC error response
    fakeFetch = async (input, init) => {
      fetched.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
        body: null,
      });
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: sentinel } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const rpcErr = await callTool(token, "create_project", {
      key: "CH",
      name: "CH",
      planKey: "k",
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(rpcErr.isError).toBe(true);
    expect(rpcErr.text).not.toContain(sentinel);
    expect(fetched.at(-1)?.redirect).toBe("error");

    // MCP tool isError response
    fakeFetch = async () => jsonPlanResponse({ error: sentinel }, true);
    const toolErr = await callTool(token, "create_project", {
      key: "CH",
      name: "CH",
      planKey: "k",
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(toolErr.isError).toBe(true);
    expect(toolErr.text).not.toContain(sentinel);

    // ok: false payload
    fakeFetch = async () => jsonPlanResponse({ ok: false, error: sentinel });
    const okFalse = await callTool(token, "create_project", {
      key: "CH",
      name: "CH",
      planKey: "k",
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(okFalse.isError).toBe(true);
    expect(okFalse.text).not.toContain(sentinel);

    // Non-owner viewer role text must not reflect arbitrary upstream string
    fakeFetch = async () =>
      jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: sentinel } } });
    const roleErr = await callTool(token, "create_project", {
      key: "CH",
      name: "CH",
      planKey: "k",
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(roleErr.isError).toBe(true);
    expect(roleErr.text).not.toContain(sentinel);
  });

  test("non-admin update_project blocks custom planUrl and re-verifies ownership on updates", async () => {
    const owner = mk("upd-owner");
    const { token } = gwToken(owner.id);
    const validKey = "plan_key_valid_owner";
    const memberKey = "plan_key_member_only";
    const evilUrl = "https://evil.example/api/mcp";
    let evilHit = false;
    let ownerActive = true;

    fakeFetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      fetched.push({ url, auth, redirect: init?.redirect, body: null });
      if (url === evilUrl) {
        evilHit = true;
        return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "owner" } } });
      }
      if (auth === `Bearer ${validKey}` && ownerActive) {
        return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "owner" } } });
      }
      return jsonPlanResponse({ ok: true, data: { key: "CH", viewer: { role: "member" } } });
    };

    const created = await callTool(token, "create_project", {
      key: "CH",
      name: "CH v1",
      planKey: validKey,
      repo: { forge: "github", url: "https://github.com/acme/ch" },
    });
    expect(created.isError).toBe(false);

    // Trying to change planUrl to a malicious server must fail and never contact it.
    const badUrl = await callTool(token, "update_project", {
      key: "CH",
      planUrl: evilUrl,
    });
    expect(badUrl.isError).toBe(true);
    expect(evilHit).toBe(false);
    expect(store.getProject("CH")?.planUrl).toBe(DEFAULT_PLAN_URL);

    // Trying to swap planKey to a non-owner key must fail and keep the previous key.
    const badKey = await callTool(token, "update_project", {
      key: "CH",
      planKey: memberKey,
      name: "Should Not Update",
    });
    expect(badKey.isError).toBe(true);
    expect(store.getProject("CH")?.name).toBe("CH v1");
    expect(store.getProject("CH")?.planKey).toBe(validKey);

    // If ownership is revoked in itsaplan, subsequent non-admin update fails even without changing planKey.
    ownerActive = false;
    const revokedUpd = await callTool(token, "update_project", {
      key: "CH",
      name: "After Revoke",
    });
    expect(revokedUpd.isError).toBe(true);
    expect(store.getProject("CH")?.name).toBe("CH v1");
  });
});
