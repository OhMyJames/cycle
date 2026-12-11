import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as LP from "@cycle/protocol/loop";
import fc from "fast-check";
import { ApiError, type ApiTracker, LoopApiHandler, type ProjectApi } from "../src/api.ts";
import { CriteriaBook } from "../src/criteria.ts";
import { importProjectDb } from "../src/db/import-project.ts";
import { DB_FILE, openDb, SqliteStore } from "../src/db/store.ts";
import { Engine } from "../src/engine/engine.ts";
import { MAX_ATTEMPTS, marker, Reconciler, writeIntent } from "../src/engine/reconcile.ts";
import { devFlow } from "../src/flows/dev/index.ts";
import { PrFlow } from "../src/flows/pr/index.ts";
import { designFlow, ResearchFlow } from "../src/flows/research/index.ts";
import { reviewTask } from "../src/flows/review/index.ts";
import { buildGraph } from "../src/graph.ts";
import {
  buildBoundedExportFiles,
  executeOperatorAction,
  markDelivered,
} from "../src/operator/index.ts";
import { PlanFlow } from "../src/operator/plan/index.ts";
import { toIssue } from "../src/plan-mcp.ts";
import type { CiStatus, OpenPr, PrState } from "../src/ports/forge.ts";
import { computeStats } from "../src/stats.ts";
import { applyPatch, type RunRecord, RunRecordSchema } from "../src/store.ts";
import { type Issue, type IssueComment, resolveProjectIssueKey, type Stage } from "../src/types.ts";
import { type DepsInput, Pipeline } from "./exec-workspace.ts";
import {
  config,
  done,
  FakeSessions,
  FakeTracker,
  greenCi,
  issue,
  makeExec,
  PASS,
  REVIEW_MERGE,
  readyDescription,
  stubForge,
  stubWorkspace,
  type World,
} from "./helpers.ts";

const templateDbDir = mkdtempSync(join(tmpdir(), "loop-stateful-tpl-"));
{
  const tplDb = openDb(templateDbDir);
  tplDb.run("PRAGMA wal_checkpoint(TRUNCATE)");
  tplDb.close();
}
afterAll(() => {
  rmSync(templateDbDir, { recursive: true, force: true });
});

const openFastDb = (dir: string) => {
  const db = openDb(dir);
  db.run("PRAGMA synchronous = OFF");
  return db;
};

const openFastStore = (dir: string, now: () => Date) => {
  const s = SqliteStore.open(dir, now);
  s.db.run("PRAGMA synchronous = OFF");
  return s;
};
const tempDirs: string[] = [];
const makeTempDir = (prefix = "loop-stateful-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  copyFileSync(join(templateDbDir, DB_FILE), join(dir, DB_FILE));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const makeRun = (key: string, over: Record<string, unknown> = {}): RunRecord => {
  const num = Number(key.slice(key.lastIndexOf("-") + 1)) || 1;
  return RunRecordSchema.parse({
    key,
    kind: "dev",
    issueId: 100 + num,
    issueNumber: num,
    title: `Run ${key}`,
    phase: "dev",
    round: 0,
    worktree: `/wt/${key}`,
    localBranch: `worktree-auto/cyc-${num}`,
    remoteBranch: `auto/cyc-${num}`,
    devSessionId: `dev-${num}`,
    qaSessionId: null,
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    findings: null,
    startedAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    dev: {},
    ...over,
  });
};

