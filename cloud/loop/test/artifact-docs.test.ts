import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as P from "@cycle/protocol/loop";
import {
  ARTIFACT_DOCS_MAX_BYTES,
  ARTIFACT_DOCS_UPDATED_EVENT,
  type ArtifactDoc,
  loadTicketArtifactDocs,
} from "../src/artifact-docs.ts";
import { SqliteStore } from "../src/db/store.ts";
import { buildGraph, type TaskGraph, type TaskNode } from "../src/graph.ts";
import type { TicketDocumentsPort } from "../src/ports/documents.ts";
import {
  designBrief,
  devBrief,
  handoffBrief,
  nodeDevBrief,
  nodeHandoffBrief,
  nodeResearchBrief,
  qaBrief,
  researchBrief,
  researchQaBrief,
  reviewBrief,
  reviewContextBrief,
} from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import { devOf } from "../src/store.ts";
import type { Issue } from "../src/types.ts";
import { type DepsInput as Deps, Pipeline } from "./exec-workspace.ts";
import { FULL_FLOW_LABEL, fourDocs, fullFlowIssue, specText } from "./full-flow-helpers.ts";
import {
  config,
  done,
  FakeSessions,
  FakeTracker,
  issue,
  makeExec,
  PASS,
  REVIEW_MERGE,
  readyDescription,
  type World,
} from "./helpers.ts";

const happy = { dev: [done()], qa: [done(PASS)], review: [done(REVIEW_MERGE)] };
const none = { dev: [], qa: [] };

type FakePinDoc = {
  pin: P.LoopTicketDocumentPin;
  content?: string;
  encoding?: "utf8" | "base64";
  contentType?: string;
  versionOverride?: number;
  error?: Error;
};

class FakeTicketDocuments implements TicketDocumentsPort {
  listPinCalls: Array<{ projectKey: string; ticketKey: string }> = [];
  readCalls: Array<{
    projectKey: string;
    ticketKey: string;
    documentId: string;
    version: number | undefined;
  }> = [];
  listError: Error | null = null;
  private readonly docs = new Map<string, FakePinDoc[]>();

  setPins(ticketKey: string, items: FakePinDoc[]) {
    this.docs.set(ticketKey, items);
  }

  async listTicketDocuments(): Promise<P.LoopTicketDocument[]> {
    return [];
  }

  async listTicketDocumentPins(
    projectKey: string,
    ticketKey: string,
  ): Promise<P.LoopTicketDocumentPin[]> {
    this.listPinCalls.push({ projectKey, ticketKey });
    if (this.listError) throw this.listError;
    return (this.docs.get(ticketKey) ?? []).map((d) => d.pin);
  }

  async pinTicketDocuments(): Promise<P.LoopTicketDocumentPin[]> {
    return [];
  }

  async releaseTicketDocumentPins(): Promise<number> {
    return 0;
  }

  async readTicketDocumentContent(
    projectKey: string,
    ticketKey: string,
    documentId: string,
    version?: number,
  ): Promise<P.LoopTicketDocumentContentResult> {
    this.readCalls.push({ projectKey, ticketKey, documentId, version });
    const entry = (this.docs.get(ticketKey) ?? []).find((d) => d.pin.documentId === documentId);
    if (!entry) throw new Error(`pinned document ${documentId} not found for ${ticketKey}`);
    if (entry.error) throw entry.error;
    const content = entry.content ?? "";
    const actualVersion = entry.versionOverride ?? version ?? entry.pin.pinnedVersion;
    return {
      pin: entry.pin,
      document: {
        id: entry.pin.documentId,
        projectKey,
        path: entry.pin.path,
        createdBy: "u-1",
        createdAt: "2026-11-25T00:00:00.000Z",
        latestVersion: entry.pin.latestVersion,
      },
      version: {
        documentId: entry.pin.documentId,
        version: actualVersion,
        sha256: "a".repeat(64),
        size: Buffer.byteLength(content, "utf8"),
        contentType: entry.contentType ?? "text/markdown; charset=utf-8",
        createdBy: "u-1",
        createdAt: "2026-11-25T00:00:00.000Z",
        via: "web",
        sessionId: null,
      },
      encoding: entry.encoding ?? "utf8",
      content,
    };
  }
}

