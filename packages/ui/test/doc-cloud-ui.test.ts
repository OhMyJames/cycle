import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocAnchor, DocThread, DocumentReadResult } from "../src/api.ts";
import { createTranslator, SOURCE_LOCALE } from "../src/i18n.ts";
import { enUS } from "../src/messages/en-US.ts";
import {
  commentErrorMessage,
  StoredDocPaper,
  storedDocCommentAvailability,
  submitCommentDraft,
} from "../src/react/doc-view.tsx";
import { I18nProvider } from "../src/react/i18n.tsx";
import { AppStore, storedDocKey } from "../src/store/index.ts";
import { fakeBridge } from "./fake-bridge.ts";

const translator = createTranslator(SOURCE_LOCALE, enUS);

const sampleDoc: DocumentReadResult = {
  documentId: "doc-1",
  title: "Architecture Spec",
  path: "docs/arch.md",
  version: 2,
  latestVersion: 2,
  content: "# Architecture Spec\n\nFirst paragraph here.\n\nSecond paragraph here.\n",
  updatedAt: "2026-12-08T10:00:00.000Z",
  versions: [
    { version: 1, createdAt: "2026-12-07T09:00:00.000Z" },
    { version: 2, createdAt: "2026-12-08T10:00:00.000Z" },
  ],
};

const sampleAnchor: DocAnchor = {
  startLine: 3,
  startColumn: 0,
  endLine: 3,
  endColumn: 21,
  quote: "First paragraph here.",
};

const sampleThread: DocThread = {
  id: "t1",
  resolved: false,
  anchor: { ...sampleAnchor, lost: false },
  comments: [
    {
      id: "c1",
      author: "Ann",
      authorKind: "human",
      intent: "ask",
      text: "Why this design?",
      timestamp: "2026-12-08T10:00:00.000Z",
    },
    {
      id: "c2",
      author: "claude",
      authorKind: "agent",
      text: "Because it keeps versions immutable.",
      timestamp: "2026-12-08T10:01:00.000Z",
    },
  ],
};

test("storedDocCommentAvailability identifies signed-out, store-unavailable, and ready states", () => {
  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: true,
    }),
  ).toBeUndefined();

  expect(
    storedDocCommentAvailability({
      accountState: "signed-out",
      locationConnected: true,
      docsSupported: true,
    }),
  ).toBe("signed_out");

  expect(
    storedDocCommentAvailability({
      accountState: "reauth",
      locationConnected: true,
      docsSupported: true,
    }),
  ).toBe("signed_out");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: true,
      threadLoadReason: "unauthenticated",
    }),
  ).toBe("signed_out");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: false,
      docsSupported: true,
    }),
  ).toBe("store_unavailable");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: false,
    }),
  ).toBe("store_unavailable");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: true,
      threadLoadReason: "not_configured",
    }),
  ).toBe("store_unavailable");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: true,
      threadLoadReason: "unavailable",
    }),
  ).toBe("store_unavailable");

  expect(
    storedDocCommentAvailability({
      accountState: "signed-in",
      locationConnected: true,
      docsSupported: true,
      isHistoricalVersion: true,
    }),
  ).toBe("historical_version");
});

test("commentErrorMessage explains why when unauthenticated or store is unavailable", () => {
  const signedOut = commentErrorMessage(
    new Error("[unauthenticated] Sign in required"),
    translator,
  );
  expect(signedOut.toLowerCase()).toContain("sign in");

  const notConfigured = commentErrorMessage(
    new Error("[not_configured] Document store is not configured"),
    translator,
  );
  expect(notConfigured.toLowerCase()).toContain("unavailable");

  const unavailable = commentErrorMessage(
    new Error("[unavailable] Cloud gateway unreachable"),
    translator,
  );
  expect(unavailable.toLowerCase()).toContain("unavailable");

  const stale = commentErrorMessage(new Error("[stale] Document changed"), translator);
  expect(stale).toBe(enUS["docs.stale"]);

  const unsupported = commentErrorMessage(
    new Error("[unsupported] Repository sidecar annotations have been removed"),
    translator,
  );
  expect(unsupported).toBe(enUS["docs.commentUnsupported"]);
});