describe("M1: Reconciler outbox causal ordering, idempotency & fault-injection model (CYC-480, CYC-495, CYC-497, 9b3fc900)", () => {
  type FaultMode = "ok" | "network" | "timeout" | "error" | "not_found";

  type M1Model = {
    seq: number;
    fault: FaultMode;
    humanMovedCols: Map<number, number>;
  };

  type M1Real = {
    store: SqliteStore;
    tracker: FakeTracker;
    reconciler: Reconciler;
    cfg: ReturnType<typeof config>;
    advance: (ms: number) => void;
    setFault: (mode: FaultMode) => void;
    baseIssues: Map<number, Issue>;
    moveCalls: { issueNumber: number; to: Stage; prevCol: number }[];
  };

  const makeM1Real = (): M1Real => {
    const dir = makeTempDir("m1-reconcile-");
    let nowMs = Date.parse("2026-11-28T00:00:00.000Z");
    const cfg = config({ stateDir: dir });
    const i1 = issue({
      id: 101,
      number: 1,
      key: "CYC-1",
      columnId: cfg.columns.todo,
      labelIds: [cfg.autoLabelId],
    });
    const i2 = issue({
      id: 102,
      number: 2,
      key: "CYC-2",
      columnId: cfg.columns.todo,
      labelIds: [cfg.autoLabelId],
    });
    const baseIssues = new Map<number, Issue>([
      [1, structuredClone(i1)],
      [2, structuredClone(i2)],
    ]);
    const tracker = new FakeTracker([structuredClone(i1), structuredClone(i2)]);
    const store = openFastStore(dir, () => new Date(nowMs));
    store.save(makeRun("CYC-1", { issueId: 101, issueNumber: 1, phase: "dev" }));
    store.save(makeRun("CYC-2", { issueId: 102, issueNumber: 2, phase: "dev" }));

    let fault: FaultMode = "ok";
    const maybeFail = () => {
      if (fault === "ok") return;
      if (fault === "network") {
        throw new Error("error connecting to tracker: ECONNREFUSED");
      }
      if (fault === "timeout") {
        const err = new Error("request timed out");
        err.name = "TimeoutError";
        throw err;
      }
      if (fault === "not_found") {
        throw new Error("work item not found (404)");
      }
      throw new Error("HTTP 400 validation rejected");
    };

    const moveCalls: { issueNumber: number; to: Stage; prevCol: number }[] = [];
    const origGet = tracker.get.bind(tracker);
    const origMove = tracker.move.bind(tracker);
    const origComment = tracker.comment.bind(tracker);
    const origPhase = tracker.setLoopPhase.bind(tracker);
    const origAddLabel = tracker.addLabel.bind(tracker);
    const origRemoveLabel = tracker.removeLabel.bind(tracker);

    tracker.get = async (num: number) => {
      if (fault === "not_found") throw new Error("404 not found");
      return origGet(num);
    };
    tracker.move = async (it: Issue, to: Stage) => {
      maybeFail();
      const cur = tracker.issues.find((x) => x.number === it.number);
      moveCalls.push({
        issueNumber: it.number,
        to,
        prevCol: cur?.columnId ?? it.columnId,
      });
      return origMove(it, to);
    };
    tracker.comment = async (it: Issue, text: string) => {
      maybeFail();
      return origComment(it, text);
    };
    tracker.setLoopPhase = async (it: Issue, phase: string | null, at?: Date) => {
      maybeFail();
      return origPhase(it, phase, at);
    };
    tracker.addLabel = async (it: Issue, labelId: number) => {
      maybeFail();
      return origAddLabel(it, labelId);
    };
    tracker.removeLabel = async (it: Issue, labelId: number) => {
      maybeFail();
      return origRemoveLabel(it, labelId);
    };

    const reconciler = new Reconciler(() => ({
      tracker,
      store,
      config: cfg,
      clock: { now: () => new Date(nowMs) },
      log: () => {},
    }));

    return {
      store,
      tracker,
      reconciler,
      cfg,
      advance: (ms) => {
        nowMs += ms;
      },
      setFault: (mode) => {
        fault = mode;
      },
      baseIssues,
      moveCalls,
    };
  };

  const assertM1Invariants = (r: M1Real) => {
    const rows = r.store.db
      .query(
        "SELECT id, run_key, kind, payload, dedupe, status, attempts, waits, last_error FROM intents ORDER BY id",
      )
      .all() as {
      id: number;
      run_key: string;
      kind: string;
      payload: string;
      dedupe: string;
      status: string;
      attempts: number;
      waits: number;
      last_error: string | null;
    }[];

    // 1. Network / timeout errors NEVER increment attempts or mark an intent stuck.
    for (const row of rows) {
      if (row.last_error === "network" || row.last_error === "timeout") {
        expect(row.status).not.toBe("stuck");
      }
      if (row.status === "stuck") {
        expect(row.last_error === "not_found" || row.attempts > MAX_ATTEMPTS).toBe(true);
      }
    }

    // 2. Causal ordering per issue: earliest stuck comment/move holds back all later non-phase intents on that issue,
    //    while phase intents are never held back by (nor hold back) comment/move/label.
    for (const issueId of [101, 102]) {
      const forIssue = rows.filter((row) => {
        const p = JSON.parse(row.payload) as { issueId?: number };
        return p.issueId === issueId;
      });
      const heldId =
        forIssue
          .filter(
            (row) => row.status === "stuck" && (row.kind === "comment" || row.kind === "move"),
          )
          .map((row) => row.id)[0] ?? Number.POSITIVE_INFINITY;

      for (const row of forIssue) {
        if (row.kind !== "phase" && row.id > heldId) {
          expect(row.status).not.toBe("done");
        }
      }
    }

    // 3. No comment with the same <!-- loop:... --> marker is ever posted twice.
    for (const key of ["CYC-1", "CYC-2"]) {
      const thread = r.tracker.threads[key] ?? [];
      const seenMarkers = new Set<string>();
      for (const c of thread) {
        const m = /<!--\s*loop:[^\s>]+\s*-->/.exec(c.body)?.[0];
        if (m) {
          expect(seenMarkers.has(m)).toBe(false);
          seenMarkers.add(m);
        }
      }
    }
  };

  test("interleaved intents, human moves, faults, flushes, and retries uphold all outbox invariants", async () => {
    const issueNumArb = fc.constantFrom(1, 2);
    const enqueueCmd = fc
      .tuple(
        issueNumArb,
        fc.constantFrom<"comment" | "move" | "label" | "phase">(
          "comment",
          "move",
          "label",
          "phase",
        ),
        fc.boolean(),
        fc.constantFrom<Stage>("inProgress", "blocked", "inReview"),
        fc.constantFrom<Stage>("todo", "inProgress"),
        fc.boolean(),
      )
      .map(
        ([num, kind, reuseDedupe, toStage, fromStage, preseedMarker]): fc.AsyncCommand<
          M1Model,
          M1Real
        > => ({
          check: () => true,
          async run(m, r) {
            const key = `CYC-${num}`;
            const target = r.baseIssues.get(num) as Issue;
            const idNum = reuseDedupe ? Math.max(1, m.seq) : ++m.seq;
            const dedupe = `${kind}:${key}:${idNum}`;
            if (kind === "comment" && preseedMarker) {
              const tag = marker(dedupe);
              const existing = r.tracker.threads[key] ?? [];
              if (!existing.some((c) => c.body.includes(tag))) {
                existing.push({
                  id: existing.length + 1,
                  replyToId: null,
                  authorId: "loop",
                  authorName: "loop",
                  body: `pre-existing\n\n${tag}`,
                  createdAt: "2026-11-28T00:00:00Z",
                });
                r.tracker.threads[key] = existing;
              }
            }
            const payload: Record<string, unknown> =
              kind === "comment"
                ? { body: `hello ${idNum}` }
                : kind === "move"
                  ? { to: toStage, from: fromStage }
                  : kind === "label"
                    ? { labelId: 99, add: idNum % 2 === 0 }
                    : {
                        phase: idNum % 2 === 0 ? "dev" : "qa",
                        at: "2026-11-28T00:00:00.000Z",
                      };
            r.store.transaction((tx) => {
              writeIntent(tx, { run: key, issue: target, kind, dedupe, payload });
            });
            assertM1Invariants(r);
          },
          toString: () => `Enqueue(CYC-${num},${kind})`,
        }),
      );

    const humanMoveCmd = fc
      .tuple(
        issueNumArb,
        fc.constantFrom<keyof ReturnType<typeof config>["columns"]>(
          "todo",
          "inProgress",
          "inReview",
          "done",
          "canceled",
        ),
      )
      .map(
        ([num, stage]): fc.AsyncCommand<M1Model, M1Real> => ({
          check: () => true,
          async run(m, r) {
            const col = r.cfg.columns[stage];
            const found = r.tracker.issues.find((i) => i.number === num);
            if (found) found.columnId = col;
            m.humanMovedCols.set(num, col);
          },
          toString: () => `HumanMove(CYC-${num},${stage})`,
        }),
      );

    const runPhaseCmd = fc
      .tuple(
        issueNumArb,
        fc.constantFrom<"dev" | "blocked" | "done">("dev", "blocked", "done"),
        fc.boolean(),
      )
      .map(
        ([num, phase, cancelled]): fc.AsyncCommand<M1Model, M1Real> => ({
          check: () => true,
          async run(_m, r) {
            const key = `CYC-${num}`;
            const cur = r.store.load(key);
            if (!cur) return;
            r.store.save(applyPatch(cur, { phase }));
            if (phase === "done" && cancelled) {
              r.store.event(key, "run_cancelled", { fromPhase: "blocked" });
            }
          },
          toString: () => `SetRunPhase(CYC-${num},${phase},cancel=${cancelled})`,
        }),
      );

    const faultCmd = fc
      .constantFrom<FaultMode>("ok", "network", "timeout", "error", "not_found")
      .map(
        (mode): fc.AsyncCommand<M1Model, M1Real> => ({
          check: () => true,
          async run(m, r) {
            m.fault = mode;
            r.setFault(mode);
          },
          toString: () => `Fault(${mode})`,
        }),
      );

    const flushCmd = fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 600_000 })).map(
      ([burstToStuck, advanceMs]): fc.AsyncCommand<M1Model, M1Real> => ({
        check: () => true,
        async run(m, r) {
          if (advanceMs > 0) r.advance(advanceMs);
          const count = burstToStuck && m.fault === "error" ? MAX_ATTEMPTS + 1 : 1;
          for (let i = 0; i < count; i++) {
            await r.reconciler.flush();
          }
          assertM1Invariants(r);
        },
        toString: () => `Flush(burst=${burstToStuck},adv=${advanceMs})`,
      }),
    );

    const retryStuckCmd: fc.Arbitrary<fc.AsyncCommand<M1Model, M1Real>> = fc.constant({
      check: () => true,
      async run(m, r) {
        m.fault = "ok";
        r.setFault("ok");
        const stuckIds = r.store.transaction((tx) => tx.stuckIntents()).map((i) => i.id);
        if (stuckIds.length > 0) {
          const requeued = r.store.transaction((tx) => tx.requeueIntents(stuckIds));
          expect(requeued).toEqual(stuckIds);
        }
        r.advance(600_000);
        await r.reconciler.flush();
        assertM1Invariants(r);
      },
      toString: () => "RetryStuckAndDrain()",
    });

    await fc.assert(
      fc.asyncProperty(
        fc.commands([enqueueCmd, humanMoveCmd, runPhaseCmd, faultCmd, flushCmd, retryStuckCmd], {
          maxCommands: 25,
        }),
        async (cmds) => {
          const real = makeM1Real();
          try {
            const model: M1Model = {
              seq: 0,
              fault: "ok",
              humanMovedCols: new Map(),
            };
            await fc.asyncModelRun(() => ({ model, real }), cmds);
          } finally {
            real.store.close();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  test("done non-cancelled run still flushes its guarded claim move from todo, while human-moved issues are never clobbered (9b3fc900)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom<"todo" | "inReview" | "done">("todo", "inReview", "done"),
        async (wasCancelled, ticketStage) => {
          const r = makeM1Real();
          try {
            const i1 = r.tracker.issues.find((x) => x.number === 1) as Issue;
            i1.columnId = r.cfg.columns[ticketStage];
            const run = r.store.load("CYC-1") as RunRecord;
            r.store.save(applyPatch(run, { phase: "done" }));
            if (wasCancelled) {
              r.store.event("CYC-1", "run_cancelled", { fromPhase: "blocked" });
            }
            r.store.transaction((tx) => {
              writeIntent(tx, {
                run: "CYC-1",
                issue: i1,
                kind: "move",
                dedupe: "claim:CYC-1:1",
                payload: { to: "inProgress", from: "todo" },
              });
            });
            await r.reconciler.flush();

            if (!wasCancelled && ticketStage === "todo") {
              expect(i1.columnId).toBe(r.cfg.columns.inProgress);
              expect(r.moveCalls).toHaveLength(1);
            } else {
              // Either cancelled or human moved away from todo: never clobbered!
              expect(i1.columnId).toBe(r.cfg.columns[ticketStage]);
              expect(r.moveCalls).toHaveLength(0);
            }
          } finally {
            r.store.close();
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("M2: LoopApiHandler board read-vs-write linearizability & dotted-key equivalence (37180c07, 7e95d36b, 0410dede)", () => {
  const PROJECT_KEY = "infra.CYC";

  const createDottedApiEnv = () => {
    const dir = makeTempDir("m2-api-");
    let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
    const db = openFastDb(dir);
    const store = SqliteStore.forProject(db, dir, PROJECT_KEY, () => new Date(nowMs));

    const columns = [
      { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
      { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
      { id: 3, name: "In Progress", stateType: "started", position: 2 },
      { id: 4, name: "In Review", stateType: "started", position: 3 },
      { id: 5, name: "Blocked", stateType: "started", position: 4 },
      { id: 6, name: "Done", stateType: "completed", position: 5 },
      { id: 7, name: "Canceled", stateType: "canceled", position: 6 },
    ];
    const labels = [
      { id: 11, name: "auto" },
      { id: 12, name: "待批准" },
      { id: 13, name: "Loop 跳过" },
    ];
    const rows = new Map<number, Record<string, unknown>>();
    for (const n of [1, 2, 3]) {
      rows.set(n, {
        id: 100 + n,
        sequenceNumber: n,
        title: `Ticket ${n}`,
        description: readyDescription,
        columnId: n === 1 ? 1 : n === 2 ? 2 : 5,
        labelIds: n === 1 ? [12] : [11],
        typeId: 20,
        priority: "high",
        subtaskCount: 0,
        blockerColumnIds: [],
      });
    }

    let listGate: Promise<void> | undefined;
    const tracker: ApiTracker = {
      async getProject() {
        return {
          data: {
            columns,
            labels,
            issueTypes: [
              { id: 20, name: "Feature" },
              { id: 25, name: "Bug" },
            ],
          },
        };
      },
      async listRows(columnId: number) {
        if (listGate) await listGate;
        return [...rows.values()]
          .filter((r) => r.columnId === columnId)
          .map((r) => structuredClone(r));
      },
      async get(number: number): Promise<Issue> {
        const r = rows.get(number);
        if (!r) throw new Error("not found 404");
        return toIssue(r, "CYC");
      },
      async listComments(): Promise<IssueComment[]> {
        return [];
      },
      async moveToColumn(it: Pick<Issue, "id">, columnId: number) {
        for (const r of rows.values()) {
          if (r.id === it.id) r.columnId = columnId;
        }
      },
      async setLabelIds(it: Pick<Issue, "id">, labelIds: number[]) {
        for (const r of rows.values()) {
          if (r.id === it.id) r.labelIds = [...labelIds];
        }
      },
      async comment() {},
      async setDescription(it: Issue, description: string) {
        const r = rows.get(it.number);
        if (r) r.description = description;
      },
    };

    const project: ProjectApi = {
      projectKey: PROJECT_KEY,
      tracker,
      store,
      workers: 1,
      labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
    };

    const handler = new LoopApiHandler({
      version: "0.3.0",
      startedAt: new Date(nowMs),
      now: () => new Date(nowMs),
      log: () => {},
      projects: [project],
    });

    return {
      db,
      store,
      rows,
      project,
      handler,
      advance: (ms: number) => {
        nowMs += ms;
      },
      setListGate: (p: Promise<void> | undefined) => {
        listGate = p;
      },
    };
  };

  test("post-write board() never returns pre-write cache even under concurrent in-flight reads, and short/full keys behave identically", async () => {
    type M2Model = { step: number };
    type M2Real = ReturnType<typeof createDottedApiEnv>;

    const keyFormOf = (n: number, full: boolean) => (full ? `infra.CYC-${n}` : `CYC-${n}`);

    const actRaceCmd = fc
      .tuple(
        fc.constantFrom(1, 2, 3),
        fc.constantFrom<"approve" | "return" | "to_backlog" | "to_todo">(
          "approve",
          "return",
          "to_backlog",
          "to_todo",
        ),
        fc.boolean(),
        fc.boolean(),
      )
      .map(
        ([n, verb, useFullKey, raceRead]): fc.AsyncCommand<M2Model, M2Real> => ({
          check: () => true,
          async run(m, r) {
            m.step++;
            const key = keyFormOf(n, useFullKey);
            let releaseGate: (() => void) | undefined;
            let inflightBoard: Promise<LP.LoopBoard> | undefined;
            if (raceRead) {
              r.setListGate(
                new Promise<void>((res) => {
                  releaseGate = res;
                }),
              );
              inflightBoard = r.handler.board(r.project);
            }

            const actPromise = r.handler.call(LP.LOOP_TICKETS_ACT, {
              project: PROJECT_KEY,
              keys: [key],
              verb,
              confirmed: true,
              actor: "alice",
              actorKind: "desktop",
            });

            if (releaseGate) {
              await Promise.resolve();
              r.setListGate(undefined);
              releaseGate();
            }
            await Promise.all([actPromise, inflightBoard]);

            // Any board() read started AFTER the write finishes MUST reflect current tracker rows & store runs!
            const postBoard = await r.handler.board(r.project);
            for (const [num, row] of r.rows) {
              const col = postBoard.columns.find((c) => c.id === row.columnId);
              expect(col?.cards.some((c) => c.key === `CYC-${num}`)).toBe(true);
            }
          },
          toString: () => `ActRace(n=${n},${verb},full=${useFullKey},race=${raceRead})`,
        }),
      );

    const seedDottedRunCmd = fc
      .tuple(
        fc.constantFrom(2, 3),
        fc.constantFrom<"dev" | "blocked">("dev", "blocked"),
        fc.boolean(),
      )
      .map(
        ([n, phase, storeAsFull]): fc.AsyncCommand<M2Model, M2Real> => ({
          check: () => true,
          async run(_m, r) {
            const runKey = keyFormOf(n, storeAsFull);
            // Remove any earlier opposite-form run key so there is a single canonical run for issue n
            for (const other of [`CYC-${n}`, `infra.CYC-${n}`]) {
              if (other !== runKey) {
                r.db.query("DELETE FROM graph_nodes WHERE run_key = ?").run(other);
                r.db.query("DELETE FROM run_graphs WHERE run_key = ?").run(other);
                r.db.query("DELETE FROM runs WHERE key = ?").run(other);
              }
            }
            r.store.save(
              makeRun(runKey, {
                issueId: 100 + n,
                issueNumber: n,
                phase,
                blockedReason: phase === "blocked" ? "stuck on check" : null,
                resumeFrom: phase === "blocked" ? "verify" : null,
              }),
            );
            r.store.saveGraph(
              buildGraph(
                runKey,
                "plan_doc",
                [
                  {
                    id: "n1",
                    title: "Step 1",
                    goal: "Goal 1",
                    dependsOn: [],
                    filesHint: ["packages/ui/src"],
                    verify: ["bun run check"],
                  },
                ],
                "2026-11-28T10:00:00.000Z",
              ),
            );
            // Move issue to a started column (3 = In Progress or 5 = Blocked) and invalidate board via a harmless call or TTL
            const row = r.rows.get(n);
            if (row) row.columnId = phase === "blocked" ? 5 : 3;
            r.advance(20_000);

            const board = await r.handler.board(r.project);
            const col = board.columns.find((c) => c.id === (phase === "blocked" ? 5 : 3));
            const card = col?.cards.find((c) => c.key === `CYC-${n}`);
            expect(card?.phase?.name).toBe(phase);
            expect(card?.graph?.total).toBe(1);
          },
          toString: () => `SeedRun(n=${n},${phase},full=${storeAsFull})`,
        }),
      );

    const graphOrDismissCmd = fc
      .tuple(
        fc.constantFrom(2, 3),
        fc.constantFrom<"edit_node" | "dismiss">("edit_node", "dismiss"),
        fc.boolean(),
      )
      .map(
        ([n, op, useFullKey]): fc.AsyncCommand<M2Model, M2Real> => ({
          check: () => true,
          async run(_m, r) {
            const key = keyFormOf(n, useFullKey);
            const existing = r.store.findRun(PROJECT_KEY, key);
            if (!existing) return;

            if (op === "dismiss") {
              const res = (await r.handler.call(LP.LOOP_RUN_DISMISS, {
                project: PROJECT_KEY,
                key,
                actor: "alice",
                actorKind: "desktop",
              })) as LP.LoopRunDismissResult;
              expect(res.dismissed).toBe(existing.phase === "blocked");
              if (res.dismissed) {
                const board = await r.handler.board(r.project);
                const allCards = board.columns.flatMap((c) => c.cards);
                const card = allCards.find((c) => c.key === `CYC-${n}`);
                expect(card?.phase).toBeNull();
              }
              return;
            }

            const graph = r.store.loadGraph(existing.key);
            if (!graph) return;
            const res = (await r.handler.call(LP.LOOP_GRAPH_ACT, {
              project: PROJECT_KEY,
              key,
              nodeId: "n1",
              action: "edit_node",
              title: "Updated Step 1",
              actor: "alice",
              actorKind: "desktop",
            })) as LP.LoopGraphActResult;
            expect(res.key).toBe(existing.key);
            const board = await r.handler.board(r.project);
            const card = board.columns.flatMap((c) => c.cards).find((c) => c.key === `CYC-${n}`);
            if (existing.phase === "blocked") {
              expect(res.phase).toBe("graph_plan");
              const colId = r.rows.get(n)?.columnId;
              const inStartedCol = colId === 3 || colId === 4 || colId === 5;
              expect(card?.phase?.name ?? null).toBe(inStartedCol ? "graph_plan" : null);
            }
          },
          toString: () => `GraphOrDismiss(n=${n},${op},full=${useFullKey})`,
        }),
      );

    const queryEquivCmd = fc.constantFrom(1, 2, 3).map(
      (n): fc.AsyncCommand<M2Model, M2Real> => ({
        check: () => true,
        async run(_m, r) {
          const shortTicket = await r.handler.call(LP.LOOP_TICKET_GET, {
            project: PROJECT_KEY,
            key: `CYC-${n}`,
          });
          const fullTicket = await r.handler.call(LP.LOOP_TICKET_GET, {
            project: PROJECT_KEY,
            key: `infra.CYC-${n}`,
          });
          expect(fullTicket).toEqual(shortTicket);

          if (r.store.findRun(PROJECT_KEY, `CYC-${n}`)) {
            const shortRun = await r.handler.call(LP.LOOP_RUN_GET, {
              project: PROJECT_KEY,
              key: `CYC-${n}`,
            });
            const fullRun = await r.handler.call(LP.LOOP_RUN_GET, {
              project: PROJECT_KEY,
              key: `infra.CYC-${n}`,
            });
            expect(fullRun).toEqual(shortRun);
          }

          // Seed a stuck intent on one key form and retry via the opposite key form
          const seededForm = n % 2 === 0 ? `infra.CYC-${n}` : `CYC-${n}`;
          const retryForm = n % 2 === 0 ? `CYC-${n}` : `infra.CYC-${n}`;
          const dedupe = `stuck-probe:${n}:${Date.now()}:${Math.random()}`;
          r.store.transaction((tx) => {
            tx.intent(
              seededForm,
              "comment",
              { issueId: 100 + n, issueNumber: n, body: "probe" },
              dedupe,
            );
            const last = tx.lastIntent(seededForm, "comment");
            if (last) tx.markIntent(last.id, "stuck", "error");
          });
          const retried = (await r.handler.call(LP.LOOP_INTENTS_RETRY, {
            project: PROJECT_KEY,
            key: retryForm,
            actor: "alice",
            actorKind: "desktop",
          })) as LP.LoopIntentsRetryResult;
          expect(retried.retried).toBeGreaterThanOrEqual(1);

          for (const foreign of [`OTHER-${n}`, `other.CYC-${n}`]) {
            await expect(
              r.handler.call(LP.LOOP_TICKET_GET, {
                project: PROJECT_KEY,
                key: foreign,
              }),
            ).rejects.toBeInstanceOf(ApiError);
            await expect(
              r.handler.call(LP.LOOP_RUN_GET, {
                project: PROJECT_KEY,
                key: foreign,
              }),
            ).rejects.toBeInstanceOf(ApiError);
          }
        },
        toString: () => `QueryEquiv(n=${n})`,
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.commands([actRaceCmd, seedDottedRunCmd, graphOrDismissCmd, queryEquivCmd], {
          maxCommands: 20,
        }),
        async (cmds) => {
          const real = createDottedApiEnv();
          try {
            await fc.asyncModelRun(() => ({ model: { step: 0 }, real }), cmds);
          } finally {
            real.db.close();
          }
        },
      ),
      { numRuns: 28 },
    );
  });
});

describe("M3: reviewTask lease claim & escalation reopen + outside PR merge/close guard (eccace88, 6a1481ed, 6baede26, 610e5d0b)", () => {
  test("at most one worker claims a review_tasks lease before expiry, and escalate reopens iff review_done is newer than review_decided", async () => {
    const LEASE_MS = 60_000;
    const SHA = "a".repeat(40);

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant("claim"), worker: fc.constantFrom(1, 2) }),
            fc.record({
              op: fc.constant("advance"),
              ms: fc.constantFrom(10_000, 35_000, 65_000),
            }),
            fc.record({
              op: fc.constant("finish"),
              decision: fc.constantFrom("merge", "reject", "escalate"),
            }),
            fc.constant({ op: "release" as const }),
          ),
          { minLength: 1, maxLength: 20 },
        ),
        fc.constantFrom<"decided_only" | "done_after_decided" | "decided_after_done">(
          "decided_only",
          "done_after_decided",
          "decided_after_done",
        ),
        fc.constantFrom("dev:CYC-1", "pr"),
        async (leaseSteps, eventOrder, origin) => {
          const dir = makeTempDir("m3-lease-");
          let nowMs = Date.parse("2026-11-28T00:00:00.000Z");
          const store = openFastStore(dir, () => new Date(nowMs));
          try {
            const task = store.reviewTask("o/r", 9, SHA, "dev:CYC-1");
            let activeHolder: { worker: number; claimedAt: number } | null = null;
            let status: "pending" | "running" | "done" = "pending";

            for (const step of leaseSteps) {
              if (step.op === "advance") {
                nowMs += step.ms;
                continue;
              }
              if (step.op === "claim") {
                const ok = store.claimReviewTask(task.id, LEASE_MS);
                const canClaim =
                  status === "pending" ||
                  (status === "running" &&
                    activeHolder !== null &&
                    nowMs - activeHolder.claimedAt > LEASE_MS);
                expect(ok).toBe(canClaim);
                if (ok) {
                  status = "running";
                  activeHolder = { worker: step.worker, claimedAt: nowMs };
                }
              } else if (step.op === "release") {
                store.releaseReviewTask(task.id);
                if (status === "running") {
                  status = "pending";
                  activeHolder = null;
                }
              } else {
                store.finishReviewTask(task.id, step.decision, {
                  decision: step.decision,
                  summary: "s",
                  reasons: ["r"],
                  findings: [],
                });
                status = "done";
                activeHolder = null;
              }
            }

            // Now prove the escalation reopen invariant on `reviewTask` (6a1481ed / 6baede26):
            const key = "CYC-1";
            store.finishReviewTask(task.id, "escalate", {
              decision: "escalate",
              summary: "needs human",
              reasons: ["check"],
              findings: [],
            });
            if (eventOrder === "decided_only") {
              // NetworkWait happened after review_decided before review_done: MUST NOT reopen!
              store.event(key, "review_decided", { decision: "escalate" });
            } else if (eventOrder === "done_after_decided") {
              store.event(key, "review_decided", { decision: "escalate" });
              nowMs += 1000;
              store.event(key, "review_done", {
                decision: "escalate",
                autoMerge: false,
              });
            } else {
              store.event(key, "review_done", {
                decision: "escalate",
                autoMerge: false,
              });
              nowMs += 1000;
              store.event(key, "review_decided", { decision: "escalate" });
            }

            let reviewTurns = 0;
            const cfg = config({ stateDir: dir, repoRoot: dir });
            const sessions = new FakeSessions({
              dev: [],
              qa: [],
              review: [done(REVIEW_MERGE)],
            });
            const origTurn = sessions.turn.bind(sessions);
            sessions.turn = async (...args) => {
              reviewTurns++;
              return origTurn(...args);
            };
            const forge = stubForge({
              ciStatus: async () => ({
                ok: true,
                status: {
                  state: "passed",
                  headSha: SHA,
                  checks: [],
                  failed: [],
                  pending: [],
                },
              }),
              comment: async () => ({ ok: true }),
            });
            const workspace = stubWorkspace({
              head: async () => ({ ok: true, sha: SHA }),
              diff: async () => "diff --git a/a.ts b/a.ts",
              snapshot: async () => "clean",
            });
            // Access FlowHost cleanly by capturing it in Engine wiring
            let capturedHost: Parameters<typeof reviewTask>[0] | undefined;
            new Engine(
              {
                config: cfg,
                tracker: new FakeTracker([]),
                sessions,
                exec: async () => ({ code: 0, output: "", timedOut: false }),
                forge,
                workspace,
                store,
                clock: { now: () => new Date(nowMs) },
                log: () => {},
                env: {},
                sleep: async () => {},
              },
              (h) => {
                capturedHost = h;
                const idleIntake = {
                  want: async () => ({ idle: "none" }),
                  reject: async () => {},
                };
                return {
                  flows: {
                    dev: devFlow(h),
                    research: new ResearchFlow(h),
                    design: designFlow(h),
                  },
                  todo: idleIntake,
                  plan: new PlanFlow(h),
                  pr: new PrFlow(h),
                };
              },
            );
            const res = await reviewTask(capturedHost as Parameters<typeof reviewTask>[0], {
              repo: "o/r",
              pr: 9,
              headSha: SHA,
              prRef: "https://github.com/o/r/pull/9",
              key,
              origin,
              worktree: dir,
              ciKnownGreen: true,
              comment: false,
              context: {
                kind: "ticket",
                issue: issue({ key }),
                criteria: [],
                resolvedFiles: [],
              },
            });
            expect(res.kind).toBe("concluded");
            const shouldReopen = origin.startsWith("dev:") && eventOrder === "done_after_decided";
            expect(reviewTurns).toBe(shouldReopen ? 1 : 0);
            if (res.kind === "concluded") {
              expect(res.conclusion.decision).toBe(shouldReopen ? "merge" : "escalate");
            }
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  test("PrFlow & Dev PR guard never call mergeAt or emit bogus failure comments after outside MERGED/CLOSED/draft/base/head changes", async () => {
    const SHA_A = "a".repeat(40);
    const SHA_B = "b".repeat(40);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          | "outside_merged_pre_gate"
          | "outside_closed_pre_gate"
          | "outside_merged_during_mergeAt"
          | "outside_closed_during_mergeAt"
          | "became_draft"
          | "base_changed"
          | "head_moved"
          | "clean_merge"
        >(
          "outside_merged_pre_gate",
          "outside_closed_pre_gate",
          "outside_merged_during_mergeAt",
          "outside_closed_during_mergeAt",
          "became_draft",
          "base_changed",
          "head_moved",
          "clean_merge",
        ),
        async (scenario) => {
          const dir = makeTempDir("m3-prflow-");
          const now = new Date("2026-11-28T00:00:00.000Z");
          const store = openFastStore(dir, () => now);
          try {
            const mergeAtCalls: string[] = [];
            const comments: string[] = [];
            let headReads = 0;

            const openPr: OpenPr = {
              number: 12,
              headBranch: "feat/user-branch",
              headSha: SHA_A,
              baseBranch: "main",
              isDraft: false,
              crossRepository: false,
              author: "alice",
              title: "User PR",
              body: "Body",
            };

            const forge = {
              openPrs: async () => ({ ok: true as const, prs: [openPr] }),
              prHead: async () => {
                headReads++;
                // Read 1 is in #go; Read 2 is at top of #merge; Read 3 is after mergeAt fails
                if (headReads === 2) {
                  if (scenario === "outside_merged_pre_gate") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "MERGED" as PrState,
                      isDraft: false,
                      baseBranch: "main",
                    };
                  }
                  if (scenario === "outside_closed_pre_gate") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "CLOSED" as PrState,
                      isDraft: false,
                      baseBranch: "main",
                    };
                  }
                  if (scenario === "became_draft") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "OPEN" as PrState,
                      isDraft: true,
                      baseBranch: "main",
                    };
                  }
                  if (scenario === "base_changed") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "OPEN" as PrState,
                      isDraft: false,
                      baseBranch: "release",
                    };
                  }
                  if (scenario === "head_moved") {
                    return {
                      ok: true as const,
                      sha: SHA_B,
                      state: "OPEN" as PrState,
                      isDraft: false,
                      baseBranch: "main",
                    };
                  }
                }
                if (headReads >= 3) {
                  if (scenario === "outside_merged_during_mergeAt") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "MERGED" as PrState,
                      isDraft: false,
                      baseBranch: "main",
                    };
                  }
                  if (scenario === "outside_closed_during_mergeAt") {
                    return {
                      ok: true as const,
                      sha: SHA_A,
                      state: "CLOSED" as PrState,
                      isDraft: false,
                      baseBranch: "main",
                    };
                  }
                }
                return {
                  ok: true as const,
                  sha: SHA_A,
                  state: "OPEN" as PrState,
                  isDraft: false,
                  baseBranch: "main",
                };
              },
              authorPermission: async () => ({
                ok: true as const,
                permission: "write",
              }),
              ciStatus: async () => ({
                ok: true as const,
                status: {
                  state: "passed" as CiStatus["state"],
                  headSha: SHA_A,
                  checks: [],
                  failed: [],
                  pending: [],
                },
              }),
              changedPaths: async () => ({
                ok: true as const,
                paths: ["packages/ui/src/a.ts"],
              }),
              mergeAt: async (_at: unknown, ref: string, sha: string) => {
                mergeAtCalls.push(`${ref}@${sha}`);
                if (
                  scenario === "outside_merged_during_mergeAt" ||
                  scenario === "outside_closed_during_mergeAt"
                ) {
                  return {
                    ok: false as const,
                    error: "Pull request is not mergeable",
                  };
                }
                return { ok: true as const };
              },
              comment: async (_at: unknown, _ref: string, bodyPath: string) => {
                comments.push(readFileSync(String(bodyPath), "utf8"));
                return { ok: true as const };
              },
            };

            const workspace = {
              diff: async () => "diff --git a/a b/a",
              snapshot: async () => "snap",
              fetchMain: async () => ({ code: 0, output: "", timedOut: false }),
              fetchPrBranch: async () => ({
                code: 0,
                output: "",
                timedOut: false,
              }),
              head: async () => ({ ok: true as const, sha: SHA_A }),
            };

            const cfg = config({
              stateDir: dir,
              repoRoot: dir,
              repoSlug: "o/r",
              prReview: { maxReviewsPerPr: 5 },
            });
            const pipeline = new Pipeline({
              config: cfg,
              tracker: new FakeTracker([]),
              sessions: new FakeSessions({
                dev: [],
                qa: [],
                review: [done(REVIEW_MERGE)],
              }),
              exec: async () => ({ code: 0, output: "", timedOut: false }),
              forge: forge as unknown as DepsInput["forge"],
              workspace: workspace as unknown as DepsInput["workspace"],
              store,
              clock: { now: () => now },
              log: () => {},
              env: {},
              sleep: async () => {},
            } as unknown as DepsInput);

            const step = await pipeline.step();
            expect(step.status).toBe("pr_step");

            const events = store.eventsSync();
            if (
              scenario === "outside_merged_pre_gate" ||
              scenario === "outside_closed_pre_gate" ||
              scenario === "became_draft" ||
              scenario === "base_changed" ||
              scenario === "head_moved"
            ) {
              expect(mergeAtCalls).toEqual([]);
            }
            if (
              scenario === "outside_merged_pre_gate" ||
              scenario === "outside_closed_pre_gate" ||
              scenario === "outside_merged_during_mergeAt" ||
              scenario === "outside_closed_during_mergeAt"
            ) {
              // Zero bogus pr_merge_failed events or merge-failed comments after outside MERGED/CLOSED!
              expect(events.some((e) => e.kind === "pr_merge_failed")).toBe(false);
              expect(comments.some((c) => c.includes("合并失败："))).toBe(false);
            }
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 30 },
    );

    // Also verify Dev flow outside MERGED / CLOSED guard during Pipeline review phase:
    for (const prState of ["MERGED", "CLOSED"] as const) {
      const dir = makeTempDir("m3-dev-guard-");
      const store = openFastStore(dir, () => new Date("2026-11-28T00:00:00Z"));
      try {
        const w: World = {
          fail: new Set(),
          calls: [],
          dirty: false,
          qaWrites: false,
          headSha: SHA_A,
          ciResponses: [greenCi(SHA_A)],
          ciLogs: {},
          prState,
          prMerge: [["MERGED", "MERGEABLE"]],
          mergeTreeOutput: "",
          ignoredDirs: "",
        };
        const tracker = new FakeTracker([issue({ description: readyDescription })]);
        const pipeline = new Pipeline({
          config: config({ stateDir: dir, repoRoot: dir }),
          tracker,
          sessions: new FakeSessions({
            dev: [done()],
            qa: [done(PASS)],
            review: [done(REVIEW_MERGE)],
          }),
          exec: makeExec(w),
          store,
          clock: { now: () => new Date("2026-11-28T00:00:00Z") },
          log: () => {},
          env: { PATH: "/bin", GH_TOKEN: "gh" },
          sleep: async () => {},
        });
        const res = await pipeline.step();
        expect(res.status).toBe(prState === "MERGED" ? "delivered" : "blocked");
        expect(w.calls.some((c) => c.includes("gh pr merge"))).toBe(false);
      } finally {
        store.close();
      }
    }
    void PrFlow;
  });
});

describe("M4: Operator undo reversibility equivalence & dotted-key export invariant (CYC-567)", () => {
  const PROJECT_KEY = "infra.CYC";

  test("loop/operator/actions/list marks an action reversible: true if and only if loop/operator/actions/undo succeeds", async () => {
    type M4Model = { step: number };
    type M4Real = {
      db: ReturnType<typeof openDb>;
      store: SqliteStore;
      project: ProjectApi;
      handler: LoopApiHandler;
      issueDescriptions: Map<number, string>;
      cancelledKeys: string[];
    };

    const makeM4Real = (): M4Real => {
      const dir = makeTempDir("m4-operator-");
      let nowMs = Date.parse("2026-11-28T12:00:00.000Z");
      const db = openFastDb(dir);
      const store = SqliteStore.forProject(db, dir, PROJECT_KEY, () => {
        nowMs += 100;
        return new Date(nowMs);
      });
      const issueDescriptions = new Map<number, string>([
        [1, readyDescription],
        [2, readyDescription],
      ]);
      const cancelledKeys: string[] = [];

      store.save(
        makeRun("infra.CYC-1", {
          issueId: 101,
          issueNumber: 1,
          phase: "blocked",
          blockedReason: "criterion failed",
          resumeFrom: "verify",
        }),
      );
      store.save(
        makeRun("infra.CYC-2", {
          issueId: 102,
          issueNumber: 2,
          phase: "dev",
        }),
      );

      const tracker: ApiTracker = {
        async getProject() {
          return {
            data: {
              columns: [
                { id: 1, name: "Backlog", stateType: "backlog", position: 0 },
                { id: 2, name: "Todo", stateType: "unstarted", position: 1 },
                { id: 3, name: "Doing", stateType: "started", position: 2 },
                { id: 4, name: "Done", stateType: "completed", position: 3 },
              ],
              labels: [
                { id: 11, name: "auto" },
                { id: 12, name: "待批准" },
                { id: 13, name: "Loop 跳过" },
              ],
              issueTypes: [
                { id: 20, name: "Feature" },
                { id: 25, name: "Bug" },
              ],
            },
          };
        },
        async listRows() {
          return [];
        },
        async get(number: number): Promise<Issue> {
          return issue({
            id: 100 + number,
            number,
            key: `CYC-${number}`,
            description: issueDescriptions.get(number) ?? readyDescription,
          });
        },
        async listComments() {
          return [];
        },
        async moveToColumn() {},
        async setLabelIds() {},
        async comment() {},
        async setDescription(it: Issue, description: string) {
          issueDescriptions.set(it.number, description);
        },
      };

      const project: ProjectApi = {
        projectKey: PROJECT_KEY,
        tracker,
        store,
        workers: 1,
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
        cancelRun: async (k) => {
          const r = store.findRun(PROJECT_KEY, k);
          if (r && r.phase !== "blocked" && r.phase !== "done") {
            cancelledKeys.push(k);
            return true;
          }
          return false;
        },
      };

      const handler = new LoopApiHandler({
        version: "0.3.0",
        startedAt: new Date(nowMs),
        now: () => new Date(nowMs),
        log: () => {},
        projects: [project],
      });

      return { db, store, project, handler, issueDescriptions, cancelledKeys };
    };

    const execActionCmd = fc
      .tuple(
        fc.constantFrom(1, 2),
        fc.constantFrom<"edit_criteria" | "note_dev" | "cancel_turn">(
          "edit_criteria",
          "note_dev",
          "cancel_turn",
        ),
        fc.boolean(),
        fc.integer({ min: 1, max: 99 }),
      )
      .map(
        ([num, verb, useShortKey, tag]): fc.AsyncCommand<M4Model, M4Real> => ({
          check: () => true,
          async run(m, r) {
            m.step++;
            const runRef = useShortKey ? `CYC-${num}` : `infra.CYC-${num}`;
            const action =
              verb === "cancel_turn"
                ? ({ verb: "cancel_turn", run: runRef } as const)
                : verb === "note_dev"
                  ? ({
                      verb: "note_dev",
                      run: runRef,
                      text: `Check edge case #${tag}`,
                    } as const)
                  : ({
                      verb: "edit_criteria",
                      run: runRef,
                      text: `1. 更新后的标准 ${tag}。验证：\`bun run check\``,
                    } as const);

            await executeOperatorAction(
              { store: r.store, project: r.project, handler: r.handler },
              action,
              `reason-${tag}`,
            );
          },
          toString: () => `ExecOp(n=${num},${verb},short=${useShortKey})`,
        }),
      );

    const mutateEnvCmd = fc
      .tuple(
        fc.constantFrom(1, 2),
        fc.constantFrom<
          "phase_blocked" | "phase_dev" | "phase_done" | "human_edit_desc" | "deliver_notes"
        >("phase_blocked", "phase_dev", "phase_done", "human_edit_desc", "deliver_notes"),
      )
      .map(
        ([num, mutation]): fc.AsyncCommand<M4Model, M4Real> => ({
          check: () => true,
          async run(m, r) {
            m.step++;
            const fullKey = `infra.CYC-${num}`;
            const cur = r.store.load(fullKey);
            if (!cur) return;
            if (mutation === "phase_blocked") {
              r.store.save(
                applyPatch(cur, {
                  phase: "blocked",
                  blockedReason: "blocked",
                  resumeFrom: "verify",
                }),
              );
            } else if (mutation === "phase_dev") {
              r.store.save(applyPatch(cur, { phase: "dev", blockedReason: null }));
            } else if (mutation === "phase_done") {
              r.store.save(applyPatch(cur, { phase: "done", blockedReason: null }));
            } else if (mutation === "human_edit_desc") {
              r.issueDescriptions.set(num, `${readyDescription}\n<!-- human-edit-${m.step} -->\n`);
              // Mutate criteria section specifically so criteriaUndoGuard detects human edit
              r.issueDescriptions.set(
                num,
                readyDescription.replace("开关可用", `人类手动修改-${m.step}`),
              );
            } else {
              const notes = r.store
                .eventsOfKinds(["operator_note_queued"], fullKey)
                .map((e) => ({ id: Number(e.id) }))
                .filter((x) => Number.isFinite(x.id));
              await markDelivered(r.store, fullKey, notes);
            }
          },
          toString: () => `MutateEnv(n=${num},${mutation})`,
        }),
      );

    const checkAndUndoCmd = fc.integer({ min: 0, max: 10 }).map(
      (pickIdx): fc.AsyncCommand<M4Model, M4Real> => ({
        check: () => true,
        async run(_m, r) {
          const listed = (await r.handler.call(LP.LOOP_OPERATOR_ACTIONS_LIST, {
            project: PROJECT_KEY,
            limit: 50,
          })) as LP.LoopOperatorActionsListResult;
          if (listed.actions.length === 0) return;

          const chosen = listed.actions[pickIdx % listed.actions.length] as LP.LoopOperatorAction;
          if (chosen.reversible) {
            const res = (await r.handler.call(LP.LOOP_OPERATOR_ACTIONS_UNDO, {
              project: PROJECT_KEY,
              actionId: chosen.id,
              confirmed: true,
              actor: "alice",
            })) as LP.LoopOperatorActionsUndoResult;
            expect(res.actionId).toBe(chosen.id);

            // Immediately after undo, the same action MUST report reversible: false and undoneAt !== null!
            const after = (await r.handler.call(LP.LOOP_OPERATOR_ACTIONS_LIST, {
              project: PROJECT_KEY,
              limit: 50,
            })) as LP.LoopOperatorActionsListResult;
            const updated = after.actions.find((a) => a.id === chosen.id);
            expect(updated?.reversible).toBe(false);
            expect(updated?.undoneAt).not.toBeNull();
          } else {
            await expect(
              r.handler.call(LP.LOOP_OPERATOR_ACTIONS_UNDO, {
                project: PROJECT_KEY,
                actionId: chosen.id,
                confirmed: true,
                actor: "alice",
              }),
            ).rejects.toBeInstanceOf(ApiError);
          }
        },
        toString: () => `CheckAndUndo(idx=${pickIdx})`,
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.commands([execActionCmd, mutateEnvCmd, checkAndUndoCmd], {
          maxCommands: 22,
        }),
        async (cmds) => {
          const real = makeM4Real();
          try {
            await fc.asyncModelRun(() => ({ model: { step: 0 }, real }), cmds);
          } finally {
            real.db.close();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  test("buildBoundedExportFiles preserves dotted events/infra.CYC-<n>.json files without dropping dotted keys and fits budget", async () => {
    const dir = makeTempDir("m4-export-");
    const db = openFastDb(dir);
    try {
      const store = SqliteStore.forProject(
        db,
        dir,
        PROJECT_KEY,
        () => new Date("2026-11-28T12:00:00.000Z"),
      );
      const tracker: ApiTracker = {
        getProject: async () => ({
          data: {
            columns: [{ id: 2, name: "Todo", stateType: "unstarted", position: 0 }],
            labels: [{ id: 11, name: "auto" }],
            issueTypes: [{ id: 20, name: "Feature" }],
          },
        }),
        listRows: async () => [],
        get: async (n) => issue({ number: n, key: `CYC-${n}` }),
        listComments: async () => [],
        moveToColumn: async () => {},
        setLabelIds: async () => {},
        comment: async () => {},
      };
      const project: ProjectApi = {
        projectKey: PROJECT_KEY,
        tracker,
        store,
        workers: 1,
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
      };
      const handler = new LoopApiHandler({
        version: "0.3.0",
        startedAt: new Date("2026-11-28T12:00:00.000Z"),
        now: () => new Date("2026-11-28T12:00:00.000Z"),
        log: () => {},
        projects: [project],
      });

      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(fc.integer({ min: 1, max: 20 }), {
            minLength: 1,
            maxLength: 5,
          }),
          fc.integer({ min: 1, max: 8 }),
          async (nums, eventsPerRun) => {
            const runKeys = nums.map((n) => `infra.CYC-${n}`);
            for (const rk of runKeys) {
              store.save(makeRun(rk, { phase: "blocked" }));
              for (let i = 0; i < eventsPerRun; i++) {
                store.event(rk, "verify", { round: i });
              }
            }
            const eventKeys = [
              ...new Set(
                runKeys.flatMap((k) => {
                  const p = resolveProjectIssueKey(PROJECT_KEY, k);
                  return p ? [k, p.fullKey, p.shortKey] : [k];
                }),
              ),
            ];
            const exported = await buildBoundedExportFiles({
              handler,
              project,
              runKeys,
              events: store.eventsForRuns(eventKeys),
              maxBytes: 200_000,
              maxFiles: 20,
            });
            expect(exported.afterBytes).toBeLessThanOrEqual(200_000);
            for (const rk of runKeys) {
              const fileContent = exported.files[`events/${rk}.json`];
              expect(fileContent).toBeDefined();
              const parsed = JSON.parse(fileContent as string) as {
                run: string;
              }[];
              expect(parsed.length).toBeGreaterThanOrEqual(eventsPerRun);
              expect(parsed.every((e) => e.run === rk)).toBe(true);
            }
          },
        ),
        { numRuns: 25 },
      );
    } finally {
      db.close();
    }
  });
});

describe("M5: importProjectDb multi-project sequential import & ID-remap equivalence (CYC-616)", () => {
  type StandaloneSpec = {
    prefix: string;
    repoSlug: string;
    doneCount: number;
    blockedCount: number;
    undoneFirstNote: boolean;
  };

  const buildStandaloneProject = (spec: StandaloneSpec) => {
    const dir = makeTempDir(`m5-src-${spec.prefix}-`);
    let clockMs = Date.parse("2026-11-25T10:00:00.000Z");
    const store = SqliteStore.open(dir, () => {
      clockMs += 1000;
      return new Date(clockMs);
    });
    store.db.run("PRAGMA synchronous = OFF");

    const allKeys: string[] = [];
    for (let i = 1; i <= spec.doneCount; i++) {
      const k = `${spec.prefix}-${i}`;
      allKeys.push(k);
      store.save(
        makeRun(k, {
          issueId: 1000 + i,
          issueNumber: i,
          phase: "done",
          dev: { prUrl: `https://github.com/${spec.repoSlug}/pull/${i}` },
        }),
      );
      store.event(k, "claimed", { runKind: "dev" });
      store.event(k, "verify", {});
      if (i % 2 === 0) store.event(k, "round_failed", {});
      store.event(k, "delivered", {
        autoMerge: i % 2 === 1,
        prUrl: `https://github.com/${spec.repoSlug}/pull/${i}`,
      });
      store.saveCriteria(
        k,
        CriteriaBook.fromSpecs([{ text: `crit ${k}`, verify: [["bun", "run", "check"]] }]),
      );
      store.appendProgress(k, 0, `progress for ${k}`);
      store.saveCi(k, { greenSha: `${i}`.padStart(40, "a") });
    }

    for (let j = 1; j <= spec.blockedCount; j++) {
      const num = spec.doneCount + j;
      const k = `${spec.prefix}-${num}`;
      allKeys.push(k);
      store.save(
        makeRun(k, {
          issueId: 1000 + num,
          issueNumber: num,
          phase: "blocked",
          blockedReason: "stuck in qa",
          resumeFrom: "qa",
          dev: { prUrl: `https://github.com/${spec.repoSlug}/pull/${num}` },
        }),
      );
      store.event(k, "claimed", { runKind: "dev" });
      store.event(k, "blocked", { phase: "qa", round: 1 });
      store.saveGraph(
        buildGraph(
          k,
          "plan_doc",
          [
            {
              id: "n1",
              title: "Step 1",
              goal: "Goal 1",
              dependsOn: [],
              filesHint: ["packages/ui/src"],
              verify: ["bun run check"],
            },
          ],
          "2026-11-25T10:00:00.000Z",
        ),
      );
    }

    const targetKey = allKeys[0] as string;
    const planId = `2026-11-25T09-0${spec.prefix === "ALPHA" ? "1" : "2"}-00-000Z`;
    store.savePlan({
      id: planId,
      startedAt: "2026-11-25T09:00:00.000Z",
      updatedAt: "2026-11-25T09:05:00.000Z",
      phase: "finished",
      worktree: null,
      triageSessionId: null,
      candidates: [targetKey],
      triage: null,
      queue: [],
    });
    store.savePlanIndex({
      open: null,
      lastCheckedAt: "2026-11-25T09:05:00.000Z",
      lastEndedAt: "2026-11-25T09:05:00.000Z",
      snapshot: null,
      leftovers: [],
    });
    store.savePlanMemory({
      [targetKey]: {
        category: "can",
        bodyHash: "hash1",
        lastCommentAt: null,
        stopped: false,
      },
    });

    let noteActionId = 0;
    let stuckIntentId = 0;
    store.transaction((tx) => {
      tx.intent(targetKey, "comment", { body: "hi" }, `c:${targetKey}:1`);
      tx.intent(targetKey, "move", { to: "blocked" }, `m:${targetKey}:1`);
      const pending = tx.pendingIntents();
      tx.markIntent(pending[0]?.id as number, "done");
      stuckIntentId = pending[1]?.id as number;
      tx.markIntent(stuckIntentId, "stuck", "error");

      noteActionId = tx.action(targetKey, "operator_note_dev", {
        actor: "operator",
        actorKind: "operator",
        reason: "hint",
        text: "check null",
        undo: { note: true },
      });
      tx.event(targetKey, "operator_note_queued", {
        id: noteActionId,
        text: "note text",
      });
      tx.event(targetKey, "operator_note_dev", {
        actionId: noteActionId,
        reason: "hint",
      });
      tx.notice(targetKey, "operator", "executed note_dev", `operator:action:${noteActionId}`);

      if (spec.undoneFirstNote) {
        const undoId = tx.action(targetKey, "operator_undo", {
          actor: "alice",
          actorKind: "desktop",
          of: noteActionId,
        });
        tx.event(targetKey, "operator_note_revoked", { id: noteActionId });
        tx.event(targetKey, "operator_undo", {
          actionId: undoId,
          of: noteActionId,
        });
      }

      tx.action(targetKey, "intent_retry", {
        intentId: stuckIntentId,
        actor: "alice",
        actorKind: "desktop",
      });
      tx.beat(targetKey, "idle");
      tx.wait(targetKey, `pr:${spec.repoSlug}#1`, "2026-11-25T10:30:00.000Z");
      tx.signal(`sig:${spec.repoSlug}#1`, `pr:${spec.repoSlug}#1`, "webhook");
      const rt = tx.reviewTask(spec.repoSlug, 1, "f".repeat(40), `dev:${targetKey}`);
      tx.finishReviewTask(rt.id, "merge", {
        decision: "merge",
        summary: "ok",
        reasons: ["r"],
        findings: [],
      });
    });

    const preStats = computeStats(store.eventsSync());
    const prePlans = store.plans();
    // Switch journal_mode to DELETE so `loop.db-wal` is removed cleanly without F_FULLFSYNC overhead
    store.db.run("PRAGMA journal_mode = DELETE");
    store.close();

    return {
      sourceFile: join(dir, DB_FILE),
      preStats,
      prePlans,
      targetKey,
      noteActionId,
      stuckIntentId,
    };
  };

  test("sequentially importing infra.ALPHA and infra.BETA into a populated cloud loop.db preserves stats, remaps action/intent/notice IDs, and isolates projects", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        async (alphaDone, alphaBlocked, alphaUndone, betaDone, betaBlocked, betaUndone) => {
          const cloudDir = makeTempDir("m5-cloud-");
          const now = () => new Date("2026-11-30T00:00:00.000Z");

          // Pre-populate cloud loop.db with an existing project `ops.PRE` so ID offsets are strictly > 0!
          const preDb = openFastDb(cloudDir);
          const preStore = SqliteStore.forProject(preDb, cloudDir, "ops.PRE", now);
          preStore.save(makeRun("PRE-1", { issueId: 901, issueNumber: 1, phase: "done" }));
          for (let i = 0; i < 4; i++) {
            preStore.event("PRE-1", i === 0 ? "claimed" : "verify", {});
            preStore.action("PRE-1", "seed_action", { idx: i });
          }
          preStore.intent("PRE-1", "comment", { body: "pre" }, "pre:1");
          preStore.notice("PRE-1", "blocked", "pre notice", "pre:notice:1");
          const preEventsSnapshot = preStore.eventsSync();
          preDb.close();

          const alpha = buildStandaloneProject({
            prefix: "ALPHA",
            repoSlug: "org/alpha",
            doneCount: alphaDone,
            blockedCount: alphaBlocked,
            undoneFirstNote: alphaUndone,
          });
          const beta = buildStandaloneProject({
            prefix: "BETA",
            repoSlug: "org/beta",
            doneCount: betaDone,
            blockedCount: betaBlocked,
            undoneFirstNote: betaUndone,
          });

          const resAlpha = importProjectDb({
            source: alpha.sourceFile,
            projectKey: "infra.ALPHA",
            loopDir: cloudDir,
            now,
          });
          expect(resAlpha.detached).toHaveLength(alphaBlocked);

          const resBeta = importProjectDb({
            source: beta.sourceFile,
            projectKey: "infra.BETA",
            loopDir: cloudDir,
            now,
          });
          expect(resBeta.detached).toHaveLength(betaBlocked);

          const verifyDb = openFastDb(cloudDir);
          try {
            const sPre = SqliteStore.forProject(verifyDb, cloudDir, "ops.PRE", now);
            const sAlpha = SqliteStore.forProject(verifyDb, cloudDir, "infra.ALPHA", now);
            const sBeta = SqliteStore.forProject(verifyDb, cloudDir, "infra.BETA", now);

            // Pre-existing project untouched
            expect(sPre.eventsSync()).toEqual(preEventsSnapshot);

            // Stats & plans match pre-import standalone snapshots
            expect(sAlpha.stats()).toEqual(alpha.preStats);
            expect(sBeta.stats()).toEqual(beta.preStats);
            expect(sAlpha.plans()).toEqual(alpha.prePlans);
            expect(sBeta.plans()).toEqual(beta.prePlans);

            // Strict project isolation on runs, events, actions, notices, stuckIntents
            expect(sAlpha.all().every((r) => r.key.startsWith("ALPHA-"))).toBe(true);
            expect(sBeta.all().every((r) => r.key.startsWith("BETA-"))).toBe(true);
            expect(sAlpha.all()).toHaveLength(alphaDone + alphaBlocked);
            expect(sBeta.all()).toHaveLength(betaDone + betaBlocked);

            for (const [projKey, pStore, undoneFlag] of [
              ["infra.ALPHA", sAlpha, alphaUndone],
              ["infra.BETA", sBeta, betaUndone],
            ] as const) {
              // Verify blocked runs were detached cleanly
              for (const r of pStore.all()) {
                expect(r.worktree).toBeNull();
                expect(r.devSessionId).toBeNull();
                if (r.phase === "blocked") {
                  expect(r.resumeFrom).toBe("claimed");
                  expect(pStore.loadGraph(r.key)).toBeUndefined();
                }
              }

              // Verify ID remapping across actions, operator_undo.of, intent_retry.intentId, and notice dedupe!
              const actions = pStore.actions();
              const noteAct = actions.find((a) => a.kind === "operator_note_dev");
              expect(noteAct).toBeDefined();
              expect(noteAct?.id).toBeGreaterThan(4); // Shifted past ops.PRE's 4 actions!

              const notices = pStore.notices();
              expect(notices.some((n) => n.dedupe === `operator:action:${noteAct?.id}`)).toBe(true);

              const stuck = pStore.stuckIntents();
              expect(stuck).toHaveLength(1);
              const retryAct = actions.find((a) => a.kind === "intent_retry");
              expect(retryAct).toBeDefined();
              expect(((retryAct?.data ?? {}) as { intentId?: number }).intentId).toBe(stuck[0]?.id);

              if (undoneFlag) {
                const undoAct = actions.find((a) => a.kind === "operator_undo");
                expect(undoAct).toBeDefined();
                expect(((undoAct?.data ?? {}) as { of?: number }).of).toBe(noteAct?.id);
              }

              // Verify LoopApiHandler sees accurate undo state on the remapped IDs!
              const trackerStub: ApiTracker = {
                getProject: async () => ({
                  data: {
                    columns: [{ id: 2, name: "Todo", stateType: "unstarted", position: 0 }],
                    labels: [{ id: 11, name: "auto" }],
                    issueTypes: [{ id: 20, name: "Feature" }],
                  },
                }),
                listRows: async () => [],
                get: async (n) => issue({ number: n, key: `X-${n}` }),
                listComments: async () => [],
                moveToColumn: async () => {},
                setLabelIds: async () => {},
                comment: async () => {},
              };
              const projectApi: ProjectApi = {
                projectKey: projKey,
                tracker: trackerStub,
                store: pStore,
                workers: 1,
                labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
              };
              const handler = new LoopApiHandler({
                version: "0.3.0",
                startedAt: now(),
                now,
                log: () => {},
                projects: [projectApi],
              });
              const listed = (await handler.call(LP.LOOP_OPERATOR_ACTIONS_LIST, {
                project: projKey,
                limit: 20,
              })) as LP.LoopOperatorActionsListResult;
              const listedNote = listed.actions.find((a) => a.id === noteAct?.id);
              expect(listedNote).toBeDefined();
              expect(listedNote?.reversible).toBe(!undoneFlag);
              expect(listedNote?.undoneAt !== null).toBe(undoneFlag);
            }
          } finally {
            verifyDb.close();
          }
        },
      ),
      { numRuns: 12 },
    );
  }, 15_000);
});
