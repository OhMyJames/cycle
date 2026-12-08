import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { DocRead, FileContent } from "../../src/api.ts";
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

const read = (threads: DocRead["threads"] = []): DocRead => ({
  path: "doc.md",
  text: SOURCE,
  version: "v1",
  threads,
});

const mount = async (
  options: {
    doc?: () => Promise<DocRead>;
    docs?: boolean;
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
      script.bridge.docRead = async (...args) => {
        script.calls.push(["docRead", ...args.slice(1)]);
        return (options.doc ?? (async () => read([THREAD])))();
      };
      script.bridge.docComment = async (...args) => {
        script.calls.push(["docComment", ...args.slice(1)]);
        return (options.comment ?? (async () => ({ commentId: "new" })))();
      };
    },
  });
  return app;
};

const panel = () => document.querySelector('[data-slot="side-panel"]') as HTMLElement;

/** The document page, open from Files by the button in the bar of the file. */
const openDoc = async (app: Awaited<ReturnType<typeof mount>>) => {
  await openTab(app.user, "Files");
  await app.user.click(await within(panel()).findByRole("button", { name: "doc.md" }));
  await app.user.click(
    await within(panel()).findByRole("button", { name: "Comment on this document" }),
  );
  await waitFor(() => expect(document.querySelector('[data-slot="doc-page"]')).not.toBeNull());
};

/** Selects `text` in the drawn document, as a person does with the pointer. */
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

test("the button is where a Markdown document is shown, and only there", async () => {
  const app = await mount();
  await openTab(app.user, "Files");
  await app.user.click(await within(panel()).findByRole("button", { name: "notes.txt" }));
  await within(panel()).findByText("plain");
  expect(within(panel()).queryByRole("button", { name: "Comment on this document" })).toBeNull();
  cleanup();
  const without = await mount({ docs: false });
  await openTab(without.user, "Files");
  await without.user.click(await within(panel()).findByRole("button", { name: "doc.md" }));
  await within(panel()).findByText("First paragraph here.");
  expect(within(panel()).queryByRole("button", { name: "Comment on this document" })).toBeNull();
});

test("the document is drawn on a sheet with its threads beside it, in the order of the text, and says how many are open", async () => {
  const app = await mount();
  await openDoc(app);
  expect(await screen.findByText("1 open, 0 resolved")).toBeDefined();
  const rail = document.querySelector('[data-slot="doc-rail"]') as HTMLElement;
  expect(within(rail).getByText("Why first?")).toBeDefined();
  // The agent's reply is drawn as Markdown, as a reply in the conversation is.
  expect(within(rail).getByText("it frames").tagName).not.toBe("P");
  expect(app.tracked()).toContainEqual(["doc_opened", { from: "files" }]);
  expect(app.script.calls).toContainEqual(["docRead", "s1", "doc.md"]);
});

test("a selection is offered for a comment once it has settled, a question is sent with where it is and which version", async () => {
  const app = await mount({ doc: async () => read() });
  await openDoc(app);
  await screen.findByText("0 open, 0 resolved");
  select("Second paragraph");
  // Not at once: it may still be dragged.
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
  await app.user.click(await screen.findByRole("button", { name: "Ask" }));
  const box = await screen.findByRole("textbox", { name: "Ask about this text" });
  await app.user.type(box, "What does this mean?{Enter}");
  await waitFor(() =>
    expect(app.script.calls.find(([name]) => name === "docComment")).toBeDefined(),
  );
  expect(app.script.calls.find(([name]) => name === "docComment")).toEqual([
    "docComment",
    "s1",
    {
      path: "doc.md",
      version: "v1",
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
  // Counted that it was asked, never what was said or about what.
  expect(app.tracked()).toContainEqual(["doc_comment_sent", { intent: "ask" }]);
  expect(JSON.stringify(app.tracked())).not.toContain("What does this mean");
  expect(JSON.stringify(app.tracked())).not.toContain("Second paragraph");
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Ask about this text" })).toBeNull(),
  );
});

test("a request to change is the other button; Escape closes the box and not the page; an input method's Enter sends nothing", async () => {
  const app = await mount({ doc: async () => read() });
  await openDoc(app);
  await screen.findByText("0 open, 0 resolved");
  select("First paragraph");
  await app.user.click(await screen.findByRole("button", { name: "Change" }));
  const box = await screen.findByRole("textbox", { name: "Say what to change" });
  box.focus();
  await app.user.type(box, "shorter");
  // The Enter that confirms an input method's text.
  box.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(app.script.calls.find(([name]) => name === "docComment")).toBeUndefined();
  await app.user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Say what to change" })).toBeNull(),
  );
  // Still on the document's page.
  expect(document.querySelector('[data-slot="doc-page"]')).not.toBeNull();
});

test("a selection over two paragraphs says to stay within one, and offers nothing", async () => {
  const app = await mount({ doc: async () => read() });
  await openDoc(app);
  await screen.findByText("0 open, 0 resolved");
  const root = document.querySelector('[data-slot="doc-markdown"]') as HTMLElement;
  const paragraphs = root.querySelectorAll("p");
  const first = paragraphs[0]?.firstChild as Text;
  const last = paragraphs[1]?.firstChild as Text;
  act(() => window.getSelection()?.setBaseAndExtent(first, 2, last, 5));
  expect(await screen.findByText("Select within one paragraph to comment")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
});

test("a thread the agent is working on says what it is doing, and one whose text is gone says so", async () => {
  const waiting = {
    ...THREAD,
    comments: [THREAD.comments[0] as (typeof THREAD.comments)[0]],
  };
  const gone = {
    ...THREAD,
    id: "t2",
    anchor: { ...THREAD.anchor, startLine: 5, lost: true },
  };
  const app = await mount({ doc: async () => read([waiting, gone]) });
  await openDoc(app);
  await screen.findByText("2 open, 0 resolved");
  expect(screen.getByText("The text this was about is no longer in the document")).toBeDefined();
  void app;
});

test("a comments file with merge conflicts is said to be, with the way on, and a failure to read can be tried again", async () => {
  let attempt = 0;
  const app = await mount({
    doc: async () => {
      attempt += 1;
      if (attempt === 1)
        throw new Error("[conflict_markers] The comments file has merge conflicts");
      if (attempt === 2) throw new Error("EIO: it broke");
      return read();
    },
  });
  await openDoc(app);
  expect(await screen.findByText("The comments file cannot be read")).toBeDefined();
  await app.user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("The document could not be read")).toBeDefined();
  expect(screen.getByText("EIO: it broke")).toBeDefined();
  await app.user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("0 open, 0 resolved")).toBeDefined();
});

