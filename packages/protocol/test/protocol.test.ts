import { expect, test } from "bun:test";
import {
  ACP_ERROR_CODES,
  agentsList,
  CapabilitiesSchema,
  CycleErrorCode,
  checkPrompt,
  DaemonUpdateStateSchema,
  DOC_CHANGED,
  DOCUMENT_CHANGED,
  DocChangedSchema,
  DocJobSchema,
  DocReadSchema,
  DocumentChangedSchema,
  DocumentChangeKindSchema,
  DocumentErrorDataSchema,
  DocumentErrorReasonSchema,
  DocumentListItemSchema,
  DocumentListResultSchema,
  DocumentReadResultSchema,
  DocumentVersionSchema,
  describePromptProblem,
  docComment,
  docRead,
  documentsList,
  documentsRead,
  FsReadScopeSchema,
  fsRead,
  META,
  NOTIFICATIONS,
  normalizePrompt,
  PROMPT_LIMITS,
  QUEUE_UPDATE,
  QueueUpdateSchema,
  SessionOriginSchema,
  seqOf,
  TICKET_CHANGED,
  TICKET_WRITE_FAILED,
  TicketChangedSchema,
  TicketWriteFailedSchema,
  ToolResultSchema,
  tsOf,
} from "../src/index.ts";
import {
  LOOP_DOCUMENT_TICKETS_LIST,
  LOOP_GRAPH_VALIDATE,
  LOOP_SESSION_GET,
  LOOP_SESSION_PERMISSION_ANSWER,
  LOOP_TICKET_AGENT_SET,
  LOOP_TICKET_DOCUMENTS_ATTACH,
  LOOP_TICKET_DOCUMENTS_CREATE,
  LOOP_TICKET_DOCUMENTS_DETACH,
  LOOP_TICKET_DOCUMENTS_LIST,
  LOOP_TICKETS_CREATE,
  LOOP_TICKETS_UPDATE,
  LoopApproveReadinessReasonSchema,
  LoopApproveReadinessSchema,
  LoopCardSchema,
  LoopColumnSchema,
  LoopDocumentRecordSchema,
  LoopDocumentTicketLinkSchema,
  LoopDocumentTicketsListParamsSchema,
  LoopDocumentTicketsListResultSchema,
  LoopDocumentVersionRecordSchema,
  LoopFailReasonSchema,
  LoopGraphActionSchema,
  LoopGraphActParamsSchema,
  LoopGraphActResultSchema,
  LoopGraphNodeSchema,
  LoopGraphNodeSpecSchema,
  LoopGraphValidateParamsSchema,
  LoopGraphValidateResultSchema,
  LoopPendingPermissionSchema,
  LoopPermissionAnswerFailReasonSchema,
  LoopPermissionDecisionSchema,
  LoopRunDetailSchema,
  LoopSessionEntrySchema,
  LoopSessionGetParamsSchema,
  LoopSessionGetResultSchema,
  LoopSessionPermissionAnswerParamsSchema,
  LoopSessionPermissionAnswerResultSchema,
  LoopSessionReadFailReasonSchema,
  LoopSessionStateSchema,
  LoopTicketAgentSetParamsSchema,
  LoopTicketAgentSetResultSchema,
  LoopTicketChangeRecordSchema,
  LoopTicketDetailSchema,
  LoopTicketDocumentContentResultSchema,
  LoopTicketDocumentErrorSchema,
  LoopTicketDocumentPinInputSchema,
  LoopTicketDocumentPinSchema,
  LoopTicketDocumentPinsListResultSchema,
  LoopTicketDocumentPinsReleaseResultSchema,
  LoopTicketDocumentSchema,
  LoopTicketDocumentsAttachParamsSchema,
  LoopTicketDocumentsAttachResultSchema,
  LoopTicketDocumentsCreateParamsSchema,
  LoopTicketDocumentsCreateResultSchema,
  LoopTicketDocumentsDetachParamsSchema,
  LoopTicketDocumentsDetachResultSchema,
  LoopTicketDocumentsListParamsSchema,
  LoopTicketDocumentsListResultSchema,
  LoopTicketResultSchema,
  LoopTicketsCreateParamsSchema,
  LoopTicketsCreateResultSchema,
  LoopTicketsUpdateParamsSchema,
  LoopTicketsUpdateResultSchema,
  LoopTimelineStepSchema,
} from "../src/loop.ts";

test("Cycle's error codes do not collide with ACP's or each other", () => {
  const codes = Object.values(CycleErrorCode);
  expect(new Set(codes).size).toBe(codes.length);
  for (const code of codes) expect(ACP_ERROR_CODES).not.toContain(code);
});

test("every Cycle method and notification is under _cycle/", () => {
  expect(agentsList.name.startsWith("_cycle/")).toBe(true);
  for (const name of Object.values(NOTIFICATIONS)) expect(name.startsWith("_cycle/")).toBe(true);
});

test("reads a seq off _meta, and only a positive integer", () => {
  expect(seqOf({ [META.seq]: 12 })).toBe(12);
  expect(seqOf({ [META.seq]: 0 })).toBeUndefined();
  expect(seqOf({ [META.seq]: "12" })).toBeUndefined();
  expect(seqOf(null)).toBeUndefined();
  expect(seqOf({})).toBeUndefined();
});

test("reads a record's time off _meta as milliseconds, and nothing else as one", () => {
  expect(tsOf({ [META.ts]: "2026-11-18T04:00:00.000Z" })).toBe(Date.UTC(2026, 10, 18, 4));
  expect(tsOf({ [META.ts]: 1_763_438_400_000 })).toBeUndefined();
  expect(tsOf({ [META.ts]: "yesterday" })).toBeUndefined();
  expect(tsOf({ [META.ts]: "" })).toBeUndefined();
  expect(tsOf(null)).toBeUndefined();
  expect(tsOf({})).toBeUndefined();
});

const png = (bytes: number) => ({
  type: "image",
  mimeType: "image/png",
  data: Buffer.alloc(bytes).toString("base64"),
});
const both = { image: {}, embeddedContext: {} };

test("a prompt of text and links is always fine; images and resources need the agent's say", () => {
  const text = [
    { type: "text", text: "hi" },
    { type: "resource_link", name: "a", uri: "file:///a" },
  ];
  expect(checkPrompt(text, undefined)).toBeUndefined();
  expect(checkPrompt([png(10)], undefined)).toEqual({ reason: "unsupported_block", index: 0 });
  expect(checkPrompt([png(10)], both)).toBeUndefined();
  const resource = { type: "resource", resource: { uri: "file:///a", text: "x" } };
  expect(checkPrompt([resource], { image: {} })).toEqual({ reason: "unsupported_block", index: 0 });
  expect(checkPrompt([resource], both)).toBeUndefined();
});

test("a prompt is refused whole, with the index of the block that is wrong", () => {
  expect(checkPrompt([], both)).toEqual({ reason: "empty" });
  expect(checkPrompt([{ type: "audio", data: "", mimeType: "audio/wav" }], both)).toEqual({
    reason: "unsupported_block",
    index: 0,
  });
  expect(
    checkPrompt(
      [
        { type: "text", text: "a" },
        { ...png(4), mimeType: "image/bmp" },
      ],
      both,
    ),
  ).toEqual({
    reason: "unsupported_media_type",
    index: 1,
  });
  expect(checkPrompt([{ ...png(4), data: "not base64!" }], both)).toEqual({
    reason: "invalid_base64",
    index: 0,
  });
  const pdf = (mimeType: string) => ({
    type: "resource",
    resource: { uri: "file:///a", mimeType, blob: Buffer.from("x").toString("base64") },
  });
  expect(checkPrompt([pdf("application/pdf")], both)).toBeUndefined();
  expect(checkPrompt([pdf("application/zip")], both)).toEqual({
    reason: "unsupported_media_type",
    index: 0,
  });
});