test("submitCommentDraft preserves user input and returns error on failure, and clears on success", async () => {
  const input = "Please clarify this section";
  const failed = await submitCommentDraft(input, async () =>
    commentErrorMessage(new Error("[unauthenticated] Sign in required"), translator),
  );
  expect(failed.ok).toBe(false);
  expect(failed.text).toBe(input);
  expect(failed.problem?.toLowerCase()).toContain("sign in");

  const unavailable = await submitCommentDraft(input, async () =>
    commentErrorMessage(new Error("[unavailable] Store down"), translator),
  );
  expect(unavailable.ok).toBe(false);
  expect(unavailable.text).toBe(input);
  expect(unavailable.problem?.toLowerCase()).toContain("unavailable");

  const succeeded = await submitCommentDraft(input, async () => undefined);
  expect(succeeded.ok).toBe(true);
  expect(succeeded.text).toBe("");
  expect(succeeded.problem).toBeUndefined();
});

test("StoredDocPaper renders thread rail, counts, reply affordance, and disabled reason notices", () => {
  const enabledHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(StoredDocPaper, {
        doc: sampleDoc,
        threads: [sampleThread],
        onSelectVersion: () => undefined,
        onSend: async () => undefined,
        onReply: async () => undefined,
      }),
    ),
  );
  expect(enabledHtml).toContain('data-slot="doc-rail"');
  expect(enabledHtml).toContain('data-slot="doc-counts"');
  expect(enabledHtml).toContain("1 open, 0 resolved");
  expect(enabledHtml).toContain("Why this design?");
  expect(enabledHtml).toContain("Reply");

  const historicalHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(StoredDocPaper, {
        doc: { ...sampleDoc, version: 1, latestVersion: 2 },
        threads: [sampleThread],
        onSelectVersion: () => undefined,
        onSend: async () => undefined,
        onReply: async () => undefined,
      }),
    ),
  );
  expect(historicalHtml).toContain(enUS["docs.commentOldVersionTitle"]);
  expect(historicalHtml).not.toContain('data-slot="doc-reply-trigger"');

  const signedOutHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(StoredDocPaper, {
        doc: sampleDoc,
        threads: [sampleThread],
        disabledReason: "signed_out",
        onSelectVersion: () => undefined,
      }),
    ),
  );
  expect(signedOutHtml).toContain('data-slot="doc-rail"');
  expect(signedOutHtml).toContain(enUS["docs.commentSignedOutTitle"]);
  expect(signedOutHtml).toContain(enUS["docs.commentSignedOut"]);
  expect(signedOutHtml).not.toContain('data-slot="doc-reply-trigger"');

  const unavailableHtml = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(StoredDocPaper, {
        doc: sampleDoc,
        threads: [],
        disabledReason: "store_unavailable",
        onSelectVersion: () => undefined,
      }),
    ),
  );
  expect(unavailableHtml).toContain('data-slot="doc-rail"');
  expect(unavailableHtml).toContain(enUS["docs.commentStoreUnavailableTitle"]);
  expect(unavailableHtml).toContain(enUS["docs.commentStoreUnavailable"]);
});

test("AppStore supports docReadStored, docCommentStored, and documentId doc-changed events", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.docReadStored = async (_loc, documentId, version) => {
    script.calls.push(["docReadStored", documentId, version]);
    return {
      path: sampleDoc.path,
      text: sampleDoc.content,
      version: String(version ?? sampleDoc.version),
      threads: [sampleThread],
      documentId,
      documentVersion: version ?? sampleDoc.version,
      latestVersion: sampleDoc.latestVersion,
    };
  };
  script.bridge.docCommentStored = async (_loc, comment) => {
    script.calls.push(["docCommentStored", comment]);
    if (comment.text === "fail-auth") throw new Error("[unauthenticated] Sign in required");
    return { commentId: "c-new" };
  };

  const store = new AppStore(script.bridge);
  await store.start();

  const read = await store.docReadStored("local", "doc-1", 2);
  expect(read.threads).toHaveLength(1);
  expect(read.documentId).toBe("doc-1");

  const created = await store.docCommentStored("local", {
    documentId: "doc-1",
    version: 2,
    anchor: sampleAnchor,
    intent: "ask",
    text: "What next?",
  });
  expect(created).toEqual({ commentId: "c-new" });

  await expect(
    store.docCommentStored("local", {
      documentId: "doc-1",
      version: 2,
      anchor: sampleAnchor,
      intent: "ask",
      text: "fail-auth",
    }),
  ).rejects.toThrow("[unauthenticated]");

  script.emit({
    type: "doc-changed",
    locationId: "local",
    documentId: "doc-1",
    version: 3,
    comment: { commentId: "c-new", outcome: "edited" },
  });
  expect(store.getState().docChanges[storedDocKey("local", "doc-1")]).toMatchObject({
    version: "3",
    comment: { commentId: "c-new", outcome: "edited" },
  });
});
