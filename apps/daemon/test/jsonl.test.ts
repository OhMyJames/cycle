import { expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CycleErrorCode } from "@cycle/protocol";
import {
  AgentDefaults,
  ConnectorFileUnreadableError,
  CycleDb,
  DefaultsUnreadableError,
  dbPath,
  FolderTrust,
  IndexUnreadableError,
  ProvidersUnreadableError,
  parseLegacyLog,
  SessionIndex,
  SqliteLogStore,
  TrustUnreadableError,
} from "../src/index.ts";
import { AgentOptionsCache } from "../src/options-cache.ts";
import { ModelProviders } from "../src/providers.ts";
import { eachTempDir } from "./support.ts";

let dir: string;
eachTempDir((made) => {
  dir = made;
});

const store = () =>
  new SqliteLogStore({
    db: CycleDb.open(dir),
    now: () => new Date("2026-11-18T00:00:00Z"),
    minSaving: 1,
  });

test("gives records seq 1, 2, 3 and stores cycle.db with 0600 permissions", async () => {
  const log = await store().open("s1");
  const a = await log.append({ kind: "meta", data: { event: "created" } });
  const b = await log.append({ kind: "update", data: { sessionUpdate: "agent_message_chunk" } });
  expect([a.seq, b.seq]).toEqual([1, 2]);
  expect(log.lastSeq()).toBe(2);
  expect((await stat(dbPath(dir))).mode & 0o777).toBe(0o600);
  await log.close();
});

test("numbers concurrent appends without gaps or repeats", async () => {
  const log = await store().open("s1");
  const stored = await Promise.all(
    Array.from({ length: 50 }, (_, i) => log.append({ kind: "update", data: i })),
  );
  expect(stored.map((r) => r.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect((await log.read()).map((r) => r.data)).toEqual(Array.from({ length: 50 }, (_, i) => i));
  await log.close();
});

test("reads a range and carries on across reopen", async () => {
  const first = await store().open("s1");
  for (let i = 0; i < 5; i++) await first.append({ kind: "update", data: i });
  expect((await first.read({ after: 2 })).map((r) => r.seq)).toEqual([3, 4, 5]);
  expect((await first.read({ after: 1, upTo: 3 })).map((r) => r.seq)).toEqual([2, 3]);
  await first.close();

  const again = await store().open("s1");
  expect(again.lastSeq()).toBe(5);
  expect((await again.append({ kind: "update", data: 5 })).seq).toBe(6);
  await again.close();
});

test("refuses to open the same log twice, an invalid id, or remove an open log", async () => {
  const s = store();
  const log = await s.open("s1");
  await expect(s.open("s1")).rejects.toMatchObject({ code: CycleErrorCode.LogUnavailable });
  await expect(s.open("../escape")).rejects.toMatchObject({ code: CycleErrorCode.LogUnavailable });
  await expect(s.remove("s1")).rejects.toBeDefined();
  await log.close();
  await s.remove("s1");
  expect(await s.exists("s1")).toBe(false);
});

test("updatedAt and lastCommands survive reopen", async () => {
  let minute = 0;
  const db = CycleDb.open(dir);
  const ticking = () =>
    new SqliteLogStore({
      db,
      now: () => new Date(Date.UTC(2026, 10, 18, 0, minute++)),
      minSaving: 1,
    });
  const log = await ticking().open("s1");
  expect(log.updatedAt()).toBeUndefined();
  expect(log.lastCommands()).toBeUndefined();
  await log.append({ kind: "meta", data: { event: "created" } });
  expect(log.updatedAt()).toBeUndefined();
  const cmd = {
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "review" }],
  };
  await log.append({ kind: "update", data: cmd });
  const update = await log.append({
    kind: "update",
    data: { sessionUpdate: "agent_message_chunk" },
  });
  await log.append({ kind: "meta", data: { event: "agent_exited" } });
  expect(log.updatedAt()).toBe(update.ts);
  expect(log.lastCommands()).toBe(JSON.stringify(cmd));
  await log.close();

  const again = await ticking().open("s1", "existing");
  expect(again.updatedAt()).toBe(update.ts);
  expect(again.lastCommands()).toBe(JSON.stringify(cmd));
  await again.close();
  db.close();
});

const chunk = (text: string, extra: Record<string, unknown> = {}) => ({
  kind: "update" as const,
  data: {
    sessionUpdate: "agent_message_chunk",
    messageId: "m1",
    content: { type: "text", text },
    ...extra,
  },
});

