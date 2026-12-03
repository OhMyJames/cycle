import { expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentDefaults,
  CycleDb,
  DefaultsUnreadableError,
  dbPath,
  FolderTrust,
  IndexUnreadableError,
  SessionIndex,
  TrustUnreadableError,
} from "../src/index.ts";
import { AgentOptionsCache } from "../src/options-cache.ts";
import { eachTempDir } from "./support.ts";

let dir: string;
eachTempDir((made) => {
  dir = made;
});

const entry = {
  agent: "claude",
  agentSessionId: "a1",
  cwd: "/w",
  createdAt: "2026-11-18T00:00:00Z",
};

type Store = { change(word: string): Promise<unknown>; held(words: string[]): string[] };
const stores: Record<string, (path: string) => Promise<Store>> = {
  index: async (path) => {
    const index = await SessionIndex.load(path);
    return {
      change: (word) => index.put(word, entry),
      held: (words) => words.filter((word) => index.get(word) !== undefined),
    };
  },
  defaults: async (path) => {
    const defaults = await AgentDefaults.load(path);
    return {
      change: async (word) => {
        await defaults.set(word, { model: word });
      },
      held: (words) => words.filter((word) => defaults.get(word).model === word),
    };
  },
  cache: async (path) => {
    const cache = await AgentOptionsCache.load(path);
    const schema = { properties: { model: { type: "string" } } };
    return {
      change: async (word) => {
        await cache.update(word, "model", [{ const: word, title: word }]);
      },
      held: (words) => words.filter((word) => cache.apply(word, schema) !== schema),
    };
  },
  trust: async (path) => {
    const trust = await FolderTrust.load(path);
    return {
      change: async (word) => {
        await trust.set(`/${word}`, true);
      },
      held: (words) => words.filter((word) => trust.of(`/${word}`).trusted === true),
    };
  },
};

for (const [name, open] of Object.entries(stores)) {
  test(`${name}: changes persist across reload in cycle.db with 0600 permissions`, async () => {
    const sub = join(dir, name);
    const store = await open(sub);
    await Promise.all(["a", "b", "c"].map((word) => store.change(word)));
    expect(store.held(["a", "b", "c"])).toEqual(["a", "b", "c"]);
    const again = await open(sub);
    expect(again.held(["a", "b", "c", "d"])).toEqual(["a", "b", "c"]);
    expect((await stat(dbPath(sub))).mode & 0o777).toBe(0o600);
  });
}

test("corrupt legacy files stop index, defaults, and trust without replacing them", async () => {
  for (const [sub, file, load, Unreadable] of [
    ["i", "index.json", SessionIndex.load, IndexUnreadableError],
    ["d", "agent-defaults.json", AgentDefaults.load, DefaultsUnreadableError],
    ["t", "trust.json", FolderTrust.load, TrustUnreadableError],
  ] as const) {
    const subDir = join(dir, sub);
    const path = join(subDir, file);
    await Bun.write(path, "{not json");
    await expect(load(subDir)).rejects.toBeInstanceOf(Unreadable);
    expect(await readFile(path, "utf8")).toBe("{not json");
  }
});

test("corrupt legacy options cache falls back to empty", async () => {
  await writeFile(join(dir, "agent-options.json"), "{not json");
  const db = CycleDb.open(dir);
  const cache = new AgentOptionsCache(db);
  const schema = { properties: { model: {} } };
  expect(cache.apply("claude", schema)).toBe(schema);
  db.close();
});
