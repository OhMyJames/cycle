import { expect, test } from "bun:test";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dbPath, IndexUnreadableError, SessionIndex } from "../src/index.ts";
import { eachTempDir } from "./support.ts";

let dir: string;
eachTempDir((made) => {
  dir = made;
});

const entry = {
  agent: "claude",
  agentSessionId: "a1",
  cwd: "/work",
  createdAt: "2026-11-18T00:00:00.000Z",
};

test("starts empty when there is no file", async () => {
  const index = await SessionIndex.load(dir);
  expect(index.list()).toEqual([]);
});

test("keeps what is put in it across a reload", async () => {
  const index = await SessionIndex.load(dir);
  await index.put("s1", entry);
  await index.update("s1", { title: "hello", archived: true });
  const again = await SessionIndex.load(dir);
  expect(again.get("s1")).toEqual({ ...entry, title: "hello", archived: true });
  await again.delete("s1");
  expect((await SessionIndex.load(dir)).list()).toEqual([]);
});

test("cycle.db is created with 0600 permissions", async () => {
  const index = await SessionIndex.load(dir);
  await index.put("s1", {
    ...entry,
    mcpServers: [{ name: "x", env: [{ name: "T", value: "secret" }] }],
  });
  expect((await stat(dbPath(dir))).mode & 0o777).toBe(0o600);
});

test("refuses a legacy index it cannot read, and does not touch it", async () => {
  const path = join(dir, "index.json");
  await writeFile(path, "{ not json");
  await expect(SessionIndex.load(dir)).rejects.toBeInstanceOf(IndexUnreadableError);
  expect(await Bun.file(path).text()).toBe("{ not json");
});

test("refuses a legacy index of the wrong shape", async () => {
  const path = join(dir, "index.json");
  await writeFile(path, JSON.stringify({ version: 2, sessions: {} }));
  await expect(SessionIndex.load(dir)).rejects.toBeInstanceOf(IndexUnreadableError);
});

test("a change that fails leaves the index as it was", async () => {
  const index = await SessionIndex.load(dir);
  await index.put("s1", entry);
  await expect(index.update("missing", { title: "x" })).rejects.toBeDefined();
  expect(index.list().map(([id]) => id)).toEqual(["s1"]);
});

test("a legacy index from before readSeq and attentionSeq migrates and keeps updates", async () => {
  const path = join(dir, "index.json");
  await writeFile(path, JSON.stringify({ version: 1, sessions: { s1: entry } }));
  const index = await SessionIndex.load(dir);
  expect(index.get("s1")?.readSeq).toBeUndefined();
  await index.update("s1", { attentionSeq: 7, readSeq: 3 });
  expect((await SessionIndex.load(dir)).get("s1")).toMatchObject({ attentionSeq: 7, readSeq: 3 });
});

test("an index persists session origin and stays backward-compatible with entries without origin (CYC-534)", async () => {
  const path = join(dir, "index.json");
  await writeFile(path, JSON.stringify({ version: 1, sessions: { legacy: entry } }));
  const index = await SessionIndex.load(dir);
  expect(index.get("legacy")?.origin).toBeUndefined();
  await index.put("loop-1", {
    ...entry,
    origin: { kind: "loop", project: "CYC", run: "CYC-534", role: "shape" },
  });
  const reloaded = await SessionIndex.load(dir);
  expect(reloaded.get("legacy")?.origin).toBeUndefined();
  expect(reloaded.get("loop-1")?.origin).toEqual({
    kind: "loop",
    project: "CYC",
    run: "CYC-534",
    role: "shape",
  });
});

test("no-op updates skip writes and metadata updates preserve cached createdOrder", async () => {
  const index = await SessionIndex.load(dir);
  await index.put("s1", { ...entry, readSeq: 5 });
  const orderBefore = index.createdOrder();
  await index.update("s1", { readSeq: 5 });
  expect(index.createdOrder()).toBe(orderBefore);
  await index.update("s1", { readSeq: 9, title: "renamed" });
  expect(index.createdOrder()).toBe(orderBefore);
});
