import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocumentListItem, DocumentReadResult } from "../src/api.ts";
import { createTranslator, SOURCE_LOCALE } from "../src/i18n.ts";
import { enUS } from "../src/messages/en-US.ts";
import { zhCN } from "../src/messages/zh-CN.ts";
import { DocMarkdown } from "../src/react/doc-markdown.tsx";
import { StoredDocPaper } from "../src/react/doc-view.tsx";
import { documentsPageViewState } from "../src/react/documents-page.tsx";
import { I18nProvider } from "../src/react/i18n.tsx";
import {
  LOOP_PROJECT_TABS,
  type LoopView,
  projectTabsFor,
  up,
  viewProject,
} from "../src/react/loop-nav.ts";

const sampleDocs: DocumentListItem[] = [
  {
    documentId: "doc-2",
    title: "Release Plan",
    path: "docs/release.md",
    latestVersion: 3,
    updatedAt: "2026-12-08T10:00:00.000Z",
  },
  {
    documentId: "doc-1",
    title: "Architecture Spec",
    path: "docs/arch.md",
    latestVersion: 1,
    updatedAt: "2026-12-07T09:00:00.000Z",
  },
];

test("documentsPageViewState selects loading, data, empty, signed-out, and error states", () => {
  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: { state: "loading" },
    }),
  ).toEqual({ kind: "loading" });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: { state: "ok", documents: sampleDocs },
    }),
  ).toEqual({ kind: "data", documents: sampleDocs });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: {
        state: "ok",
        documents: [
          ...sampleDocs,
          {
            documentId: "doc-companion",
            title: "release.md.review.yaml",
            path: "docs/release.md.review.yaml",
            latestVersion: 1,
            updatedAt: "2026-12-08T10:05:00.000Z",
          },
        ],
      },
    }),
  ).toEqual({ kind: "data", documents: sampleDocs });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: { state: "ok", documents: [] },
    }),
  ).toEqual({ kind: "empty" });

  expect(
    documentsPageViewState({
      accountState: "signed-out",
      load: { state: "loading" },
    }),
  ).toEqual({ kind: "signed-out" });

  expect(
    documentsPageViewState({
      accountState: "reauth",
      load: { state: "ok", documents: sampleDocs },
    }),
  ).toEqual({ kind: "signed-out" });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: { state: "error", reason: "unauthenticated", detail: "Sign in required" },
    }),
  ).toEqual({ kind: "signed-out" });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: {
        state: "error",
        reason: "not_configured",
        detail: "Document store is not configured",
      },
    }),
  ).toEqual({
    kind: "error",
    reason: "not_configured",
    detail: "Document store is not configured",
    canRetry: true,
  });

  expect(
    documentsPageViewState({
      accountState: "signed-in",
      load: { state: "error", reason: "unavailable", detail: "Cloud unreachable" },
    }),
  ).toEqual({
    kind: "error",
    reason: "unavailable",
    detail: "Cloud unreachable",
    canRetry: true,
  });
});

test("project tabs include documents in keyboard order and only appear when a project is active", () => {
  expect(LOOP_PROJECT_TABS).toEqual(["console", "kanban", "timeline", "documents"]);
  expect(projectTabsFor(true)).toEqual(["console", "kanban", "timeline", "documents"]);
  expect(projectTabsFor(false)).toEqual([]);

  const docsView: LoopView = { at: "project", projectKey: "CYC", tab: "documents" };
  expect(viewProject(docsView)).toBe("CYC");
  expect(up(docsView)).toBeUndefined();
});

