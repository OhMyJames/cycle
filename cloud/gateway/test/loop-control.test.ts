import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiTracker, type ConfigFile, type ProjectUnit, SqliteStore } from "@cycle/loop";
import { loadConfig } from "../src/config.ts";
import { generateSigningKey } from "../src/keys.ts";
import {
  createLoopControlPlane,
  type LoopControlPlane,
  MAX_LOOP_RPC_BODY_BYTES,
} from "../src/loop-control.ts";
import { sha256Hex } from "../src/oidc-broker.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const ORIGIN = "https://cycle.test";
const temps: string[] = [];

const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-loop-ctrl-"));
  temps.push(dir);
  return dir;
};

const makeConfig = (dataDir: string) =>
  loadConfig(
    {
      CYCLE_GATEWAY_BASE_URL: `${ORIGIN}/gateway`,
      CYCLE_GATEWAY_DATA_DIR: dataDir,
      CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.test/application/o/cycle-gateway/",
      CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
      CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "secret",
    },
    { mkdir: true },
  );

const writeLoopJson = (dataDir: string, content: unknown, mode = 0o600) => {
  const loopDir = join(dataDir, "loop");
  mkdirSync(loopDir, { recursive: true, mode: 0o700 });
  const file = join(loopDir, "loop.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2), {
    mode,
  });
  chmodSync(file, mode);
  return file;
};

const makeFakeTracker = (projectKey: string) => {
  const comments: { key: string; text: string }[] = [];
  const moves: { id: number; columnId: number }[] = [];
  const labelUpdates: { id: number; labelIds: number[] }[] = [];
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
    priority: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    blockerColumnIds: [],
    parentId: null,
    labels: ["待批准"],
    labelIds: [10],
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
  const tracker: ApiTracker = {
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
        issueTypes: [
          { id: 1, name: "Feature" },
          { id: 2, name: "Bug" },
        ],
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
    async moveToColumn(i, columnId) {
      moves.push({ id: i.id, columnId });
    },
    async setLabelIds(i, labelIds) {
      labelUpdates.push({ id: i.id, labelIds });
    },
    async comment(i, text) {
      comments.push({ key: i.key, text });
    },
  };
  return { tracker, comments, moves, labelUpdates };
};

const makeTestUnit = (
  file: ConfigFile,
  sharedDb: import("bun:sqlite").Database,
  loopDir: string,
  tracker: ApiTracker,
  opts: { step?: () => Promise<{ status: string }>; intervalSeconds?: number } = {},
): { unit: ProjectUnit; store: SqliteStore } => {
  const store = SqliteStore.forProject(sharedDb, loopDir, file.projectKey, () => new Date());
  const unit: ProjectUnit = {
    name: file.projectKey,
    pipeline: {
      intervalSeconds: opts.intervalSeconds ?? 60,
      watch: async () => {},
      step: opts.step ?? (async () => ({ status: "idle" })),
    },
    release: async () => {},
    close: async () => {},
    workers: 1,
    api: {
      projectKey: file.projectKey,
      tracker,
      store,
      labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
      workers: 1,
      cancelRun: async () => false,
      runIfInactive: async (_key, fn) => ({ status: "ok", value: await fn() }),
    },
  };
  return { unit, store };
};