const makePin = (
  over: Partial<P.LoopTicketDocumentPin> & { documentId: string; path: string },
): P.LoopTicketDocumentPin => ({
  projectKey: "infra.CYC",
  ticketKey: "infra.CYC-1",
  pinnedBy: "u-1",
  pinnedAt: "2026-11-25T00:00:00.000Z",
  pinnedVersion: 1,
  latestVersion: 1,
  updatedAfterPin: false,
  ...over,
});

const setup = async (opts: {
  issues: Issue[];
  script?: ConstructorParameters<typeof FakeSessions>[0];
  ticketDocuments?: TicketDocumentsPort;
  projectKey?: string;
  fullFlowDocs?: ReturnType<typeof fourDocs>;
}) => {
  const dir = await mkdtemp(join(tmpdir(), "auto-loop-ad-"));
  const cfg = config({
    stateDir: dir,
    fullFlowLabelId: FULL_FLOW_LABEL,
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
  });
  const tracker = new FakeTracker(opts.issues);
  if (opts.fullFlowDocs) {
    tracker.issueDocs["CYC-1"] = opts.fullFlowDocs;
    tracker.docContent[101] = specText;
  }
  const sessions = new FakeSessions(opts.script ?? happy);
  const world: World = {
    fail: new Set(),
    calls: [],
    dirty: false,
    qaWrites: false,
    headSha: "abc",
    ciResponses: [],
    ciLogs: {},
    prState: "OPEN",
    prMerge: [["MERGED", "UNKNOWN"]],
    mergeTreeOutput: "",
    ignoredDirs: "",
  };
  const clock = { now: () => new Date("2026-11-25T00:00:00Z") };
  const store = SqliteStore.open(cfg.stateDir, () => clock.now());
  const pipeline = new Pipeline({
    config: cfg,
    tracker,
    sessions,
    exec: makeExec(world),
    store,
    clock,
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
    ...(opts.ticketDocuments ? { ticketDocuments: opts.ticketDocuments } : {}),
  } as Deps);
  return { pipeline, tracker, sessions, store, world, cfg };
};

test("non-full-flow ticket without pinned docs behaves identically to today", async () => {
  const docsPort = new FakeTicketDocuments();
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");
  expect(docsPort.listPinCalls).toEqual([{ projectKey: "infra.CYC", ticketKey: "infra.CYC-1" }]);
  expect(docsPort.readCalls).toEqual([]);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).artifactDocs).toBeUndefined();
  const events = await s.store.events();
  expect(events.some((e) => e.kind === ARTIFACT_DOCS_UPDATED_EVENT)).toBe(false);
});

test("non-full-flow ticket reads each pinned document version and stores it on run state", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-intent",
        path: "docs/intent.md",
        pinnedVersion: 2,
        latestVersion: 2,
      }),
      content: "# 意图\n\n让 Loop 读 artifacts。",
    },
    {
      pin: makePin({
        documentId: "doc-notes",
        path: "notes/extra.md",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      content: "# 补充说明\n\n不限标题和份数。",
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");
  expect(docsPort.readCalls).toEqual([
    { projectKey: "infra.CYC", ticketKey: "infra.CYC-1", documentId: "doc-intent", version: 2 },
    { projectKey: "infra.CYC", ticketKey: "infra.CYC-1", documentId: "doc-notes", version: 1 },
  ]);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).artifactDocs).toEqual([
    {
      documentId: "doc-intent",
      title: "docs/intent.md",
      version: 2,
      content: "# 意图\n\n让 Loop 读 artifacts。",
    },
    {
      documentId: "doc-notes",
      title: "notes/extra.md",
      version: 1,
      content: "# 补充说明\n\n不限标题和份数。",
    },
  ]);
  const events = await s.store.events();
  expect(events.some((e) => e.kind === ARTIFACT_DOCS_UPDATED_EVENT)).toBe(false);
});

