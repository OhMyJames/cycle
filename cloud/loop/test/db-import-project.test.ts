import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CriteriaBook } from "../src/criteria.ts";
import {
  COPIED_TABLES,
  importProjectDb,
  ProjectImportRefused,
  SKIPPED_TABLES,
} from "../src/db/import-project.ts";
import { DB_FILE, MIGRATIONS, openDb, SqliteStore } from "../src/db/store.ts";
import { buildGraph } from "../src/graph.ts";
import { computeStats } from "../src/stats.ts";
import { applyPatch, type RunRecord, RunRecordSchema } from "../src/store.ts";

const T0 = "2026-11-25T10:00:00.000Z";
const now = () => new Date("2026-11-30T08:00:00Z");
const tmp = () => mkdtemp(join(tmpdir(), "al-import-project-"));
const KEY = "infra.CYC";
const PLAN_ID = "2026-11-25T09-00-00-000Z";

const run = (key: string, over: Record<string, unknown> = {}): RunRecord =>
  RunRecordSchema.parse({
    key,
    issueId: Number(key.split("-")[1]),
    issueNumber: Number(key.split("-")[1]),
    title: `title of ${key}`,
    phase: "done",
    round: 0,
    worktree: `/Users/someone/wt/${key}`,
    localBranch: `worktree-auto/${key}`,
    remoteBranch: `auto/${key}`,
    devSessionId: "dev-session",
    qaSessionId: "qa-session",
    replacedSessions: [],
    blockedReason: null,
    resumeFrom: null,
    prUrl: null,
    findings: null,
    startedAt: T0,
    updatedAt: T0,
    ...over,
  });

/**
 * A standalone Loop's `loop.db` (every row unscoped), with something in every table an import copies and in the
 * runtime tables it leaves out. Settled work only, unless `unsettled`.
 */
