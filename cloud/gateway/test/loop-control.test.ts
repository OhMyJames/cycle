import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ApiTracker,
  type ConfigFile,
  loadTicketArtifactDocs,
  type ProjectUnit,
  SqliteStore,
  type TicketDocumentsPort,
} from "@cycle/loop";
import * as LoopProtocol from "@cycle/protocol/loop";
import { loadConfig } from "../src/config.ts";
import { buildDocumentObjectKey, MemoryObjectStore } from "../src/documents-objects.ts";
import type { DocumentScope } from "../src/documents-scope.ts";
import { generateSigningKey } from "../src/keys.ts";
import {
  createLoopControlPlane,
  injectVerifiedActor,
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
    priority: "medium" as const,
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
  test("starts without loop.json and without Projects: lists nothing, and /health and OIDC still answer", async () => {
    const dataDir = makeTempDir();
    const store = new SqliteGatewayStore(":memory:");
    const config = makeConfig(dataDir);
    const loop = await createLoopControlPlane({ dataDir, store, startWorkers: false });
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

      const res = await handler(rpcReq("cyc_gw_member1", "loop/projects/list"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { projects: [] } });
      expect(loop.configured).toBe(true);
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
    const gwStore = new SqliteGatewayStore(":memory:");
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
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
    await loop.settled();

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
      gwStore.addProjectMember("team.ALPHA", member.id);
      gwStore.addProjectMember("team.ALPHA", nameless.id);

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

      // The admin sees both Projects; the member only the one that lists them (CYC-610)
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
      expect(memberStatus.result?.projects).toHaveLength(1);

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
        store: gwStore,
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
      await loop.settled();

      const handler = createGatewayHandler({
        config: makeConfig(dataDir),
        store: gwStore,
        key: generateSigningKey(),
        loop,
      });

      const healthRes = await handler(new Request(`${ORIGIN}/gateway/health`));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });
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
      gwStore.addProjectMember("team.BROKEN", member.id);
      gwStore.addProjectMember("team.HEALTHY", member.id);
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
    const gwStore = new SqliteGatewayStore(":memory:");
    try {
      loop = await createLoopControlPlane({
        dataDir,
        store: gwStore,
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
      gwStore.close();
    }
  });
});