test("document updated after pin keeps pinned version, does not block, and records run event note", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-1",
        path: "docs/intent-board.md",
        pinnedVersion: 2,
        latestVersion: 4,
        updatedAfterPin: true,
      }),
      content: "# 钉住的 v2 内容",
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");
  expect(docsPort.readCalls).toEqual([
    { projectKey: "infra.CYC", ticketKey: "infra.CYC-1", documentId: "doc-1", version: 2 },
  ]);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).artifactDocs).toEqual([
    {
      documentId: "doc-1",
      title: "docs/intent-board.md",
      version: 2,
      content: "# 钉住的 v2 内容",
      updatedAfterPin: true,
      latestVersion: 4,
    },
  ]);
  const events = await s.store.events();
  const updatedEvents = events.filter((e) => e.kind === ARTIFACT_DOCS_UPDATED_EVENT);
  expect(updatedEvents).toHaveLength(1);
  const updatedEvent = updatedEvents[0];
  expect(String(updatedEvent?.note ?? "")).toContain("文档有更新但未采用");
  expect(String(updatedEvent?.note ?? "")).toContain("docs/intent-board.md");
  expect(String(updatedEvent?.note ?? "")).toContain("v2");
  expect(String(updatedEvent?.note ?? "")).toContain("v4");
});

test("document updated mid-run after claim writes ARTIFACT_DOCS_UPDATED_EVENT once per new version without blocking and keeps pinned content", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-1",
        path: "docs/intent-live.md",
        pinnedVersion: 1,
        latestVersion: 1,
        updatedAfterPin: false,
      }),
      content: "# 钉住的 v1 内容",
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const origTurn = s.sessions.turn.bind(s.sessions);
  s.sessions.turn = async (sid, prompt, ctx) => {
    const res = await origTurn(sid, prompt, ctx);
    if (ctx.role === "dev") {
      docsPort.setPins("infra.CYC-1", [
        {
          pin: makePin({
            documentId: "doc-1",
            path: "docs/intent-live.md",
            pinnedVersion: 1,
            latestVersion: 2,
            updatedAfterPin: true,
          }),
          content: "# 新版 v2 内容（不应采用）",
        },
      ]);
    } else if (ctx.role === "qa") {
      docsPort.setPins("infra.CYC-1", [
        {
          pin: makePin({
            documentId: "doc-1",
            path: "docs/intent-live.md",
            pinnedVersion: 1,
            latestVersion: 3,
            updatedAfterPin: true,
          }),
          content: "# 新版 v3 内容（不应采用）",
        },
      ]);
    }
    return res;
  };
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");

  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).artifactDocs).toEqual([
    {
      documentId: "doc-1",
      title: "docs/intent-live.md",
      version: 1,
      content: "# 钉住的 v1 内容",
      updatedAfterPin: true,
      latestVersion: 3,
    },
  ]);

  const events = await s.store.events();
  const updatedEvents = events.filter((e) => e.kind === ARTIFACT_DOCS_UPDATED_EVENT);
  expect(updatedEvents).toHaveLength(2);
  expect(String(updatedEvents[0]?.note ?? "")).toContain("文档有更新但未采用");
  expect(String(updatedEvents[0]?.docs ?? "")).toBe("docs/intent-live.md@v1->v2");
  expect(String(updatedEvents[1]?.docs ?? "")).toBe("docs/intent-live.md@v1->v3");

  for (const role of ["dev", "qa", "review"] as const) {
    const prompt = s.sessions.prompts.find((p) => p.role === role)?.prompt ?? "";
    expect(prompt).toContain("docs/intent-live.md (v1)");
    expect(prompt).toContain("# 钉住的 v1 内容");
    expect(prompt).not.toContain("不应采用");
  }
});

test("transient listTicketDocumentPins error mid-run does not block or crash the run", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-1",
        path: "docs/intent-flaky.md",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      content: "# 钉住的 v1 内容",
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const origTurn = s.sessions.turn.bind(s.sessions);
  s.sessions.turn = async (sid, prompt, ctx) => {
    const res = await origTurn(sid, prompt, ctx);
    if (ctx.role === "dev") {
      docsPort.listError = new Error("503 Service Unavailable");
    }
    return res;
  };
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");
});

