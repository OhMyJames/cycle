import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, SqliteStore } from "@cycle/loop";
import { runImportLoopDb } from "../src/import-loop-db.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const T0 = new Date("2026-11-25T10:00:00Z");
const tempDirs: string[] = [];

const makeDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A standalone Loop's database with one delivered run. */
const oldLoopDb = async (): Promise<string> => {
  const dir = await makeDir("gw-import-old-");
  const store = SqliteStore.open(dir, () => T0);
  await store.event("CYC-1", "claimed");
  await store.event("CYC-1", "delivered", { autoMerge: true });
  store.close();
  return join(dir, DB_FILE);
};

const run = (args: string[], env: Record<string, string | undefined>) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = runImportLoopDb(
    args,
    env,
    (l) => out.push(l),
    (l) => err.push(l),
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
};

test("imports into <data dir>/loop and prints what each table got", async () => {
  const dataDir = await makeDir("gw-import-data-");
  const source = await oldLoopDb();
  const r = run([source, "infra.CYC"], { CYCLE_GATEWAY_DATA_DIR: dataDir });
  expect(r).toMatchObject({ code: 0, err: "" });
  expect(r.out).toContain(join(dataDir, "loop", "loop.db"));
  expect(r.out).toContain("  events: 2");
  expect(r.out).toContain("  runs: 0");

  // Again: the Project has data there now.
  const again = run([source, "infra.CYC"], { CYCLE_GATEWAY_DATA_DIR: dataDir });
  expect(again.code).toBe(1);
  expect(again.err).toStartWith("refused: the target already has data for this Project");
});

test("an existing Project is refused before anything is read: the Loop may already be working on it", async () => {
  const dataDir = await makeDir("gw-import-data-");
  const store = new SqliteGatewayStore(join(dataDir, "gateway.db"));
  store.createProject({
    key: "infra.CYC",
    name: "Cycle",
    planUrl: "https://plan.test/api/mcp",
    planKey: "k",
    repo: {
      forge: "github",
      url: "https://github.com/acme/cycle",
      defaultBranch: "main",
      token: null,
    },
    settings: {},
  });
  store.close();
  const r = run([await oldLoopDb(), "infra.CYC"], { CYCLE_GATEWAY_DATA_DIR: dataDir });
  expect(r.code).toBe(1);
  expect(r.err).toContain("already exists");
});

test("wrong arguments print the usage; a key create_project would refuse is refused", async () => {
  expect(run([], { CYCLE_GATEWAY_DATA_DIR: "/nowhere" })).toMatchObject({ code: 2 });
  expect(run(["a", "b", "c", "d"], {}).err).toContain("usage: import-loop-db");
  expect(run(["a", "CYC"], {}).err).toContain("CYCLE_GATEWAY_DATA_DIR");
  const bad = run(["a", "CYC-1"], { CYCLE_GATEWAY_DATA_DIR: "/nowhere" });
  expect(bad.code).toBe(2);
  expect(bad.err).toContain("not a Project key");
});