const standalone = async (unsettled = false): Promise<string> => {
  const dir = await tmp();
  const store = SqliteStore.open(dir, () => new Date(T0));
  await store.save(run("CYC-1", { prUrl: "https://github.com/o/r/pull/1" }));
  await store.save(
    run("CYC-2", {
      phase: "blocked",
      resumeFrom: "qa",
      blockedReason: "needs a person",
      prUrl: "https://github.com/o/r/pull/2",
    }),
  );
  await store.save(run("CYC-3", { phase: unsettled ? "ci" : "done" }));
  for (const [r, kind, data] of [
    ["CYC-1", "claimed", {}],
    ["CYC-1", "verify", {}],
    ["CYC-1", "round_failed", {}],
    ["CYC-1", "delivered", { autoMerge: true, prUrl: "https://github.com/o/r/pull/1" }],
    ["CYC-2", "claimed", {}],
    ["CYC-2", "blocked", { reason: "needs a person" }],
    ["CYC-3", "claimed", {}],
    ["CYC-3", "delivered", { autoMerge: false, prUrl: "https://github.com/o/r/pull/3" }],
  ] as const)
    await store.event(r, kind, data);
  await store.saveCriteria(
    "CYC-1",
    CriteriaBook.fromSpecs([{ text: "it works", verify: [["bun", "test"]] }]),
  );
  await store.appendProgress("CYC-1", 0, "done: a\nnext: b");
  await store.appendProgress("CYC-1", 1, "done: c\nnext: nothing");
  await store.saveCi("CYC-1", { greenSha: "abc123" });
  for (const key of ["CYC-1", "CYC-2"])
    await store.saveGraph(
      buildGraph(
        key,
        "plan_doc",
        [
          {
            id: "n1",
            title: "One",
            goal: "first",
            dependsOn: [],
            filesHint: [],
            verify: ["bun run check"],
          },
          {
            id: "n2",
            title: "Two",
            goal: "second",
            dependsOn: ["n1"],
            filesHint: [],
            verify: ["bun run check"],
          },
        ],
        T0,
      ),
    );
  await store.savePlan({
    id: PLAN_ID,
    startedAt: T0,
    updatedAt: T0,
    phase: unsettled ? "triage" : "finished",
    worktree: null,
    triageSessionId: null,
    candidates: ["CYC-9"],
    triage: null,
    queue: [],
  });
  await store.savePlanIndex({
    open: null,
    lastCheckedAt: T0,
    lastEndedAt: T0,
    snapshot: null,
    leftovers: [],
  });
  await store.savePlanMemory({
    "CYC-9": { category: "can", bodyHash: "h", lastCommentAt: null, stopped: false },
  });
  store.transaction((tx) => {
    tx.intent("CYC-1", "comment", { text: "done" }, "comment:CYC-1:1");
    tx.intent("CYC-2", "move", { to: "blocked" }, "move:CYC-2:1");
    tx.intent("CYC-3", "comment", { text: "x" }, "comment:CYC-3:1");
    const ids = tx.pendingIntents().map((i) => i.id);
    tx.markIntent(ids[0] as number, "done");
    tx.markIntent(ids[2] as number, "stuck", "tracker said no");
    tx.notice("CYC-2", "blocked", "needs a person", "blocked:CYC-2");
    tx.action("CYC-2", "approve", { actor: "someone" });
    tx.action("CYC-3", "intent_retry", { intentId: ids[2] as number, actor: "someone" });
    tx.beat("CYC-2", "blocked");
    tx.wait("CYC-1", "pr:o/r#1", T0);
    tx.signal("ci:o/r#1:abc", "pr:o/r#1", "webhook");
    const task = tx.reviewTask("o/r", 1, "abc123", "loop");
    tx.claimReviewTask(task.id);
    tx.countPrReview("o/r", 1, "abc123");
  });
  // A node a lease had started, and the compute pool's own rows.
  const db = new Database(join(dir, DB_FILE));
  db.run(
    "UPDATE graph_nodes SET status = 'running', scheduled_by = 7 WHERE run_key = 'CYC-1' AND node_id = 'n1'",
  );
  db.run(
    "INSERT INTO daemons (id, roles, capabilities, registered_at, last_beat_at) VALUES ('macbook', '[]', '[]', ?, ?)",
    [T0, T0],
  );
  db.run(
    `INSERT INTO node_leases (run_key, node_id, role, workspace_key, owner, capability, started_at, renewed_at, expires_at)
     VALUES ('CYC-2', 'n1', 'coder', 'CYC-2', 'macbook', 'claude', ?, ?, ?)`,
    [T0, T0, T0],
  );
  db.run(
    `INSERT INTO node_slots (run_key, node_id, role, workspace_key, state, ready_at, updated_at)
     VALUES ('CYC-2', 'n1', 'coder', 'CYC-2', 'running', ?, ?)`,
    [T0, T0],
  );
  db.run(
    "INSERT INTO node_pending_signals (run_key, ref, node_id, at) VALUES ('CYC-2', 'r', 'n1', ?)",
    [T0],
  );
  db.run(
    "INSERT INTO node_signal_acks (run_key, ref, node_id, signal_at) VALUES ('CYC-2', 'r', 'n1', ?)",
    [T0],
  );
  db.close();
  store.close();
  return join(dir, DB_FILE);
};

