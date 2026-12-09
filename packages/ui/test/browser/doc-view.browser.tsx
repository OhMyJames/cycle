import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { DocRead, DocumentReadResult, FileContent } from "../../src/api.ts";
import { openSession } from "./mount.tsx";
import { openTab } from "./panel.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const SOURCE = "# Plan\n\nFirst paragraph here.\n\nSecond paragraph says this.\n";
const FILE: FileContent = {
  path: "doc.md",
  size: SOURCE.length,
  mtimeMs: 1,
  kind: "text",
  text: SOURCE,
  offset: 0,
  next: null,
};

const THREAD = {
  id: "t1",
  resolved: false,
  anchor: {
    startLine: 3,
    startColumn: 0,
    endLine: 3,
    endColumn: 21,
    quote: "First paragraph here.",
    lost: false,
  },
  comments: [
    {
      id: "c1",
      author: "Ann",
      authorKind: "human" as const,
      intent: "ask" as const,
      text: "Why first?",
      timestamp: "2026-11-30T10:00:00Z",
    },
    {
      id: "c2",
      author: "claude",
      authorKind: "agent" as const,
      text: "Because **it frames** the rest.",
      timestamp: "2026-11-30T10:01:00Z",
    },
  ],
};

const storedDoc = (version = 2, latestVersion = 2): DocumentReadResult => ({
  documentId: "doc-1",
  title: "Plan",
  path: "docs/plan.md",
  version,
  latestVersion,
  content: SOURCE,
  updatedAt: "2026-12-08T10:00:00.000Z",
  versions: [
    { version: 1, createdAt: "2026-12-07T09:00:00.000Z" },
    { version: 2, createdAt: "2026-12-08T10:00:00.000Z" },
  ],
});

const readStored = (threads: DocRead["threads"] = [], version = 2, latestVersion = 2): DocRead => ({
  path: "docs/plan.md",
  text: SOURCE,
  version: String(version),
  threads,
  documentId: "doc-1",
  documentVersion: version,
  latestVersion,
});

const mount = async (
  options: {
    document?: (version?: number) => Promise<DocumentReadResult>;
    doc?: (version?: number) => Promise<DocRead>;
    docs?: boolean;
    documentsRead?: boolean;
    comment?: () => Promise<{ commentId: string }>;
  } = {},
) => {
  const app = await openSession([], {
    fake: {
      capabilities: {
        queue: true,
        files: true,
        folders: true,
        fs: true,
        docs: options.docs ?? true,
        documentsRead: options.documentsRead ?? true,
      },
    },
    configure: (script) => {
      script.bridge.listFiles = async () => ({
        root: "/work",
        path: "",
        entries: [
          { name: "doc.md", kind: "file", size: 10 },
          { name: "notes.txt", kind: "file", size: 10 },
        ],
        truncated: false,
      });
      script.bridge.readFile = async (_e, _s, path) => {
        if (path === "notes.txt") return { ...FILE, path, text: "plain" };
        return FILE;
      };
      script.bridge.readDocument = async (_e, _documentId, version) =>
        (options.document ?? (async (v) => storedDoc(v ?? 2, 2)))(version);
      script.bridge.docReadStored = async (_e, documentId, version) => {
        script.calls.push(["docReadStored", documentId, version]);
        return (options.doc ?? (async (v) => readStored([THREAD], v ?? 2, 2)))(version);
      };
      script.bridge.docCommentStored = async (_e, comment) => {
        script.calls.push(["docCommentStored", comment]);
        return (options.comment ?? (async () => ({ commentId: "new" })))();
      };
    },
  });
  return app;
};

const panel = () => document.querySelector('[data-slot="side-panel"]') as HTMLElement;

const openStoredDoc = async (app: Awaited<ReturnType<typeof mount>>, version?: number) => {
  await act(async () => {
    app.store.requestStoredDoc("local", "doc-1", version);
  });
  await waitFor(() => expect(document.querySelector('[data-slot="doc-page"]')).not.toBeNull());
};