test("the limits are on decoded bytes: one block, the whole prompt, the block count", () => {
  expect(checkPrompt([png(PROMPT_LIMITS.blockBytes)], both)).toBeUndefined();
  expect(checkPrompt([png(PROMPT_LIMITS.blockBytes + 1)], both)).toEqual({
    reason: "block_too_large",
    index: 0,
  });
  const three = [png(5 * 1024 * 1024), png(5 * 1024 * 1024), png(3 * 1024 * 1024)];
  expect(checkPrompt(three, both)).toEqual({ reason: "prompt_too_large", index: 2 });
  const many = Array.from({ length: PROMPT_LIMITS.blocks + 1 }, () => ({
    type: "text",
    text: "a",
  }));
  expect(checkPrompt(many, both)).toEqual({ reason: "too_many_blocks" });
});

test("text counts against the limits too, in bytes and not in characters", () => {
  const text = (size: number) => ({ type: "text", text: "a".repeat(size) });
  expect(checkPrompt([text(PROMPT_LIMITS.blockBytes)], undefined)).toBeUndefined();
  expect(checkPrompt([text(PROMPT_LIMITS.blockBytes + 1)], undefined)).toEqual({
    reason: "block_too_large",
    index: 0,
  });
  // Three characters, nine bytes.
  expect(
    checkPrompt(
      [{ type: "text", text: "日本語".repeat(PROMPT_LIMITS.blockBytes / 9 + 1) }],
      undefined,
    ),
  ).toEqual({
    reason: "block_too_large",
    index: 0,
  });
  const many = [text(5 * 1024 * 1024), text(5 * 1024 * 1024), text(3 * 1024 * 1024)];
  expect(checkPrompt(many, undefined)).toEqual({ reason: "prompt_too_large", index: 2 });
});

test("a block missing what it must have is malformed, not a block of no bytes", () => {
  expect(checkPrompt([{ type: "text" }], undefined)).toEqual({
    reason: "malformed_block",
    index: 0,
  });
  expect(checkPrompt([{ type: "resource_link", name: "a" }], undefined)).toEqual({
    reason: "malformed_block",
    index: 0,
  });
  expect(checkPrompt([{ type: "resource", resource: { text: "x" } }], both)).toEqual({
    reason: "malformed_block",
    index: 0,
  });
  expect(checkPrompt([{ type: "image", mimeType: "image/png", data: "" }], both)).toEqual({
    reason: "invalid_base64",
    index: 0,
  });
});

test("a link counts by the size of its name and uri, so it cannot carry what the limit is for", () => {
  const big = "x".repeat(PROMPT_LIMITS.blockBytes + 1);
  expect(checkPrompt([{ type: "resource_link", name: "a", uri: big }], undefined)).toEqual({
    reason: "block_too_large",
    index: 0,
  });
});

test("a tool call's result is counts and flags only", () => {
  for (const ok of [
    { edit: { additions: 2, deletions: 1 } },
    { edit: { additions: 0, deletions: 0, created: true, staged: true } },
    { read: { startLine: 20, numLines: 40, totalLines: 212 } },
    { search: { files: 3, matches: 5, more: true } },
  ]) {
    expect(ToolResultSchema.safeParse(ok).success).toBe(true);
  }
  for (const bad of [{ edit: { additions: -1, deletions: 0 } }, { search: { files: "3" } }, {}]) {
    expect(ToolResultSchema.safeParse(bad).success).toBe(false);
  }
});

test("a command's result says only how it ended", () => {
  expect(ToolResultSchema.safeParse({ run: {} }).success).toBe(true);
  expect(
    ToolResultSchema.safeParse({ run: { timedOutMs: 120000, background: true } }).success,
  ).toBe(true);
  expect(ToolResultSchema.safeParse({ run: { interrupted: false } }).success).toBe(false);
});

test("a command's result may carry how long it ran, and old results without it still pass", () => {
  expect(ToolResultSchema.safeParse({ run: { durationMs: 12000 } }).success).toBe(true);
  expect(ToolResultSchema.safeParse({ run: { exitCode: 1, durationMs: 0 } }).success).toBe(true);
  expect(ToolResultSchema.safeParse({ run: { exitCode: 1 } }).success).toBe(true);
  for (const bad of [-1, 1.5, "12"]) {
    expect(ToolResultSchema.safeParse({ run: { durationMs: bad } }).success).toBe(false);
  }
});

test("a page fetched says only its status and size", () => {
  expect(ToolResultSchema.safeParse({ fetch: { status: 200, bytes: 10 } }).success).toBe(true);
  expect(ToolResultSchema.safeParse({ fetch: { status: 99 } }).success).toBe(false);
});