const mcpCall = async (
  handler: ReturnType<typeof createGatewayHandler>,
  token: string,
  name: string,
  args: unknown,
): Promise<{ status: number; isError: boolean; text: string; data: unknown }> => {
  const res = await handler(
    new Request(`${ORIGIN}/gateway/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  if (res.status !== 200) return { status: res.status, isError: true, text: "", data: null };
  const body = (await res.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  const text = body.result.content[0]?.text ?? "";
  return { status: 200, isError: body.result.isError === true, text, data: JSON.parse(text) };
};

const addUser = (
  store: SqliteGatewayStore,
  who: string,
  token: string,
  admin = false,
): { id: string } => {
  const user = store.upsertIdentityUser({
    provider: "authentik",
    subject: `sub-${who}`,
    email: `${who}@example.com`,
    name: who,
    adminEmails: admin ? [`${who}@example.com`] : [],
  });
  store.mintGatewayTokenReplacingLabel({
    userId: user.id,
    label: "t",
    tokenHash: sha256Hex(token),
    scopes: [],
  });
  return user;
};

describe("Projects in cloud (CYC-610)", () => {
  test("imports the Projects of an old loop.json once, keeps only maxConcurrent, and does not bring a deleted one back", async () => {
    const dataDir = makeTempDir();
    const file = writeLoopJson(dataDir, {
      maxConcurrent: 2,
      projects: [
        {
          name: "Alpha",
          projectKey: "team.ALPHA",
          planKey: "plan-key-a",
          workspaceMode: "daemon",
          devAgent: "codex",
          tuning: { maxFixRounds: 4 },
          repo: { url: "https://github.com/acme/alpha", ciChecks: ["check"] },
        },
      ],
    });
    const store = new SqliteGatewayStore(":memory:");
    const setUp = async (f: ConfigFile, opts: import("@cycle/loop").SetUpOptions) => {
      if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
      return makeTestUnit(f, opts.sharedDb, opts.loopDir, makeFakeTracker(f.projectKey).tracker)
        .unit;
    };
    try {
      const first = await createLoopControlPlane({
        dataDir,
        store,
        startWorkers: false,
        setUpProject: setUp,
      });
      await first.settled();
      expect(first.runningProjects()).toEqual(["team.ALPHA"]);
      const stored = store.getProject("team.ALPHA");
      expect(stored).toMatchObject({
        name: "Alpha",
        planKey: "plan-key-a",
        repo: { forge: "github", url: "https://github.com/acme/alpha", defaultBranch: "main" },
        settings: { devAgent: "codex", tuning: { maxFixRounds: 4 }, repo: { ciChecks: ["check"] } },
      });
      expect(JSON.parse(await Bun.file(file).text())).toEqual({ maxConcurrent: 2 });
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
      await first.close();

      store.deleteProject("team.ALPHA");
      const second = await createLoopControlPlane({
        dataDir,
        store,
        startWorkers: false,
        setUpProject: setUp,
      });
      await second.settled();
      expect(second.runningProjects()).toEqual([]);
      expect(store.listProjects()).toEqual([]);
      await second.close();
    } finally {
      store.close();
    }
  });

  test("a member sees only their Projects: every Loop method treats another Project as unknown", async () => {
    const dataDir = makeTempDir();
    const gwStore = new SqliteGatewayStore(":memory:");
    for (const key of ["team.ALPHA", "team.BETA"]) {
      gwStore.createProject({
        key,
        name: key,
        planUrl: "https://plan.test/api/mcp",
        planKey: `plan-key-${key}`,
        repo: {
          forge: "github",
          url: `https://github.com/acme/${key}`,
          defaultBranch: "main",
          token: null,
        },
        settings: {},
      });
    }
    const trackers = new Map<string, ReturnType<typeof makeFakeTracker>>();
    const stores = new Map<string, SqliteStore>();
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
      startWorkers: false,
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const fake = makeFakeTracker(file.projectKey);
        trackers.set(file.projectKey, fake);
        const made = makeTestUnit(file, opts.sharedDb, opts.loopDir, fake.tracker);
        stores.set(file.projectKey, made.store);
        return made.unit;
      },
    });
    await loop.settled();
    const handler = createGatewayHandler({
      config: makeConfig(dataDir),
      store: gwStore,
      key: generateSigningKey(),
      loop,
    });
    try {
      addUser(gwStore, "root", "cyc_gw_root", true);
      const bob = addUser(gwStore, "bob", "cyc_gw_bob");
      gwStore.addProjectMember("team.BETA", bob.id);

      const call = async (token: string, method: string, params?: unknown) =>
        (await (await handler(rpcReq(token, method, params))).json()) as {
          result?: unknown;
          error?: unknown;
        };

      // Lists show only what the caller may see.
      const keysOf = (r: { result?: unknown }) =>
        (
          (r.result as { projects: { projectKey?: string; project?: string }[] }).projects ?? []
        ).map((p) => p.projectKey ?? p.project);
      expect(keysOf(await call("cyc_gw_bob", "projects/list"))).toEqual(["team.BETA"]);
      expect(keysOf(await call("cyc_gw_bob", "loop/projects/list"))).toEqual(["team.BETA"]);
      expect(keysOf(await call("cyc_gw_bob", "runs/list"))).toEqual(["team.BETA"]);
      expect(keysOf(await call("cyc_gw_bob", "loop/status"))).toEqual(["team.BETA"]);
      expect(keysOf(await call("cyc_gw_root", "loop/projects/list"))).toEqual([
        "team.ALPHA",
        "team.BETA",
      ]);

      // A hidden Project answers exactly like one that does not exist.
      expect(await call("cyc_gw_bob", "loop/board/get", { project: "team.ALPHA" })).toEqual(
        await call("cyc_gw_bob", "loop/board/get", { project: "team.NOPE" }),
      );
      expect(await call("cyc_gw_bob", "events/list", { projectKey: "team.ALPHA" })).toEqual(
        await call("cyc_gw_bob", "events/list", { projectKey: "team.NOPE" }),
      );
      expect(
        await call("cyc_gw_bob", LoopProtocol.LOOP_GRAPH_VALIDATE, {
          project: "team.ALPHA",
          nodes: [],
        }),
      ).toEqual(
        await call("cyc_gw_bob", LoopProtocol.LOOP_GRAPH_VALIDATE, {
          project: "team.NOPE",
          nodes: [],
        }),
      );
      expect(
        await call("cyc_gw_bob", LoopProtocol.LOOP_GRAPH_VALIDATE, {
          project: "team.BETA",
          nodes: [{ id: "n1", title: "Step 1", goal: "Do it", verify: ["bun run check"] }],
        }),
      ).toMatchObject({
        result: { ok: true, nodes: [{ id: "n1", title: "Step 1" }] },
      });

      // Every method, pointed at the hidden Project, returns nothing of it and changes nothing in it.
      const methods = Object.entries(LoopProtocol)
        .filter(([name, value]) => name.startsWith("LOOP_") && typeof value === "string")
        .map(([, value]) => value as string);
      expect(methods.length).toBeGreaterThanOrEqual(19);
      for (const method of methods) {
        const reply = JSON.stringify(
          await call("cyc_gw_bob", method, {
            project: "team.ALPHA",
            projectKey: "team.ALPHA",
            key: "ALPHA-1",
            keys: ["ALPHA-1"],
            verb: "approve",
            confirmed: true,
            limit: 10,
          }),
        );
        expect({ method, leaks: reply.includes("ALPHA") }).toEqual({ method, leaks: false });
      }
      expect(trackers.get("team.ALPHA")?.comments).toEqual([]);
      expect(trackers.get("team.ALPHA")?.moves).toEqual([]);

      // Membership is read on every call.
      gwStore.removeProjectMember("team.BETA", bob.id);
      expect(keysOf(await call("cyc_gw_bob", "loop/projects/list"))).toEqual([]);
    } finally {
      await loop.close();
      gwStore.close();
    }
  });

  test("admin MCP creates, changes and deletes Projects while the Loop runs, and never returns their keys", async () => {
    const dataDir = makeTempDir();
    const gwStore = new SqliteGatewayStore(":memory:");
    const setUps: ConfigFile[] = [];
    const closed: string[] = [];
    const tunings: unknown[] = [];
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
      startWorkers: false,
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        setUps.push(file);
        tunings.push(await opts.readTuning?.());
        const { unit } = makeTestUnit(
          file,
          opts.sharedDb,
          opts.loopDir,
          makeFakeTracker(file.projectKey).tracker,
        );
        return {
          ...unit,
          close: async () => {
            closed.push(file.projectKey);
          },
        };
      },
    });
    const handler = createGatewayHandler({
      config: makeConfig(dataDir),
      store: gwStore,
      key: generateSigningKey(),
      loop,
    });
    try {
      addUser(gwStore, "root", "cyc_gw_root", true);
      addUser(gwStore, "bob", "cyc_gw_bob");

      expect((await mcpCall(handler, "cyc_gw_bob", "list_projects", {})).status).toBe(403);

      const gitlabNoToken = await mcpCall(handler, "cyc_gw_root", "create_project", {
        key: "team.GL",
        name: "GL",
        planKey: "secret-plan-key-gl",
        repo: { forge: "gitlab", url: "https://gitlab.example.com/acme/gl" },
      });
      expect(gitlabNoToken.isError).toBe(true);
      expect(gitlabNoToken.text).toContain("repo.token is required");
      expect(gitlabNoToken.text).not.toContain("secret-plan-key-gl");

      const gitlabUnsaid = await mcpCall(handler, "cyc_gw_root", "create_project", {
        key: "team.GL",
        name: "GL",
        planKey: "secret-plan-key-gl",
        repo: { forge: "gitlab", url: "https://gitlab.example.com/acme/gl", token: "t-gl" },
        settings: { repo: { ciChecks: ["check"] } },
      });
      expect(gitlabUnsaid.isError).toBe(true);
      expect(gitlabUnsaid.text).toContain("settings.repo.autoMerge is required");

      const badSettings = await mcpCall(handler, "cyc_gw_root", "create_project", {
        key: "team.BAD",
        name: "Bad",
        planKey: "secret-plan-key-bad",
        repo: { forge: "github", url: "https://github.com/acme/bad" },
        settings: { devAgnet: "codex" },
      });
      expect(badSettings.isError).toBe(true);
      expect(gwStore.listProjects()).toEqual([]);

      const created = await mcpCall(handler, "cyc_gw_root", "create_project", {
        key: "team.GAMMA",
        name: "Gamma",
        planKey: "secret-plan-key-gamma",
        repo: {
          forge: "github",
          url: "https://github.com/acme/gamma",
          defaultBranch: "trunk",
          token: "secret-repo-token",
        },
        settings: { devAgent: "claude", tuning: { maxFixRounds: 3 } },
      });
      expect(created.isError).toBe(false);
      await loop.settled();
      expect(loop.runningProjects()).toEqual(["team.GAMMA"]);
      expect(setUps).toHaveLength(1);
      expect(setUps[0]).toMatchObject({
        projectKey: "team.GAMMA",
        planKey: "secret-plan-key-gamma",
        workspaceMode: "daemon",
        repoRoot: "@repo/acme/gamma",
        devAgent: "claude",
        repo: { url: "https://github.com/acme/gamma", defaultBranch: "trunk" },
      });
      expect(tunings[0]).toEqual({ maxFixRounds: 3 });

      // Only the tuning: no rebuild, and the loop reads the new value on its next step.
      await mcpCall(handler, "cyc_gw_root", "update_project", {
        key: "team.GAMMA",
        settings: { devAgent: "claude", tuning: { maxFixRounds: 5 } },
      });
      // Only the name: no rebuild either; the list shows it at once.
      await mcpCall(handler, "cyc_gw_root", "update_project", {
        key: "team.GAMMA",
        name: "Gamma 2",
      });
      await loop.settled();
      expect(setUps).toHaveLength(1);
      const listed = (await (
        await handler(rpcReq("cyc_gw_root", "loop/projects/list"))
      ).json()) as {
        result: { projects: { name: string }[] };
      };
      expect(listed.result.projects.map((p) => p.name)).toEqual(["Gamma 2"]);

      // A loop setting: rebuilt with the new value.
      await mcpCall(handler, "cyc_gw_root", "update_project", {
        key: "team.GAMMA",
        settings: { devAgent: "codex", tuning: { maxFixRounds: 5 } },
      });
      await loop.settled();
      expect(setUps).toHaveLength(2);
      expect(setUps[1]?.devAgent).toBe("codex");
      expect(tunings[1]).toEqual({ maxFixRounds: 5 });
      expect(closed).toEqual(["team.GAMMA"]);

      // No key in anything an admin reads back, nor in the audit log.
      const list = await mcpCall(handler, "cyc_gw_root", "list_projects", {});
      expect(list.data).toMatchObject({
        projects: [
          {
            key: "team.GAMMA",
            name: "Gamma 2",
            hasPlanKey: true,
            repo: { defaultBranch: "trunk", hasToken: true },
            running: true,
          },
        ],
      });
      const audit = await mcpCall(handler, "cyc_gw_root", "list_audit_logs", {});
      for (const text of [list.text, created.text, audit.text]) {
        expect(text).not.toContain("secret-plan-key-gamma");
        expect(text).not.toContain("secret-repo-token");
      }

      const deleted = await mcpCall(handler, "cyc_gw_root", "delete_project", {
        key: "team.GAMMA",
      });
      expect(deleted.isError).toBe(false);
      await loop.settled();
      expect(loop.runningProjects()).toEqual([]);
      expect(closed).toEqual(["team.GAMMA", "team.GAMMA"]);
    } finally {
      await loop.close();
      gwStore.close();
    }
  });
});

