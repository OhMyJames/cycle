import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, SqliteStore } from "../src/db/store.ts";
import type { FlowHost } from "../src/engine/flow.ts";
import { createWtSession } from "../src/flows/dev/index.ts";
import { reviewTask } from "../src/flows/review/index.ts";
import { PlanFlow } from "../src/operator/plan/index.ts";
import { loadRoles, ROLES, sessionAgent } from "../src/roles.ts";
import type { SessionInput, SessionRole, Sessions } from "../src/types.ts";
import {
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  PASS,
  REVIEW_MERGE,
  stubForge,
  stubWorkspace,
  WT,
} from "./helpers.ts";

const dirs: string[] = [];
const tmpDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "cycle-loop-ticket-agent-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fixedNow =
  (iso = "2026-12-10T01:00:00.000Z") =>
  () =>
    new Date(iso);

class RecordingSessions extends FakeSessions {
  recorded: SessionInput[] = [];
  override async create(input: SessionInput) {
    this.recorded.push(input);
    return super.create(input);
  }
}

describe("SqliteStore ticket agent storage & audit", () => {
  test("records, reads, updates, and clears per-ticket agent keyed by project + ticket number", () => {
    const dir = tmpDir();
    const db = openDb(dir);
    try {
      const cyc = SqliteStore.forProject(db, dir, "infra.CYC", fixedNow());
      const ops = SqliteStore.forProject(db, dir, "infra.OPS", fixedNow());

      expect(cyc.ticketAgent(655)).toBeNull();
      expect(ops.ticketAgent(655)).toBeNull();
      expect(cyc.ticketAgents().size).toBe(0);

      const first = cyc.setTicketAgent(655, "claude", { actor: "alice", actorKind: "user" });
      expect(first.previous).toBeNull();
      expect(first.agent).toBe("claude");
      expect(first.actionId).toBeGreaterThan(0);

      expect(cyc.ticketAgent(655)).toBe("claude");
      expect(ops.ticketAgent(655)).toBeNull();
      expect(cyc.ticketAgents()).toEqual(new Map([[655, "claude"]]));

      ops.setTicketAgent(655, "codex", "bob");
      expect(cyc.ticketAgent(655)).toBe("claude");
      expect(ops.ticketAgent(655)).toBe("codex");

      const second = cyc.setTicketAgent(655, "codex", { actor: "carol", actorKind: "user" });
      expect(second.previous).toBe("claude");
      expect(second.agent).toBe("codex");
      expect(cyc.ticketAgent(655)).toBe("codex");

      const cleared = cyc.setTicketAgent(655, null, { actor: "alice", actorKind: "user" });
      expect(cleared.previous).toBe("codex");
      expect(cleared.agent).toBeNull();
      expect(cyc.ticketAgent(655)).toBeNull();
      expect(cyc.ticketAgents().size).toBe(0);
      expect(ops.ticketAgent(655)).toBe("codex");
    } finally {
      db.close();
    }
  });

  test("writes an audit action with actor on every change, isolated per project", () => {
    const dir = tmpDir();
    const db = openDb(dir);
    try {
      const cyc = SqliteStore.forProject(
        db,
        dir,
        "infra.CYC",
        fixedNow("2026-12-10T02:00:00.000Z"),
      );
      const ops = SqliteStore.forProject(
        db,
        dir,
        "infra.OPS",
        fixedNow("2026-12-10T02:01:00.000Z"),
      );

      const a1 = cyc.setTicketAgent(42, "claude", { actor: "alice", actorKind: "user" });
      const a2 = cyc.setTicketAgent(42, "agy", { actor: "bob", actorKind: "operator" });
      const a3 = cyc.setTicketAgent(42, null, { actor: "alice", actorKind: "user" });
      ops.setTicketAgent(42, "codex", "dave");

      const cycActions = cyc.actions("CYC-42");
      expect(cycActions).toEqual([
        {
          id: a1.actionId,
          ts: "2026-12-10T02:00:00.000Z",
          runKey: "CYC-42",
          kind: "ticket_agent_set",
          data: {
            ticketNumber: 42,
            previous: null,
            agent: "claude",
            actor: "alice",
            actorKind: "user",
          },
        },
        {
          id: a2.actionId,
          ts: "2026-12-10T02:00:00.000Z",
          runKey: "CYC-42",
          kind: "ticket_agent_set",
          data: {
            ticketNumber: 42,
            previous: "claude",
            agent: "agy",
            actor: "bob",
            actorKind: "operator",
          },
        },
        {
          id: a3.actionId,
          ts: "2026-12-10T02:00:00.000Z",
          runKey: "CYC-42",
          kind: "ticket_agent_set",
          data: {
            ticketNumber: 42,
            previous: "agy",
            agent: null,
            actor: "alice",
            actorKind: "user",
          },
        },
      ]);

      const opsActions = ops.actions("OPS-42");
      expect(opsActions).toHaveLength(1);
      expect(opsActions[0]?.data).toEqual({
        ticketNumber: 42,
        previous: null,
        agent: "codex",
        actor: "dave",
      });
    } finally {
      db.close();
    }
  });

  test("rejects missing actor, blank agent, or invalid ticket number", () => {
    const dir = tmpDir();
    const store = SqliteStore.open(dir, fixedNow());
    try {
      expect(() => store.setTicketAgent(1, "claude", "   ")).toThrow(/actor/i);
      expect(() => store.setTicketAgent(1, "  ", "alice")).toThrow(/agent/i);
      expect(() => store.setTicketAgent(0, "claude", "alice")).toThrow(/ticket/i);
      expect(() => store.setTicketAgent(-5, "claude", "alice")).toThrow(/ticket/i);
      expect(() => store.setTicketAgent(1.5, "claude", "alice")).toThrow(/ticket/i);
      expect(store.actions()).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("sessionAgent with ticket agent", () => {
  const ALL_ROLES = Object.keys(ROLES) as SessionRole[];
  const DEV_ROLES = ALL_ROLES.filter((r) => ROLES[r].group === "dev");
  const NON_DEV_ROLES = ALL_ROLES.filter((r) => ROLES[r].group !== "dev");

  test("when ticket agent is unset, every role resolves identically to today", () => {
    const cases = [
      config({}),
      config({ devAgent: "claude", devModel: "opus", devEffort: "low" }),
      config({ qaAgent: "codex", qaModel: "gpt-5.4", qaEffort: "high" }),
      config({ reviewAgent: "agy", reviewModel: "gemini-4-neon", reviewEffort: "medium" }),
    ];
    for (const cfg of cases) {
      for (const role of ALL_ROLES) {
        const baseline = sessionAgent(cfg, role);
        expect(sessionAgent(cfg, role, undefined)).toEqual(baseline);
        expect(sessionAgent(cfg, role, null)).toEqual(baseline);
        expect(sessionAgent(cfg, role, "")).toEqual(baseline);
      }
    }
  });

  test("when ticket agent is set, dev-group roles use it with role-profile defaults and ignore project dev overrides", () => {
    const roles = loadRoles();
    const cfg = config({
      roles,
      devAgent: "agy",
      devModel: "project-dev-model",
      devEffort: "low",
      qaAgent: "codex",
      qaModel: "project-qa-model",
      qaEffort: "high",
      reviewAgent: "codex",
      reviewModel: "project-review-model",
      reviewEffort: "medium",
    });

    // dev.md defines claude: { model: "sonnet", effort: "high" } and plugins: ["cycle-dev"]
    expect(sessionAgent(cfg, "dev", "claude")).toEqual({
      agent: "claude",
      model: "sonnet",
      effort: "high",
      plugins: ["cycle-dev"],
    });

    // dev.md has no codex entry -> model and effort must NOT fall back to project devModel/devEffort
    expect(sessionAgent(cfg, "dev", "codex")).toEqual({
      agent: "codex",
      plugins: ["cycle-dev"],
    });

    for (const role of DEV_ROLES) {
      const resolved = sessionAgent(cfg, role, "codex");
      const own = roles[role].agent;
      const entry = Object.hasOwn(own, "codex") ? own.codex : undefined;
      const expected = typeof entry === "object" ? entry : undefined;
      expect(resolved.agent).toBe("codex");
      expect(resolved.model).toBe(expected?.model);
      expect(resolved.effort).toBe(expected?.effort);
    }
  });

  test("qa and review groups stay on project settings even when ticket agent is set", () => {
    const cfg = config({
      devAgent: "agy",
      devModel: "project-dev-model",
      qaAgent: "codex",
      qaModel: "project-qa-model",
      qaEffort: "high",
      reviewAgent: "claude",
      reviewModel: "project-review-model",
      reviewEffort: "low",
    });

    for (const role of NON_DEV_ROLES) {
      expect(sessionAgent(cfg, role, "agy")).toEqual(sessionAgent(cfg, role));
      expect(sessionAgent(cfg, role, "codex")).toEqual(sessionAgent(cfg, role));
      expect(sessionAgent(cfg, role, "claude")).toEqual(sessionAgent(cfg, role));
    }
  });
});

describe("session creation threads per-ticket agent", () => {
  const makeHost = (store: SqliteStore, sessions: Sessions, cfg = config()): FlowHost => ({
    d: {
      config: cfg,
      tracker: new FakeTracker([]),
      sessions,
      exec: async () => ({ code: 0, output: "", timedOut: false }),
      forge: stubForge(),
      workspace: stubWorkspace(),
      store,
      clock: { now: fixedNow() },
      log: () => {},
      env: {},
    },
    need: <T>(v: T | undefined) => {
      if (v === undefined) throw new Error("missing");
      return v;
    },
    net: async (_k, _op, fn) => fn(),
    netExec: async (_k, _op, fn) => fn(),
    turn: async () => done(),
    snapshot: async () => "snap",
    reconcile: {} as FlowHost["reconcile"],
    clear: async () => {},
    mirror: () => {},
    clearPhase: async () => {},
    mustHaveEnded: () => {},
  });

  test("createWtSession uses ticket agent for dev, research, and graph_planner, while qa and research_qa stay on project settings", async () => {
    const dir = tmpDir();
    const store = SqliteStore.open(dir, fixedNow());
    try {
      const cfg = config({
        devAgent: "agy",
        devModel: "project-dev-model",
        devEffort: "low",
        qaAgent: "codex",
        qaModel: "project-qa-model",
        qaEffort: "high",
      });
      const sessions = new RecordingSessions({ dev: [], qa: [] });
      const host = makeHost(store, sessions, cfg);

      store.setTicketAgent(101, "claude", "alice");

      await createWtSession(host, "CYC-101", 101, "dev", "[CYC-101] Dev");
      await createWtSession(host, "CYC-101", 101, "research", "[CYC-101] Research");
      await createWtSession(host, "CYC-101", 101, "graph_planner", "[CYC-101] Graph Planner");
      await createWtSession(host, "CYC-101", 101, "qa", "[CYC-101] QA");
      await createWtSession(host, "CYC-101", 101, "research_qa", "[CYC-101] Research QA");
      // Ticket 102 has no override -> stays on project dev settings
      await createWtSession(host, "CYC-102", 102, "dev", "[CYC-102] Dev");

      expect(
        sessions.recorded.map(({ role, run, agent, model, effort }) => ({
          role,
          run,
          agent,
          model,
          effort,
        })),
      ).toEqual([
        { role: "dev", run: "CYC-101", agent: "claude", model: "sonnet", effort: "high" },
        { role: "research", run: "CYC-101", agent: "claude", model: "sonnet", effort: "high" },
        {
          role: "graph_planner",
          run: "CYC-101",
          agent: "claude",
          model: "sonnet",
          effort: "medium",
        },
        {
          role: "qa",
          run: "CYC-101",
          agent: "codex",
          model: "project-qa-model",
          effort: "high",
        },
        {
          role: "research_qa",
          run: "CYC-101",
          agent: "codex",
          model: "project-qa-model",
          effort: "high",
        },
        {
          role: "dev",
          run: "CYC-102",
          agent: "agy",
          model: "project-dev-model",
          effort: "low",
        },
      ]);
    } finally {
      store.close();
    }
  });

  test("review flow stays on project review settings even when ticket agent is set", async () => {
    const dir = tmpDir();
    const store = SqliteStore.open(dir, fixedNow());
    try {
      const cfg = config({
        devAgent: "agy",
        reviewAgent: "codex",
        reviewModel: "project-review-model",
        reviewEffort: "medium",
      });
      store.setTicketAgent(77, "claude", "alice");

      const sessions = new RecordingSessions({ dev: [], qa: [], review: [done(REVIEW_MERGE)] });
      const ws = stubWorkspace({
        head: async () => ({ ok: true as const, sha: "abc123456789" }),
        diff: async () => "diff --git a/a.ts b/a.ts",
      });
      const host = makeHost(store, sessions, cfg);
      host.d.workspace = ws;
      host.turn = async (_run, sid, prompt, ctx) => sessions.turn(sid, prompt, ctx);

      const res = await reviewTask(host, {
        key: "CYC-77",
        repo: "org/repo",
        pr: 9,
        headSha: "abc123456789",
        origin: "dev:CYC-77",
        worktree: WT,
        prRef: "https://github.com/org/repo/pull/9",
        ciKnownGreen: true,
        ciChecks: ["check"],
        comment: false,
        context: {
          kind: "ticket",
          issue: issue({ number: 77, key: "CYC-77", title: "Ticket 77" }),
          criteria: [],
          resolvedFiles: [],
        },
      });
      expect(res.kind).toBe("concluded");
      expect(sessions.recorded).toHaveLength(1);
      expect(sessions.recorded[0]).toMatchObject({
        role: "review",
        agent: "codex",
        model: "project-review-model",
        effort: "medium",
      });
    } finally {
      store.close();
    }
  });

  test("PlanFlow shape session uses ticket agent while shape_qa stays on project qa settings", async () => {
    const dir = tmpDir();
    const store = SqliteStore.open(dir, fixedNow());
    try {
      const cfg = config({
        stateDir: dir,
        devAgent: "agy",
        devModel: "project-dev-model",
        devEffort: "low",
        qaAgent: "codex",
        qaModel: "project-qa-model",
        qaEffort: "high",
        planning: {
          labels: { pending: 31, awaitingAnswer: 32, skip: 33, fullProcess: null },
          backlogColumn: 21,
          epicTypeId: 29,
          templates: { feature: "tmpl-f", bug: "tmpl-b" },
          maxPending: 5,
          intervalMinutes: 60,
          maxSplit: 3,
        },
      });
      const backlogIssue = issue({
        id: 500,
        number: 50,
        key: "CYC-50",
        title: "Need shaping",
        description: "raw idea",
        columnId: 21,
        labelIds: [],
      });
      store.setTicketAgent(50, "claude", "alice");

      const tracker = new FakeTracker([backlogIssue]);
      const triageReply =
        '<triage>\n{"key":"CYC-50","category":"能做","priority":"medium","reason":"ready"}\n</triage>\n<order>CYC-50</order>';
      const shapeReply = [
        "<title>Need shaping</title>",
        "<description>Opening sentence explaining what and why.\n\n## 背景与证据\nx\n\n## 范围\nx\n\n## 非目标\nx\n\n## 涉及面\n`cloud/loop`\n\n## 验收标准\n\n1. ok。验证：`bun run check`</description>",
        "<notes>shaped</notes>",
      ].join("\n");
      const sessions = new RecordingSessions({
        dev: [],
        qa: [],
        triage: [done(triageReply)],
        shape: [done(shapeReply)],
        shape_qa: [done(PASS)],
      });
      const ws = stubWorkspace({
        readText: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        checkPaths: async () => ({ "cloud/loop": true }),
      });
      const host = makeHost(store, sessions, cfg);
      host.d.tracker = tracker;
      host.d.workspace = ws;
      host.turn = async (_run, sid, prompt, ctx) => sessions.turn(sid, prompt, ctx);

      const flow = new PlanFlow(host);
      const want = await flow.intake().want(new Set());
      expect("begin" in want).toBe(true);
      if ("begin" in want) {
        await want.begin.open();
        await want.begin.go();
      }

      const shapeRec = sessions.recorded.find((s) => s.role === "shape");
      const shapeQaRec = sessions.recorded.find((s) => s.role === "shape_qa");
      const triageRec = sessions.recorded.find((s) => s.role === "triage");

      expect(triageRec).toMatchObject({
        role: "triage",
        agent: "agy",
        model: "project-dev-model",
        effort: "low",
      });
      expect(shapeRec).toMatchObject({
        role: "shape",
        agent: "claude",
        model: "sonnet",
        effort: "medium",
      });
      expect(shapeQaRec).toMatchObject({
        role: "shape_qa",
        agent: "codex",
        model: "project-qa-model",
        effort: "high",
      });
    } finally {
      store.close();
    }
  });
});
