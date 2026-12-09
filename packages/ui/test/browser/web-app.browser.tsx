import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  type WebBridge,
  type WebDocument,
  type WebDocumentRead,
  type WebDocumentVersion,
  type WebProject,
  type WebSessionInfo,
  WebUnauthorizedError,
} from "../../../../apps/web/src/bridge.ts";
import { WebApp } from "../../../../apps/web/src/web-app.tsx";

const SESSION: WebSessionInfo = {
  user: { id: "u1", email: "alice@team.example", name: "Alice Chen", role: "member" },
  csrfToken: "csrf-token-1",
  expiresAt: "2026-12-09T00:00:00.000Z",
};

const PROJECTS: WebProject[] = [
  {
    key: "alpha",
    name: "Alpha Platform",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-08T09:00:00.000Z",
  },
  {
    key: "beta",
    name: "Beta Mobile",
    createdAt: "2026-12-02T10:00:00.000Z",
    updatedAt: "2026-12-07T08:00:00.000Z",
  },
];

const DOCS: WebDocument[] = [
  {
    id: "d-old",
    projectKey: "alpha",
    path: "docs/architecture/overview.md",
    createdBy: "u1",
    createdAt: "2026-12-01T10:00:00.000Z",
    latestVersion: 1,
  },
  {
    id: "d-new",
    projectKey: "alpha",
    path: "specs/very/deeply/nested/directory/release-checklist-for-mobile-pwa.md",
    createdBy: "u1",
    createdAt: "2026-12-08T07:30:00.000Z",
    latestVersion: 2,
  },
];

const VERSIONS: WebDocumentVersion[] = [
  {
    documentId: "d-new",
    version: 1,
    size: 42,
    sha256: "aaa",
    contentType: "text/markdown; charset=utf-8",
    createdBy: "u1",
    sessionId: null,
    createdAt: "2026-12-07T07:00:00.000Z",
    via: "api",
  },
  {
    documentId: "d-new",
    version: 2,
    size: 256,
    sha256: "bbb",
    contentType: "text/markdown; charset=utf-8",
    createdBy: "u1",
    sessionId: null,
    createdAt: "2026-12-08T07:30:00.000Z",
    via: "api",
  },
];

const DOC_V2 = [
  "# Release Plan v2",
  "",
  'Inline <b>raw tag</b> and <img src="https://evil.example/pixel.png" onerror="window.__webXss=1"> text.',
  "",
  "<script>window.__webXss = 2</script>",
  "",
  '<div data-raw="1">raw block</div>',
  "",
  "Links: [http](http://example.com/a), [https](https://example.com/b), [mail](mailto:ops@example.com), [js](javascript:alert(1)), [data](data:text/html,hi).",
  "",
  "```ts",
  "const longIdentifierWithoutBreaks = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';",
  "```",
  "",
  "| Column A | Column B | Column C | Column D |",
  "| --- | --- | --- | --- |",
  "| value-one | value-two | value-three | value-four |",
].join("\n");

const DOC_V1 = "# Release Plan v1\n\nInitial draft content.";

function makeBridge(overrides: Partial<WebBridge> = {}): WebBridge {
  return {
    getSession: vi.fn(async () => SESSION),
    signIn: vi.fn(),
    signOut: vi.fn(async () => undefined),
    listProjects: vi.fn(async () => PROJECTS),
    listDocuments: vi.fn(async () => DOCS),
    listDocumentVersions: vi.fn(async () => VERSIONS),
    getDocument: vi.fn(async (_projectKey, documentId, version): Promise<WebDocumentRead> => {
      const doc = DOCS.find((d) => d.id === documentId) ?? (DOCS[1] as WebDocument);
      const target = version ?? doc.latestVersion;
      const ver = VERSIONS.find((v) => v.version === target) ?? (VERSIONS[1] as WebDocumentVersion);
      return {
        document: doc,
        version: ver,
        encoding: "utf8",
        content: target === 1 ? DOC_V1 : DOC_V2,
      };
    }),
    ...overrides,
  };
}

afterEach(async () => {
  cleanup();
  await page.viewport(1200, 800);
});