test("stored document view renders Markdown safely without raw HTML or unsafe links, with annotation rail and version switcher", () => {
  const markdown = [
    "# Release Notes",
    "",
    '<script>alert("xss")</script>',
    '<img src="https://evil.example/a.png" onerror="alert(1)" />',
    "",
    "[Safe HTTPS](https://example.com/spec)",
    "[Safe HTTP](http://example.com/docs)",
    "[Bad JS](javascript:alert(1))",
    "[Bad Data](data:text/html,<script>alert(1)</script>)",
  ].join("\n");

  const doc: DocumentReadResult = {
    documentId: "doc-1",
    title: "Release Notes",
    path: "docs/release.md",
    version: 2,
    latestVersion: 2,
    content: markdown,
    updatedAt: "2026-12-08T10:00:00.000Z",
    versions: [
      { version: 1, createdAt: "2026-12-07T09:00:00.000Z" },
      { version: 2, createdAt: "2026-12-08T10:00:00.000Z" },
    ],
  };

  const translator = createTranslator(SOURCE_LOCALE, enUS);
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(StoredDocPaper, {
        doc,
        onSelectVersion: () => undefined,
      }),
    ),
  );

  // Raw HTML must not become executable elements (it may be escaped as literal text).
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img ");
  expect(html).not.toMatch(/<[^>]*\bonerror=/i);

  // Only http and https links are rendered as navigable anchors.
  expect(html).toContain('href="https://example.com/spec"');
  expect(html).toContain('href="http://example.com/docs"');
  expect(html).not.toContain("javascript:alert");
  expect(html).not.toContain("data:text/html");
  expect(html).toContain("<span>Bad JS</span>");
  expect(html).toContain("<span>Bad Data</span>");

  // Stored document view renders annotation rail, counts, and version switcher.
  expect(html).toContain('data-slot="doc-rail"');
  expect(html).toContain('data-slot="doc-counts"');
  expect(html).toContain('data-slot="doc-version-switcher"');
  expect(html).toContain("v2");

  // Direct DocMarkdown static mode matches the same safety red line.
  const direct = renderToStaticMarkup(
    createElement(I18nProvider, { translator }, createElement(DocMarkdown, { source: markdown })),
  );
  expect(direct).not.toContain("<script>");
  expect(direct).not.toContain("javascript:alert");
});

test("en-US and zh-CN Artifacts copy keys are complete and use Artifacts wording in both locales", () => {
  const keys = [
    "loop.tab.documents",
    "documents.title",
    "documents.loading",
    "documents.refresh",
    "documents.retry",
    "documents.empty.title",
    "documents.empty.body",
    "documents.signedOut.title",
    "documents.signedOut.body",
    "documents.notConfigured.title",
    "documents.notConfigured.body",
    "documents.error.title",
    "documents.notFound.title",
    "documents.notFound.body",
    "documents.version",
    "documents.versionLatest",
    "documents.selectVersion",
    "documents.open",
    "documentCard.created",
    "documentCard.updated",
    "documentCard.version",
    "documentCard.open",
    "docs.emptyBody",
    "docs.commentUnsupported",
    "docs.commentSignedOut",
    "docs.commentStoreUnavailable",
    "docs.commentForbidden",
    "docs.commentNoSession",
    "docs.stale",
    "docs.textGone",
    "docs.stage.editing",
  ] as const;

  const artifactNamedKeys = [
    "loop.tab.documents",
    "documents.title",
    "documents.loading",
    "documents.empty.title",
    "documents.empty.body",
    "documents.signedOut.title",
    "documents.signedOut.body",
    "documents.notConfigured.title",
    "documents.notConfigured.body",
    "documents.error.title",
    "documents.notFound.title",
    "documents.notFound.body",
    "documentCard.open",
    "docs.emptyBody",
    "docs.commentUnsupported",
    "docs.commentSignedOut",
    "docs.commentStoreUnavailable",
    "docs.commentForbidden",
    "docs.commentNoSession",
    "docs.stale",
    "docs.textGone",
    "docs.stage.editing",
  ] as const;

  for (const key of keys) {
    const en = enUS[key];
    const zh = zhCN[key];
    expect(typeof en, `en-US missing ${key}`).toBe("string");
    expect(typeof zh, `zh-CN missing ${key}`).toBe("string");
    expect(String(en).length, `en-US empty ${key}`).toBeGreaterThan(0);
    expect(String(zh).length, `zh-CN empty ${key}`).toBeGreaterThan(0);
    expect(String(en).toLowerCase(), `en-US contains document in ${key}`).not.toContain("document");
    expect(String(zh), `zh-CN contains 文档 in ${key}`).not.toContain("文档");
  }

  for (const key of artifactNamedKeys) {
    expect(String(enUS[key]), `en-US missing Artifact in ${key}`).toContain("Artifact");
    expect(String(zhCN[key]), `zh-CN missing Artifact in ${key}`).toContain("Artifact");
  }

  expect(enUS["loop.tab.documents"]).toBe("Artifacts");
  expect(zhCN["loop.tab.documents"]).toBe("Artifacts");
  expect(enUS["documents.title"]).toBe("Artifacts");
  expect(zhCN["documents.title"]).toBe("Artifacts");
  expect(enUS["documents.refresh"]).toBe("Reload Artifacts");
});
