import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import type {
  DocumentListItem,
  LoopBoardColumn,
  LoopProjectInfo,
  LoopTicket,
  LoopTicketDetail,
  LoopTicketDocument,
} from "../../src/api.ts";
import { fakeBridge } from "../fake-bridge.ts";
import { renderApp } from "./render-app.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const project: LoopProjectInfo = {
  name: "Cycle",
  projectKey: "CYC",
  repo: { displayName: "OhMyJames/cycle", forge: "github" },
};

const baseTicket: LoopTicket = {
  identifier: "CYC-653",
  title: "Attach documents to tickets",
  priority: "high",
  column: "Todo",
  actions: [],
};

const columns: LoopBoardColumn[] = [
  { id: 1, name: "Todo", stateType: "unstarted", tickets: [baseTicket], more: false },
];

const detailOf = (
  extra: Pick<LoopTicketDetail, "legacyDocuments"> = {},
): { kind: "ok"; ticket: LoopTicketDetail } => ({
  kind: "ok",
  ticket: {
    identifier: baseTicket.identifier,
    title: baseTicket.title,
    priority: baseTicket.priority,
    column: baseTicket.column,
    actions: [],
    chat: "none",
    body: "Work item description",
    acceptance: ["Attach and view documents"],
    links: [],
    ...extra,
  },
});

const trackedDocActions = (calls: [string, ...unknown[]][]) =>
  calls
    .filter(([name, event]) => name === "track" && event === "loop_ticket_document_acted")
    .map(([, , props]) => (props as { action?: string })?.action);

const openTicketDrawer = async (
  configure?: (fake: ReturnType<typeof fakeBridge>) => void,
  ticketExtra?: Pick<LoopTicketDetail, "legacyDocuments">,
) => {
  const fake = fakeBridge({
    connected: true,
    analytics: { available: true, enabled: true, noticed: true },
    loopProjects: { kind: "ok", projects: [project] },
    loopRuns: { kind: "ok", running: {} },
    loopBoards: { CYC: { kind: "ok", columns, stale: false } },
    loopTickets: { "CYC-653": detailOf(ticketExtra) },
    workspaceRepos: { "/work": project.repo.displayName },
  });
  configure?.(fake);
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: /Attach documents to tickets/ }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-653" });
  return { ...fake, user, drawer };
};

test("shows clear empty state (not an error) when ticket has no attached documents", async () => {
  const { drawer } = await openTicketDrawer();

  expect(await within(drawer).findByText("No documents attached to this ticket yet.")).toBeTruthy();
  expect(within(drawer).queryByRole("alert")).toBeNull();
  expect(within(drawer).getByRole("button", { name: "Attach document" })).toBeTruthy();
  expect(within(drawer).getByRole("button", { name: "New document" })).toBeTruthy();
});

test("lists attached documents, opens in StoredDocPage, and tracks view analytics", async () => {
  const attached: LoopTicketDocument = {
    id: "doc-arch",
    projectKey: "CYC",
    path: "docs/architecture.md",
    createdBy: "alice",
    createdAt: "2026-12-10T00:00:00.000Z",
    latestVersion: 2,
    linkedBy: "alice",
    linkedAt: "2026-12-10T01:00:00.000Z",
  };

  const { user, drawer, calls } = await openTicketDrawer((fake) => {
    fake.bridge.loopTicketDocuments = async () => ({ kind: "ok", documents: [attached] });
    fake.bridge.readDocument = async (_loc, documentId, version) => ({
      documentId,
      title: "Architecture",
      path: attached.path,
      version: version ?? 2,
      latestVersion: 2,
      content: "# Architecture\n\nSystem design body.",
      updatedAt: "2026-12-10T01:00:00.000Z",
      versions: [
        { version: 1, createdAt: "2026-12-09T01:00:00.000Z" },
        { version: 2, createdAt: "2026-12-10T01:00:00.000Z" },
      ],
    });
  });

  const openBtn = await within(drawer).findByRole("button", {
    name: "Open docs/architecture.md",
  });
  expect(within(drawer).getByText("v2")).toBeTruthy();

  await user.click(openBtn);

  expect(await screen.findByText("System design body.")).toBeTruthy();
  expect(trackedDocActions(calls)).toEqual(["view"]);

  await user.click(screen.getByRole("button", { name: /Back/ }));
  expect(await screen.findByRole("complementary", { name: "CYC-653" })).toBeTruthy();
});