const select = (text: string) => {
  const root = document.querySelector('[data-slot="doc-markdown"]') as HTMLElement;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = (node as Text).data.indexOf(text);
    if (at >= 0) {
      act(() => window.getSelection()?.setBaseAndExtent(node, at, node, at + text.length));
      return;
    }
  }
  throw new Error(`"${text}" is not drawn`);
};

test("Files tab no longer offers repository sidecar comment entry point", async () => {
  const app = await mount();
  await openTab(app.user, "Files");
  await app.user.click(await within(panel()).findByRole("button", { name: "doc.md" }));
  await within(panel()).findByText("First paragraph here.");
  expect(within(panel()).queryByRole("button", { name: "Comment on this document" })).toBeNull();
});

test("the stored document is drawn on a sheet with its threads beside it and says how many are open", async () => {
  const app = await mount();
  await openStoredDoc(app);
  expect(await screen.findByText("1 open, 0 resolved")).toBeDefined();
  const rail = document.querySelector('[data-slot="doc-rail"]') as HTMLElement;
  expect(within(rail).getByText("Why first?")).toBeDefined();
  expect(within(rail).getByText("it frames").tagName).not.toBe("P");
  expect(app.script.calls).toContainEqual(["docReadStored", "doc-1", 2]);
});

test("a selection is offered for a comment once it has settled, and a question is sent with anchor and version", async () => {
  const app = await mount({ doc: async (v) => readStored([], v ?? 2, 2) });
  await openStoredDoc(app, 2);
  await screen.findByText("0 open, 0 resolved");
  expect(
    screen.getByText("Select text in the Artifact to ask about it, or to ask for a change."),
  ).toBeDefined();
  select("Second paragraph");
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
  await app.user.click(await screen.findByRole("button", { name: "Ask" }));
  const box = await screen.findByRole("textbox", { name: "Ask about this text" });
  await app.user.type(box, "What does this mean?{Enter}");
  await waitFor(() =>
    expect(app.script.calls.find(([name]) => name === "docCommentStored")).toBeDefined(),
  );
  expect(app.script.calls.find(([name]) => name === "docCommentStored")).toEqual([
    "docCommentStored",
    {
      documentId: "doc-1",
      version: 2,
      sessionId: "s1",
      intent: "ask",
      text: "What does this mean?",
      anchor: {
        startLine: 5,
        startColumn: 0,
        endLine: 5,
        endColumn: 16,
        quote: "Second paragraph",
      },
    },
  ]);
  expect(app.tracked()).toContainEqual(["doc_comment_sent", { intent: "ask" }]);
  expect(JSON.stringify(app.tracked())).not.toContain("What does this mean");
  expect(JSON.stringify(app.tracked())).not.toContain("Second paragraph");
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Ask about this text" })).toBeNull(),
  );
});

test("a request to change is the other button; Escape closes the box and not the page; IME Enter sends nothing", async () => {
  const app = await mount({ doc: async (v) => readStored([], v ?? 2, 2) });
  await openStoredDoc(app, 2);
  await screen.findByText("0 open, 0 resolved");
  select("First paragraph");
  await app.user.click(await screen.findByRole("button", { name: "Change" }));
  const box = await screen.findByRole("textbox", { name: "Say what to change" });
  box.focus();
  await app.user.type(box, "shorter");
  box.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(app.script.calls.find(([name]) => name === "docCommentStored")).toBeUndefined();
  await app.user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Say what to change" })).toBeNull(),
  );
  expect(document.querySelector('[data-slot="doc-page"]')).not.toBeNull();
});