test("navigates projects, sorts documents newest first, switches versions, and sanitizes HTML and links", async () => {
  const user = userEvent.setup();
  const bridge = makeBridge();
  const { container } = render(<WebApp bridge={bridge} syncHash={false} />);

  await screen.findByRole("button", { name: /Alpha Platform/ });
  await user.click(screen.getByRole("button", { name: /Alpha Platform/ }));

  const docButtons = await screen.findAllByRole("button", { name: /\.md/ });
  expect(docButtons).toHaveLength(2);
  expect(docButtons[0]?.textContent).toContain("release-checklist-for-mobile-pwa.md");
  expect(docButtons[1]?.textContent).toContain("overview.md");

  await user.click(docButtons[0] as HTMLElement);
  await screen.findByText("Release Plan v2");
  expect(screen.getByRole("button", { name: "Artifacts" })).toBeTruthy();

  // Spec criterion 6: raw HTML displayed as literal text, never executed or parsed as DOM.
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector("b")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[data-raw]")).toBeNull();
  expect((globalThis as { __webXss?: number }).__webXss).toBeUndefined();
  expect(container.textContent).toContain("<b>raw tag</b>");
  expect(container.textContent).toContain("<script>window.__webXss = 2</script>");
  expect(container.textContent).toContain('<div data-raw="1">raw block</div>');

  // Spec criterion 6: only http and https links are rendered as <a>.
  const links = [...container.querySelectorAll('[data-slot="doc-markdown"] a')];
  expect(links.map((a) => a.getAttribute("href"))).toEqual([
    "http://example.com/a",
    "https://example.com/b",
  ]);
  for (const link of links) {
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  }
  expect(container.textContent).toContain("mail");
  expect(container.textContent).toContain("js");
  expect(container.textContent).toContain("data");

  // Switch to historical version v1.
  const versionSelect = screen.getByLabelText("Version");
  await user.selectOptions(versionSelect, "1");
  await screen.findByText("Release Plan v1");
  expect(screen.getByText("Initial draft content.")).toBeTruthy();
  expect(bridge.getDocument).toHaveBeenCalledWith("alpha", "d-new", 1);
});