test("attaches an existing project document and detaches it while keeping the document in Artifacts", async () => {
  const projectDocs: DocumentListItem[] = [
    {
      documentId: "doc-existing",
      title: "Intent",
      path: "docs/intent.md",
      latestVersion: 3,
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
    {
      documentId: "doc-review",
      title: "Review",
      path: "docs/intent.review.yaml",
      latestVersion: 1,
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
  ];
  let attached: LoopTicketDocument[] = [];

  const { user, drawer, calls } = await openTicketDrawer((fake) => {
    fake.bridge.listDocuments = async () => ({ documents: projectDocs });
    fake.bridge.loopTicketDocuments = async () => ({ kind: "ok", documents: [...attached] });
    fake.bridge.loopAttachTicketDocument = async (projectKey, ticketKey, documentId) => {
      const found = projectDocs.find((d) => d.documentId === documentId);
      if (!found) return { kind: "failed", reason: "not_found" };
      const record: LoopTicketDocument = {
        id: found.documentId,
        projectKey,
        path: found.path,
        createdBy: "alice",
        createdAt: found.updatedAt,
        latestVersion: found.latestVersion,
        linkedBy: "alice",
        linkedAt: "2026-12-10T02:00:00.000Z",
      };
      if (!attached.some((d) => d.id === record.id)) attached = [record, ...attached];
      return {
        kind: "ok",
        document: record,
        link: {
          projectKey,
          ticketKey,
          documentId: found.documentId,
          createdBy: "alice",
          createdAt: record.linkedAt,
        },
      };
    };
    fake.bridge.loopDetachTicketDocument = async (_projectKey, _ticketKey, documentId) => {
      attached = attached.filter((d) => d.id !== documentId);
      return { kind: "ok", detached: true };
    };
  });

  await within(drawer).findByText("No documents attached to this ticket yet.");
  await user.click(within(drawer).getByRole("button", { name: "Attach document" }));

  const attachDialog = await screen.findByRole("dialog", { name: "Attach document" });
  expect(within(attachDialog).getByText("Intent (docs/intent.md)")).toBeTruthy();

  await user.click(within(attachDialog).getByRole("button", { name: "Attach document" }));

  expect(await within(drawer).findByRole("button", { name: "Open docs/intent.md" })).toBeTruthy();
  expect(trackedDocActions(calls)).toEqual(["attach"]);

  await user.click(within(drawer).getByRole("button", { name: "Detach docs/intent.md" }));

  expect(await within(drawer).findByText("No documents attached to this ticket yet.")).toBeTruthy();
  expect(trackedDocActions(calls)).toEqual(["attach", "detach"]);

  await user.click(within(drawer).getByRole("button", { name: "Close ticket" }));
  await user.click(await screen.findByRole("button", { name: "Artifacts" }));
  expect(await screen.findByRole("button", { name: "Open Intent" })).toBeTruthy();
});

test("creates a new document under tickets/<id>/, attaches it, and shows it on Artifacts page", async () => {
  let attached: LoopTicketDocument[] = [];
  let projectDocs: DocumentListItem[] = [];
  let createdPath = "";

  const { user, drawer, calls } = await openTicketDrawer((fake) => {
    fake.bridge.listDocuments = async () => ({ documents: [...projectDocs] });
    fake.bridge.loopTicketDocuments = async () => ({ kind: "ok", documents: [...attached] });
    fake.bridge.loopCreateTicketDocument = async (projectKey, ticketKey, input) => {
      createdPath = input.path;
      const now = "2026-12-10T03:00:00.000Z";
      const doc: LoopTicketDocument = {
        id: "doc-new-1",
        projectKey,
        path: input.path,
        createdBy: "alice",
        createdAt: now,
        latestVersion: 1,
        linkedBy: "alice",
        linkedAt: now,
      };
      attached = [doc, ...attached];
      projectDocs = [
        {
          documentId: doc.id,
          title: "spec.md",
          path: doc.path,
          latestVersion: 1,
          updatedAt: now,
        },
        ...projectDocs,
      ];
      return {
        kind: "ok",
        document: doc,
        version: {
          documentId: doc.id,
          version: 1,
          size: input.content.length,
          sha256: "abc",
          contentType: input.contentType ?? "text/markdown",
          createdBy: "alice",
          sessionId: null,
          createdAt: now,
          via: "desktop",
        },
        link: {
          projectKey,
          ticketKey,
          documentId: doc.id,
          createdBy: "alice",
          createdAt: now,
        },
      };
    };
  });

  await within(drawer).findByText("No documents attached to this ticket yet.");
  await user.click(within(drawer).getByRole("button", { name: "New document" }));

  const createDialog = await screen.findByRole("dialog", { name: "New document" });
  const nameInput = within(createDialog).getByLabelText("File name");
  const contentInput = within(createDialog).getByLabelText("Content");
  const submitBtn = within(createDialog).getByRole("button", { name: "Create document" });

  await user.type(nameInput, "tickets/CYC-653");
  expect((submitBtn as HTMLButtonElement).disabled).toBe(true);
  await user.type(nameInput, "/");
  expect((submitBtn as HTMLButtonElement).disabled).toBe(true);
  await user.clear(nameInput);

  await user.type(nameInput, "spec.md");
  expect(within(createDialog).getByText("Saved as tickets/CYC-653/spec.md")).toBeTruthy();
  await user.type(contentInput, "# Spec");

  await user.click(submitBtn);

  expect(createdPath).toBe("tickets/CYC-653/spec.md");
  expect(
    await within(drawer).findByRole("button", { name: "Open tickets/CYC-653/spec.md" }),
  ).toBeTruthy();
  expect(trackedDocActions(calls)).toEqual(["create"]);

  await user.click(within(drawer).getByRole("button", { name: "Close ticket" }));
  await user.click(await screen.findByRole("button", { name: "Artifacts" }));
  expect(await screen.findByRole("button", { name: "Open spec.md" })).toBeTruthy();
});

test("surfaces verbatim backend failure reasons on load and create", async () => {
  const { user, drawer } = await openTicketDrawer((fake) => {
    fake.bridge.loopTicketDocuments = async () => ({
      kind: "failed",
      reason: "forbidden",
      message: "project membership required",
    });
    fake.bridge.loopCreateTicketDocument = async () => ({
      kind: "failed",
      reason: "conflict",
      message: "path tickets/CYC-653/dup.md already exists",
    });
  });

  expect(await within(drawer).findByText("Could not load documents")).toBeTruthy();
  expect(within(drawer).getByText("project membership required")).toBeTruthy();

  await user.click(within(drawer).getByRole("button", { name: "New document" }));
  const createDialog = await screen.findByRole("dialog", { name: "New document" });
  await user.type(within(createDialog).getByLabelText("File name"), "dup.md");
  await user.click(within(createDialog).getByRole("button", { name: "Create document" }));

  expect(
    await within(createDialog).findByText("path tickets/CYC-653/dup.md already exists"),
  ).toBeTruthy();
});

test("renders legacy itsaplan documents read-only with no edit entry", async () => {
  const { drawer } = await openTicketDrawer(undefined, {
    legacyDocuments: [
      { id: 10, title: "CYC-653 Intent", version: 2, locked: true, archived: false },
      { id: 11, title: "CYC-653 Spec", version: 1, locked: false, archived: false },
      { id: 12, title: "Archived Draft", version: 1, locked: false, archived: true },
    ],
  });

  expect(await within(drawer).findByText("Legacy documents")).toBeTruthy();
  expect(within(drawer).getByText("Read-only documents from itsaplan.")).toBeTruthy();
  expect(within(drawer).getByText("CYC-653 Intent")).toBeTruthy();
  expect(within(drawer).getByText("CYC-653 Spec")).toBeTruthy();
  expect(within(drawer).queryByText("Archived Draft")).toBeNull();

  const legacySection = drawer.querySelector('[data-slot="loop-legacy-docs"]');
  expect(legacySection).not.toBeNull();
  expect(legacySection?.querySelectorAll("button, input, textarea, a").length).toBe(0);
});
