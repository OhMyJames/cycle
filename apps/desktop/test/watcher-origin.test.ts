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
  expect(sessionSummary("loc", rowWithRole("operator")).origin?.role).toBe("operator");
});

test("an unknown role is dropped", () => {
  expect(sessionSummary("loc", rowWithRole("nope")).origin?.role).toBeUndefined();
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