test("displays loading, empty, signed-out, and error-with-retry states", async () => {
  const user = userEvent.setup();

  // 1. Loading state
  let resolveSession!: (s: WebSessionInfo | null) => void;
  const pendingBridge = makeBridge({
    getSession: () =>
      new Promise<WebSessionInfo | null>((resolve) => {
        resolveSession = resolve;
      }),
  });
  const first = render(<WebApp bridge={pendingBridge} syncHash={false} />);
  const loadingStatus = screen.getByRole("status");
  expect(loadingStatus.getAttribute("aria-busy")).toBe("true");
  expect(loadingStatus.textContent).toContain("Checking session");
  resolveSession(null);

  // 2. Signed-out state
  await screen.findByText("Sign in to Cycle");
  expect(
    screen.getByText("Use your team account to view your projects and Artifacts."),
  ).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  expect(pendingBridge.signIn).toHaveBeenCalledTimes(1);
  first.unmount();

  // 3. Auto-redirect on unauthenticated boot
  const autoBridge = makeBridge({ getSession: vi.fn(async () => null) });
  const auto = render(<WebApp bridge={autoBridge} syncHash={false} autoSignIn />);
  await waitFor(() => expect(autoBridge.signIn).toHaveBeenCalledTimes(1));
  auto.unmount();

  // 4. Empty state
  const emptyBridge = makeBridge({ listProjects: vi.fn(async () => []) });
  const empty = render(<WebApp bridge={emptyBridge} syncHash={false} />);
  await screen.findByText("No projects yet");
  empty.unmount();

  // 5. Error with retry recovers
  let tries = 0;
  const flakyBridge = makeBridge({
    listProjects: vi.fn(async () => {
      tries += 1;
      if (tries === 1) throw new Error("gateway unavailable");
      return PROJECTS;
    }),
  });
  const flaky = render(<WebApp bridge={flakyBridge} syncHash={false} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn't load projects");
  expect(alert.textContent).toContain("gateway unavailable");
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("button", { name: /Alpha Platform/ });

  // 6. Sign out transitions to signed-out state with CSRF token
  await user.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByText("Sign in to Cycle");
  expect(flakyBridge.signOut).toHaveBeenCalledWith(SESSION.csrfToken);
  flaky.unmount();

  // 7. 401 mid-navigation transitions to signed-out state
  const expiredBridge = makeBridge({
    listProjects: vi.fn(async () => {
      throw new WebUnauthorizedError();
    }),
  });
  render(<WebApp bridge={expiredBridge} syncHash={false} />);
  await screen.findByText("Sign in to Cycle");
});

test("lists and document view stay readable without horizontal overflow on a narrow mobile screen", async () => {
  await page.viewport(375, 667);
  const user = userEvent.setup();
  const bridge = makeBridge();
  render(<WebApp bridge={bridge} syncHash={false} />);

  // Projects list on 375px
  const projectRow = await screen.findByRole("button", { name: /Alpha Platform/ });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
  expect(projectRow.getBoundingClientRect().width).toBeGreaterThan(280);
  expect(projectRow.getBoundingClientRect().right).toBeLessThanOrEqual(375);

  // Documents list on 375px
  await user.click(projectRow);
  const docRow = await screen.findByRole("button", {
    name: /release-checklist-for-mobile-pwa\.md/,
  });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
  expect(docRow.getBoundingClientRect().right).toBeLessThanOrEqual(375);

  // Document reader on 375px (with long code line and wide table)
  await user.click(docRow);
  const heading = await screen.findByText("Release Plan v2");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
  expect(heading.getBoundingClientRect().right).toBeLessThanOrEqual(375);
  const versionSelect = screen.getByLabelText("Version");
  expect(versionSelect.getBoundingClientRect().right).toBeLessThanOrEqual(375);
});

test("uses Artifacts copy across list, reader, empty, loading, and error states", async () => {
  // Empty Artifacts list
  const emptyDocs = render(
    <WebApp
      bridge={makeBridge({ listDocuments: vi.fn(async () => []) })}
      initialRoute={{ view: "documents", projectKey: "alpha" }}
      syncHash={false}
    />,
  );
  await screen.findByText("No Artifacts yet");
  expect(screen.getByText("Artifacts added to this project will appear here.")).toBeTruthy();
  emptyDocs.unmount();

  // Error loading Artifacts list
  const failedDocs = render(
    <WebApp
      bridge={makeBridge({
        listDocuments: vi.fn(async () => {
          throw new Error("list failed");
        }),
      })}
      initialRoute={{ view: "documents", projectKey: "alpha" }}
      syncHash={false}
    />,
  );
  const listAlert = await screen.findByRole("alert");
  expect(listAlert.textContent).toContain("Couldn't load Artifacts");
  failedDocs.unmount();

  // Loading Artifacts list
  const loadingDocs = render(
    <WebApp
      bridge={makeBridge({
        listDocuments: () => new Promise<WebDocument[]>(() => {}),
      })}
      initialRoute={{ view: "documents", projectKey: "alpha" }}
      syncHash={false}
    />,
  );
  await screen.findByText("Loading Artifacts");
  loadingDocs.unmount();

  // Loading single Artifact
  const loadingDoc = render(
    <WebApp
      bridge={makeBridge({
        getDocument: () => new Promise<WebDocumentRead>(() => {}),
      })}
      initialRoute={{ view: "document", projectKey: "alpha", documentId: "d-new" }}
      syncHash={false}
    />,
  );
  await screen.findByText("Loading Artifact");
  loadingDoc.unmount();

  // Error loading single Artifact
  const failedDoc = render(
    <WebApp
      bridge={makeBridge({
        getDocument: vi.fn(async () => {
          throw new Error("read failed");
        }),
      })}
      initialRoute={{ view: "document", projectKey: "alpha", documentId: "d-new" }}
      syncHash={false}
    />,
  );
  const readAlert = await screen.findByRole("alert");
  expect(readAlert.textContent).toContain("Couldn't load Artifact");
  failedDoc.unmount();

  // Binary and empty Artifact reader states
  const binaryDoc = render(
    <WebApp
      bridge={makeBridge({
        getDocument: vi.fn(
          async (): Promise<WebDocumentRead> => ({
            document: DOCS[0] as WebDocument,
            version: VERSIONS[0] as WebDocumentVersion,
            encoding: "base64",
            content: "AA==",
          }),
        ),
      })}
      initialRoute={{ view: "document", projectKey: "alpha", documentId: "d-old" }}
      syncHash={false}
    />,
  );
  await screen.findByText("This Artifact cannot be previewed in the web reader.");
  binaryDoc.unmount();

  const emptyDoc = render(
    <WebApp
      bridge={makeBridge({
        getDocument: vi.fn(
          async (): Promise<WebDocumentRead> => ({
            document: DOCS[0] as WebDocument,
            version: VERSIONS[0] as WebDocumentVersion,
            encoding: "utf8",
            content: "   ",
          }),
        ),
      })}
      initialRoute={{ view: "document", projectKey: "alpha", documentId: "d-old" }}
      syncHash={false}
    />,
  );
  await screen.findByText("Empty Artifact");
  emptyDoc.unmount();
});