describe("Projects in cloud with workers running (CYC-610)", () => {
  test("a settings change hands over between steps: the old unit stops before the new one steps; delete stops all steps", async () => {
    const dataDir = makeTempDir();
    const gwStore = new SqliteGatewayStore(":memory:");
    type Instance = { steps: number; closes: number; firstStepAt: number; lastStepAt: number };
    const instances: Instance[] = [];
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
      startWorkers: true,
      retryMs: 60_000,
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const me: Instance = { steps: 0, closes: 0, firstStepAt: 0, lastStepAt: 0 };
        instances.push(me);
        const { unit } = makeTestUnit(
          file,
          opts.sharedDb,
          opts.loopDir,
          makeFakeTracker(file.projectKey).tracker,
          {
            intervalSeconds: 0.01,
            step: async () => {
              me.steps++;
              const at = performance.now();
              if (me.firstStepAt === 0) me.firstStepAt = at;
              await Bun.sleep(15);
              me.lastStepAt = performance.now();
              return { status: "idle" };
            },
          },
        );
        return {
          ...unit,
          close: async () => {
            me.closes++;
          },
        };
      },
    });
    const project = (devAgent: string) => ({
      key: "team.HOT",
      name: "Hot",
      planUrl: "https://plan.test/api/mcp",
      planKey: "k",
      repo: {
        forge: "github" as const,
        url: "https://github.com/acme/hot",
        defaultBranch: "main",
        token: null,
      },
      settings: { devAgent },
    });
    const until = async (ok: () => boolean) => {
      const deadline = Date.now() + 3_000;
      while (!ok() && Date.now() < deadline) await Bun.sleep(10);
      expect(ok()).toBe(true);
    };
    try {
      gwStore.createProject(project("claude"));
      loop.projectsChanged("team.HOT");
      await until(() => (instances[0]?.steps ?? 0) >= 2);

      gwStore.updateProject(project("codex"));
      loop.projectsChanged("team.HOT");
      await loop.settled();
      await until(() => (instances[1]?.steps ?? 0) >= 2);
      const [old, next] = instances as [Instance, Instance];
      expect(old.closes).toBe(1);
      expect(old.lastStepAt).toBeLessThanOrEqual(next.firstStepAt);
      const oldSteps = old.steps;

      gwStore.deleteProject("team.HOT");
      loop.projectsChanged("team.HOT");
      await loop.settled();
      expect(next.closes).toBe(1);
      const stepsAtDelete = next.steps;
      await Bun.sleep(80);
      expect(next.steps).toBe(stepsAtDelete);
      expect(old.steps).toBe(oldSteps);
      expect(loop.runningProjects()).toEqual([]);
    } finally {
      await loop.close();
      gwStore.close();
    }
  });
});