test("compacts adjacent text chunks on existing open while keeping lastSeq and timestamps", async () => {
  const db = CycleDb.open(dir);
  let minute = 0;
  const s = new SqliteLogStore({
    db,
    now: () => new Date(Date.UTC(2026, 10, 18, 0, minute++)),
    minSaving: 1,
  });
  const first = await s.open("s1");
  await first.append({ kind: "update", data: { sessionUpdate: "user_message" } });
  const start = await first.append(chunk("a"));
  for (const text of ["b", "c", "d"]) await first.append(chunk(text));
  const end = await first.append(chunk("e"));
  await first.append(chunk("x", { messageId: "m2" }));
  const idle = await first.append({
    kind: "update",
    data: { sessionUpdate: "state_update", state: "idle" },
  });
  await first.close();

  const again = await s.open("s1", "existing");
  expect(again.lastSeq()).toBe(8);
  const records = await again.read();
  expect(records.map((r) => [r.seq, r.merged])).toEqual([
    [1, undefined],
    [2, undefined],
    [5, 3],
    [6, undefined],
    [7, undefined],
    [8, undefined],
  ]);
  expect(records[2]?.data).toMatchObject({ content: { type: "text", text: "bcd" } });
  expect([records[1]?.ts, records[3]?.ts]).toEqual([start.ts, end.ts]);
  expect(again.updatedAt()).toBe(idle.ts);
  expect((await again.read({ after: 5 })).map((r) => r.seq)).toEqual([6, 7, 8]);
  await again.close();
  db.close();
});

test("parseLegacyLog truncates crash half-line and rejects invalid JSON or seq gaps", () => {
  const line = (seq: number, merged?: number) =>
    JSON.stringify({ seq, ts: "2026-11-18T00:00:00.000Z", kind: "update", data: seq, merged });
  expect(parseLegacyLog("s1", `${line(1)}\n{"seq":2,"ki`).map((r) => r.seq)).toEqual([1]);
  expect(() => parseLegacyLog("s1", "not json\n")).toThrow();
  expect(() => parseLegacyLog("s1", `${line(1)}\n${line(3)}\n`)).toThrow();
  expect(() => parseLegacyLog("s1", `${line(1)}\n${line(4, 3)}\n${line(6)}\n`)).toThrow();
  expect(parseLegacyLog("s1", `${line(1)}\n${line(4, 3)}\n${line(5)}\n`).at(-1)?.seq).toBe(5);
});

test("migrates legacy index.json, sessions/*.jsonl, defaults, options, trust, providers, connectors, and gateway once", async () => {
  await mkdir(join(dir, "sessions"), { recursive: true });
  await mkdir(join(dir, "connectors"), { recursive: true });
  await writeFile(
    join(dir, "index.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        ok: {
          agent: "claude",
          agentSessionId: "a1",
          cwd: "/work",
          createdAt: "2026-11-18T00:00:00.000Z",
          turnOpen: false,
        },
        missing: {
          agent: "claude",
          agentSessionId: "a2",
          cwd: "/work",
          createdAt: "2026-11-18T00:01:00.000Z",
          turnOpen: false,
        },
      },
    }),
  );
  const rec = (seq: number, data: unknown) =>
    JSON.stringify({ seq, ts: "2026-11-18T00:00:01.000Z", kind: "update", data });
  await writeFile(
    join(dir, "sessions", "ok.jsonl"),
    `${rec(1, { sessionUpdate: "user_message" })}\n${rec(2, chunk("a").data)}\n${rec(3, chunk("b").data)}\n${rec(4, chunk("c").data)}\n${rec(5, chunk("d").data)}\n${rec(6, { sessionUpdate: "state_update", state: "idle" })}\n{"seq":7,"half`,
  );
  await writeFile(
    join(dir, "agent-defaults.json"),
    JSON.stringify({ version: 1, agents: { claude: { model: "opus" } } }),
  );
  await writeFile(
    join(dir, "agent-options.json"),
    JSON.stringify({
      version: 1,
      agents: { claude: { model: [{ const: "opus", title: "Opus" }] } },
    }),
  );
  await writeFile(
    join(dir, "trust.json"),
    JSON.stringify({ version: 1, folders: { "/work": true } }),
  );
  await writeFile(
    join(dir, "providers.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "custom",
          name: "Custom",
          kind: "custom",
          api: "openai-completions",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-123",
          models: [
            {
              id: "m1",
              name: "M1",
              reasoning: false,
              images: false,
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      ],
    }),
  );
  await writeFile(
    join(dir, "connectors", "catalog.json"),
    JSON.stringify({
      version: 1,
      items: {
        c1: {
          id: "c1",
          name: "linear",
          enabled: true,
          transport: { type: "http", url: "https://mcp.linear.app/mcp" },
          auth: { type: "none" },
          createdAt: "2026-11-18T00:00:00.000Z",
        },
      },
    }),
  );
  await writeFile(
    join(dir, "connectors", "credentials.json"),
    JSON.stringify({
      version: 1,
      items: { c1: { headers: { Authorization: "Bearer tok" }, env: {} } },
    }),
  );

  const db = CycleDb.open(dir);
  const index = new SessionIndex(db);
  expect(index.get("ok")?.prompted).toBe(true);
  expect(db.logMeta("ok")?.lastSeq).toBe(6);
  expect(db.logMeta("missing")?.historyFailed).toBe(true);
  expect(db.readRecords("ok", 0, 10).map((r) => [r.seq, r.merged])).toEqual([
    [1, undefined],
    [2, undefined],
    [4, 2],
    [5, undefined],
    [6, undefined],
  ]);
  expect(new AgentDefaults(db).get("claude")).toEqual({ model: "opus" });
  expect(new FolderTrust(db).of("/work").trusted).toBe(true);
  expect(new ModelProviders(db).list()[0]?.hasKey).toBe(true);
  expect(
    new AgentOptionsCache(db).apply("claude", { properties: { model: { type: "string" } } }),
  ).toMatchObject({ properties: { model: { oneOf: [{ const: "opus", title: "Opus" }] } } });
  expect(await Bun.file(join(dir, "index.json")).exists()).toBe(true);
  expect(await Bun.file(join(dir, "sessions", "ok.jsonl")).exists()).toBe(true);
  db.close();

  const again = CycleDb.open(dir);
  expect(again.readRecords("ok", 0, 10)).toHaveLength(5);
  again.removeMigratedLegacy();
  for (const f of [
    "index.json",
    "sessions/ok.jsonl",
    "agent-defaults.json",
    "trust.json",
    "providers.json",
  ])
    expect(await Bun.file(join(dir, f)).exists()).toBe(false);
  expect(await Bun.file(join(dir, "connectors")).exists()).toBe(false);
  again.close();
});