test("unreadable pinned document (deleted, forbidden, gateway unavailable) blocks ticket with document name and reason", async () => {
  const cases = [
    {
      name: "deleted",
      error: new Error("pinned document doc-del not found for infra.CYC-1"),
      expectReason: "不存在",
    },
    {
      name: "forbidden",
      error: new Error("403 forbidden: no project access"),
      expectReason: "权限",
    },
    {
      name: "gateway unavailable",
      error: new Error("503 Service Unavailable"),
      expectReason: "网关不可用",
    },
  ];
  for (const c of cases) {
    const docsPort = new FakeTicketDocuments();
    docsPort.setPins("infra.CYC-1", [
      {
        pin: makePin({
          documentId: "doc-del",
          path: "docs/missing.md",
          pinnedVersion: 3,
          latestVersion: 3,
        }),
        error: c.error,
      },
    ]);
    const s = await setup({
      issues: [issue({ description: readyDescription })],
      script: none,
      ticketDocuments: docsPort,
      projectKey: "infra.CYC",
    });
    const result = await s.pipeline.step();
    expect(result.status).toBe("rejected");
    expect(s.tracker.moves).toEqual(["CYC-1:blocked"]);
    expect(s.tracker.comments).toHaveLength(1);
    expect(s.tracker.comments[0]).toContain("docs/missing.md");
    expect(s.tracker.comments[0]).toContain("v3");
    expect(s.tracker.comments[0]).toContain(c.expectReason);
    expect(s.sessions.created).toEqual([]);
    expect(await s.store.load("CYC-1")).toBeUndefined();
  }
});

test("gateway failure when listing pins blocks ticket instead of skipping silently", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.listError = new Error("fetch failed: ECONNREFUSED");
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    script: none,
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("rejected");
  expect(s.tracker.moves).toEqual(["CYC-1:blocked"]);
  expect(s.tracker.comments[0]).toContain("网关不可用");
  expect(s.sessions.created).toEqual([]);
  expect(await s.store.load("CYC-1")).toBeUndefined();
});

test("total document size exceeding 200KB blocks ticket and names which document does not fit", async () => {
  const docsPort = new FakeTicketDocuments();
  const first = "a".repeat(120 * 1024);
  const second = "b".repeat(90 * 1024);
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-1",
        path: "docs/part1.md",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      content: first,
    },
    {
      pin: makePin({
        documentId: "doc-2",
        path: "docs/part2-huge.md",
        pinnedVersion: 2,
        latestVersion: 2,
      }),
      content: second,
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    script: none,
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("rejected");
  expect(s.tracker.moves).toEqual(["CYC-1:blocked"]);
  expect(s.tracker.comments).toHaveLength(1);
  expect(s.tracker.comments[0]).toContain("200KB");
  expect(s.tracker.comments[0]).toContain("docs/part2-huge.md");
  expect(s.sessions.created).toEqual([]);
  expect(await s.store.load("CYC-1")).toBeUndefined();
});

test("exact 200KB UTF-8 total size succeeds while 200KB + 1 byte blocks", async () => {
  const docsPort = new FakeTicketDocuments();
  const exact = "x".repeat(ARTIFACT_DOCS_MAX_BYTES);
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-exact",
        path: "docs/exact.md",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      content: exact,
    },
  ]);
  const okRes = await loadTicketArtifactDocs(docsPort, "infra.CYC", "infra.CYC-1");
  expect(okRes.ok).toBe(true);

  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-over",
        path: "docs/over.md",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      content: `${exact}y`,
    },
  ]);
  const badRes = await loadTicketArtifactDocs(docsPort, "infra.CYC", "infra.CYC-1");
  expect(badRes.ok).toBe(false);
  if (!badRes.ok) {
    expect(badRes.reason).toContain("docs/over.md");
    expect(badRes.reason).toContain("200KB");
  }
});

test("non-UTF-8 pinned document blocks with document name and reason", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-bin",
        path: "docs/diagram.png",
        pinnedVersion: 1,
        latestVersion: 1,
      }),
      encoding: "base64",
      contentType: "image/png",
      content: "iVBORw0KGgo=",
    },
  ]);
  const res = await loadTicketArtifactDocs(docsPort, "infra.CYC", "infra.CYC-1");
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.reason).toContain("docs/diagram.png");
    expect(res.reason).toContain("UTF-8");
  }
});

