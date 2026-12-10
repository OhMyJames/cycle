import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOOP_GRAPH_VALIDATE, LoopGraphValidateResultSchema } from "@cycle/protocol/loop";
import { type ApiError, type ApiTracker, LoopApiHandler } from "../src/api.ts";
import { SqliteStore } from "../src/db/store.ts";
import { toIssue } from "../src/plan-mcp.ts";
import type { Issue, IssueComment } from "../src/types.ts";
import type { Verification } from "../src/verify-rules.ts";

const dir = mkdtempSync(join(tmpdir(), "loop-graph-validate-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const now = () => new Date("2026-12-10T01:00:00.000Z");

const noopTracker: ApiTracker = {
  async getProject() {
    return { data: { columns: [{ id: 1, name: "Backlog", stateType: "backlog", position: 0 }] } };
  },
  async listRows() {
    return [];
  },
  async get(number: number): Promise<Issue> {
    return toIssue(
      {
        id: number,
        sequenceNumber: number,
        title: `ticket ${number}`,
        columnId: 1,
        labelIds: [],
        typeId: null,
        priority: null,
        description: "",
      },
      "CYC",
    );
  },
  async listComments(): Promise<IssueComment[]> {
    return [];
  },
  async moveToColumn() {},
  async setLabelIds() {},
  async comment() {},
};

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Step ${id}`,
  goal: `Goal ${id}`,
  verify: ["bun run check"],
  ...over,
});

const reasonOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (error) {
    return (error as ApiError).reason;
  }
  return undefined;
};

let n = 0;
const makeApi = (verification?: Verification | null) =>
  new LoopApiHandler({
    version: "1",
    startedAt: now(),
    now,
    log: () => {},
    projects: [
      {
        projectKey: "CYC",
        tracker: noopTracker,
        store: SqliteStore.open(join(dir, `db-${n++}`), now),
        labels: { auto: "auto", pending: "待批准", skip: "Loop 跳过" },
        workers: 1,
        verification: verification ?? null,
      },
    ],
  });

describe("loop/graph/validate", () => {
  let api: LoopApiHandler;

  beforeEach(() => {
    api = makeApi();
  });

  test("validates a valid nodes array and returns topologically ordered normalized nodes", async () => {
    const res = LoopGraphValidateResultSchema.parse(
      await api.call(LOOP_GRAPH_VALIDATE, {
        project: "CYC",
        nodes: [
          node("n2", { dependsOn: ["n1", "n1"] }),
          node("n1", { verify: ["bun test ./cloud/loop/test/graph-validate.test.ts"] }),
        ],
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.nodes.map((x) => x.id)).toEqual(["n1", "n2"]);
      expect(res.nodes[1]?.dependsOn).toEqual(["n1"]);
    }
  });

  test("validates valid JSON text in both { nodes: [...] } and bare [...] forms", async () => {
    for (const json of [
      JSON.stringify({ nodes: [node("a"), node("b", { dependsOn: ["a"] })] }),
      JSON.stringify([node("a"), node("b", { dependsOn: ["a"] })]),
    ]) {
      const res = LoopGraphValidateResultSchema.parse(
        await api.call(LOOP_GRAPH_VALIDATE, { project: "CYC", json }),
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.nodes.map((x) => x.id)).toEqual(["a", "b"]);
    }
  });

  test("rejects dependency cycles with a reason", async () => {
    const res = LoopGraphValidateResultSchema.parse(
      await api.call(LOOP_GRAPH_VALIDATE, {
        project: "CYC",
        nodes: [node("a", { dependsOn: ["b"] }), node("b", { dependsOn: ["a"] })],
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons.length).toBeGreaterThan(0);
      expect(res.reasons.join("\n")).toContain("cycle");
    }
  });

  test("rejects illegal verify commands and respects the project verification allowlist", async () => {
    const bad = LoopGraphValidateResultSchema.parse(
      await api.call(LOOP_GRAPH_VALIDATE, {
        project: "CYC",
        nodes: [node("a", { verify: ["curl https://evil.example"] })],
      }),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reasons.join("\n")).toContain("curl https://evil.example");

    const customApi = makeApi({
      gate: [["pytest"]],
      allow: [{ argv: ["pytest"], rest: "pytest-nodes" }],
    });
    const allowed = LoopGraphValidateResultSchema.parse(
      await customApi.call(LOOP_GRAPH_VALIDATE, {
        project: "CYC",
        nodes: [node("a", { verify: ["pytest"] })],
      }),
    );
    expect(allowed.ok).toBe(true);

    const disallowed = LoopGraphValidateResultSchema.parse(
      await customApi.call(LOOP_GRAPH_VALIDATE, {
        project: "CYC",
        nodes: [node("a", { verify: ["bun run check"] })],
      }),
    );
    expect(disallowed.ok).toBe(false);
    if (!disallowed.ok) expect(disallowed.reasons.join("\n")).toContain("bun run check");
  });

  test("rejects empty node list and malformed JSON with reasons", async () => {
    for (const params of [
      { project: "CYC", nodes: [] },
      { project: "CYC", json: '{"nodes":[]}' },
      { project: "CYC", json: "[]" },
      { project: "CYC", json: "{ bad json" },
    ]) {
      const res = LoopGraphValidateResultSchema.parse(await api.call(LOOP_GRAPH_VALIDATE, params));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reasons.length).toBeGreaterThan(0);
    }
  });

  test("enforces project scope and rejects invalid RPC params", async () => {
    expect(await reasonOf(api.call(LOOP_GRAPH_VALIDATE, { project: "NOPE", nodes: [] }))).toBe(
      "unknown_project",
    );
    expect(
      await reasonOf(
        api.call(LOOP_GRAPH_VALIDATE, { project: "CYC", nodes: [] }, (pk) => pk !== "CYC"),
      ),
    ).toBe("unknown_project");
    expect(await reasonOf(api.call(LOOP_GRAPH_VALIDATE, { project: "CYC" }))).toBe(
      "invalid_params",
    );
    expect(
      await reasonOf(api.call(LOOP_GRAPH_VALIDATE, { project: "CYC", json: "[]", nodes: [] })),
    ).toBe("invalid_params");
  });
});