const legacySession = (createdAt: string) => ({
  agent: "claude",
  agentSessionId: "a",
  cwd: "/work",
  createdAt,
  turnOpen: false,
});
const legacyRec = (seq: number, data: unknown) =>
  JSON.stringify({ seq, ts: "2026-11-18T00:00:01.000Z", kind: "update", data });
const writeLegacyIndex = (sessions: Record<string, unknown>) =>
  writeFile(join(dir, "index.json"), JSON.stringify({ version: 1, sessions }));

test("a daemon rolled back after migration still finds its files, and what it adds comes back once", async () => {
  await mkdir(join(dir, "sessions"), { recursive: true });
  await writeLegacyIndex({ s1: legacySession("2026-11-18T00:00:00.000Z") });
  await writeFile(
    join(dir, "sessions", "s1.jsonl"),
    `${legacyRec(1, { sessionUpdate: "user_message" })}\n`,
  );
  CycleDb.open(dir).close();
  expect(await Bun.file(join(dir, "index.json")).exists()).toBe(true);

  await writeLegacyIndex({
    s1: legacySession("2026-11-18T00:00:00.000Z"),
    s2: legacySession("2026-11-19T00:00:00.000Z"),
  });
  await writeFile(
    join(dir, "sessions", "s2.jsonl"),
    `${legacyRec(1, { sessionUpdate: "user_message" })}\n`,
  );
  const db = CycleDb.open(dir);
  expect(new SessionIndex(db).get("s2")?.prompted).toBe(true);
  expect(db.readRecords("s1", 0, 10)).toHaveLength(1);
  db.close();
  const reopened = CycleDb.open(dir);
  expect(reopened.readRecords("s2", 0, 10)).toHaveLength(1);
  reopened.close();
});

test("a legacy log that cannot be read is kept on disk and the session says its history failed", async () => {
  await mkdir(join(dir, "sessions"), { recursive: true });
  await writeLegacyIndex({ bad: legacySession("2026-11-18T00:00:00.000Z") });
  const broken = `${legacyRec(1, { sessionUpdate: "user_message" })}\nnot json\n${legacyRec(3, {})}\n`;
  await writeFile(join(dir, "sessions", "bad.jsonl"), broken);
  const db = CycleDb.open(dir);
  expect(db.logMeta("bad")?.historyFailed).toBe(true);
  db.removeMigratedLegacy();
  expect(await readFile(join(dir, "sessions", "bad.jsonl"), "utf8")).toBe(broken);
  expect(await Bun.file(join(dir, "index.json")).exists()).toBe(false);
  db.close();
});

test("corrupt legacy files refuse migration and preserve exact file contents on disk", async () => {
  for (const [sub, file, Err] of [
    ["i", "index.json", IndexUnreadableError],
    ["d", "agent-defaults.json", DefaultsUnreadableError],
    ["t", "trust.json", TrustUnreadableError],
    ["p", "providers.json", ProvidersUnreadableError],
    ["c", "connectors/catalog.json", ConnectorFileUnreadableError],
  ] as const) {
    const subDir = join(dir, sub);
    await mkdir(join(subDir, "connectors"), { recursive: true });
    const target = join(subDir, file);
    await writeFile(target, "{not json");
    expect(() => CycleDb.open(subDir)).toThrow(Err);
    expect(await readFile(target, "utf8")).toBe("{not json");
  }
});