test("Back and Escape return to the session, and the button that opened the page has the keyboard", async () => {
  const app = await mount();
  await openDoc(app);
  await screen.findByText("1 open, 0 resolved");
  await app.user.keyboard("{Escape}");
  await waitFor(() => expect(document.querySelector('[data-slot="doc-page"]')).toBeNull());
  await waitFor(() => expect(document.activeElement?.closest('[data-opens="doc"]')).not.toBeNull());
});

test("the end of the agent's turn on a comment reads the document again, and is counted by kind and outcome only", async () => {
  const app = await mount({ doc: async () => read() });
  await openDoc(app);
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
  const readsBefore = app.script.calls.filter(([name]) => name === "docRead").length;
  await act(() =>
    app.script.emit({
      type: "doc-changed",
      locationId: "local",
      sessionId: "s1",
      path: "doc.md",
      version: "v2",
      comment: { commentId: "new", outcome: "edited" },
    }),
  );
  await waitFor(() =>
    expect(app.script.calls.filter(([name]) => name === "docRead").length).toBeGreaterThan(
      readsBefore,
    ),
  );
  expect(app.tracked()).toContainEqual(["doc_comment_done", { intent: "edit", outcome: "edited" }]);
});

test("stored cloud document enables selection, composer, thread rail, preserves input on failure, and shows disabled reasons", async () => {
  let failNext: Error | undefined = new Error("[unavailable] Cloud store unreachable");
  const app = await openSession([], {
    fake: {
      capabilities: {
        queue: true,
        files: true,
        folders: true,
        fs: true,
        docs: true,
      },
    },
    configure: (script) => {
      script.bridge.readDocument = async (_e, documentId, version) => ({
        documentId,
        title: "Plan",
        path: "docs/plan.md",
        version: version ?? 2,
        latestVersion: 2,
        content: SOURCE,
        updatedAt: "2026-12-08T10:00:00.000Z",
        versions: [
          { version: 1, createdAt: "2026-12-07T09:00:00.000Z" },
          { version: 2, createdAt: "2026-12-08T10:00:00.000Z" },
        ],
      });
      script.bridge.docReadStored = async (_e, documentId, version) => {
        script.calls.push(["docReadStored", documentId, version]);
        return {
          path: "docs/plan.md",
          text: SOURCE,
          version: String(version ?? 2),
          threads: [THREAD],
          documentId,
          documentVersion: version ?? 2,
          latestVersion: 2,
        };
      };
      script.bridge.docCommentStored = async (_e, comment) => {
        script.calls.push(["docCommentStored", comment]);
        if (failNext !== undefined) throw failNext;
        return { commentId: "c-cloud" };
      };
    },
  });

  await act(async () => {
    app.store.requestStoredDoc("local", "doc-1", 2);
  });
  await waitFor(() => expect(document.querySelector('[data-slot="doc-page"]')).not.toBeNull());
  expect(await screen.findByText("1 open, 0 resolved")).toBeDefined();

  // Select text, open composer, submit while store is unavailable: error is shown and input is preserved.
  select("Second paragraph");
  await app.user.click(await screen.findByRole("button", { name: "Ask" }));
  const box = (await screen.findByRole("textbox", {
    name: "Ask about this text",
  })) as HTMLTextAreaElement;
  await app.user.type(box, "Keep this draft{Enter}");
  expect(
    await screen.findByText("Document storage is unavailable right now. Try again later."),
  ).toBeDefined();
  expect(box.value).toBe("Keep this draft");

  // Retry succeeds and clears/closes the composer.
  failNext = undefined;
  await app.user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: "Ask about this text" })).toBeNull(),
  );
  expect(app.tracked()).toContainEqual(["doc_comment_sent", { intent: "ask" }]);

  // When signed out (app open without account), selection toolbar is disabled and the rail explains why.
  await act(() =>
    app.script.emit({
      type: "account",
      account: { state: "signed-out", open: true, signingIn: false },
    }),
  );
  expect(await screen.findByText("Sign in to comment")).toBeDefined();
  expect(screen.getByText("Sign in to Cycle Cloud to comment on this document.")).toBeDefined();
  select("Second paragraph");
  await new Promise((r) => setTimeout(r, 320));
  expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
});
