import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoopEventsListResultSchema } from "@cycle/protocol/loop";
import { SqliteStore } from "../src/db/store.ts";
import type { Config } from "../src/server.ts";
import { eventsList } from "../src/server.ts";
import { rpc } from "./rpc.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-events-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fresh = (name: string): string => join(dir, name);

const seed = (name: string, n: number): { state: string; store: SqliteStore } => {
  const state = fresh(name);
  mkdirSync(state, { recursive: true });
  const store = SqliteStore.open(state, () => new Date("2026-11-28T00:00:00Z"));
  for (let i = 1; i <= n; i++)
    store.event(`CYC-${i}`, "tick", { path: "/Users/x/secret", token: "ghp_SECRET" });
  return { state, store };
};

describe("events/list from loop.db (CYC-573)", () => {
  test("pages by id, resumes, hides data, and closes a store it opened", async () => {
    const { state, store } = seed("db", 5);
    store.close();
    const first = await eventsList("CYC", state, 0, 2);
    expect(first.events.map((e) => [e.seq, e.run, e.kind])).toEqual([
      [1, "CYC-1", "tick"],
      [2, "CYC-2", "tick"],
    ]);
    expect(first).toMatchObject({ lastSeq: 2, hasMore: true });
    const rest = await eventsList("CYC", state, first.lastSeq, 10);
    expect(rest.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(rest).toMatchObject({ lastSeq: 5, hasMore: false });
    expect(JSON.stringify([first, rest])).not.toContain("secret");
    expect(JSON.stringify([first, rest])).not.toContain("ghp_");
    const none = await eventsList("CYC", state, 5, 10);
    expect(none).toMatchObject({ events: [], lastSeq: 5, hasMore: false });
    await expect(eventsList("CYC", state, 6, 10)).rejects.toThrow("seq_ahead");
  });

  test("no database is an empty stream; a seq past the end and an unknown directory are errors", async () => {
    expect((await eventsList("CYC", fresh("none"), 0, 10)).events).toEqual([]);
    await expect(eventsList("CYC", fresh("none"), 4, 10)).rejects.toThrow("seq_ahead");
    await expect(eventsList("CYC", undefined, 0, 10)).rejects.toThrow("state_dir_unknown");
  });

  test("uses a passed store and leaves it open", async () => {
    const { store } = seed("db-open", 3);
    const r = await eventsList("CYC", undefined, 1, 10, store);
    expect(r.events.map((e) => e.seq)).toEqual([2, 3]);
    store.event("CYC-9", "tick");
    expect((await eventsList("CYC", undefined, 3, 10, store)).events.map((e) => e.seq)).toEqual([
      4,
    ]);
    store.close();
  });

  test("over the socket with loop.db", async () => {
    const { state, store } = seed("db-sock", 3);
    store.close();
    const config: Config = {
      projects: [
        {
          name: "Cycle",
          projectKey: "CYC",
          repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
          token: "ghp_SOCKETTOKEN",
        },
      ],
    };
    const stateDirOf = (k: string) => (k === "CYC" ? state : undefined);
    const ask = (params: unknown) => rpc(config, "events/list", params, stateDirOf);
    const all = await ask({ projectKey: "CYC" });
    expect(LoopEventsListResultSchema.parse(all.result).events.map((e) => e.seq)).toEqual([
      1, 2, 3,
    ]);
    const rest = await ask({ projectKey: "CYC", afterSeq: 2 });
    expect(LoopEventsListResultSchema.parse(rest.result).events.map((e) => e.seq)).toEqual([3]);
    expect((await ask({ projectKey: "NOPE" })).error?.code).toBe(-32602);
    expect((await ask({ projectKey: "CYC", afterSeq: 9 })).error?.code).toBe(-32602);
  });
});
