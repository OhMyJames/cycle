import { expect, test } from "bun:test";
import type { SessionRow } from "@cycle/client";
import { sessionSummary } from "../src/main/watcher.ts";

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