const rpcReq = (token: string, method: string, params?: unknown, id: number | string = 1) =>
  new Request(`${ORIGIN}/gateway/loop/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("cloud/gateway Loop control plane (/loop/rpc)", () => {
  test("starts cleanly without loop.json, returns 503 loop_unconfigured, and does not create loop.db", async () => {
    const dataDir = makeTempDir();
    const store = new SqliteGatewayStore(":memory:");
    const config = makeConfig(dataDir);
    const loop = await createLoopControlPlane({ dataDir, startWorkers: false });
    const handler = createGatewayHandler({
      config,
      store,
      key: generateSigningKey(),
      loop,
    });

    try {
      expect((await handler(new Request(`${ORIGIN}/gateway/health`))).status).toBe(200);
      expect(
        (await handler(new Request(`${ORIGIN}/gateway/.well-known/openid-configuration`))).status,
      ).toBe(200);

      // Unauthenticated -> 401
      expect(
        (await handler(new Request(`${ORIGIN}/gateway/loop/rpc`, { method: "POST", body: "{}" })))
          .status,
      ).toBe(401);

      const user = store.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-1",
        email: "alice@example.com",
        name: "Alice",
        adminEmails: [],
      });
      store.mintGatewayTokenReplacingLabel({
        userId: user.id,
        label: "desktop",
        tokenHash: sha256Hex("cyc_gw_member1"),
        scopes: [],
      });

      // Wrong method -> 405
      expect(
        (
          await handler(
            new Request(`${ORIGIN}/gateway/loop/rpc`, {
              method: "GET",
              headers: { authorization: "Bearer cyc_gw_member1" },
            }),
          )
        ).status,
      ).toBe(405);

      const res = await handler(rpcReq("cyc_gw_member1", "loop/status"));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "loop_unconfigured" });
      expect(existsSync(join(dataDir, "loop", "loop.db"))).toBe(false);
    } finally {
      await loop.close();
      store.close();
    }
  });

  test("hosts multiple projects on a single loop.db, allows admin & member, and injects verified actor", async () => {
    const dataDir = makeTempDir();
    writeLoopJson(dataDir, {
      projects: [
        {
          name: "Alpha",
          projectKey: "team.ALPHA",
          planKey: "plan-key-a",
          workspaceMode: "daemon",
          repo: { url: "https://github.com/acme/alpha" },
        },
        {
          name: "Beta",
          projectKey: "team.BETA",
          planKey: "plan-key-b",
          workspaceMode: "daemon",
          repo: { url: "https://github.com/acme/beta" },
        },
      ],
    });

    const trackers = new Map<string, ReturnType<typeof makeFakeTracker>>();
    const stores = new Map<string, SqliteStore>();
    const loop = await createLoopControlPlane({
      dataDir,
      startWorkers: false,
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const fake = makeFakeTracker(file.projectKey);
        trackers.set(file.projectKey, fake);
        const { unit, store: projStore } = makeTestUnit(
          file,
          opts.sharedDb,
          opts.loopDir,
          fake.tracker,
        );
        stores.set(file.projectKey, projStore);
        return unit;
      },
    });

    const gwStore = new SqliteGatewayStore(":memory:");
    const handler = createGatewayHandler({
      config: makeConfig(dataDir),
      store: gwStore,
      key: generateSigningKey(),
      loop,
    });

    try {
      // Single loop.db created under <dataDir>/loop/loop.db
      expect(existsSync(join(dataDir, "loop", "loop.db"))).toBe(true);

      const admin = gwStore.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-admin",
        email: "admin@example.com",
        name: "Admin User",
        adminEmails: ["admin@example.com"],
      });
      const member = gwStore.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-member",
        email: "alice@example.com",
        name: "Alice Chen",
        adminEmails: ["admin@example.com"],
      });
      const nameless = gwStore.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-nameless",
        email: "bob@example.com",
        name: "",
        adminEmails: ["admin@example.com"],
      });

      gwStore.mintGatewayTokenReplacingLabel({
        userId: admin.id,
        label: "a",
        tokenHash: sha256Hex("cyc_gw_admin"),
        scopes: [],
      });
      gwStore.mintGatewayTokenReplacingLabel({
        userId: member.id,
        label: "m",
        tokenHash: sha256Hex("cyc_gw_member"),
        scopes: [],
      });
      gwStore.mintGatewayTokenReplacingLabel({
        userId: nameless.id,
        label: "n",
        tokenHash: sha256Hex("cyc_gw_nameless"),
        scopes: [],
      });

      // Seed a blocked run in ALPHA so we can test dismiss + actor audit
      const alphaStore = stores.get("team.ALPHA");
      const betaStore = stores.get("team.BETA");
      const alphaTracker = trackers.get("team.ALPHA");
      if (!alphaStore || !betaStore || !alphaTracker) throw new Error("missing project fixtures");

      await alphaStore.save({
        key: "ALPHA-1",
        issueId: 101,
        issueNumber: 1,
        title: "Sample ticket",
        kind: "dev",
        phase: "blocked",
        round: 1,
        worktree: "/tmp/wt/alpha-1",
        localBranch: "worktree-auto/alpha-1",
        remoteBranch: "auto/alpha-1",
        devSessionId: null,
        qaSessionId: null,
        replacedSessions: [],
        blockedReason: "needs human",
        resumeFrom: null,
        findings: null,
        cleanedAt: null,
        cleanupNote: null,
        startedAt: "2026-11-30T00:00:00.000Z",
        updatedAt: "2026-11-30T00:00:00.000Z",
        dev: {
          ciRound: 0,
          ciFailedSha: null,
          ciWait: null,
          nodeModulesReleased: false,
          fullFlowDocs: [],
          conflictRound: 0,
          conflict: null,
          resolvedFiles: [],
          reviewSessionId: null,
          prUrl: null,
        },
      });

      // Both admin and member can read projects & status
      const adminProjects = await (
        await handler(rpcReq("cyc_gw_admin", "loop/projects/list"))
      ).json();
      expect((adminProjects as { result: { projects: unknown[] } }).result.projects).toHaveLength(
        2,
      );

      const memberStatus = (await (
        await handler(rpcReq("cyc_gw_member", "loop/status"))
      ).json()) as { result?: { projects: unknown[] }; error?: unknown };
      expect(memberStatus.error).toBeUndefined();
      expect(memberStatus.result?.projects).toHaveLength(2);

      // Member performs write action with spoofed actor/actorKind: server MUST override both
      const actRes = await handler(
        rpcReq("cyc_gw_member", "loop/tickets/act", {
          project: "team.ALPHA",
          verb: "approve",
          keys: ["ALPHA-1"],
          confirmed: true,
          actor: "spoofed-attacker",
          actorKind: "operator",
        }),
      );
      expect(actRes.status).toBe(200);
      const actJson = (await actRes.json()) as { result: { results: { status: string }[] } };
      expect(actJson.result.results[0]?.status).toBe("ok");

      // Verify tracker comment uses authenticated real name + email and desktop origin
      const alphaComments = alphaTracker.comments;
      expect(alphaComments).toHaveLength(1);
      expect(alphaComments[0]?.text).toContain("Alice Chen (alice@example.com)");
      expect(alphaComments[0]?.text).toContain("在桌面端");
      expect(alphaComments[0]?.text).not.toContain("spoofed-attacker");

      // Verify actions audit table in single loop.db recorded verified actor & actorKind: "desktop"
      const alphaActions = alphaStore.actions("ALPHA-1");
      expect(alphaActions.length).toBeGreaterThanOrEqual(1);
      expect(alphaActions[0]?.data).toMatchObject({
        actor: "Alice Chen (alice@example.com)",
        actorKind: "desktop",
      });
      // Beta has zero actions (project_key isolation in single loop.db)
      expect(betaStore.actions("ALPHA-1")).toHaveLength(0);

      // Nameless user dismisses blocked run without even passing actor -> email used as actor
      const dismissRes = await handler(
        rpcReq("cyc_gw_nameless", "loop/run/dismiss", {
          project: "team.ALPHA",
          key: "ALPHA-1",
          actor: "fake",
          actorKind: "supervisor",
        }),
      );
      expect(dismissRes.status).toBe(200);
      const dismissJson = (await dismissRes.json()) as { result: { dismissed: boolean } };
      expect(dismissJson.result.dismissed).toBe(true);
      const dismissActions = alphaStore.actions("ALPHA-1").filter((a) => a.kind === "run_cancel");
      expect(dismissActions).toHaveLength(1);
      expect(dismissActions[0]?.data).toMatchObject({
        actor: "bob@example.com",
        actorKind: "desktop",
      });
    } finally {
      await loop.close();
      gwStore.close();
    }
  });

  test("isolates single-project setup failure without blocking /health, OIDC, or healthy projects", async () => {
    const dataDir = makeTempDir();
    writeLoopJson(dataDir, {
      projects: [
        {
          name: "Broken",
          projectKey: "team.BROKEN",
          planKey: "plan-key-broken",
          workspaceMode: "daemon",
          repo: { url: "https://github.com/acme/broken" },
        },
        {
          name: "Healthy",
          projectKey: "team.HEALTHY",
          planKey: "plan-key-healthy",
          workspaceMode: "daemon",
          repo: { url: "https://github.com/acme/healthy" },
        },
      ],
    });

    let loop: LoopControlPlane | undefined;
    const gwStore = new SqliteGatewayStore(":memory:");
    try {
      loop = await createLoopControlPlane({
        dataDir,
        startWorkers: false,
        setUpProject: async (file, opts) => {
          if (file.projectKey === "team.BROKEN") {
            throw new Error("tracker unreachable");
          }
          if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
          const fake = makeFakeTracker(file.projectKey);
          return makeTestUnit(file, opts.sharedDb, opts.loopDir, fake.tracker).unit;
        },
      });

      const handler = createGatewayHandler({
        config: makeConfig(dataDir),
        store: gwStore,
        key: generateSigningKey(),
        loop,
      });

      const healthRes = await handler(new Request(`${ORIGIN}/gateway/health`));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        degradedProjects: [{ projectKey: "team.BROKEN", reason: "tracker unreachable" }],
      });
      expect(
        (await handler(new Request(`${ORIGIN}/gateway/.well-known/openid-configuration`))).status,
      ).toBe(200);

      expect(loop.degradedProjects().map((d) => d.projectKey)).toEqual(["team.BROKEN"]);

      const member = gwStore.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-m",
        email: "m@example.com",
        name: "Member",
        adminEmails: [],
      });
      const admin = gwStore.upsertIdentityUser({
        provider: "authentik",
        subject: "sub-adm",
        email: "adm@example.com",
        name: "Admin",
        adminEmails: ["adm@example.com"],
      });
      gwStore.mintGatewayTokenReplacingLabel({
        userId: member.id,
        label: "m",
        tokenHash: sha256Hex("cyc_gw_m"),
        scopes: [],
      });
      gwStore.mintGatewayTokenReplacingLabel({
        userId: admin.id,
        label: "adm",
        tokenHash: sha256Hex("cyc_gw_adm"),
        scopes: [],
      });
      gwStore.mintGatewayTokenReplacingLabel({
        userId: admin.id,
        label: "exec",
        tokenHash: sha256Hex("cyc_gw_exec_forbidden"),
        scopes: ["loop:executor"],
      });

      // loop:executor token is rejected on /loop/rpc with 403
      expect((await handler(rpcReq("cyc_gw_exec_forbidden", "loop/status"))).status).toBe(403);

      // Oversized RPC body is rejected with 413 payload_too_large
      const oversized = await handler(
        new Request(`${ORIGIN}/gateway/loop/rpc`, {
          method: "POST",
          headers: {
            authorization: "Bearer cyc_gw_m",
            "content-type": "application/json",
          },
          body: "x".repeat(MAX_LOOP_RPC_BODY_BYTES + 16),
        }),
      );
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toEqual({ error: "payload_too_large" });

      // Admin MCP list_executors also exposes degradedProjects
      const mcpRes = await handler(
        new Request(`${ORIGIN}/gateway/mcp`, {
          method: "POST",
          headers: { authorization: "Bearer cyc_gw_adm", "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_executors", arguments: {} },
          }),
        }),
      );
      expect(mcpRes.status).toBe(200);
      const mcpBody = (await mcpRes.json()) as { result: { content: { text: string }[] } };
      const mcpData = JSON.parse(mcpBody.result.content[0]?.text ?? "{}") as {
        degradedProjects?: { projectKey: string }[];
      };
      expect(mcpData.degradedProjects?.map((d) => d.projectKey)).toEqual(["team.BROKEN"]);

      const statusRes = (await (await handler(rpcReq("cyc_gw_m", "loop/status"))).json()) as {
        result: { projects: { project: string }[] };
      };
      expect(statusRes.result.projects.map((p) => p.project)).toEqual(["team.HEALTHY"]);
    } finally {
      await loop?.close();
      gwStore.close();
    }
  });

  test("clears degraded state on the next successful worker step", async () => {
    const dataDir = makeTempDir();
    writeLoopJson(dataDir, {
      projects: [
        {
          name: "Flaky",
          projectKey: "team.FLAKY",
          planKey: "plan-key-flaky",
          workspaceMode: "daemon",
          repo: { url: "https://github.com/acme/flaky" },
        },
      ],
    });

    let calls = 0;
    let loop: LoopControlPlane | undefined;
    try {
      loop = await createLoopControlPlane({
        dataDir,
        startWorkers: true,
        setUpProject: async (file, opts) => {
          if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
          const fake = makeFakeTracker(file.projectKey);
          const { unit } = makeTestUnit(file, opts.sharedDb, opts.loopDir, fake.tracker, {
            intervalSeconds: 0.02,
            step: async () => {
              calls++;
              if (calls === 1) throw new Error("transient tracker outage");
              return { status: "idle" };
            },
          });
          return unit;
        },
      });

      const deadline = Date.now() + 3_000;
      while (calls < 2 && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(loop.degradedProjects()).toEqual([]);
    } finally {
      await loop?.close();
    }
  });
});
