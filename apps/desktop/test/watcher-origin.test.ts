import { expect, test } from "bun:test";
import type { SessionRow } from "@cycle/client";
import { SessionWatcher, sessionSummary } from "../src/main/watcher.ts";

const rowWithRole = (role: string): SessionRow =>
  ({
    sessionId: "s1",
    cwd: "/tmp",
    _meta: { "cycle/origin": { kind: "loop", project: "p", run: "r", role } },
  }) as unknown as SessionRow;

test("an operator session keeps its role in the desktop", () => {
  const origin = sessionSummary("loc", rowWithRole("operator")).origin;
  expect(origin?.kind === "loop" ? origin.role : undefined).toBe("operator");
});

test("an unknown role is dropped", () => {
  const origin = sessionSummary("loc", rowWithRole("nope")).origin;
  expect(origin?.kind === "loop" ? origin.role : undefined).toBeUndefined();
});

test("a project_chat session keeps its origin in the desktop", () => {
  const origin = sessionSummary("loc", {
    sessionId: "s-pc",
    cwd: "/tmp",
    _meta: { "cycle/origin": { kind: "project_chat", project: "infra.CYC" } },
  } as unknown as SessionRow).origin;
  expect(origin).toEqual({ kind: "project_chat", project: "infra.CYC" });
});

test("a ticket_chat session keeps its origin in the desktop", () => {
  const origin = sessionSummary("loc", {
    sessionId: "s-tc",
    cwd: "/tmp",
    _meta: { "cycle/origin": { kind: "ticket_chat", project: "infra.CYC", ticket: "CYC-650" } },
  } as unknown as SessionRow).origin;
  expect(origin).toEqual({ kind: "ticket_chat", project: "infra.CYC", ticket: "CYC-650" });
});

test("cycle/artifactDir is mapped onto SessionSummary when present and omitted otherwise", () => {
  const withArtifact = sessionSummary("loc", {
    sessionId: "s1",
    cwd: "/tmp",
    _meta: { "cycle/artifactDir": "/home/dev/.cycle/agy/.gemini/antigravity-cli/brain/conv-1" },
  } as unknown as SessionRow);
  expect(withArtifact.artifactDir).toBe(
    "/home/dev/.cycle/agy/.gemini/antigravity-cli/brain/conv-1",
  );
  const withoutArtifact = sessionSummary("loc", {
    sessionId: "s2",
    cwd: "/tmp",
    _meta: {},
  } as unknown as SessionRow);
  expect(withoutArtifact.artifactDir).toBeUndefined();
  const emptyArtifact = sessionSummary("loc", {
    sessionId: "s3",
    cwd: "/tmp",
    _meta: { "cycle/artifactDir": "" },
  } as unknown as SessionRow);
  expect(emptyArtifact.artifactDir).toBeUndefined();
});

const listed = (state: string, id = "s1") =>
  ({
    sessionId: id,
    cwd: "/tmp",
    _meta: { "cycle/state": state, "cycle/lastSeq": 1 },
  }) as unknown as SessionRow;

const watching = () => {
  const dismissed: string[][] = [];
  let rows: SessionRow[] = [];
  const connection = {
    asked: 0,
    applied: 0,
    listed: false,
    sessions: [],
    client: {
      async *sessionPages() {
        yield { sessions: rows, hasMore: false };
      },
    },
  };
  const runtime = {
    options: {
      attention: { notify: () => {}, dismiss: (_l: string, ids: string[]) => dismissed.push(ids) },
    },
    emit: () => {},
    track: () => {},
    hasListed: () => true,
    isCurrent: () => true,
    keepSessions: () => {},
    nameOf: () => "here",
  };
  const watcher = new SessionWatcher(runtime as never, {} as never);
  return {
    dismissed,
    read: async (next: SessionRow[]) => {
      rows = next;
      await watcher.refresh("loc", connection as never);
    },
  };
};

test("a finished session's notification survives the next list read", async () => {
  const w = watching();
  await w.read([listed("idle")]);
  await w.read([listed("running")]);
  await w.read([listed("idle")]);
  await w.read([listed("idle")]);
  expect(w.dismissed.flat()).toEqual([]);
});

test("a session leaving requires_action has its notification taken back", async () => {
  const w = watching();
  await w.read([listed("requires_action")]);
  await w.read([listed("running")]);
  expect(w.dismissed).toEqual([["s1"]]);
});

test("SessionWatcher keeps no resident Conversation and coalesces streamed chunks in place", async () => {
  const watched = new Map();
  const connection = {
    asked: 0,
    applied: 0,
    listed: true,
    sessions: [{ sessionId: "s1", cwd: "/tmp" }],
    watched,
    opening: new Map(),
    made: new Map(),
    client: { watch: async () => {} },
  };
  const runtime = {
    options: {},
    connection: () => connection,
    emit: () => {},
    track: () => {},
    agentOf: () => "claude",
    kindOf: () => "local",
  };
  const watcher = new SessionWatcher(runtime as never, { release: () => {} } as never);
  await watcher.open("local", "s1");
  const entry = watched.get("s1");
  expect("conversation" in entry).toBe(false);
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 2000; i++) {
    watcher.update(
      "local",
      connection as never,
      "s1",
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "x" },
      } as never,
      t0 + i,
    );
  }
  expect(entry.entries.length).toBe(2);
  const snap = await watcher.open("local", "s1");
  const item = snap.conversation.items[0];
  expect(item).toMatchObject({ kind: "agent", id: "m1", at: t0, lastAt: t0 + 1999 });
  expect(item?.kind === "agent" ? item.blocks[0]?.text : "").toHaveLength(2000);
});
