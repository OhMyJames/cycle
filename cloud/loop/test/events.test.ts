import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoopEventsListResultSchema } from "@cycle/protocol/loop";
import type { Config } from "../src/config.ts";
import { SqliteStore } from "../src/db/store.ts";
import { eventsList } from "../src/events.ts";
import { listen } from "../src/server.ts";
import { RunStore } from "../src/store.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-events-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fresh = (name: string): string => join(dir, name);
const write = async (state: string, n: number): Promise<void> => {
  const store = new RunStore(state, () => new Date("2026-11-26T02:00:00.000Z"));
  for (let i = 1; i <= n; i++) await store.event(`CYC-${i}`, "phase", { phase: "dev" });
};

describe("events/list", () => {
  test("events get increasing seq in order, and an event never gets two", async () => {
    const state = fresh("a");
    await write(state, 5);
    const one = await eventsList("CYC", state, 0, 100);
    expect(one.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(one.events.map((e) => e.run)).toEqual(["CYC-1", "CYC-2", "CYC-3", "CYC-4", "CYC-5"]);
    await write(state, 2);
    const two = await eventsList("CYC", state, 0, 100);
    expect(two.events.slice(0, 5)).toEqual(one.events);
    expect(two.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(two.events.map((e) => e.seq)).size).toBe(two.events.length);
  });

  test("resuming from a seq returns only larger seqs, with no repeat and no gap", async () => {
    const state = fresh("b");
    await write(state, 7);
    const all = (await eventsList("CYC", state, 0, 100)).events;
    const seen: number[] = [];
    let after = 3;
    seen.push(...all.filter((e) => e.seq <= 3).map((e) => e.seq)); // what the client had before the drop
    for (;;) {
      const page = await eventsList("CYC", state, after, 2);
      expect(page.events.every((e) => e.seq > after)).toBe(true);
      seen.push(...page.events.map((e) => e.seq));
      after = page.lastSeq;
      if (!page.hasMore) break;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const none = await eventsList("CYC", state, 7, 10);
    expect(none).toEqual({ projectKey: "CYC", events: [], lastSeq: 7, hasMore: false });
  });

  test("a half-written last line waits; a corrupt line keeps its number but is not sent", async () => {
    const state = fresh("c");
    await write(state, 1);
    appendFileSync(join(state, "events.jsonl"), "{broken\n");
    appendFileSync(join(state, "events.jsonl"), '{"ts":"t","run":"CYC-9","kind":"x"');
    let r = await eventsList("CYC", state, 0, 10);
    expect(r.events.map((e) => e.seq)).toEqual([1]);
    expect(r.lastSeq).toBe(2);
    appendFileSync(join(state, "events.jsonl"), "}\n");
    r = await eventsList("CYC", state, r.lastSeq, 10);
    expect(r.events.map((e) => e.seq)).toEqual([3]);
  });

  test("no file is an empty stream; a seq past the end and an unknown directory are errors", async () => {
    expect((await eventsList("CYC", fresh("none"), 0, 10)).events).toEqual([]);
    await expect(eventsList("CYC", fresh("none"), 4, 10)).rejects.toThrow("seq_ahead");
    await expect(eventsList("CYC", undefined, 0, 10)).rejects.toThrow("state_dir_unknown");
  });

  test("the serialized events hold no token, repository address or local path", async () => {
    const state = fresh("d");
    const store = new RunStore(state, () => new Date());
    await store.event("CYC-1", "pr", {
      url: "https://x-access-token:abc@github.com/clawdot/cycle.git",
      token: "ghp_SECRETTOKEN_EVENTS",
      worktree: join(dir, "worktrees", "CYC-1"),
    });
    writeFileSync(join(state, "other"), "");
    const result = LoopEventsListResultSchema.parse(await eventsList("CYC", state, 0, 10));
    const raw = JSON.stringify(result);
    expect(result.events).toHaveLength(1);
    for (const secret of [
      "ghp_SECRETTOKEN_EVENTS",
      "x-access-token",
      "github.com",
      dir,
      "worktree",
    ])
      expect(raw).not.toContain(secret);
  });
});

describe("the offset index", () => {
  test("parallel calls while the file grows give contiguous seqs", async () => {
    const state = fresh("par");
    await write(state, 3);
    const calls: Promise<Awaited<ReturnType<typeof eventsList>>>[] = [];
    for (let i = 0; i < 20; i++) {
      calls.push(eventsList("CYC", state, 0, 1000));
      appendFileSync(join(state, "events.jsonl"), `{"ts":"t","run":"CYC-${i}","kind":"x"}\n`);
    }
    for (const r of await Promise.all(calls))
      expect(r.events.map((e) => e.seq)).toEqual(r.events.map((_, i) => i + 1));
    const final = await eventsList("CYC", state, 0, 1000);
    expect(final.events).toHaveLength(23);
    expect(final.events.map((e) => e.seq)).toEqual(final.events.map((_, i) => i + 1));
  });

  test("a truncated file or a replaced one of the same size starts the index over", async () => {
    const state = fresh("swap");
    await write(state, 4);
    await eventsList("CYC", state, 0, 10);
    writeFileSync(join(state, "events.jsonl"), '{"ts":"t","run":"NEW-1","kind":"x"}\n');
    expect((await eventsList("CYC", state, 0, 10)).events.map((e) => e.run)).toEqual(["NEW-1"]);
    await expect(eventsList("CYC", state, 4, 10)).rejects.toThrow("seq_ahead");
    // replaced by a different file that is at least as large
    const other = fresh("swap-other");
    await write(other, 6);
    renameSync(join(other, "events.jsonl"), join(state, "events.jsonl"));
    const r = await eventsList("CYC", state, 0, 10);
    expect(r.events.map((e) => e.run)).toEqual([
      "CYC-1",
      "CYC-2",
      "CYC-3",
      "CYC-4",
      "CYC-5",
      "CYC-6",
    ]);
  });

  test("a page that mixes corrupt lines with the limit loses and repeats nothing", async () => {
    const state = fresh("mix");
    mkdirSync(state, { recursive: true });
    const good = (n: number) => `{"ts":"t","run":"CYC-${n}","kind":"x"}\n`;
    writeFileSync(
      join(state, "events.jsonl"),
      [good(1), "bad\n", good(3), "bad\n", good(5)].join(""),
    );
    const seen: number[] = [];
    let after = 0;
    for (;;) {
      const page = await eventsList("CYC", state, after, 2);
      seen.push(...page.events.map((e) => e.seq));
      after = page.lastSeq;
      if (!page.hasMore) break;
    }
    expect(seen).toEqual([1, 3, 5]);
  });
});

describe("over the socket", () => {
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
  const ask = (
    sock: string,
    params: unknown,
  ): Promise<{ result?: unknown; error?: { code: number } }> =>
    new Promise((resolve) => {
      const socket = connect(sock);
      socket.once("data", (d) => {
        socket.end();
        resolve(JSON.parse(d.toString()));
      });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/list", params })}\n`);
    });

  test("events/list through the server returns events and resumes", async () => {
    const state = fresh("sock");
    await write(state, 3);
    const server = await listen(config, join(dir, "e.sock"), (k) =>
      k === "CYC" ? state : undefined,
    );
    try {
      const all = await ask(join(dir, "e.sock"), { projectKey: "CYC" });
      expect(LoopEventsListResultSchema.parse(all.result).events.map((e) => e.seq)).toEqual([
        1, 2, 3,
      ]);
      const rest = await ask(join(dir, "e.sock"), { projectKey: "CYC", afterSeq: 2 });
      expect(LoopEventsListResultSchema.parse(rest.result).events.map((e) => e.seq)).toEqual([3]);
      expect((await ask(join(dir, "e.sock"), { projectKey: "NOPE" })).error?.code).toBe(-32602);
      expect((await ask(join(dir, "e.sock"), { projectKey: "CYC", afterSeq: 9 })).error?.code).toBe(
        -32602,
      );
    } finally {
      server.close();
    }
  });
});

describe("events/list from loop.db (CYC-573)", () => {
  const seed = (name: string, n: number): { state: string; store: SqliteStore } => {
    const state = fresh(name);
    mkdirSync(state, { recursive: true });
    const store = SqliteStore.open(state, () => new Date("2026-11-28T00:00:00Z"));
    for (let i = 1; i <= n; i++)
      store.event(`CYC-${i}`, "tick", { path: "/Users/x/secret", token: "ghp_SECRET" });
    return { state, store };
  };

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

  test("over the socket with only loop.db", async () => {
    const { state, store } = seed("db-sock", 2);
    store.close();
    const config: Config = {
      projects: [
        {
          name: "Cycle",
          projectKey: "CYC",
          repo: { url: "https://github.com/clawdot/cycle.git", forge: "github" },
          token: "ghp_X",
        },
      ],
    };
    const sock = join(dir, "db.sock");
    const server = await listen(config, sock, (k) => (k === "CYC" ? state : undefined));
    try {
      const reply = await new Promise<{ result?: { events: unknown[] } }>((resolve) => {
        const socket = connect(sock);
        socket.once("data", (d) => {
          socket.end();
          resolve(JSON.parse(d.toString()));
        });
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/list", params: { projectKey: "CYC" } })}\n`,
        );
      });
      expect(reply.result?.events).toHaveLength(2);
    } finally {
      server.close();
    }
  });
});