test("a prompt is read into one typed block for each thing it carries, and refused as checkPrompt refuses it", () => {
  const capable = { image: {}, embeddedContext: {} };
  const prompt = [
    { type: "text", text: "look" },
    { type: "resource_link", name: "a.ts", uri: "file:///w/a.ts" },
    { type: "image", mimeType: "image/png", data: "AAAA" },
    { type: "resource", resource: { uri: "file:///w/b.md", text: "# b" } },
    {
      type: "resource",
      resource: { uri: "file:///w/c.pdf", mimeType: "application/pdf", blob: "AAAA" },
    },
  ];
  expect(normalizePrompt(prompt, capable)).toEqual({
    ok: true,
    blocks: [
      { type: "text", text: "look" },
      { type: "link", name: "a.ts", uri: "file:///w/a.ts" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
      { type: "file", uri: "file:///w/b.md", text: "# b" },
      { type: "pdf", uri: "file:///w/c.pdf", data: "AAAA" },
    ],
  });
  for (const [blocks, capabilities] of [
    [[], capable],
    [[{ type: "image", mimeType: "image/png", data: "AAAA" }], {}],
    [[{ type: "audio", data: "AAAA", mimeType: "audio/wav" }], capable],
    [[{ type: "text" }], capable],
  ] as const) {
    const normalized = normalizePrompt(blocks, capabilities);
    expect(normalized.ok).toBe(false);
    if (!normalized.ok) {
      expect(checkPrompt(blocks, capabilities)).toEqual(normalized.problem);
      expect(describePromptProblem(normalized.problem).length).toBeGreaterThan(0);
    }
  }
});

test("an adapter reads a prompt without the sizes the daemon holds it to, and an agent may take no PDF", () => {
  const capable = { image: {}, embeddedContext: {} };
  const large = [{ type: "text", text: "x".repeat(PROMPT_LIMITS.promptBytes + 1) }];
  expect(normalizePrompt(large, capable).ok).toBe(false);
  expect(normalizePrompt(large, capable, { limits: false }).ok).toBe(true);
  const pdf = [
    { type: "text", text: "x".repeat(PROMPT_LIMITS.blockBytes + 1) },
    {
      type: "resource",
      resource: { uri: "file:///c.pdf", mimeType: "application/pdf", blob: "AAAA" },
    },
  ];
  // In the order of the blocks, and only the PDF once sizes are not this one's to hold.
  expect(normalizePrompt(pdf, capable, { pdf: false })).toEqual({
    ok: false,
    problem: { reason: "block_too_large", index: 0 },
  });
  expect(normalizePrompt(pdf, capable, { limits: false, pdf: false })).toEqual({
    ok: false,
    problem: { reason: "unsupported_media_type", index: 1 },
  });
});

test("LoopCardSchema takes a parent object, null, or none", () => {
  const card = {
    key: "CYC-2",
    title: "t",
    type: null,
    priority: null,
    labels: [],
    pendingReason: null,
    phase: null,
  };
  expect(
    LoopCardSchema.safeParse({ ...card, parent: { key: "CYC-1", title: "Epic" } }).success,
  ).toBe(true);
  expect(LoopCardSchema.safeParse({ ...card, parent: null }).success).toBe(true);
  expect(LoopCardSchema.safeParse(card).success).toBe(true);
  expect(LoopCardSchema.safeParse({ ...card, parent: { key: "", title: "x" } }).success).toBe(
    false,
  );
});

const graphNode = {
  id: "n1",
  position: 0,
  origin: "planned",
  title: "Add tables",
  goal: "Create them",
  dependsOn: [],
  filesHint: [],
  verify: ["bun run check"],
  status: "failed",
  sessionId: null,
  commitSha: null,
  rounds: 1,
  lastError: "boom",
  summary: null,
  startedAt: null,
  finishedAt: null,
};
const graph = {
  runKey: "CYC-2",
  source: "auto_plan",
  revision: 1,
  currentNodeId: "n1",
  nodes: [graphNode],
  createdAt: "2026-11-26T08:00:00.000Z",
  updatedAt: "2026-11-26T08:00:00.000Z",
};

test("a card takes an optional graph summary; detail types take a full graph", () => {
  const card = {
    key: "CYC-2",
    title: "t",
    type: null,
    priority: null,
    labels: [],
    pendingReason: null,
    phase: null,
  };
  const summary = {
    source: "auto_plan",
    total: 3,
    passed: 1,
    failed: 1,
    blocked: 0,
    running: 0,
    currentNodeId: "n2",
    currentNodeTitle: "Wire UI",
  };
  expect(LoopCardSchema.safeParse(card).success).toBe(true);
  expect(LoopCardSchema.safeParse({ ...card, graph: summary }).success).toBe(true);
  expect(LoopCardSchema.safeParse({ ...card, graph: { ...summary, total: "3" } }).success).toBe(
    false,
  );
  const ticket = {
    identifier: "CYC-2",
    title: "t",
    priority: null,
    column: "Doing",
    actions: [],
    chat: "none",
    body: "",
    acceptance: [],
    links: [],
  };
  expect(LoopTicketDetailSchema.safeParse(ticket).success).toBe(true);
  expect(LoopTicketDetailSchema.safeParse({ ...ticket, graph }).success).toBe(true);
  const run = {
    key: "CYC-2",
    title: "t",
    kind: "dev",
    phase: "dev",
    state: "active",
    round: 0,
    startedAt: "a",
    updatedAt: "b",
    blockedReason: null,
    sessions: [],
    prUrl: null,
    events: [],
    heartbeat: null,
  };
  expect(LoopRunDetailSchema.safeParse({ ...run, graph }).success).toBe(true);
  expect(LoopRunDetailSchema.safeParse({ ...run, graph: { ...graph, nodes: [] } }).success).toBe(
    false,
  );
});

test("loop/graph/act takes the three actions and refuses an unknown one", () => {
  const base = { project: "CYC", key: "CYC-2", nodeId: "n1", actor: "me", actorKind: "desktop" };
  for (const action of ["retry_node", "skip_node"])
    expect(LoopGraphActParamsSchema.safeParse({ ...base, action }).success).toBe(true);
  expect(
    LoopGraphActParamsSchema.safeParse({ ...base, action: "edit_node", goal: "new" }).success,
  ).toBe(true);
  expect(
    LoopGraphActParamsSchema.safeParse({
      ...base,
      action: "edit_node",
      title: "t",
      goal: "g",
      verify: ["bun run check"],
    }).success,
  ).toBe(true);
  // An edit with nothing to change, and edit fields on another action, are refused.
  expect(LoopGraphActParamsSchema.safeParse({ ...base, action: "edit_node" }).success).toBe(false);
  expect(
    LoopGraphActParamsSchema.safeParse({ ...base, action: "retry_node", title: "t" }).success,
  ).toBe(false);
  expect(LoopGraphActParamsSchema.safeParse({ ...base, action: "delete_node" }).success).toBe(
    false,
  );
  expect(LoopGraphActionSchema.options).toEqual(["retry_node", "skip_node", "edit_node"]);
  expect(
    LoopGraphActResultSchema.safeParse({
      key: "CYC-2",
      nodeId: "n1",
      action: "retry_node",
      phase: "graph_plan",
      graph,
    }).success,
  ).toBe(true);
});

test("the update state reads with and without the drain fields", () => {
  const old = { version: "0.3.1", updates: "on" as const, pending: { version: "0.3.2" } };
  expect(DaemonUpdateStateSchema.parse(old)).toEqual(old);
  const draining = {
    ...old,
    pending: {
      version: "0.3.2",
      state: "draining" as const,
      since: "2026-11-28T01:00:00.000Z",
      forceAt: "2026-11-28T01:15:00.000Z",
    },
  };
  expect(DaemonUpdateStateSchema.parse(draining)).toEqual(draining);
  expect(
    DaemonUpdateStateSchema.safeParse({ ...old, pending: { version: "x", state: "nope" } }).success,
  ).toBe(false);
  expect(NOTIFICATIONS.daemonUpdate).toBe("_cycle/daemon/update");
  expect(META.updateNotify).toBe("cycle/updateNotify");
});

test("a queue snapshot's hold is optional and only 'update'", () => {
  const entries = [{ queueId: "q1", prompt: [] }];
  expect(QueueUpdateSchema.parse({ sessionUpdate: QUEUE_UPDATE, entries }).hold).toBeUndefined();
  expect(
    QueueUpdateSchema.parse({ sessionUpdate: QUEUE_UPDATE, entries, hold: "update" }).hold,
  ).toBe("update");
  expect(
    QueueUpdateSchema.safeParse({ sessionUpdate: QUEUE_UPDATE, entries, hold: "other" }).success,
  ).toBe(false);
});

test("capabilities carry selfUpdateDrain, and an old daemon's omit it", () => {
  const shape = CapabilitiesSchema.shape;
  expect(shape.selfUpdateDrain.parse(true)).toBe(true);
  expect(shape.selfUpdateDrain.parse(undefined)).toBeUndefined();
});

test("capabilities carry documentsRead, and an old daemon's omit it", () => {
  const shape = CapabilitiesSchema.shape;
  expect(shape.documentsRead.parse(true)).toBe(true);
  expect(shape.documentsRead.parse(undefined)).toBeUndefined();
});

const oldNode = {
  id: "n1",
  position: 0,
  origin: "planned",
  title: "t",
  goal: "g",
  dependsOn: [],
  filesHint: [],
  verify: [],
  status: "passed",
  sessionId: null,
  commitSha: null,
  rounds: 1,
  lastError: null,
  summary: null,
  startedAt: null,
  finishedAt: null,
};

test("a graph node parses with and without inputs, artifacts and verdictRef", () => {
  expect(LoopGraphNodeSchema.safeParse(oldNode).success).toBe(true);
  const node = LoopGraphNodeSchema.parse({
    ...oldNode,
    role: "qa",
    verdict: "pass",
    verdictRef: "abc1234def",
    inputs: [{ fromNodeId: "n0", kind: "commit", label: "abc1234" }],
    artifacts: [
      { kind: "report", label: "QA 报告" },
      { kind: "commit", label: "abc1234", ref: "abc1234def" },
    ],
  });
  expect(node.verdictRef).toBe("abc1234def");
  expect(LoopGraphNodeSchema.parse({ ...oldNode, verdictRef: null }).verdictRef).toBeNull();
  expect(
    LoopGraphNodeSchema.safeParse({ ...oldNode, artifacts: [{ kind: "log", label: "x" }] }).success,
  ).toBe(false);
  expect(
    LoopGraphNodeSchema.safeParse({ ...oldNode, inputs: [{ kind: "commit", label: "x" }] }).success,
  ).toBe(false);
  expect(LoopGraphNodeSchema.safeParse({ ...oldNode, verdictRef: "" }).success).toBe(false);
});

test("a timeline step parses with and without the graph node fields", () => {
  const step = {
    id: "n1",
    label: "t",
    role: "dev",
    status: "passed",
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    summary: null,
    error: null,
  };
  expect(LoopTimelineStepSchema.parse(step).dependsOn).toEqual([]);
  const full = LoopTimelineStepSchema.parse({
    ...step,
    nodeRole: "design",
    verdict: "fail",
    verdictRef: "abc1234",
    artifacts: [{ kind: "document", label: "设计", ref: "https://example.com/d" }],
  });
  expect(full.nodeRole).toBe("design");
  expect(LoopTimelineStepSchema.safeParse({ ...step, nodeRole: "review" }).success).toBe(false);
});

test("LoopColumnSchema and LoopCardSchema take the new optional board fields", () => {
  const card = {
    key: "CYC-2",
    title: "t",
    type: null,
    priority: null,
    labels: [],
    pendingReason: null,
    phase: null,
  };
  const column = { id: 1, name: "Todo", stateType: "unstarted", cards: [card] };
  expect(LoopColumnSchema.safeParse(column).success).toBe(true);
  for (const role of ["progress", "review", "blocked", null]) {
    expect(LoopColumnSchema.safeParse({ ...column, role }).success).toBe(true);
  }
  expect(LoopColumnSchema.safeParse({ ...column, role: "done" }).success).toBe(false);

  const full = {
    ...card,
    actions: ["approve", "to_todo"],
    chat: "new",
    statusSince: "2026-11-28T00:00:00.000Z",
    eligibility: { ok: false, codes: ["missing_criteria", "unknown"], summary: "缺少验收标准" },
  };
  expect(LoopCardSchema.safeParse(full).success).toBe(true);
  expect(LoopCardSchema.safeParse({ ...full, statusSince: null }).success).toBe(true);
  const ok = { ok: true, codes: [], summary: null };
  expect(LoopCardSchema.safeParse({ ...card, eligibility: ok }).success).toBe(true);
  expect(LoopCardSchema.safeParse({ ...full, actions: ["delete"] }).success).toBe(false);
  expect(LoopCardSchema.safeParse({ ...full, chat: "x" }).success).toBe(false);
  expect(LoopCardSchema.safeParse({ ...full, statusSince: "" }).success).toBe(false);
  expect(
    LoopCardSchema.safeParse({
      ...card,
      eligibility: { ok: false, codes: ["nope"], summary: null },
    }).success,
  ).toBe(false);
  expect(
    LoopCardSchema.safeParse({
      ...card,
      eligibility: { ok: false, codes: ["unknown"], summary: "x".repeat(141) },
    }).success,
  ).toBe(false);
});

test("fsRead params accept optional scope ('cwd' or 'artifact') and reject unknown scopes", () => {
  expect(FsReadScopeSchema.options).toEqual(["cwd", "artifact"]);
  expect(fsRead.params.parse({ sessionId: "s1", path: "plan.md" })).toEqual({
    sessionId: "s1",
    path: "plan.md",
  });
  expect(fsRead.params.parse({ sessionId: "s1", path: "plan.md", scope: "cwd" })).toEqual({
    sessionId: "s1",
    path: "plan.md",
    scope: "cwd",
  });
  expect(
    fsRead.params.parse({ sessionId: "s1", path: "plan.md", offset: 0, scope: "artifact" }),
  ).toEqual({
    sessionId: "s1",
    path: "plan.md",
    offset: 0,
    scope: "artifact",
  });
  for (const bad of ["", "home", "session", 123]) {
    expect(fsRead.params.safeParse({ sessionId: "s1", path: "plan.md", scope: bad }).success).toBe(
      false,
    );
  }
});

test("DocumentChangedSchema validates session document notifications and stays separate from DOC_CHANGED", () => {
  expect(DOCUMENT_CHANGED).toBe("_cycle/documents/changed");
  expect(NOTIFICATIONS.documentChanged).toBe(DOCUMENT_CHANGED);
  expect(DOCUMENT_CHANGED).not.toBe(DOC_CHANGED);
  expect(DocumentChangeKindSchema.options).toEqual(["created", "updated"]);

  const created = {
    sessionId: "sess-1",
    documentId: "doc-1",
    title: "Weekly Report",
    version: 1,
    kind: "created" as const,
  };
  const updated = { ...created, version: 2, kind: "updated" as const };
  expect(DocumentChangedSchema.parse(created)).toEqual(created);
  expect(DocumentChangedSchema.parse(updated)).toEqual(updated);
  expect(DocChangedSchema.safeParse(created).success).toBe(false);

  for (const bad of [
    { ...created, sessionId: "" },
    { ...created, documentId: "" },
    { ...created, title: "" },
    { ...created, title: "x".repeat(256) },
    { ...created, version: 0 },
    { ...created, version: -1 },
    { ...created, version: 1.5 },
    { ...created, version: "1" },
    { ...created, kind: "deleted" },
    { sessionId: "sess-1", documentId: "doc-1", title: "t", version: 1 },
  ]) {
    expect(DocumentChangedSchema.safeParse(bad).success).toBe(false);
  }
});

test("capabilities carry optional documents flag and older clients ignore it without error", () => {
  expect(CapabilitiesSchema.shape.documents.parse(true)).toBe(true);
  expect(CapabilitiesSchema.shape.documents.parse(undefined)).toBeUndefined();

  const base = { replay: [], agents: [], sessionOps: [] };
  expect(CapabilitiesSchema.parse(base).documents).toBeUndefined();
  expect(CapabilitiesSchema.parse({ ...base, documents: true }).documents).toBe(true);

  const legacyCapabilities = CapabilitiesSchema.omit({ documents: true });
  expect(legacyCapabilities.parse({ ...base, documents: true })).toEqual(base);
});

test("documentsRead and documentsList validate params, results, and typed error reasons", () => {
  expect(documentsRead.name).toBe("_cycle/documents/read");
  expect(documentsList.name).toBe("_cycle/documents/list");
  expect(documentsRead.name.startsWith("_cycle/")).toBe(true);
  expect(documentsList.name.startsWith("_cycle/")).toBe(true);

  expect(DocumentErrorReasonSchema.options).toEqual([
    "not_found",
    "forbidden",
    "not_configured",
    "unauthenticated",
    "unavailable",
  ]);
  for (const reason of DocumentErrorReasonSchema.options) {
    expect(DocumentErrorDataSchema.parse({ reason })).toEqual({ reason });
  }
  expect(DocumentErrorDataSchema.safeParse({ reason: "unknown" }).success).toBe(false);

  expect(documentsRead.params.parse({ documentId: "doc-1" })).toEqual({ documentId: "doc-1" });
  expect(documentsRead.params.parse({ documentId: "doc-1", version: 2 })).toEqual({
    documentId: "doc-1",
    version: 2,
  });
  for (const bad of [
    {},
    { documentId: "" },
    { documentId: "doc-1", version: 0 },
    { documentId: "doc-1", version: -1 },
    { documentId: "doc-1", version: 1.5 },
    { documentId: "doc-1", version: "1" },
  ]) {
    expect(documentsRead.params.safeParse(bad).success).toBe(false);
  }

  const versionRow = { version: 1, createdAt: "2026-12-08T00:00:00.000Z" };
  expect(DocumentVersionSchema.parse(versionRow)).toEqual(versionRow);
  expect(DocumentVersionSchema.safeParse({ version: 0, createdAt: "x" }).success).toBe(false);

  const readBase = {
    documentId: "doc-1",
    title: "Weekly Report",
    path: "sessions/s1/weekly.md",
    version: 2,
    latestVersion: 2,
    content: "# Weekly\n",
    updatedAt: "2026-12-08T01:00:00.000Z",
  };
  expect(DocumentReadResultSchema.parse(readBase)).toEqual(readBase);
  const readWithVersions = {
    ...readBase,
    versions: [
      { version: 1, createdAt: "2026-12-08T00:00:00.000Z" },
      { version: 2, createdAt: "2026-12-08T01:00:00.000Z" },
    ],
  };
  expect(documentsRead.result.parse(readWithVersions)).toEqual(readWithVersions);
  const legacyReadResult = DocumentReadResultSchema.omit({ versions: true });
  expect(legacyReadResult.parse(readWithVersions)).toEqual(readBase);

  for (const bad of [
    { ...readBase, documentId: "" },
    { ...readBase, title: "" },
    { ...readBase, path: "" },
    { ...readBase, version: 0 },
    { ...readBase, latestVersion: 0 },
    { ...readBase, updatedAt: "" },
  ]) {
    expect(DocumentReadResultSchema.safeParse(bad).success).toBe(false);
  }

  expect(documentsList.params.parse({ projectKey: "CYC" })).toEqual({ projectKey: "CYC" });
  expect(documentsList.params.safeParse({ projectKey: "" }).success).toBe(false);

  const listItem = {
    documentId: "doc-1",
    title: "Weekly Report",
    path: "sessions/s1/weekly.md",
    latestVersion: 2,
    updatedAt: "2026-12-08T01:00:00.000Z",
  };
  expect(DocumentListItemSchema.parse(listItem)).toEqual(listItem);
  expect(DocumentListResultSchema.parse({ documents: [] })).toEqual({ documents: [] });
  expect(documentsList.result.parse({ documents: [listItem] })).toEqual({
    documents: [listItem],
  });
  expect(
    DocumentListResultSchema.safeParse({ documents: [{ ...listItem, latestVersion: 0 }] }).success,
  ).toBe(false);
});

test("_cycle/doc/* and DOC_CHANGED support both session/path and documentId/version addressing", () => {
  const anchor = {
    startLine: 1,
    endLine: 1,
    startColumn: 0,
    endColumn: 5,
    quote: "hello",
  };

  expect(docRead.params.parse({ sessionId: "s1", path: "notes.md" })).toEqual({
    sessionId: "s1",
    path: "notes.md",
  });
  expect(docRead.params.parse({ documentId: "doc-1" })).toEqual({ documentId: "doc-1" });
  expect(docRead.params.parse({ documentId: "doc-1", version: 2 })).toEqual({
    documentId: "doc-1",
    version: 2,
  });
  for (const bad of [
    {},
    { documentId: "" },
    { documentId: "doc-1", version: 0 },
    { documentId: "doc-1", version: -1 },
    { documentId: "doc-1", version: 1.5 },
    { documentId: "doc-1", version: "2" },
    { sessionId: "s1", path: "notes.md", documentId: "doc-1" },
  ]) {
    expect(docRead.params.safeParse(bad).success).toBe(false);
  }

  const repoRead = { path: "notes.md", text: "# Hi\n", version: "abc123", threads: [] };
  expect(DocReadSchema.parse(repoRead)).toEqual(repoRead);
  const storedRead = {
    path: "reports/a.md",
    text: "# Report\n",
    version: "3",
    documentId: "doc-1",
    documentVersion: 3,
    latestVersion: 4,
    threads: [],
  };
  expect(DocReadSchema.parse(storedRead)).toEqual(storedRead);
  for (const bad of [
    { ...storedRead, documentId: "" },
    { ...storedRead, documentVersion: 0 },
    { ...storedRead, documentVersion: 1.5 },
    { ...storedRead, latestVersion: 0 },
  ]) {
    expect(DocReadSchema.safeParse(bad).success).toBe(false);
  }

  const repoComment = {
    sessionId: "s1",
    path: "notes.md",
    version: "abc123",
    anchor,
    intent: "ask" as const,
    text: "Why?",
  };
  expect(docComment.params.parse(repoComment)).toEqual(repoComment);

  const storedComment = {
    documentId: "doc-1",
    version: 2,
    anchor,
    intent: "edit" as const,
    text: "Tighten this paragraph",
  };
  expect(docComment.params.parse(storedComment)).toEqual(storedComment);
  expect(docComment.params.parse({ ...storedComment, sessionId: "s1", threadId: "t-1" })).toEqual({
    ...storedComment,
    sessionId: "s1",
    threadId: "t-1",
  });
  for (const bad of [
    { ...storedComment, documentId: "" },
    { ...storedComment, version: 0 },
    { ...storedComment, version: -1 },
    { ...storedComment, version: 1.5 },
    { ...storedComment, version: "2" },
    { ...storedComment, threadId: "" },
    { ...repoComment, version: 2 },
    { ...repoComment, documentId: "doc-1" },
    { ...storedComment, path: "notes.md" },
  ]) {
    expect(docComment.params.safeParse(bad).success).toBe(false);
  }

  const repoChanged = {
    sessionId: "s1",
    path: "notes.md",
    version: "abc123",
    comment: { commentId: "c1", outcome: "answered" as const },
  };
  expect(DocChangedSchema.parse(repoChanged)).toEqual(repoChanged);
  const storedChanged = {
    documentId: "doc-1",
    version: 3,
    comment: { commentId: "c1", outcome: "edited" as const },
  };
  expect(DocChangedSchema.parse(storedChanged)).toEqual(storedChanged);
  expect(DocChangedSchema.parse({ documentId: "doc-1", version: 3 })).toEqual({
    documentId: "doc-1",
    version: 3,
  });
  for (const bad of [
    { documentId: "", version: 1 },
    { documentId: "doc-1", version: 0 },
    { documentId: "doc-1", version: -1 },
    { documentId: "doc-1", version: 1.5 },
    { documentId: "doc-1", version: "3" },
    { sessionId: "s1", path: "notes.md", version: 3 },
    { sessionId: "s1", path: "notes.md", documentId: "doc-1", version: "abc" },
    { sessionId: "s1", documentId: "doc-1", version: 3 },
  ]) {
    expect(DocChangedSchema.safeParse(bad).success).toBe(false);
  }

  expect(DocJobSchema.parse({ path: "a.md", commentId: "c1", intent: "ask" })).toEqual({
    path: "a.md",
    commentId: "c1",
    intent: "ask",
  });
  expect(
    DocJobSchema.parse({
      path: ".cycle/docs/doc-1/a.md",
      commentId: "c1",
      intent: "edit",
      documentId: "doc-1",
      version: 2,
    }),
  ).toEqual({
    path: ".cycle/docs/doc-1/a.md",
    commentId: "c1",
    intent: "edit",
    documentId: "doc-1",
    version: 2,
  });
  expect(
    DocJobSchema.safeParse({
      path: ".cycle/docs/doc-1/a.md",
      commentId: "c1",
      intent: "edit",
      documentId: "",
    }).success,
  ).toBe(false);
  expect(
    DocJobSchema.safeParse({
      path: ".cycle/docs/doc-1/a.md",
      commentId: "c1",
      intent: "edit",
      documentId: "doc-1",
      version: 0,
    }).success,
  ).toBe(false);
});

test("loop/tickets/create and loop/tickets/update schemas validate params and results", () => {
  expect(LOOP_TICKETS_CREATE).toBe("loop/tickets/create");
  expect(LOOP_TICKETS_UPDATE).toBe("loop/tickets/update");

  const actor = { actor: "alice", actorKind: "desktop" as const };
  expect(
    LoopTicketsCreateParamsSchema.parse({ project: "CYC", title: "  Hello  ", ...actor }),
  ).toEqual({
    project: "CYC",
    title: "Hello",
    body: "",
    type: "Feature",
    ...actor,
  });
  for (const type of ["Feature", "Bug", "Design", "Research"]) {
    expect(
      LoopTicketsCreateParamsSchema.safeParse({ project: "CYC", title: "t", type, ...actor })
        .success,
    ).toBe(true);
  }
  expect(
    LoopTicketsCreateParamsSchema.safeParse({ project: "CYC", title: "t", type: "Epic", ...actor })
      .success,
  ).toBe(false);
  expect(
    LoopTicketsCreateParamsSchema.safeParse({ project: "CYC", title: "   ", ...actor }).success,
  ).toBe(false);
  expect(
    LoopTicketsCreateParamsSchema.safeParse({
      project: "CYC",
      title: "t",
      priority: "urgent",
      idempotencyKey: "req-1",
      body: "a".repeat(60_000),
      ...actor,
    }).success,
  ).toBe(true);
  expect(
    LoopTicketsCreateParamsSchema.safeParse({
      project: "CYC",
      title: "t",
      priority: "p0",
      ...actor,
    }).success,
  ).toBe(false);
  expect(LoopTicketsCreateResultSchema.safeParse({ status: "ok", key: "CYC-1" }).success).toBe(
    true,
  );
  expect(
    LoopTicketsCreateResultSchema.safeParse({ status: "failed", reason: "offline" }).success,
  ).toBe(true);

  const upd = {
    project: "CYC",
    key: "CYC-1",
    expectedUpdatedAt: "2026-12-09T09:00:00.000Z",
    ...actor,
  };
  expect(LoopTicketsUpdateParamsSchema.safeParse({ ...upd, title: "New" }).success).toBe(true);
  expect(LoopTicketsUpdateParamsSchema.safeParse({ ...upd, body: "" }).success).toBe(true);
  expect(LoopTicketsUpdateParamsSchema.safeParse({ ...upd, priority: null }).success).toBe(true);
  expect(LoopTicketsUpdateParamsSchema.safeParse(upd).success).toBe(false);
  expect(LoopTicketsUpdateParamsSchema.safeParse({ ...upd, title: "   " }).success).toBe(false);
  expect(
    LoopTicketsUpdateParamsSchema.safeParse({
      project: "CYC",
      key: "CYC-1",
      title: "New",
      ...actor,
    }).success,
  ).toBe(false);
  expect(
    LoopTicketsUpdateResultSchema.safeParse({
      status: "ok",
      key: "CYC-1",
      updatedAt: "2026-12-09T10:00:00.000Z",
    }).success,
  ).toBe(true);
  expect(
    LoopTicketsUpdateResultSchema.safeParse({ status: "failed", reason: "conflict" }).success,
  ).toBe(true);
  expect(
    LoopTicketsUpdateResultSchema.safeParse({ status: "failed", reason: "not_allowed" }).success,
  ).toBe(true);

  expect(
    LoopTicketDetailSchema.safeParse({
      identifier: "CYC-2",
      title: "t",
      priority: null,
      column: "Backlog",
      actions: [],
      chat: "new",
      body: "",
      acceptance: [],
      links: [],
      updatedAt: "2026-12-09T09:00:00.000Z",
      legacyDocuments: [
        { id: 10, title: "Spec", version: 2, locked: true, archived: false },
        { id: 11, title: "Old", version: 0, locked: false, archived: true },
      ],
    }).success,
  ).toBe(true);

  expect(
    LoopTicketChangeRecordSchema.safeParse({
      kind: "created",
      project: "infra.CYC",
      key: "CYC-10",
      title: "New ticket",
      changedFields: ["title", "type"],
      type: "Feature",
    }).success,
  ).toBe(true);
  expect(
    LoopTicketChangeRecordSchema.safeParse({
      kind: "updated",
      project: "infra.CYC",
      key: "CYC-10",
      title: "Renamed ticket",
      previousTitle: "New ticket",
      changedFields: ["title"],
    }).success,
  ).toBe(true);
  expect(
    LoopTicketChangeRecordSchema.safeParse({
      kind: "deleted",
      project: "infra.CYC",
      key: "CYC-10",
      title: "Bad",
      changedFields: ["title"],
    }).success,
  ).toBe(false);

  expect(TICKET_CHANGED).toBe("_cycle/tickets/changed");
  expect(NOTIFICATIONS.ticketChanged).toBe(TICKET_CHANGED);
  expect(
    TicketChangedSchema.safeParse({
      sessionId: "s-1",
      kind: "updated",
      project: "infra.CYC",
      key: "CYC-10",
      title: "Renamed ticket",
      previousTitle: "New ticket",
      changedFields: ["title"],
    }).success,
  ).toBe(true);
  expect(
    TicketChangedSchema.safeParse({
      sessionId: "",
      kind: "created",
      project: "infra.CYC",
      key: "CYC-10",
      title: "New",
      changedFields: ["title"],
    }).success,
  ).toBe(false);
  expect(TICKET_WRITE_FAILED).toBe("_cycle/tickets/write_failed");
  expect(NOTIFICATIONS.ticketWriteFailed).toBe(TICKET_WRITE_FAILED);
  expect(TicketWriteFailedSchema.safeParse({ sessionId: "s-1", action: "create" }).success).toBe(
    true,
  );
  expect(TicketWriteFailedSchema.safeParse({ sessionId: "s-1", action: "update" }).success).toBe(
    true,
  );
  expect(TicketWriteFailedSchema.safeParse({ sessionId: "", action: "create" }).success).toBe(
    false,
  );
  expect(TicketWriteFailedSchema.safeParse({ sessionId: "s-1", action: "delete" }).success).toBe(
    false,
  );
  expect(
    SessionOriginSchema.safeParse({ kind: "project_chat", project: "infra.CYC" }).success,
  ).toBe(true);
  expect(SessionOriginSchema.safeParse({ kind: "project_chat", project: "" }).success).toBe(false);
  expect(
    SessionOriginSchema.safeParse({
      kind: "ticket_chat",
      project: "infra.CYC",
      ticket: "CYC-650",
    }).success,
  ).toBe(true);
  expect(
    SessionOriginSchema.safeParse({ kind: "ticket_chat", project: "infra.CYC", ticket: "" })
      .success,
  ).toBe(false);
  expect(
    SessionOriginSchema.safeParse({ kind: "ticket_chat", project: "", ticket: "CYC-650" }).success,
  ).toBe(false);
});

test("loop/ticket/agent/set schema validates params, results, card agent, and ticket detail availableAgents", () => {
  expect(LOOP_TICKET_AGENT_SET).toBe("loop/ticket/agent/set");
  const actor = { actor: "alice", actorKind: "desktop" as const };
  expect(
    LoopTicketAgentSetParamsSchema.parse({
      project: "infra.CYC",
      key: "CYC-655",
      agent: "  claude  ",
      ...actor,
    }),
  ).toEqual({
    project: "infra.CYC",
    key: "CYC-655",
    agent: "claude",
    ...actor,
  });
  expect(
    LoopTicketAgentSetParamsSchema.safeParse({
      project: "infra.CYC",
      key: "CYC-655",
      agent: null,
      ...actor,
    }).success,
  ).toBe(true);
  expect(
    LoopTicketAgentSetParamsSchema.safeParse({
      project: "infra.CYC",
      key: "CYC-655",
      agent: "   ",
      ...actor,
    }).success,
  ).toBe(false);
  expect(
    LoopTicketAgentSetParamsSchema.safeParse({
      project: "infra.CYC",
      key: "CYC-655",
      agent: "claude",
    }).success,
  ).toBe(false);

  expect(
    LoopTicketAgentSetResultSchema.safeParse({ status: "ok", key: "CYC-655", agent: "claude" })
      .success,
  ).toBe(true);
  expect(
    LoopTicketAgentSetResultSchema.safeParse({ status: "ok", key: "CYC-655", agent: null }).success,
  ).toBe(true);
  expect(
    LoopTicketAgentSetResultSchema.safeParse({
      status: "failed",
      reason: "not_allowed",
      message: "Backlog or Todo only",
    }).success,
  ).toBe(true);
  expect(
    LoopTicketAgentSetResultSchema.safeParse({
      status: "failed",
      reason: "agent_unavailable",
      message: "codex is unavailable",
    }).success,
  ).toBe(true);
  expect(
    LoopTicketAgentSetResultSchema.safeParse({
      status: "failed",
      reason: "unknown_reason",
    }).success,
  ).toBe(false);

  expect(
    LoopCardSchema.safeParse({
      key: "CYC-655",
      title: "t",
      type: null,
      priority: null,
      labels: [],
      pendingReason: null,
      phase: null,
      agent: "claude",
    }).success,
  ).toBe(true);
  expect(
    LoopTicketDetailSchema.safeParse({
      identifier: "CYC-655",
      title: "t",
      priority: null,
      column: "Backlog",
      actions: [],
      chat: "new",
      body: "",
      acceptance: [],
      links: [],
      agent: null,
      availableAgents: [
        { id: "claude", name: "Claude Code" },
        { id: "agy", name: "Antigravity" },
      ],
    }).success,
  ).toBe(true);
});

test("ticket document link schemas validate params, results, and gateway errors", () => {
  expect(LOOP_TICKET_DOCUMENTS_LIST).toBe("loop/ticket/documents/list");
  expect(LOOP_TICKET_DOCUMENTS_ATTACH).toBe("loop/ticket/documents/attach");
  expect(LOOP_TICKET_DOCUMENTS_DETACH).toBe("loop/ticket/documents/detach");
  expect(LOOP_DOCUMENT_TICKETS_LIST).toBe("loop/document/tickets/list");
  expect(LOOP_TICKET_DOCUMENTS_CREATE).toBe("loop/ticket/documents/create");

  expect(LoopTicketDocumentsListParamsSchema.parse({ project: "CYC", key: "CYC-653" })).toEqual({
    project: "CYC",
    key: "CYC-653",
  });
  expect(
    LoopTicketDocumentsListParamsSchema.safeParse({ project: "", key: "CYC-653" }).success,
  ).toBe(false);
  expect(LoopTicketDocumentsListParamsSchema.safeParse({ project: "CYC", key: "" }).success).toBe(
    false,
  );

  expect(
    LoopTicketDocumentsAttachParamsSchema.parse({
      project: "CYC",
      key: "CYC-653",
      documentId: "  doc-1  ",
    }),
  ).toEqual({ project: "CYC", key: "CYC-653", documentId: "doc-1" });
  expect(
    LoopTicketDocumentsAttachParamsSchema.safeParse({
      project: "CYC",
      key: "CYC-653",
      documentId: "   ",
    }).success,
  ).toBe(false);

  expect(
    LoopTicketDocumentsDetachParamsSchema.parse({
      project: "CYC",
      key: "CYC-653",
      documentId: "doc-1",
    }),
  ).toEqual({ project: "CYC", key: "CYC-653", documentId: "doc-1" });
  expect(
    LoopTicketDocumentsDetachParamsSchema.safeParse({
      project: "CYC",
      key: "CYC-653",
      documentId: "",
    }).success,
  ).toBe(false);

  expect(
    LoopDocumentTicketsListParamsSchema.parse({ project: "CYC", documentId: "doc-1" }),
  ).toEqual({ project: "CYC", documentId: "doc-1" });
  expect(
    LoopDocumentTicketsListParamsSchema.safeParse({ project: "CYC", documentId: "" }).success,
  ).toBe(false);

  expect(
    LoopTicketDocumentsCreateParamsSchema.parse({
      project: "CYC",
      key: "CYC-653",
      path: "  spec.md  ",
      content: "# Spec\n",
    }),
  ).toEqual({
    project: "CYC",
    key: "CYC-653",
    path: "spec.md",
    content: "# Spec\n",
  });
  expect(
    LoopTicketDocumentsCreateParamsSchema.parse({
      project: "CYC",
      key: "CYC-653",
      path: "notes/spec.md",
      content: "aGVsbG8=",
      encoding: "base64",
      contentType: "text/markdown; charset=utf-8",
    }),
  ).toEqual({
    project: "CYC",
    key: "CYC-653",
    path: "notes/spec.md",
    content: "aGVsbG8=",
    encoding: "base64",
    contentType: "text/markdown; charset=utf-8",
  });
  for (const bad of [
    { project: "CYC", key: "CYC-653", path: "   ", content: "" },
    { project: "CYC", key: "CYC-653", path: "spec.md" },
    { project: "CYC", key: "CYC-653", path: "spec.md", content: "", encoding: "hex" },
    { project: "CYC", key: "CYC-653", path: "spec.md", content: "", contentType: "" },
  ]) {
    expect(LoopTicketDocumentsCreateParamsSchema.safeParse(bad).success).toBe(false);
  }

  const docRecord = {
    id: "doc-1",
    projectKey: "infra.CYC",
    path: "tickets/CYC-653/spec.md",
    createdBy: "u-1",
    createdAt: "2026-12-10T00:00:00.000Z",
    latestVersion: 1,
  };
  const versionRecord = {
    documentId: "doc-1",
    version: 1,
    size: 7,
    sha256: "abc123",
    contentType: "text/markdown; charset=utf-8",
    createdBy: "u-1",
    sessionId: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    via: "desktop",
  };
  const linkRecord = {
    projectKey: "infra.CYC",
    ticketKey: "CYC-653",
    documentId: "doc-1",
    createdBy: "u-1",
    createdAt: "2026-12-10T00:01:00.000Z",
  };
  const ticketDoc = {
    ...docRecord,
    linkedBy: "u-1",
    linkedAt: "2026-12-10T00:01:00.000Z",
  };

  expect(LoopDocumentRecordSchema.parse(docRecord)).toEqual(docRecord);
  expect(LoopDocumentVersionRecordSchema.parse(versionRecord)).toEqual(versionRecord);
  expect(LoopDocumentTicketLinkSchema.parse(linkRecord)).toEqual(linkRecord);
  expect(LoopTicketDocumentSchema.parse(ticketDoc)).toEqual(ticketDoc);
  expect(LoopTicketDocumentsListResultSchema.parse({ documents: [ticketDoc] })).toEqual({
    documents: [ticketDoc],
  });
  expect(
    LoopTicketDocumentsAttachResultSchema.parse({ link: linkRecord, document: docRecord }),
  ).toEqual({ link: linkRecord, document: docRecord });
  expect(LoopTicketDocumentsDetachResultSchema.parse({ detached: true })).toEqual({
    detached: true,
  });
  expect(LoopDocumentTicketsListResultSchema.parse({ tickets: [linkRecord] })).toEqual({
    tickets: [linkRecord],
  });
  expect(
    LoopTicketDocumentsCreateResultSchema.parse({
      document: docRecord,
      version: versionRecord,
      link: linkRecord,
    }),
  ).toEqual({
    document: docRecord,
    version: versionRecord,
    link: linkRecord,
  });

  expect(
    LoopTicketDocumentErrorSchema.parse({ error: "path_conflict", message: "already exists" }),
  ).toEqual({ error: "path_conflict", message: "already exists" });
  expect(LoopTicketDocumentErrorSchema.parse({ error: "not_found" })).toEqual({
    error: "not_found",
  });
  expect(LoopTicketDocumentErrorSchema.safeParse({ error: "" }).success).toBe(false);
});

test("ticket document pin schemas, approve readiness reasons, and docUpdatedAfterPin flag", () => {
  const pin = {
    projectKey: "infra.CYC",
    ticketKey: "CYC-654",
    documentId: "doc-1",
    path: "docs/spec.md",
    pinnedVersion: 2,
    latestVersion: 3,
    updatedAfterPin: true,
    pinnedBy: "u-1",
    pinnedAt: "2026-12-10T00:05:00.000Z",
  };
  expect(LoopTicketDocumentPinSchema.parse(pin)).toEqual(pin);
  expect(LoopTicketDocumentPinSchema.safeParse({ ...pin, pinnedVersion: 0 }).success).toBe(false);
  expect(LoopTicketDocumentPinInputSchema.parse({ documentId: " doc-1 ", version: 2 })).toEqual({
    documentId: "doc-1",
    version: 2,
  });
  expect(
    LoopTicketDocumentPinInputSchema.safeParse({ documentId: "doc-1", version: 0 }).success,
  ).toBe(false);
  expect(LoopTicketDocumentPinsListResultSchema.parse({ pins: [pin] })).toEqual({ pins: [pin] });
  expect(LoopTicketDocumentPinsReleaseResultSchema.parse({ released: 2 })).toEqual({ released: 2 });
  expect(LoopTicketDocumentPinsReleaseResultSchema.safeParse({ released: -1 }).success).toBe(false);

  const pinnedContent = {
    pin,
    document: {
      id: "doc-1",
      projectKey: "infra.CYC",
      path: "docs/spec.md",
      createdBy: "u-1",
      createdAt: "2026-12-10T00:00:00.000Z",
      latestVersion: 3,
    },
    version: {
      documentId: "doc-1",
      version: 2,
      size: 9,
      sha256: "abc",
      contentType: "text/markdown",
      createdBy: "u-1",
      sessionId: null,
      createdAt: "2026-12-10T00:04:00.000Z",
      via: "api",
    },
    encoding: "utf8" as const,
    content: "# Spec v2",
  };
  expect(LoopTicketDocumentContentResultSchema.parse(pinnedContent)).toEqual(pinnedContent);
  expect(
    LoopTicketDocumentContentResultSchema.safeParse({ ...pinnedContent, encoding: "ascii" })
      .success,
  ).toBe(false);

  expect(LoopApproveReadinessReasonSchema.parse("missing_priority")).toBe("missing_priority");
  expect(LoopApproveReadinessReasonSchema.parse("missing_criteria")).toBe("missing_criteria");
  expect(LoopApproveReadinessReasonSchema.safeParse("other").success).toBe(false);

  expect(LoopFailReasonSchema.parse("missing_priority")).toBe("missing_priority");
  expect(LoopFailReasonSchema.parse("missing_criteria")).toBe("missing_criteria");
  expect(LoopFailReasonSchema.parse("pin_failed")).toBe("pin_failed");

  expect(
    LoopTicketResultSchema.parse({
      key: "CYC-654",
      status: "failed",
      reason: "missing_priority",
      missing: ["missing_priority", "missing_criteria"],
      message: "missing priority and criteria",
    }),
  ).toEqual({
    key: "CYC-654",
    status: "failed",
    reason: "missing_priority",
    missing: ["missing_priority", "missing_criteria"],
    message: "missing priority and criteria",
  });

  const cardWithFlag = LoopCardSchema.parse({
    key: "CYC-654",
    title: "Confirm and schedule",
    type: "Feature",
    priority: "high",
    pendingReason: null,
    labels: [],
    phase: null,
    documents: [
      {
        id: "doc-1",
        projectKey: "infra.CYC",
        path: "tickets/CYC-654/spec.md",
        createdBy: "u1",
        createdAt: "2026-12-10T00:00:00.000Z",
        latestVersion: 2,
        linkedBy: "u1",
        linkedAt: "2026-12-10T00:00:00.000Z",
        pinnedVersion: 1,
        updatedAfterPin: true,
      },
    ],
    criteriaCount: 2,
    readiness: { ok: true, missing: [] },
    docUpdatedAfterPin: true,
  });
  expect(cardWithFlag.docUpdatedAfterPin).toBe(true);
  expect(cardWithFlag.criteriaCount).toBe(2);
  expect(cardWithFlag.readiness).toEqual({ ok: true, missing: [] });
  expect(cardWithFlag.documents).toHaveLength(1);

  expect(
    LoopApproveReadinessSchema.parse({
      ok: false,
      missing: ["missing_priority", "missing_criteria"],
    }),
  ).toEqual({ ok: false, missing: ["missing_priority", "missing_criteria"] });
  expect(LoopApproveReadinessSchema.safeParse({ ok: false, missing: ["other"] }).success).toBe(
    false,
  );

  const detailWithPins = LoopTicketDetailSchema.parse({
    identifier: "CYC-654",
    title: "Confirm and schedule",
    column: "Todo",
    body: "",
    priority: "high",
    actions: [],
    chat: "none",
    acceptance: [],
    links: [],
    documents: cardWithFlag.documents,
    documentPins: [pin],
    docUpdatedAfterPin: true,
    readiness: { ok: false, missing: ["missing_criteria"] },
  });
  expect(detailWithPins.docUpdatedAfterPin).toBe(true);
  expect(detailWithPins.documentPins).toEqual([pin]);
  expect(detailWithPins.documents).toEqual(cardWithFlag.documents);
  expect(detailWithPins.readiness).toEqual({ ok: false, missing: ["missing_criteria"] });
});

test("loop/graph/validate schemas validate params and results", () => {
  expect(LOOP_GRAPH_VALIDATE).toBe("loop/graph/validate");

  expect(LoopGraphValidateParamsSchema.safeParse({ project: "CYC", json: "[]" }).success).toBe(
    true,
  );
  expect(LoopGraphValidateParamsSchema.safeParse({ project: "CYC", nodes: [] }).success).toBe(true);
  expect(
    LoopGraphValidateParamsSchema.safeParse({
      project: "CYC",
      nodes: [{ id: "n1", title: "Step 1", goal: "Do it", verify: ["bun run check"] }],
    }).success,
  ).toBe(true);
  expect(LoopGraphValidateParamsSchema.safeParse({ project: "CYC" }).success).toBe(false);
  expect(
    LoopGraphValidateParamsSchema.safeParse({ project: "CYC", json: "[]", nodes: [] }).success,
  ).toBe(false);
  expect(LoopGraphValidateParamsSchema.safeParse({ project: "", json: "[]" }).success).toBe(false);

  const spec = LoopGraphNodeSpecSchema.parse({
    id: "  n1  ",
    title: "Step 1",
    goal: "Do it",
    verify: ["bun run check"],
  });
  expect(spec).toEqual({
    id: "n1",
    title: "Step 1",
    goal: "Do it",
    dependsOn: [],
    filesHint: [],
    verify: ["bun run check"],
  });
  expect(LoopGraphValidateResultSchema.safeParse({ ok: true, nodes: [spec] }).success).toBe(true);
  expect(LoopGraphValidateResultSchema.safeParse({ ok: true, nodes: [] }).success).toBe(false);
  expect(
    LoopGraphValidateResultSchema.safeParse({ ok: false, reasons: ["cycle detected"] }).success,
  ).toBe(true);
  expect(LoopGraphValidateResultSchema.safeParse({ ok: false, reasons: [] }).success).toBe(false);
});

test("loop/session/get and loop/session/permission/answer schemas validate params and results", () => {
  expect(LOOP_SESSION_GET).toBe("loop/session/get");
  expect(LOOP_SESSION_PERMISSION_ANSWER).toBe("loop/session/permission/answer");

  const parsedGet = LoopSessionGetParamsSchema.parse({ project: "infra.CYC", sessionId: "s-1" });
  expect(parsedGet).toEqual({ project: "infra.CYC", sessionId: "s-1", limit: 100 });
  expect(
    LoopSessionGetParamsSchema.safeParse({ project: "infra.CYC", sessionId: "s-1", limit: 201 })
      .success,
  ).toBe(false);
  expect(LoopSessionGetParamsSchema.safeParse({ project: "", sessionId: "s-1" }).success).toBe(
    false,
  );
  expect(
    LoopSessionGetParamsSchema.safeParse({ project: "infra.CYC", sessionId: "" }).success,
  ).toBe(false);

  for (const state of ["active", "waiting", "idle", "ended"])
    expect(LoopSessionStateSchema.safeParse(state).success).toBe(true);
  expect(LoopSessionStateSchema.safeParse("unknown").success).toBe(false);

  const entry = LoopSessionEntrySchema.parse({
    seq: 1,
    kind: "assistant",
    text: "Working on it",
    at: "2026-12-11T00:00:00.000Z",
  });
  const pending = LoopPendingPermissionSchema.parse({
    requestId: "req-1",
    title: "Run curl https://example.com/",
    tool: "execute",
    command: "curl",
    role: "dev",
  });

  expect(
    LoopSessionGetResultSchema.safeParse({
      status: "ok",
      sessionId: "s-1",
      state: "waiting",
      entries: [entry],
      truncated: false,
      pendingPermissions: [pending],
    }).success,
  ).toBe(true);

  for (const reason of ["executor_offline", "session_not_found", "forbidden"]) {
    expect(LoopSessionReadFailReasonSchema.safeParse(reason).success).toBe(true);
    expect(LoopSessionGetResultSchema.safeParse({ status: "failed", reason }).success).toBe(true);
  }
  expect(LoopSessionGetResultSchema.safeParse({ status: "failed", reason: "other" }).success).toBe(
    false,
  );

  for (const decision of ["approve", "deny"]) {
    expect(LoopPermissionDecisionSchema.safeParse(decision).success).toBe(true);
    expect(
      LoopSessionPermissionAnswerParamsSchema.safeParse({
        project: "infra.CYC",
        sessionId: "s-1",
        requestId: "req-1",
        decision,
      }).success,
    ).toBe(true);
  }
  expect(
    LoopSessionPermissionAnswerParamsSchema.safeParse({
      project: "infra.CYC",
      sessionId: "s-1",
      requestId: "req-1",
      decision: "allow",
    }).success,
  ).toBe(false);

  expect(
    LoopSessionPermissionAnswerResultSchema.safeParse({
      status: "ok",
      sessionId: "s-1",
      requestId: "req-1",
      decision: "approve",
    }).success,
  ).toBe(true);

  for (const reason of [
    "already_answered",
    "session_ended",
    "executor_offline",
    "not_found",
    "forbidden",
  ]) {
    expect(LoopPermissionAnswerFailReasonSchema.safeParse(reason).success).toBe(true);
    expect(
      LoopSessionPermissionAnswerResultSchema.safeParse({ status: "failed", reason }).success,
    ).toBe(true);
  }
  expect(
    LoopSessionPermissionAnswerResultSchema.safeParse({ status: "failed", reason: "bogus" })
      .success,
  ).toBe(false);
});