test("full-flow labelled ticket keeps using itsaplan four docs and does not call TicketDocumentsPort", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.listError = new Error("should not be called for full-flow");
  const s = await setup({
    issues: [fullFlowIssue()],
    fullFlowDocs: fourDocs(),
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");
  expect(docsPort.listPinCalls).toEqual([]);
  expect(docsPort.readCalls).toEqual([]);
  const run = await s.store.load("CYC-1");
  expect(run && devOf(run).fullFlowDocs).toHaveLength(4);
  expect(run && devOf(run).artifactDocs).toBeUndefined();
  for (const role of ["dev", "qa", "review"] as const) {
    const prompt = s.sessions.prompts.find((p) => p.role === role)?.prompt ?? "";
    expect(prompt).not.toContain("Read-only background documents");
  }
});

test("pinned artifact docs enter Dev, QA, and Review prompts as read-only pinned background with title and version", async () => {
  const docsPort = new FakeTicketDocuments();
  docsPort.setPins("infra.CYC-1", [
    {
      pin: makePin({
        documentId: "doc-intent",
        path: "docs/intent.md",
        pinnedVersion: 2,
        latestVersion: 2,
      }),
      content: "# 意图\n\n让 Loop 读 artifacts。",
    },
    {
      pin: makePin({
        documentId: "doc-notes",
        path: "notes/extra.md",
        pinnedVersion: 5,
        latestVersion: 5,
      }),
      content: "# 补充说明\n\n```ts\nconst x = 1;\n```",
    },
  ]);
  const s = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const result = await s.pipeline.step();
  expect(result.status).toBe("delivered");

  for (const role of ["dev", "qa", "review"] as const) {
    const prompt = s.sessions.prompts.find((p) => p.role === role)?.prompt ?? "";
    expect(prompt).toContain("Read-only background documents");
    expect(prompt).toContain("pinned versions");
    expect(prompt).toContain("do not look up the document library yourself");
    expect(prompt).toContain("docs/intent.md (v2)");
    expect(prompt).toContain("# 意图\n\n让 Loop 读 artifacts。");
    expect(prompt).toContain("notes/extra.md (v5)");
    expect(prompt).toContain("````markdown");
    expect(prompt).toContain("const x = 1;");
  }
});

const makeNodeAndGraph = (i: Issue): { node: TaskNode; graph: TaskGraph } => {
  const graph = buildGraph(
    i.key,
    "issue_body",
    [
      {
        id: "n1",
        title: "实现功能",
        goal: "implement it",
        dependsOn: [],
        filesHint: [],
        verify: ["bun run check"],
      },
    ],
    "2026-11-25T00:00:00.000Z",
  );
  return { node: graph.nodes[0] as TaskNode, graph };
};

test("prompts without artifact docs are byte-identical to baseline", async () => {
  const docsPort = new FakeTicketDocuments();
  const withPort = await setup({
    issues: [issue({ description: readyDescription })],
    ticketDocuments: docsPort,
    projectKey: "infra.CYC",
  });
  const withoutPort = await setup({
    issues: [issue({ description: readyDescription })],
    projectKey: "infra.CYC",
  });
  expect((await withPort.pipeline.step()).status).toBe("delivered");
  expect((await withoutPort.pipeline.step()).status).toBe("delivered");

  for (const role of ["dev", "qa", "review"] as const) {
    const p1 = withPort.sessions.prompts.find((p) => p.role === role)?.prompt;
    const p2 = withoutPort.sessions.prompts.find((p) => p.role === role)?.prompt;
    expect(p1).toBeDefined();
    expect(p1).toBe(p2);
    expect(p1).not.toContain("Read-only background documents");
  }

  const ROLE = loadRoles();
  const i = issue({ description: readyDescription });
  const { node, graph } = makeNodeAndGraph(i);

  expect(devBrief(ROLE.dev.instructions, i, [], undefined, [])).toBe(
    devBrief(ROLE.dev.instructions, i, []),
  );
  expect(handoffBrief(ROLE.dev.instructions, i, [], "prog", "log", null, undefined, [])).toBe(
    handoffBrief(ROLE.dev.instructions, i, [], "prog", "log", null),
  );
  expect(nodeDevBrief(ROLE.dev.instructions, i, graph, node, "log", undefined, [])).toBe(
    nodeDevBrief(ROLE.dev.instructions, i, graph, node, "log"),
  );
  expect(nodeHandoffBrief(ROLE.dev.instructions, i, graph, node, "log", undefined, [])).toBe(
    nodeHandoffBrief(ROLE.dev.instructions, i, graph, node, "log"),
  );
  expect(
    qaBrief(
      ROLE.qa.instructions,
      i,
      [],
      "diff",
      "checks",
      [],
      undefined,
      undefined,
      undefined,
      [],
      [],
    ),
  ).toBe(qaBrief(ROLE.qa.instructions, i, [], "diff", "checks"));
  expect(
    reviewBrief(
      ROLE.review.instructions,
      i,
      "pr",
      [],
      "diff",
      [],
      undefined,
      [],
      [],
      false,
      undefined,
      [],
    ),
  ).toBe(reviewBrief(ROLE.review.instructions, i, "pr", [], "diff", []));
  expect(
    reviewContextBrief(
      ROLE.review.instructions,
      { kind: "ticket", issue: i, criteria: [], resolvedFiles: [], artifactDocs: [] },
      "pr",
      "diff",
      [],
    ),
  ).toBe(
    reviewContextBrief(
      ROLE.review.instructions,
      { kind: "ticket", issue: i, criteria: [], resolvedFiles: [] },
      "pr",
      "diff",
      [],
    ),
  );
});

test("handoff and node dev prompts carry artifact docs without truncating docs under 200KB", () => {
  const ROLE = loadRoles();
  const i = issue({ description: readyDescription });
  const longTail = "TAIL-MARKER-END";
  const bigDoc: ArtifactDoc = {
    documentId: "doc-big",
    title: "docs/large-spec.md",
    version: 3,
    content: `${"a".repeat(120_000)}\n${longTail}`,
  };
  const { node, graph } = makeNodeAndGraph(i);

  for (const brief of [
    handoffBrief(ROLE.dev.instructions, i, [], "prog", "log", null, undefined, [bigDoc]),
    nodeDevBrief(ROLE.dev.instructions, i, graph, node, "log", undefined, [bigDoc]),
    nodeHandoffBrief(ROLE.dev.instructions, i, graph, node, "log", undefined, [bigDoc]),
    researchBrief(
      ROLE.research.instructions,
      i,
      ["Q1"],
      { readRoots: [], maxFollowups: 2, maxCriteria: 5 },
      [bigDoc],
    ),
    designBrief(i, ["Q1"], { readRoots: [], maxFollowups: 2, maxCriteria: 5 }, [bigDoc]),
    researchQaBrief(
      ROLE.research_qa.instructions,
      i,
      ["Q1"],
      { summary: "s", report: "r", followups: [] },
      [],
      [bigDoc],
    ),
    nodeResearchBrief(i, node, { readRoots: [] }, [bigDoc]),
  ]) {
    expect(brief).toContain("Read-only background documents");
    expect(brief).toContain("docs/large-spec.md (v3)");
    expect(brief).toContain(longTail);
    expect(brief).not.toContain("[cut:");
  }

  const bounds = { readRoots: [], maxFollowups: 2, maxCriteria: 5 };
  expect(researchBrief(ROLE.research.instructions, i, ["Q1"], bounds, [])).toBe(
    researchBrief(ROLE.research.instructions, i, ["Q1"], bounds),
  );
  expect(designBrief(i, ["Q1"], bounds, [])).toBe(designBrief(i, ["Q1"], bounds));
  expect(
    researchQaBrief(
      ROLE.research_qa.instructions,
      i,
      ["Q1"],
      { summary: "s", report: "r", followups: [] },
      [],
      [],
    ),
  ).toBe(
    researchQaBrief(
      ROLE.research_qa.instructions,
      i,
      ["Q1"],
      { summary: "s", report: "r", followups: [] },
      [],
    ),
  );
  expect(nodeResearchBrief(i, node, { readRoots: [] }, [])).toBe(
    nodeResearchBrief(i, node, { readRoots: [] }),
  );
});