describe("review fixes (CYC-610)", () => {
  test("a partial import keeps only the failed entries in loop.json, tightens its mode, and a deleted Project does not return", async () => {
    const dataDir = makeTempDir();
    const file = writeLoopJson(
      dataDir,
      {
        maxConcurrent: 3,
        projects: [
          {
            name: "Good",
            projectKey: "team.GOOD",
            planKey: "k-good",
            workspaceMode: "daemon",
            repo: { url: "https://github.com/acme/good" },
          },
          {
            name: "Bad",
            projectKey: "team.BAD",
            planKey: "k-bad",
            workspaceMode: "daemon",
            repo: { url: "https://github.com/acme/bad", forge: "bitbucket" },
          },
        ],
      },
      0o644,
    );
    const store = new SqliteGatewayStore(":memory:");
    const setUp = async (f: ConfigFile, opts: import("@cycle/loop").SetUpOptions) => {
      if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
      return makeTestUnit(f, opts.sharedDb, opts.loopDir, makeFakeTracker(f.projectKey).tracker)
        .unit;
    };
    try {
      const first = await createLoopControlPlane({
        dataDir,
        store,
        startWorkers: false,
        setUpProject: setUp,
      });
      await first.settled();
      expect(store.listProjects().map((p) => p.key)).toEqual(["team.GOOD"]);
      const kept = JSON.parse(await Bun.file(file).text()) as {
        maxConcurrent: number;
        projects: { projectKey: string }[];
      };
      expect(kept.maxConcurrent).toBe(3);
      expect(kept.projects.map((p) => p.projectKey)).toEqual(["team.BAD"]);
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
      await first.close();

      store.deleteProject("team.GOOD");
      const second = await createLoopControlPlane({
        dataDir,
        store,
        startWorkers: false,
        setUpProject: setUp,
      });
      await second.settled();
      expect(store.listProjects()).toEqual([]);
      await second.close();
    } finally {
      store.close();
    }
  });

  test("an unreadable loop.json does not keep the gateway from starting", async () => {
    const dataDir = makeTempDir();
    writeLoopJson(dataDir, "{not json");
    const store = new SqliteGatewayStore(":memory:");
    try {
      const loop = await createLoopControlPlane({ dataDir, store, startWorkers: false });
      expect(loop.configured).toBe(true);
      await loop.close();
    } finally {
      store.close();
    }
  });

  test("deleting a Project interrupts the turns it has in flight; a settings change does not", async () => {
    const dataDir = makeTempDir();
    const gwStore = new SqliteGatewayStore(":memory:");
    const cancelled: string[] = [];
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
      startWorkers: false,
      setUpProject: async (file, opts) => {
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const made = makeTestUnit(
          file,
          opts.sharedDb,
          opts.loopDir,
          makeFakeTracker(file.projectKey).tracker,
        );
        await made.store.save({
          key: "DEL-1",
          issueId: 1,
          issueNumber: 1,
          title: "t",
          kind: "dev",
          phase: "dev",
          round: 1,
          worktree: "/tmp/wt/del-1",
          localBranch: "b",
          remoteBranch: "b",
          devSessionId: null,
          qaSessionId: null,
          replacedSessions: [],
          blockedReason: null,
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
        const api = made.unit.api;
        if (api === undefined) throw new Error("expected api");
        return {
          ...made.unit,
          api: {
            ...api,
            cancelRun: async (key: string) => {
              cancelled.push(key);
              return true;
            },
          },
        };
      },
    });
    const project = (devAgent: string) => ({
      key: "team.DEL",
      name: "Del",
      planUrl: "https://plan.test/api/mcp",
      planKey: "k",
      repo: {
        forge: "github" as const,
        url: "https://github.com/acme/del",
        defaultBranch: "main",
        token: null,
      },
      settings: { devAgent },
    });
    try {
      gwStore.createProject(project("claude"));
      loop.projectsChanged("team.DEL");
      await loop.settled();
      gwStore.updateProject(project("codex"));
      loop.projectsChanged("team.DEL");
      await loop.settled();
      expect(cancelled).toEqual([]);
      gwStore.deleteProject("team.DEL");
      loop.projectsChanged("team.DEL");
      await loop.settled();
      expect(cancelled).toEqual(["DEL-1"]);
    } finally {
      await loop.close();
      gwStore.close();
    }
  });

  test("injectVerifiedActor covers loop/tickets/create, loop/tickets/update, and loop/ticket/agent/set", () => {
    const user = { name: "Alice Chen", email: "alice@example.com" };
    for (const method of [
      LoopProtocol.LOOP_TICKETS_CREATE,
      LoopProtocol.LOOP_TICKETS_UPDATE,
      LoopProtocol.LOOP_TICKET_AGENT_SET,
    ]) {
      expect(
        injectVerifiedActor(
          method,
          { project: "team.ALPHA", title: "x", actor: "spoofed", actorKind: "operator" },
          user,
        ),
      ).toEqual({
        project: "team.ALPHA",
        title: "x",
        actor: "Alice Chen (alice@example.com)",
        actorKind: "desktop",
      });
    }
  });

  test("in-process ticketDocuments.readTicketDocumentContent reads pinned version and surfaces errors for loadTicketArtifactDocs", async () => {
    const dataDir = makeTempDir();
    const gwStore = new SqliteGatewayStore(":memory:");
    const objects = new MemoryObjectStore();
    const projectKey = "team.DOC";
    const ticketKey = "team.DOC-1";
    const adminScope: DocumentScope = {
      kind: "project",
      userId: "u-admin",
      admin: true,
      projectKeys: new Set(),
    };
    const user = gwStore.upsertIdentityUser({
      provider: "authentik",
      subject: "sub-doc-admin",
      email: "admin@example.com",
      name: "Admin",
      adminEmails: ["admin@example.com"],
    });
    gwStore.createProject({
      key: projectKey,
      name: "Doc",
      planUrl: "https://plan.test/api/mcp",
      planKey: "k",
      repo: {
        forge: "github",
        url: "https://github.com/acme/doc",
        defaultBranch: "main",
        token: null,
      },
      settings: {},
    });

    let capturedPort: TicketDocumentsPort | undefined;
    const loop = await createLoopControlPlane({
      dataDir,
      store: gwStore,
      documentsObjectStore: objects,
      startWorkers: false,
      setUpProject: async (file, opts) => {
        capturedPort = opts.ticketDocuments;
        if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
        const { tracker } = makeFakeTracker(file.projectKey);
        return makeTestUnit(file, opts.sharedDb, opts.loopDir, tracker).unit;
      },
    });

    try {
      await loop.settled();
      expect(capturedPort).toBeDefined();
      const port = capturedPort as TicketDocumentsPort;

      const v1Text = "# Pinned Intent v1\n";
      const v2Text = "# Newer Intent v2\n";
      const v1Bytes = new TextEncoder().encode(v1Text);
      const v2Bytes = new TextEncoder().encode(v2Text);
      const created = gwStore.createDocument(adminScope, {
        projectKey,
        path: "docs/intent.md",
        contentType: "text/markdown; charset=utf-8",
        size: v1Bytes.byteLength,
        sha256: sha256Hex(v1Text),
        createdBy: user.id,
        via: "web",
        sessionId: null,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const docId = created.document.id;
      await objects.put(buildDocumentObjectKey(projectKey, docId, 1), v1Bytes, {
        contentType: "text/markdown; charset=utf-8",
      });
      expect(
        gwStore.attachDocumentToTicket(adminScope, projectKey, ticketKey, docId, user.id).ok,
      ).toBe(true);
      expect(
        gwStore.pinTicketDocuments(
          adminScope,
          projectKey,
          ticketKey,
          [{ documentId: docId, version: 1 }],
          user.id,
        ).ok,
      ).toBe(true);

      // Publish v2 after pinning: pinned content must remain v1 and updatedAfterPin must be true
      const v2 = gwStore.appendDocumentVersion(adminScope, {
        documentId: docId,
        baseVersion: 1,
        contentType: "text/markdown; charset=utf-8",
        size: v2Bytes.byteLength,
        sha256: sha256Hex(v2Text),
        createdBy: user.id,
        via: "web",
        sessionId: null,
      });
      expect(v2.ok).toBe(true);
      await objects.put(buildDocumentObjectKey(projectKey, docId, 2), v2Bytes, {
        contentType: "text/markdown; charset=utf-8",
      });

      const res = await port.readTicketDocumentContent(projectKey, ticketKey, docId, 1);
      expect(res.encoding).toBe("utf8");
      expect(res.content).toBe("# Pinned Intent v1\n");
      expect(res.version.version).toBe(1);
      expect(res.pin.pinnedVersion).toBe(1);
      expect(res.pin.latestVersion).toBe(2);
      expect(res.pin.updatedAfterPin).toBe(true);

      const loaded = await loadTicketArtifactDocs(port, projectKey, ticketKey);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.docs).toHaveLength(1);
        expect(loaded.docs[0]?.version).toBe(1);
        expect(loaded.docs[0]?.content).toBe("# Pinned Intent v1\n");
        expect(loaded.updatedAfterPin).toHaveLength(1);
        expect(loaded.note).toContain("文档有更新但未采用");
      }

      // Wrong version rejected
      await expect(port.readTicketDocumentContent(projectKey, ticketKey, docId, 2)).rejects.toThrow(
        "pinned version 2 not found",
      );
      await expect(port.readTicketDocumentContent(projectKey, ticketKey, docId, 0)).rejects.toThrow(
        "version must be a positive integer",
      );

      // Unpinned document rejected
      const unpinnedText = "# Unpinned\n";
      const unpinnedBytes = new TextEncoder().encode(unpinnedText);
      const unpinned = gwStore.createDocument(adminScope, {
        projectKey,
        path: "docs/unpinned.md",
        contentType: "text/markdown; charset=utf-8",
        size: unpinnedBytes.byteLength,
        sha256: sha256Hex(unpinnedText),
        createdBy: user.id,
        via: "web",
        sessionId: null,
      });
      expect(unpinned.ok).toBe(true);
      if (!unpinned.ok) return;
      await objects.put(buildDocumentObjectKey(projectKey, unpinned.document.id, 1), unpinnedBytes);
      expect(
        gwStore.attachDocumentToTicket(
          adminScope,
          projectKey,
          ticketKey,
          unpinned.document.id,
          user.id,
        ).ok,
      ).toBe(true);
      await expect(
        port.readTicketDocumentContent(projectKey, ticketKey, unpinned.document.id),
      ).rejects.toThrow(`pinned document ${unpinned.document.id} not found`);

      // Missing blob in object store raises an error that loadTicketArtifactDocs turns into a block
      const missingTicketKey = "team.DOC-2";
      const missingDoc = gwStore.createDocument(adminScope, {
        projectKey,
        path: "docs/missing-blob.md",
        contentType: "text/markdown; charset=utf-8",
        size: 10,
        sha256: sha256Hex("0123456789"),
        createdBy: user.id,
        via: "web",
        sessionId: null,
      });
      expect(missingDoc.ok).toBe(true);
      if (!missingDoc.ok) return;
      expect(
        gwStore.attachDocumentToTicket(
          adminScope,
          projectKey,
          missingTicketKey,
          missingDoc.document.id,
          user.id,
        ).ok,
      ).toBe(true);
      expect(
        gwStore.pinTicketDocuments(
          adminScope,
          projectKey,
          missingTicketKey,
          [{ documentId: missingDoc.document.id, version: 1 }],
          user.id,
        ).ok,
      ).toBe(true);

      await expect(
        port.readTicketDocumentContent(projectKey, missingTicketKey, missingDoc.document.id, 1),
      ).rejects.toThrow("document content missing from object store");
      const missingLoad = await loadTicketArtifactDocs(port, projectKey, missingTicketKey);
      expect(missingLoad.ok).toBe(false);
      if (!missingLoad.ok) {
        expect(missingLoad.reason).toContain("docs/missing-blob.md");
        expect(missingLoad.reason).toContain("不存在");
      }

      // Unconfigured object store raises an error that loadTicketArtifactDocs turns into a block
      let noObjPort: TicketDocumentsPort | undefined;
      const loopNoObj = await createLoopControlPlane({
        dataDir: makeTempDir(),
        store: gwStore,
        startWorkers: false,
        setUpProject: async (file, opts) => {
          noObjPort = opts.ticketDocuments;
          if (!opts.sharedDb || !opts.loopDir) throw new Error("expected sharedDb and loopDir");
          const { tracker } = makeFakeTracker(file.projectKey);
          return makeTestUnit(file, opts.sharedDb, opts.loopDir, tracker).unit;
        },
      });
      try {
        await loopNoObj.settled();
        expect(noObjPort).toBeDefined();
        const unconfigured = noObjPort as TicketDocumentsPort;
        await expect(
          unconfigured.readTicketDocumentContent(projectKey, ticketKey, docId, 1),
        ).rejects.toThrow("document object store is not configured");
        const uncfgLoad = await loadTicketArtifactDocs(unconfigured, projectKey, ticketKey);
        expect(uncfgLoad.ok).toBe(false);
        if (!uncfgLoad.ok) {
          expect(uncfgLoad.reason).toContain("docs/intent.md");
          expect(uncfgLoad.reason).toContain("document object store is not configured");
        }
      } finally {
        await loopNoObj.close();
      }
    } finally {
      await loop.close();
      gwStore.close();
    }
  });
});