/** Every row of every table, to see a database was not touched. */
const dump = (file: string): Record<string, unknown[]> => {
  const db = new Database(file, { readonly: true });
  try {
    const tables = (
      db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((t) => t.name);
    return Object.fromEntries(
      tables.map((t) => [t, db.query(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
};

const count = (file: string, table: string): number => {
  const db = new Database(file, { readonly: true });
  try {
    return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
};

/** The old database as the standalone Loop read it. */
const readOld = async (file: string) => {
  const dir = join(file, "..");
  const store = SqliteStore.open(dir, now);
  try {
    return { runs: await store.all(), events: await store.events() };
  } finally {
    store.close();
  }
};

/** The Project as the gateway reads it: a scoped view over the shared database. */
const readProject = (loopDir: string, key = KEY) => {
  const db = openDb(loopDir);
  const store = SqliteStore.forProject(db, loopDir, key, now);
  return {
    store,
    close: () => {
      store.close();
      db.close();
    },
  };
};

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectImportRefused);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

test("every table is either copied or knowingly left out", async () => {
  const dir = await tmp();
  const db = openDb(dir);
  const tables = (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((t) => t.name);
  db.close();
  const copied = Object.keys(COPIED_TABLES);
  expect(copied.filter((t) => (SKIPPED_TABLES as readonly string[]).includes(t))).toEqual([]);
  expect([...copied, ...SKIPPED_TABLES].sort()).toEqual(tables);
});

test("the Project's runs, events and stats read back from the cloud database as they were in the old one", async () => {
  const source = await standalone();
  const old = await readOld(source);
  const loopDir = join(await tmp(), "loop");

  const result = importProjectDb({ source, projectKey: KEY, loopDir, now });

  expect(result.counts).toMatchObject({
    runs: 3,
    events: 8,
    criteria: 1,
    progress: 2,
    ci_state: 1,
    run_graphs: 1,
    graph_nodes: 2,
    // CYC-2's graph stays behind with its worktree: the claim plans it again.
    intents: 3,
    notices: 1,
    actions: 2,
    heartbeats: 1,
    plans: 1,
    plan_memory: 1,
    meta: 1,
    waits: 1,
    signals: 1,
    review_tasks: 1,
    pr_reviews: 1,
  });
  expect(result.detached).toEqual(["CYC-2"]);

  const { store, close } = readProject(loopDir);
  try {
    expect(await store.events()).toEqual(old.events);
    expect(computeStats(await store.events())).toEqual(computeStats(old.events));
    const runs = await store.all();
    expect(runs.map((r) => [r.key, r.phase])).toEqual(old.runs.map((r) => [r.key, r.phase]));
    const [one, two, three] = runs;
    // Done runs forget the old machine's worktree and sessions, and keep the rest.
    const forget = { worktree: null, localBranch: null, devSessionId: null, qaSessionId: null };
    expect(one).toEqual(applyPatch(old.runs[0] as RunRecord, forget));
    expect(three).toEqual(applyPatch(old.runs[2] as RunRecord, forget));
    expect(one?.kind === "dev" && one.dev.prUrl).toBe("https://github.com/o/r/pull/1");
    // The blocked run lets go of what was on the old machine; put back, it starts again.
    expect(two).toMatchObject({
      phase: "blocked",
      blockedReason: "needs a person",
      resumeFrom: "claimed",
      worktree: null,
      localBranch: null,
      devSessionId: null,
      qaSessionId: null,
    });
    expect((await store.loadCriteria("CYC-1")).items).toHaveLength(1);
    expect(await store.readProgress("CYC-1")).toContain("done: c");
    expect((await store.loadCi("CYC-1")).greenSha).toBe("abc123");
    expect(await store.loadGraph("CYC-2")).toBeUndefined();
    // A node a lease of the old machine had started waits again.
    const graph = await store.loadGraph("CYC-1");
    expect(graph?.nodes.map((n) => [n.id, n.status])).toEqual([
      ["n1", "pending"],
      ["n2", "pending"],
    ]);
    expect((await store.plans()).map((p) => [p.id, p.phase])).toEqual([[PLAN_ID, "finished"]]);
    expect((await store.loadPlanIndex()).lastEndedAt).toBe(T0);
    expect(Object.keys(await store.loadPlanMemory())).toEqual(["CYC-9"]);
    expect(store.notices().map((n) => n.dedupe)).toEqual(["blocked:CYC-2"]);
    expect(store.heartbeats().map((h) => h.runKey)).toEqual(["CYC-2"]);
    expect(store.stuckIntents().map((i) => i.dedupe)).toEqual(["comment:CYC-3:1"]);
    expect(store.pendingIntents().map((i) => i.dedupe)).toEqual(["move:CYC-2:1"]);
    expect(store.transaction((tx) => tx.waits()).map((w) => w.subject)).toEqual(["pr:o/r#1"]);
    // A dedupe the old Loop already used stays used.
    expect(store.transaction((tx) => tx.signal("ci:o/r#1:abc", "pr:o/r#1", "webhook"))).toBe(false);
    expect(
      store.transaction((tx) => tx.intent("CYC-1", "comment", { text: "done" }, "comment:CYC-1:1")),
    ).toBe(false);
    // The cloud Loop writes on top of the imported rows instead of beside them.
    store.transaction((tx) => tx.beat("CYC-2", "again"));
    expect(store.heartbeats().map((h) => [h.runKey, h.detail])).toEqual([["CYC-2", "again"]]);
    expect((await store.loadPlan(PLAN_ID))?.phase).toBe("finished");
    expect(store.transaction((tx) => tx.deleteNotice("blocked:CYC-2"))).toBe(true);
    // The review whose claimer is gone can be taken again.
    expect(store.transaction((tx) => tx.findReviewTask("o/r", 1, "abc123")?.status)).toBe(
      "pending",
    );
  } finally {
    close();
  }
  // Nothing of the work is left unscoped, and no scratch file is left behind.
  const target = join(loopDir, DB_FILE);
  const db = new Database(target, { readonly: true });
  expect(db.query("SELECT COUNT(*) AS n FROM runs WHERE project_key != ?").get(KEY)).toEqual({
    n: 0,
  });
  // Stored the way `forProject` writes them, prefix included.
  expect(db.query("SELECT key FROM plan_memory").all()).toEqual([{ key: `${KEY}:CYC-9` }]);
  expect(db.query("SELECT run_key FROM heartbeats").all()).toEqual([{ run_key: `${KEY}:CYC-2` }]);
  db.close();
  expect((await readdir(loopDir)).filter((n) => n.includes("import"))).toEqual([]);
});

test("the machine, lease and slot tables are not imported", async () => {
  const source = await standalone();
  const loopDir = join(await tmp(), "loop");
  const result = importProjectDb({ source, projectKey: KEY, loopDir, now });
  for (const table of SKIPPED_TABLES) {
    expect(count(source, table)).toBeGreaterThan(0);
    expect(count(join(loopDir, DB_FILE), table)).toBe(0);
    expect(result.counts[table]).toBeUndefined();
  }
});

test("a database from before projects shared one file (no project_key yet) imports the same", async () => {
  const full = await standalone();
  const old = await readOld(full);
  // The same rows in a database at the schema before CYC-595.
  const before595 = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN project_key"));
  const dir = await tmp();
  const db = openDb(dir, MIGRATIONS.slice(0, before595));
  const from = new Database(full, { readonly: true });
  for (const table of Object.keys(dump(join(dir, DB_FILE)))) {
    if (table === "meta" || table === "sqlite_sequence") continue;
    const columns = (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (c) => c.name,
    );
    for (const row of from.query(`SELECT ${columns.join(", ")} FROM ${table}`).all() as Record<
      string,
      string | number | null
    >[])
      db.query(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((c) => row[c] ?? null));
  }
  for (const row of from
    .query("SELECT key, value FROM meta WHERE key != 'schema_version'")
    .all() as {
    key: string;
    value: string;
  }[])
    db.query("INSERT INTO meta (key, value) VALUES (?, ?)").run(row.key, row.value);
  from.close();
  db.close();

  const loopDir = join(await tmp(), "loop");
  const result = importProjectDb({ source: join(dir, DB_FILE), projectKey: KEY, loopDir, now });
  expect(result.counts.runs).toBe(3);
  const { store, close } = readProject(loopDir);
  try {
    expect(await store.events()).toEqual(old.events);
    expect(computeStats(await store.events())).toEqual(computeStats(old.events));
    expect((await store.all()).map((r) => r.key)).toEqual(["CYC-1", "CYC-2", "CYC-3"]);
  } finally {
    close();
  }
});

test("another Project already in the cloud database keeps its rows, and the two do not see each other", async () => {
  const loopDir = join(await tmp(), "loop");
  const shared = openDb(loopDir);
  // Its ids start past the old database's: the import keeps ids, and refuses ones that are taken.
  shared.run(
    "INSERT INTO sqlite_sequence (name, seq) VALUES ('events', 1000), ('intents', 1000), ('actions', 1000)",
  );
  const doc = SqliteStore.forProject(shared, loopDir, "DOC", now);
  await doc.save(run("DOC-1"));
  await doc.event("DOC-1", "claimed");
  doc.transaction((tx) => {
    tx.intent("DOC-1", "comment", { text: "a" }, "doc:1");
    tx.intent("DOC-1", "comment", { text: "b" }, "doc:2");
  });
  shared.close();

  importProjectDb({ source: await standalone(), projectKey: KEY, loopDir, now });

  const cyc = readProject(loopDir);
  const other = readProject(loopDir, "DOC");
  try {
    expect((await other.store.all()).map((r) => r.key)).toEqual(["DOC-1"]);
    expect((await other.store.events()).map((e) => e.run)).toEqual(["DOC-1"]);
    expect((await cyc.store.all()).map((r) => r.key)).toEqual(["CYC-1", "CYC-2", "CYC-3"]);
    // Ids are kept, so what names an intent or action by id still names the same one.
    const stuck = cyc.store.stuckIntents()[0];
    expect(stuck?.dedupe).toBe("comment:CYC-3:1");
    const retry = cyc.store.actions().find((a) => a.kind === "intent_retry");
    expect(retry?.data).toEqual({ intentId: stuck?.id, actor: "someone" });
    expect((await other.store.events())[0]).toBeDefined();
    expect(other.store.pendingIntents().map((i) => i.id)).toEqual([1001, 1002]);
  } finally {
    cyc.close();
    other.close();
  }
});

test("a Project that already has data in the target is refused, and the target is left as it was", async () => {
  const loopDir = join(await tmp(), "loop");
  importProjectDb({ source: await standalone(), projectKey: KEY, loopDir, now });
  const target = join(loopDir, DB_FILE);
  const before = dump(target);

  const again = await standalone();
  const message = refusal(() => importProjectDb({ source: again, projectKey: KEY, loopDir, now }));
  expect(message).toContain(`runs has 3 rows of ${KEY}`);
  expect(dump(target)).toEqual(before);
  expect((await readdir(loopDir)).filter((n) => n.includes("import"))).toEqual([]);

  // A run key another Project holds is refused too: the key is the table's primary key.
  const elsewhere = refusal(() =>
    importProjectDb({ source: again, projectKey: "OTHER", loopDir, now }),
  );
  expect(elsewhere).toContain("runs already has CYC-1");
  expect(dump(target)).toEqual(before);
});

test("an old Loop with work under way is refused, naming it", async () => {
  const loopDir = join(await tmp(), "loop");
  const source = await standalone(true);
  const message = refusal(() => importProjectDb({ source, projectKey: KEY, loopDir, now }));
  expect(message).toContain("CYC-3 (ci)");
  expect(message).toContain(`planning round ${PLAN_ID} (triage)`);
  expect(existsSync(join(loopDir, DB_FILE))).toBe(false);
});

test("a copy with a write-ahead log beside it, a file that is not a Loop database, or one from a newer Loop is refused", async () => {
  const loopDir = join(await tmp(), "loop");
  const source = await standalone();
  await writeFile(`${source}-wal`, "x");
  expect(refusal(() => importProjectDb({ source, projectKey: KEY, loopDir, now }))).toContain(
    ".backup",
  );

  const junkDir = await tmp();
  const junk = join(junkDir, "notes.db");
  new Database(junk).close();
  expect(refusal(() => importProjectDb({ source: junk, projectKey: KEY, loopDir, now }))).toContain(
    "not a Loop database",
  );

  const newer = await standalone();
  const db = new Database(newer);
  db.run("UPDATE meta SET value = ? WHERE key = 'schema_version'", [String(MIGRATIONS.length + 1)]);
  db.close();
  expect(
    refusal(() => importProjectDb({ source: newer, projectKey: KEY, loopDir, now })),
  ).toContain("newer Loop");

  expect(refusal(() => importProjectDb({ source, projectKey: "a/b", loopDir, now }))).toContain(
    "not a Project key",
  );
  await mkdir(loopDir, { recursive: true });
  expect((await readdir(loopDir)).filter((n) => n.includes("import"))).toEqual([]);
});

test("two standalone Projects with overlapping ids import sequentially into the same cloud database and remap cross-references", async () => {
  const loopDir = join(await tmp(), "loop");
  const cycSource = await standalone();
  const cycOld = await readOld(cycSource);

  const opsDir = await tmp();
  const opsStore = SqliteStore.open(opsDir, () => new Date(T0));
  await opsStore.save(run("OPS-1", { prUrl: "https://github.com/o/ops/pull/1" }));
  await opsStore.save(
    run("OPS-2", {
      phase: "blocked",
      resumeFrom: "dev",
      blockedReason: "ops wait",
      prUrl: "https://github.com/o/ops/pull/2",
    }),
  );
  await opsStore.event("OPS-1", "claimed", {});
  await opsStore.event("OPS-1", "delivered", {
    autoMerge: true,
    prUrl: "https://github.com/o/ops/pull/1",
  });
  await opsStore.event("OPS-2", "claimed", {});
  await opsStore.event("OPS-2", "operator_note_queued", { id: 1, round: 0 });
  opsStore.transaction((tx) => {
    tx.intent("OPS-2", "comment", { text: "stuck ops" }, "comment:OPS-2:1");
    const intentId = tx.pendingIntents()[0]?.id as number;
    tx.markIntent(intentId, "stuck", "ops err");
    const first = tx.action("OPS-2", "note", { text: "check" });
    tx.notice("OPS-2", "operator_action", "noted", `operator:action:${first}`);
    tx.action("OPS-2", "intent_retry", { intentId, actor: "ops" });
    tx.action("OPS-2", "undo", { of: first, actor: "ops" });
  });
  await opsStore.event("OPS-2", "operator_undo", { of: 1, actionId: 3 });
  const opsEventsBefore = await opsStore.events();
  opsStore.close();

  importProjectDb({ source: cycSource, projectKey: KEY, loopDir, now });
  importProjectDb({ source: join(opsDir, DB_FILE), projectKey: "infra.OPS", loopDir, now });

  const cyc = readProject(loopDir, KEY);
  const ops = readProject(loopDir, "infra.OPS");
  try {
    expect((await cyc.store.all()).map((r) => r.key)).toEqual(["CYC-1", "CYC-2", "CYC-3"]);
    expect(computeStats(await cyc.store.events())).toEqual(computeStats(cycOld.events));

    expect((await ops.store.all()).map((r) => r.key)).toEqual(["OPS-1", "OPS-2"]);
    expect(computeStats(await ops.store.events())).toEqual(computeStats(opsEventsBefore));

    const opsStuck = ops.store.stuckIntents()[0];
    expect(opsStuck?.dedupe).toBe("comment:OPS-2:1");
    expect(opsStuck?.id).toBeGreaterThan(3);

    const opsActions = ops.store.actions();
    const noteAct = opsActions.find((a) => a.kind === "note");
    const retryAct = opsActions.find((a) => a.kind === "intent_retry");
    const undoAct = opsActions.find((a) => a.kind === "undo");
    expect(noteAct?.id).toBeGreaterThan(2);
    expect(retryAct?.data).toEqual({ intentId: opsStuck?.id, actor: "ops" });
    expect(undoAct?.data).toEqual({ of: noteAct?.id, actor: "ops" });

    expect(ops.store.notices().map((n) => n.dedupe)).toEqual([`operator:action:${noteAct?.id}`]);

    const opsEv = await ops.store.events();
    const noteQueued = opsEv.find((e) => e.kind === "operator_note_queued");
    const opUndo = opsEv.find((e) => e.kind === "operator_undo");
    expect(noteQueued?.id).toBe(noteAct?.id);
    expect(opUndo).toMatchObject({ of: noteAct?.id, actionId: undoAct?.id });
  } finally {
    cyc.close();
    ops.close();
  }
});
