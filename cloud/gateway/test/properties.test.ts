import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as L from "@cycle/loop";
import * as LP from "@cycle/protocol/loop";
import fc from "fast-check";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey, signJwt } from "../src/keys.ts";
import {
  createLoopControlPlane,
  formatLoopActor,
  injectVerifiedActor,
} from "../src/loop-control.ts";
import { createModelsCatalog } from "../src/models/catalog.ts";
import { readErrorTextSafe, scrub } from "../src/models/compat.ts";
import { ACCESS_TOKEN_AUDIENCE, createOidcBroker, sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import type { Role, UserStatus } from "../src/store/types.ts";
import { EXECUTOR_TOKEN_SCOPE } from "../src/tokens.ts";

const BASE = "https://cycle.test/gateway";
const UPSTREAM_ISSUER = "https://idp.example.test/application/o/cycle/";
const UPSTREAM_SECRET = "super-secret-upstream-client-secret";
const tempDirs: string[] = [];

const makeTempDir = (prefix = "gw-prop-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeTestConfig = (extra: Record<string, string> = {}) =>
  loadConfig(
    {
      CYCLE_GATEWAY_BASE_URL: BASE,
      CYCLE_GATEWAY_DATA_DIR: "/tmp/unused-when-mkdir-false",
      CYCLE_GATEWAY_UPSTREAM_ISSUER: UPSTREAM_ISSUER,
      CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "up-client",
      CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: UPSTREAM_SECRET,
      CYCLE_GATEWAY_BIFROST_URL: "https://bifrost.example.test",
      CYCLE_GATEWAY_BIFROST_API_KEY: "bf-prop-secret-key",
      ...extra,
    },
    { mkdir: false },
  );

const s256Base64Url = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

const fakeUnsignedJwt = (claims: Record<string, unknown>): string => {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${h}.${p}.sig`;
};

describe("Property 1: Last-Active-Admin & Disable Cascade Stateful Model (CYC-578)", () => {
  type ModelUser = {
    id: string;
    role: Role;
    status: UserStatus;
    tokens: { raw: string; hash: string; revoked: boolean }[];
    sessions: { hash: string; revoked: boolean }[];
  };
  type AdminModel = {
    hadActiveAdmin: boolean;
    users: Map<number, ModelUser>;
    seq: number;
  };
  type RealSys = {
    store: SqliteGatewayStore;
    key: ReturnType<typeof generateSigningKey>;
    clock: () => number;
    handler: ReturnType<typeof createGatewayHandler>;
  };

  const countActiveAdmins = (m: AdminModel): number => {
    let n = 0;
    for (const u of m.users.values()) if (u.role === "admin" && u.status === "active") n++;
    return n;
  };

  test("active admin count never drops to 0 once >=1 exists, and disabling cascades 100% of credentials + HTTP status codes", async () => {
    const slotArb = fc.integer({ min: 0, max: 4 });
    const upsertCmd = fc.tuple(slotArb, fc.boolean()).map(
      ([slot, adminByEmail]): fc.AsyncCommand<AdminModel, RealSys> => ({
        check: () => true,
        async run(m, r) {
          const email = `u${slot}@example.test`;
          const u = r.store.upsertIdentityUser({
            provider: "authentik",
            subject: `sub-${slot}`,
            email,
            name: `User ${slot}`,
            adminEmails: adminByEmail ? [email] : [],
          });
          const prev = m.users.get(slot);
          const expectedRole: Role = adminByEmail ? "admin" : (prev?.role ?? "member");
          expect(u.role).toBe(expectedRole);
          if (!prev) {
            m.users.set(slot, {
              id: u.id,
              role: u.role,
              status: "active",
              tokens: [],
              sessions: [],
            });
          } else {
            prev.role = u.role;
          }
          if (countActiveAdmins(m) > 0) m.hadActiveAdmin = true;
        },
        toString: () => `Upsert(${slot},${adminByEmail})`,
      }),
    );

    const mintTokenCmd = fc.tuple(slotArb, fc.constantFrom("cli", "desktop", "ci")).map(
      ([slot, label]): fc.AsyncCommand<AdminModel, RealSys> => ({
        check: (m) => m.users.has(slot),
        async run(m, r) {
          const u = m.users.get(slot);
          if (!u) return;
          const raw = `cyc_gw_prop_${++m.seq}`;
          const hash = sha256Hex(raw);
          r.store.mintGatewayTokenReplacingLabel({
            userId: u.id,
            label: `${label}-${m.seq}`,
            tokenHash: hash,
            scopes: [],
          });
          u.tokens.push({ raw, hash, revoked: false });
        },
        toString: () => `MintToken(${slot},${label})`,
      }),
    );

    const createSessionCmd = slotArb.map(
      (slot): fc.AsyncCommand<AdminModel, RealSys> => ({
        check: (m) => m.users.has(slot),
        async run(m, r) {
          const u = m.users.get(slot);
          if (!u) return;
          const hash = sha256Hex(`cyc_rt_prop_${++m.seq}`);
          r.store.createSession({
            userId: u.id,
            refreshTokenHash: hash,
            expiresAt: new Date(r.clock() + 86_400_000).toISOString(),
          });
          u.sessions.push({ hash, revoked: false });
        },
        toString: () => `CreateSession(${slot})`,
      }),
    );

    const setRoleCmd = fc.tuple(slotArb, fc.constantFrom<Role>("admin", "member")).map(
      ([slot, role]): fc.AsyncCommand<AdminModel, RealSys> => ({
        check: () => true,
        async run(m, r) {
          const u = m.users.get(slot);
          if (!u) {
            expect(r.store.setUserRole(`missing-${slot}`, role)).toBe("not_found");
            return;
          }
          const soleAdmin =
            role === "member" &&
            u.role === "admin" &&
            u.status === "active" &&
            countActiveAdmins(m) === 1;
          const out = r.store.setUserRole(u.id, role);
          if (soleAdmin) {
            expect(out).toBe("last_admin");
          } else {
            expect(typeof out).toBe("object");
            u.role = role;
          }
          if (countActiveAdmins(m) > 0) m.hadActiveAdmin = true;
          if (m.hadActiveAdmin) expect(countActiveAdmins(m)).toBeGreaterThanOrEqual(1);
        },
        toString: () => `SetRole(${slot},${role})`,
      }),
    );

    const setStatusCmd = fc.tuple(slotArb, fc.constantFrom<UserStatus>("active", "disabled")).map(
      ([slot, status]): fc.AsyncCommand<AdminModel, RealSys> => ({
        check: () => true,
        async run(m, r) {
          const u = m.users.get(slot);
          if (!u) {
            expect(r.store.setUserStatus(`missing-${slot}`, status)).toBe("not_found");
            return;
          }
          const soleAdmin =
            status === "disabled" &&
            u.role === "admin" &&
            u.status === "active" &&
            countActiveAdmins(m) === 1;
          const out = r.store.setUserStatus(u.id, status);
          if (soleAdmin) {
            expect(out).toBe("last_admin");
          } else {
            expect(typeof out).toBe("object");
            u.status = status;
            if (status === "disabled") {
              for (const t of u.tokens) {
                t.revoked = true;
                expect(r.store.getGatewayTokenByHash(t.hash)?.revokedAt).not.toBeNull();
              }
              for (const s of u.sessions) {
                s.revoked = true;
                expect(r.store.getSessionByHash(s.hash)?.revokedAt).not.toBeNull();
              }
              const iat = Math.floor(r.clock() / 1000);
              const jwt = signJwt(r.key, {
                iss: BASE,
                sub: u.id,
                aud: ACCESS_TOKEN_AUDIENCE,
                typ: "access",
                iat,
                exp: iat + 3600,
              });
              const creds = [jwt, ...u.tokens.slice(-1).map((t) => t.raw)];
              for (const bearer of creds) {
                const authH = { authorization: `Bearer ${bearer}` };
                const modelsRes = await r.handler(
                  new Request(`${BASE}/v1/models`, { headers: authH }),
                );
                expect(modelsRes.status).toBe(403);
                expect(await modelsRes.json()).toMatchObject({
                  error: { type: "account_disabled" },
                });
                const meRes = await r.handler(new Request(`${BASE}/v1/me`, { headers: authH }));
                expect(meRes.status).toBe(401);
                const loopRes = await r.handler(
                  new Request(`${BASE}/loop/rpc`, {
                    method: "POST",
                    headers: { ...authH, "content-type": "application/json" },
                    body: JSON.stringify({ id: 1, method: "loop/status" }),
                  }),
                );
                expect(loopRes.status).toBe(401);
              }
            }
          }
          if (countActiveAdmins(m) > 0) m.hadActiveAdmin = true;
          if (m.hadActiveAdmin) {
            const dbAdmins = r.store
              .listUsers({ status: "active" })
              .filter((x) => x.role === "admin");
            expect(dbAdmins.length).toBeGreaterThanOrEqual(1);
          }
        },
        toString: () => `SetStatus(${slot},${status})`,
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.commands([upsertCmd, mintTokenCmd, createSessionCmd, setRoleCmd, setStatusCmd], {
          maxCommands: 30,
        }),
        async (cmds) => {
          const now = Date.parse("2026-06-01T00:00:00Z");
          const store = new SqliteGatewayStore(":memory:", { now: () => new Date(now) });
          try {
            const key = generateSigningKey();
            const handler = createGatewayHandler({
              config: makeTestConfig(),
              store,
              key,
              now: () => now,
              fetch: async () => Response.json({ object: "list", data: [] }),
            });
            const model: AdminModel = { hadActiveAdmin: false, users: new Map(), seq: 0 };
            await fc.asyncModelRun(
              () => ({ model, real: { store, key, clock: () => now, handler } }),
              cmds,
            );
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 45 },
    );
  });
});

describe("Property 2: Refresh Token Single-Use & Family Replay Detection Model (CYC-578)", () => {
  type FamilyToken = { hash: string; rotated: boolean; revoked: boolean };
  type SessionModel = {
    families: { familyId: string; tokens: FamilyToken[]; compromised: boolean }[];
    seq: number;
  };

  test("rotating is single-use and replaying any rotated token revokes its entire family and audits session.replay_revoked", () => {
    const createFam = fc.constant<fc.Command<SessionModel, SqliteGatewayStore>>({
      check: () => true,
      run(m, store) {
        const u = store.listUsers()[0];
        if (!u) return;
        const hash = sha256Hex(`rt-init-${++m.seq}`);
        const s = store.createSession({
          userId: u.id,
          refreshTokenHash: hash,
          expiresAt: "2027-01-01T00:00:00.000Z",
        });
        m.families.push({
          familyId: s.familyId,
          tokens: [{ hash, rotated: false, revoked: false }],
          compromised: false,
        });
      },
      toString: () => "CreateFamily",
    });

    const rotateLeaf = fc.nat({ max: 10 }).map(
      (idx): fc.Command<SessionModel, SqliteGatewayStore> => ({
        check: (m) => m.families.length > 0,
        run(m, store) {
          const fam = m.families[idx % m.families.length];
          if (!fam) return;
          const leaf = fam.tokens.at(-1);
          if (!leaf) return;
          const nextHash = sha256Hex(`rt-rot-${++m.seq}`);
          const res = store.rotateRefreshSession({
            refreshTokenHash: leaf.hash,
            newRefreshTokenHash: nextHash,
            newExpiresAt: "2027-01-01T00:00:00.000Z",
          });
          if (fam.compromised || leaf.revoked || leaf.rotated) {
            expect(res.ok).toBe(false);
          } else {
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.session.familyId).toBe(fam.familyId);
              leaf.rotated = true;
              fam.tokens.push({ hash: nextHash, rotated: false, revoked: false });
            }
          }
        },
        toString: () => `RotateLeaf(${idx})`,
      }),
    );

    const replayOld = fc.tuple(fc.nat({ max: 10 }), fc.nat({ max: 10 })).map(
      ([fIdx, tIdx]): fc.Command<SessionModel, SqliteGatewayStore> => ({
        check: (m) => m.families.some((f) => f.tokens.some((t) => t.rotated)),
        run(m, store) {
          const candidates = m.families.filter((f) => f.tokens.some((t) => t.rotated));
          const fam = candidates[fIdx % candidates.length];
          if (!fam) return;
          const rotatedList = fam.tokens.filter((t) => t.rotated);
          const tok = rotatedList[tIdx % rotatedList.length];
          if (!tok) return;
          const nextHash = sha256Hex(`rt-replay-${++m.seq}`);
          const beforeLogs = store.listAuditLogs({
            action: "session.replay_revoked",
            limit: 200,
          }).length;
          const res = store.rotateRefreshSession({
            refreshTokenHash: tok.hash,
            newRefreshTokenHash: nextHash,
            newExpiresAt: "2027-01-01T00:00:00.000Z",
          });
          if (tok.revoked || fam.compromised) {
            expect(res).toEqual({ ok: false, reason: "invalid" });
          } else {
            expect(res).toEqual({ ok: false, reason: "replay" });
            fam.compromised = true;
            for (const t of fam.tokens) {
              t.revoked = true;
              expect(store.getSessionByHash(t.hash)?.revokedAt).not.toBeNull();
            }
            const logs = store.listAuditLogs({ action: "session.replay_revoked", limit: 200 });
            expect(logs.length).toBe(beforeLogs + 1);
            expect(logs[0]?.targetId).toBe(fam.familyId);
            for (const t of fam.tokens) {
              const after = store.rotateRefreshSession({
                refreshTokenHash: t.hash,
                newRefreshTokenHash: sha256Hex(`rt-after-${++m.seq}`),
                newExpiresAt: "2027-01-01T00:00:00.000Z",
              });
              expect(after.ok).toBe(false);
            }
          }
        },
        toString: () => `ReplayOld(${fIdx},${tIdx})`,
      }),
    );

    const revokeTok = fc.tuple(fc.nat({ max: 10 }), fc.nat({ max: 10 })).map(
      ([fIdx, tIdx]): fc.Command<SessionModel, SqliteGatewayStore> => ({
        check: (m) => m.families.length > 0,
        run(m, store) {
          const fam = m.families[fIdx % m.families.length];
          if (!fam) return;
          const tok = fam.tokens[tIdx % fam.tokens.length];
          if (!tok) return;
          store.revokeSessionByHash(tok.hash);
          tok.revoked = true;
          expect(store.getSessionByHash(tok.hash)?.revokedAt).not.toBeNull();
        },
        toString: () => `Revoke(${fIdx},${tIdx})`,
      }),
    );

    fc.assert(
      fc.property(
        fc.commands([createFam, rotateLeaf, replayOld, revokeTok], { maxCommands: 35 }),
        (cmds) => {
          const now = Date.parse("2026-06-01T00:00:00Z");
          const store = new SqliteGatewayStore(":memory:", { now: () => new Date(now) });
          try {
            store.upsertIdentityUser({
              provider: "authentik",
              subject: "sub-1",
              email: "u1@x.io",
              name: "U1",
              adminEmails: [],
            });
            fc.modelRun(() => ({ model: { families: [], seq: 0 }, real: store }), cmds);
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("Property 3: Token Scope, Trimmed Label Replacement & Auth Debounce Invariant (CYC-578, CYC-595)", () => {
  const padArb = fc.constantFrom("", " ", "  ", "\t", " \n ");
  const coreLabelArb = fc.stringMatching(/^[a-zA-Z0-9._-]{1,20}$/);

  test("/v1/tokens rejects all loop:* scopes with 403, trimmed label replacement isolates executor vs normal scopes, executor tokens get 403 on user/admin/loop/models routes, and 60s touch debounce never delays revocation", async () => {
    await fc.assert(
      fc.asyncProperty(
        coreLabelArb,
        padArb,
        padArb,
        fc.constantFrom(
          EXECUTOR_TOKEN_SCOPE,
          "loop:other",
          "LOOP:ADMIN",
          "  loop:executor  ",
          "\tLoop:Custom",
        ),
        fc.array(fc.constantFrom("models:read", "tokens:write", "custom"), { maxLength: 3 }),
        fc.array(fc.integer({ min: 1, max: 45_000 }), { minLength: 2, maxLength: 6 }),
        async (coreLabel, padL, padR, badLoopScope, normalScopes, stepDeltas) => {
          let clock = Date.parse("2026-06-01T00:00:00Z");
          const store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
          try {
            const key = generateSigningKey();
            const admin = store.upsertIdentityUser({
              provider: "authentik",
              subject: "adm",
              email: "adm@x.io",
              name: "Admin",
              adminEmails: ["adm@x.io"],
            });
            const handler = createGatewayHandler({
              config: makeTestConfig(),
              store,
              key,
              now: () => clock,
              fetch: async () => Response.json({ object: "list", data: [] }),
            });
            const iat = Math.floor(clock / 1000);
            const adminJwt = signJwt(key, {
              iss: BASE,
              sub: admin.id,
              aud: ACCESS_TOKEN_AUDIENCE,
              typ: "access",
              iat,
              exp: iat + 7200,
            });

            const execRaw = `cyc_gw_exec_${coreLabel}`;
            const execMint = store.mintGatewayTokenReplacingLabel({
              userId: admin.id,
              label: `${padL}${coreLabel}${padR}`,
              tokenHash: sha256Hex(execRaw),
              scopes: [EXECUTOR_TOKEN_SCOPE],
            });
            expect(execMint.token.label).toBe(coreLabel);

            const forbidRes = await handler(
              new Request(`${BASE}/v1/tokens`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${adminJwt}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  label: `${padR}${coreLabel}${padL}`,
                  scopes: [...normalScopes, badLoopScope],
                }),
              }),
            );
            expect(forbidRes.status).toBe(403);
            expect(await forbidRes.json()).toEqual({ error: "forbidden_scope" });

            const mint1Res = await handler(
              new Request(`${BASE}/v1/tokens`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${adminJwt}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ label: `${padL}${coreLabel}`, scopes: normalScopes }),
              }),
            );
            expect(mint1Res.status).toBe(201);
            const mint1 = (await mint1Res.json()) as { id: number; label: string; token: string };
            expect(mint1.label).toBe(coreLabel);
            expect(store.getGatewayToken(execMint.token.id)?.revokedAt).toBeNull();

            const mint2Res = await handler(
              new Request(`${BASE}/v1/tokens`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${adminJwt}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ label: `${coreLabel}${padR}`, scopes: normalScopes }),
              }),
            );
            expect(mint2Res.status).toBe(201);
            const mint2 = (await mint2Res.json()) as { id: number; token: string };
            expect(store.getGatewayToken(mint1.id)?.revokedAt).not.toBeNull();
            expect(store.getGatewayToken(execMint.token.id)?.revokedAt).toBeNull();

            const execH = { authorization: `Bearer ${execRaw}` };
            for (const req of [
              new Request(`${BASE}/v1/me`, { headers: execH }),
              new Request(`${BASE}/v1/tokens`, { headers: execH }),
              new Request(`${BASE}/v1/models`, { headers: execH }),
              new Request(`${BASE}/mcp`, {
                method: "POST",
                headers: { ...execH, "content-type": "application/json" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
              }),
              new Request(`${BASE}/loop/rpc`, {
                method: "POST",
                headers: { ...execH, "content-type": "application/json" },
                body: JSON.stringify({ id: 1, method: "loop/status" }),
              }),
            ]) {
              expect((await handler(req)).status).toBe(403);
            }

            let expectedTouchAt = clock;
            const normH = { authorization: `Bearer ${mint2.token}` };
            expect((await handler(new Request(`${BASE}/v1/me`, { headers: normH }))).status).toBe(
              200,
            );
            expect(Date.parse(store.getGatewayToken(mint2.id)?.lastUsedAt ?? "")).toBe(
              expectedTouchAt,
            );

            for (const delta of stepDeltas) {
              clock += delta;
              expect((await handler(new Request(`${BASE}/v1/me`, { headers: normH }))).status).toBe(
                200,
              );
              if (clock - expectedTouchAt >= 60_000) expectedTouchAt = clock;
              expect(Date.parse(store.getGatewayToken(mint2.id)?.lastUsedAt ?? "")).toBe(
                expectedTouchAt,
              );
            }

            clock += 1;
            expect(store.revokeGatewayToken(mint2.id, admin.id)).toBe(true);
            expect((await handler(new Request(`${BASE}/v1/me`, { headers: normH }))).status).toBe(
              401,
            );
            expect(
              (await handler(new Request(`${BASE}/v1/models`, { headers: normH }))).status,
            ).toBe(401);
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 45 },
    );
  });
});

describe("Property 4: Project Membership Visibility & Verified Actor Injection Invariant (CYC-595, CYC-610)", () => {
  test("members see iff assigned, non-member and unknown projects produce identical -32602 shapes, and write methods always overwrite spoofed actor/actorKind", async () => {
    const ALL_KEYS = ["team.ALPHA", "team.BETA", "team.GAMMA"] as const;
    const WRITE_METHODS = [
      LP.LOOP_TICKETS_ACT,
      LP.LOOP_TICKETS_CREATE,
      LP.LOOP_TICKETS_UPDATE,
      LP.LOOP_INTENTS_RETRY,
      LP.LOOP_GRAPH_ACT,
      LP.LOOP_RUN_CANCEL,
      LP.LOOP_RUN_DISMISS,
      LP.LOOP_NOTICES_DISMISS,
      LP.LOOP_OPERATOR_ACTIONS_UNDO,
    ] as const;

    const dataDir = makeTempDir("gw-prop-loop-");
    const clock = Date.parse("2026-06-01T00:00:00Z");
    const store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
    const key = generateSigningKey();
    const pStores = new Map<string, L.SqliteStore>();
    const pComments = new Map<string, { key: string; text: string }[]>();

    for (const pKey of ALL_KEYS) {
      store.createProject({
        key: pKey,
        name: pKey,
        planUrl: "https://plan.example.test/api/mcp",
        planKey: `pk-${pKey}`,
        repo: {
          forge: "github",
          url: `https://github.com/acme/${pKey}`,
          defaultBranch: "main",
          token: null,
        },
        settings: {},
      });
    }

    const makePropTracker = (projectKey: string): L.ApiTracker => {
      const comments: { key: string; text: string }[] = [];
      pComments.set(projectKey, comments);
      const prefix = projectKey.split(".").pop() ?? projectKey;
      const issue = {
        id: 101,
        number: 1,
        key: `${prefix}-1`,
        title: "Sample ticket",
        description: "## 验收标准\n- 门禁通过。验证：`bun run check`\n",
        column: "Backlog",
        columnId: 1,
        type: "Feature",
        typeId: 1,
        subtaskCount: 0,
        priority: "medium" as const,
        createdAt: "2026-06-01T00:00:00.000Z",
        blockerColumnIds: [],
        parentId: null,
        labels: ["待批准"],
        labelIds: [10],
        updatedAt: "2026-06-01T00:00:00.000Z",
      };
      return {
        async getProject() {
          return {
            columns: [
              { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
              { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
              { id: 3, name: "In Progress", stateType: "started", position: 2 },
              { id: 4, name: "Done", stateType: "completed", position: 3 },
            ],
            labels: [
              { id: 10, name: "待批准" },
              { id: 11, name: "auto" },
              { id: 12, name: "Loop 跳过" },
            ],
            issueTypes: [{ id: 1, name: "Feature" }],
          };
        },
        async listRows(columnId: number) {
          if (columnId !== 1) return [];
          return [
            {
              id: issue.id,
              sequenceNumber: issue.number,
              title: issue.title,
              columnId: 1,
              typeId: 1,
              labelIds: [10],
              updatedAt: issue.updatedAt,
            },
          ];
        },
        async get(num: number) {
          if (num !== 1) throw new Error("not found");
          return issue;
        },
        async listComments() {
          return [];
        },
        async moveToColumn() {},
        async setLabelIds() {},
        async comment(i, text) {
          comments.push({ key: i.key, text });
        },
      };
    };

    const loop = await createLoopControlPlane({
      dataDir,
      store,
      startWorkers: false,
      log: () => {},
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const pStore = L.SqliteStore.forProject(
          opts.sharedDb,
          opts.loopDir,
          file.projectKey,
          () => new Date(clock),
        );
        pStores.set(file.projectKey, pStore);
        return {
          name: file.projectKey,
          workers: 1,
          pipeline: {
            intervalSeconds: 30,
            watch: async () => {},
            step: async () => ({ status: "idle" }),
          },
          api: {
            projectKey: file.projectKey,
            tracker: makePropTracker(file.projectKey),
            store: pStore,
            labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
            workers: 1,
            cancelRun: async () => false,
            runIfInactive: async (_key, fn) => ({ status: "ok", value: await fn() }),
          },
          release: async () => {},
          close: async () => {},
        };
      },
    });
    await loop.settled();

    try {
      const handler = createGatewayHandler({
        config: makeTestConfig({ CYCLE_GATEWAY_DATA_DIR: dataDir }),
        store,
        key,
        loop,
        now: () => clock,
      });

      let userSeq = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<Role>("admin", "member"),
          fc.subarray([...ALL_KEYS]),
          fc.string({ minLength: 0, maxLength: 40 }),
          fc.string({ minLength: 1, maxLength: 30 }),
          fc.string({ minLength: 0, maxLength: 50 }),
          fc.constantFrom("daemon", "cli", "spoofed", "admin", ""),
          fc.constantFrom(...WRITE_METHODS),
          async (role, memberProjects, rawName, localPart, spoofActor, spoofKind, writeMethod) => {
            const uid = ++userSeq;
            const email = `${localPart.replace(/[^a-zA-Z0-9]/g, "x") || "u"}${uid}@example.test`;
            const user = store.upsertIdentityUser({
              provider: "authentik",
              subject: `prop4-${uid}`,
              email,
              name: rawName,
              adminEmails: role === "admin" ? [email.toLowerCase()] : [],
            });
            for (const k of memberProjects) store.addProjectMember(k, user.id);

            const injected = injectVerifiedActor(
              writeMethod,
              { project: "team.ALPHA", actor: spoofActor, actorKind: spoofKind },
              user,
            ) as Record<string, unknown>;
            expect(injected.actor).toBe(formatLoopActor(user));
            expect(injected.actorKind).toBe("desktop");
            expect(
              injectVerifiedActor(
                LP.LOOP_STATUS,
                { actor: spoofActor, actorKind: spoofKind },
                user,
              ),
            ).toEqual({ actor: spoofActor, actorKind: spoofKind });

            const iat = Math.floor(clock / 1000);
            const jwt = signJwt(key, {
              iss: BASE,
              sub: user.id,
              aud: ACCESS_TOKEN_AUDIENCE,
              typ: "access",
              iat,
              exp: iat + 3600,
            });
            const rpcCall = async (method: string, params?: unknown) => {
              const res = await handler(
                new Request(`${BASE}/loop/rpc`, {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${jwt}`,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
                }),
              );
              expect(res.status).toBe(200);
              return (await res.json()) as {
                result?: unknown;
                error?: { code: number; message: string };
              };
            };

            const statusOut = (await rpcCall(LP.LOOP_STATUS)) as {
              result: { projects: { project: string }[] };
            };
            const visible = statusOut.result.projects.map((p) => p.project).sort();
            const expectedVisible =
              role === "admin" ? [...ALL_KEYS].sort() : [...memberProjects].sort();
            expect(visible).toEqual(expectedVisible);

            const projListOut = (await rpcCall(LP.LOOP_PROJECTS_LIST)) as {
              result: { projects: { projectKey: string }[] };
            };
            expect(projListOut.result.projects.map((p) => p.projectKey).sort()).toEqual(
              expectedVisible,
            );

            const unknownBoard = await rpcCall(LP.LOOP_BOARD_GET, {
              project: "team.NO_SUCH_PROJ",
            });
            expect(unknownBoard.error?.code).toBe(-32602);
            const unknownAct = await rpcCall(LP.LOOP_TICKETS_ACT, {
              project: "team.NO_SUCH_PROJ",
              verb: "approve",
              keys: ["NOPE-1"],
              confirmed: true,
              actor: spoofActor,
              actorKind: spoofKind,
            });
            expect(unknownAct.error?.code).toBe(-32602);

            for (const pKey of ALL_KEYS) {
              const prefix = pKey.split(".").pop() ?? pKey;
              const issueKey = `${prefix}-1`;
              const pStore = pStores.get(pKey);
              const comments = pComments.get(pKey);
              if (!pStore || !comments) throw new Error(`missing project state for ${pKey}`);
              const beforeActions = pStore.actions(issueKey).length;
              const beforeComments = comments.length;
              const allowed = role === "admin" || memberProjects.includes(pKey);
              const boardReply = await rpcCall(LP.LOOP_BOARD_GET, { project: pKey });
              const actReply = await rpcCall(LP.LOOP_TICKETS_ACT, {
                project: pKey,
                verb: "approve",
                keys: [issueKey],
                confirmed: true,
                actor: spoofActor,
                actorKind: spoofKind,
              });
              if (allowed) {
                expect(boardReply.error).toBeUndefined();
                expect(actReply.error).toBeUndefined();
                const allActions = pStore.actions(issueKey);
                expect(allActions.length).toBe(beforeActions + 1);
                expect(allActions[allActions.length - 1]?.data).toMatchObject({
                  actor: formatLoopActor(user),
                  actorKind: "desktop",
                });
                expect(comments.length).toBe(beforeComments + 1);
                const spaced = (s: string | undefined) => s?.replace(/\s+/g, " ");
                expect(spaced(comments[comments.length - 1]?.text)).toContain(
                  spaced(formatLoopActor(user)) as string,
                );
              } else {
                expect(boardReply).toEqual(unknownBoard);
                expect(actReply).toEqual(unknownAct);
                expect(JSON.stringify(boardReply)).not.toContain(prefix);
                expect(JSON.stringify(actReply)).not.toContain(prefix);
                expect(pStore.actions(issueKey).length).toBe(beforeActions);
                expect(comments.length).toBe(beforeComments);
              }
            }
          },
        ),
        { numRuns: 35 },
      );
    } finally {
      await loop.close();
      store.close();
    }
  });
});

describe("Property 5: Bifrost Catalog Single-Flight seq Monotonicity & Multi-Encoding Secret Scrubbing (CYC-585, 0afb2a33)", () => {
  test("older in-flight catalog fetches never overwrite newer refreshes across arbitrary completion orders", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 2, maxLength: 8 }),
        fc.infiniteStream(fc.nat({ max: 20 })),
        async (callRefreshFlags, orderPicker) => {
          type Deferred = { seq: number; resolve: (res: Response) => void };
          const pending: Deferred[] = [];
          let upstreamSeq = 0;

          const catalog = createModelsCatalog({
            config: {
              url: "https://bifrost.example.test",
              apiKey: "bf-key",
              modelsTtlMs: 60_000,
              modelsTimeoutMs: 5_000,
            },
            now: () => 1_000,
            fetch: () => {
              const seq = ++upstreamSeq;
              return new Promise<Response>((resolve) => {
                pending.push({ seq, resolve });
              });
            },
          });

          const callerPromises = callRefreshFlags.map((refresh) => catalog.getModels({ refresh }));
          let highestResolvedSeq = 0;
          const iter = orderPicker[Symbol.iterator]();
          while (pending.length > 0) {
            const pick = (iter.next().value ?? 0) % pending.length;
            const [next] = pending.splice(pick, 1);
            if (!next) break;
            if (next.seq > highestResolvedSeq) highestResolvedSeq = next.seq;
            next.resolve(
              Response.json({
                object: "list",
                data: [{ id: `openai/gpt-5-seq-${next.seq}` }],
              }),
            );
            await Promise.resolve();
          }

          await Promise.all(callerPromises);
          const cached = await catalog.getModels({ refresh: false });
          expect(cached[0]?.id).toBe(`openai/gpt-5-seq-${highestResolvedSeq}`);
        },
      ),
      { numRuns: 50 },
    );
  });

  test("scrub and readErrorTextSafe never leak raw/JSON/Go-JSON/URL/HTML-encoded secrets across chunk splits or truncation boundaries", async () => {
    const secretCoreArb = fc.stringMatching(/^[A-Za-z0-9_.-]{6,16}$/);
    const specialArb = fc.constantFrom("&", "<", ">", '"', "'", "/", "%", "\\", "");
    const encodeKindArb = fc.constantFrom(
      "raw",
      "url_upper",
      "url_lower",
      "json",
      "go_json",
      "html_named",
      "html_hex",
    );

    const encodeSecret = (s: string, kind: string): string => {
      if (kind === "url_upper") return encodeURIComponent(s);
      if (kind === "url_lower")
        return encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      const js = JSON.stringify(s).slice(1, -1);
      if (kind === "json") return js;
      if (kind === "go_json")
        return js.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
      if (kind === "html_named")
        return s
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#39;");
      if (kind === "html_hex")
        return s
          .replaceAll("&", "&#x26;")
          .replaceAll("<", "&#x3c;")
          .replaceAll(">", "&#x3e;")
          .replaceAll('"', "&#x22;")
          .replaceAll("'", "&#x27;");
      return s;
    };

    await fc.assert(
      fc.asyncProperty(
        secretCoreArb,
        specialArb,
        secretCoreArb,
        encodeKindArb,
        fc.integer({ min: 4, max: 40 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 8, max: 60 }),
        async (left, sep, right, kind, prefixLen, chunkSize, maxLimit) => {
          const secret = `sk_${left}${sep}${right}`;
          const encoded = encodeSecret(secret, kind);
          const prefix = "x".repeat(prefixLen);
          const fullPayload = `${prefix} err=${encoded} tail=${encoded}`;

          const scrubbed = scrub(fullPayload, [secret]);
          expect(scrubbed).not.toContain(secret);
          expect(scrubbed).not.toContain(encoded);

          const bytes = new TextEncoder().encode(fullPayload);
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (let i = 0; i < bytes.length; i += chunkSize) {
                ctrl.enqueue(bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
              }
              ctrl.close();
            },
          });
          const safe = await readErrorTextSafe(new Response(stream, { status: 500 }), maxLimit, [
            secret,
          ]);
          expect(safe).not.toContain(secret);
          expect(safe).not.toContain(encoded);
          expect(safe).not.toContain(secret.slice(0, 6));
          expect(safe).not.toContain(encoded.slice(0, 6));
        },
      ),
      { numRuns: 70 },
    );
  });
});

describe("Property 6: OIDC Discovery Origin/TLS, Multi-Audience azp & PKCE S256 Invariants (CYC-578, 0afb2a33)", () => {
  test("untrusted discovery endpoints are rejected with 502 before any token call or client_secret leak", async () => {
    const badDiscoveryArb = fc.constantFrom(
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "http://idp.example.test/application/o/authorize/",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "https://idp.example.test/application/o/authorize/",
        token_endpoint: "http://idp.example.test/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "https://evil.example.test/authorize",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "https://idp.example.test/application/o/authorize/",
        token_endpoint: "https://idp.example.test:8443/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "https://user:pass@idp.example.test/application/o/authorize/",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "https://idp.example.test/application/o/authorize/#frag",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
      {
        issuer: "https://other-issuer.example.test/",
        authorization_endpoint: "https://idp.example.test/application/o/authorize/",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
      {
        issuer: UPSTREAM_ISSUER,
        authorization_endpoint: "not a url",
        token_endpoint: "https://idp.example.test/application/o/token/",
      },
    );

    await fc.assert(
      fc.asyncProperty(badDiscoveryArb, async (badDoc) => {
        const store = new SqliteGatewayStore(":memory:");
        try {
          const calls: { url: string; body: string }[] = [];
          const logs: string[] = [];
          const broker = createOidcBroker({
            config: makeTestConfig(),
            store,
            key: generateSigningKey(),
            log: (m) => logs.push(m),
            fetch: async (url, init) => {
              calls.push({ url, body: String(init?.body ?? "") });
              return Response.json(badDoc);
            },
          });
          const q = new URLSearchParams({
            response_type: "code",
            client_id: "cycle-desktop",
            redirect_uri: "http://127.0.0.1:43210/callback",
            code_challenge: s256Base64Url("valid-pkce-verifier-string-12345"),
            code_challenge_method: "S256",
            state: "st-1",
          });
          const res = await broker.handle(
            new Request(`${BASE}/oauth/authorize?${q}`),
            "/oauth/authorize",
          );
          expect(res?.status).toBe(502);
          expect(calls).toHaveLength(1);
          expect(calls[0]?.body).not.toContain(UPSTREAM_SECRET);
          expect(logs.join("\n")).not.toContain(UPSTREAM_SECRET);
        } finally {
          store.close();
        }
      }),
      { numRuns: 25 },
    );
  });

  test("multi-audience ID tokens require azp === clientId, and wrong PKCE verifiers fail and burn the single-use code", async () => {
    const audAzpArb = fc.oneof(
      fc.constant({ aud: "up-client" as unknown, azp: undefined, valid: true }),
      fc.constant({ aud: "up-client" as unknown, azp: "up-client", valid: true }),
      fc.constant({ aud: "up-client" as unknown, azp: "other-client", valid: false }),
      fc.constant({ aud: ["up-client", "other-aud"] as unknown, azp: "up-client", valid: true }),
      fc.constant({ aud: ["up-client", "other-aud"] as unknown, azp: undefined, valid: false }),
      fc.constant({ aud: ["up-client", "other-aud"] as unknown, azp: "other-aud", valid: false }),
      fc.constant({ aud: ["other-aud"] as unknown, azp: "up-client", valid: false }),
    );

    await fc.assert(
      fc.asyncProperty(
        audAzpArb,
        fc.stringMatching(/^[A-Za-z0-9._~-]{43,64}$/),
        fc.stringMatching(/^[A-Za-z0-9._~-]{43,64}$/),
        async ({ aud, azp, valid }, verifier, wrongCandidate) => {
          const wrongVerifier = wrongCandidate === verifier ? `${wrongCandidate}X` : wrongCandidate;
          const now = Date.parse("2026-06-01T00:00:00Z");
          const store = new SqliteGatewayStore(":memory:", { now: () => new Date(now) });
          try {
            let capturedUpNonce = "";
            const broker = createOidcBroker({
              config: makeTestConfig(),
              store,
              key: generateSigningKey(),
              now: () => now,
              log: () => {},
              fetch: async (url) => {
                if (url.endsWith("/.well-known/openid-configuration")) {
                  return Response.json({
                    issuer: UPSTREAM_ISSUER,
                    authorization_endpoint: "https://idp.example.test/application/o/authorize/",
                    token_endpoint: "https://idp.example.test/application/o/token/",
                  });
                }
                const claims: Record<string, unknown> = {
                  iss: UPSTREAM_ISSUER,
                  sub: "sub-oidc-prop",
                  email: "prop@example.test",
                  name: "Prop",
                  aud,
                  exp: Math.floor(now / 1000) + 600,
                  nonce: capturedUpNonce,
                  ...(azp !== undefined ? { azp } : {}),
                };
                return Response.json({ id_token: fakeUnsignedJwt(claims) });
              },
            });

            const redirectUri = "http://127.0.0.1:54321/callback";
            const authQ = new URLSearchParams({
              response_type: "code",
              client_id: "cycle-desktop",
              redirect_uri: redirectUri,
              code_challenge: s256Base64Url(verifier),
              code_challenge_method: "S256",
              state: "client-state",
              nonce: "client-nonce",
            });
            const authRes = await broker.handle(
              new Request(`${BASE}/oauth/authorize?${authQ}`),
              "/oauth/authorize",
            );
            expect(authRes?.status).toBe(302);
            const upLoc = new URL(authRes?.headers.get("location") ?? "");
            capturedUpNonce = upLoc.searchParams.get("nonce") ?? "";
            const upState = upLoc.searchParams.get("state") ?? "";

            const cbRes = await broker.handle(
              new Request(
                `${BASE}/oauth/callback?code=up-code&state=${encodeURIComponent(upState)}`,
              ),
              "/oauth/callback",
            );
            expect(cbRes?.status).toBe(302);
            const clientCb = new URL(cbRes?.headers.get("location") ?? "");

            if (!valid) {
              expect(clientCb.searchParams.get("error")).toBe("server_error");
              expect(clientCb.searchParams.get("code")).toBeNull();
              expect(store.listUsers()).toHaveLength(0);
              return;
            }

            const code = clientCb.searchParams.get("code") ?? "";
            expect(code).toStartWith("cyc_ac_");

            const badTokRes = await broker.handle(
              new Request(`${BASE}/oauth/token`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                  grant_type: "authorization_code",
                  client_id: "cycle-desktop",
                  code,
                  redirect_uri: redirectUri,
                  code_verifier: wrongVerifier,
                }),
              }),
              "/oauth/token",
            );
            expect(badTokRes?.status).toBe(400);
            expect(await badTokRes?.json()).toEqual({ error: "invalid_grant" });

            const replayRes = await broker.handle(
              new Request(`${BASE}/oauth/token`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({
                  grant_type: "authorization_code",
                  client_id: "cycle-desktop",
                  code,
                  redirect_uri: redirectUri,
                  code_verifier: verifier,
                }),
              }),
              "/oauth/token",
            );
            expect(replayRes?.status).toBe(400);
            expect(await replayRes?.json()).toEqual({ error: "invalid_grant" });
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