test("a selection over two paragraphs says to stay within one, and offers nothing", async () => {
  const app = await mount({ doc: async (v) => readStored([], v ?? 2, 2) });
  await openStoredDoc(app, 2);
  await screen.findByText("0 open, 0 resolved");
  const root = document.querySelector('[data-slot="doc-markdown"]') as HTMLElement;
  const paragraphs = root.querySelectorAll("p");
  const first = paragraphs[0]?.firstChild as Text;
  const last = paragraphs[1]?.firstChild as Text;
  act(() => window.getSelection()?.setBaseAndExtent(first, 2, last, 5));
  expect(await screen.findByText("Select within one paragraph to comment")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
});

test("a thread whose text is gone says so", async () => {
  const waiting = {
    ...THREAD,
    comments: [THREAD.comments[0] as (typeof THREAD.comments)[0]],
  };
  const gone = {
    ...THREAD,
    id: "t2",
    anchor: { ...THREAD.anchor, startLine: 5, lost: true },
  };
  const app = await mount({ doc: async (v) => readStored([waiting, gone], v ?? 2, 2) });
  await openStoredDoc(app, 2);
  await screen.findByText("2 open, 0 resolved");
  expect(screen.getByText("The text this was about is no longer in the Artifact")).toBeDefined();
});

test("Back and Escape return to the session", async () => {
  const app = await mount();
  await openStoredDoc(app, 2);
  await screen.findByText("1 open, 0 resolved");
  await app.user.keyboard("{Escape}");
  await waitFor(() => expect(document.querySelector('[data-slot="doc-page"]')).toBeNull());
});

test("the end of the agent turn on a cloud comment reads the document again and tracks outcome", async () => {
  const app = await mount({ doc: async (v) => readStored([], v ?? 2, 2) });
  await openStoredDoc(app, 2);
  await screen.findByText("0 open, 0 resolved");
  select("Second paragraph");
  await app.user.click(await screen.findByRole("button", { name: "Change" }));
  await app.user.type(
    await screen.findByRole("textbox", { name: "Say what to change" }),
    "shorter{Enter}",
  );
  await waitFor(() =>
    expect(app.tracked()).toContainEqual(["doc_comment_sent", { intent: "edit" }]),
  );
  const readsBefore = app.script.calls.filter(([name]) => name === "docReadStored").length;
  await act(() =>
    app.script.emit({
      type: "doc-changed",
      locationId: "local",
      documentId: "doc-1",
      version: 3,
      comment: { commentId: "new", outcome: "edited" },
    }),
  );
  await waitFor(() =>
    expect(app.script.calls.filter(([name]) => name === "docReadStored").length).toBeGreaterThan(
      readsBefore,
    ),
  );
  expect(app.tracked()).toContainEqual(["doc_comment_done", { intent: "edit", outcome: "edited" }]);
});

test("stored cloud document preserves input on failure, disables on signed-out, historical version, and missing documentsRead capability", async () => {
  let failNext: Error | undefined = new Error("[unavailable] Cloud store unreachable");
  const app = await mount({
    comment: async () => {
      if (failNext !== undefined) throw failNext;
      return { commentId: "c-cloud" };
    },
  });

  await openStoredDoc(app, 2);
  expect(await screen.findByText("1 open, 0 resolved")).toBeDefined();

  select("Second paragraph");
  await app.user.click(await screen.findByRole("button", { name: "Ask" }));
  const box = (await screen.findByRole("textbox", {
    name: "Ask about this text",
  })) as HTMLTextAreaElement;
  await app.user.type(box, "Keep this draft{Enter}");
  expect(
    await screen.findByText("Artifact storage is unavailable right now. Try again later."),
  ).toBeDefined();
  expect(box.value).toBe("Keep this draft");

  failNext = undefined;
  await app.user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Ask about this text" })).toBeNull(),
  );
  expect(app.tracked()).toContainEqual(["doc_comment_sent", { intent: "ask" }]);

  await openStoredDoc(app, 1);
  expect(await screen.findByText("Viewing an older version")).toBeDefined();
  expect(app.script.calls).toContainEqual(["docReadStored", "doc-1", 1]);
  select("Second paragraph");
  await new Promise((r) => setTimeout(r, 320));
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();

  await openStoredDoc(app, 2);
  await act(() =>
    app.script.emit({
      type: "account",
      account: { state: "signed-out", open: true, signingIn: false },
    }),
  );
  expect(await screen.findByText("Sign in to comment")).toBeDefined();
  expect(screen.getByText("Sign in to Cycle Cloud to comment on this Artifact.")).toBeDefined();
  select("Second paragraph");
  await new Promise((r) => setTimeout(r, 320));
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();

  cleanup();
  const oldDaemon = await mount({ documentsRead: false });
  await openStoredDoc(oldDaemon, 2);
  expect(await screen.findByText("Comments unavailable")).toBeDefined();
});
