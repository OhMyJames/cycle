import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import type { LoopProjectInfo } from "../../src/api.ts";
import { fakeBridge } from "../fake-bridge.ts";
import { openSession } from "./mount.tsx";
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

const openArtifactsPage = async (configure?: (fake: ReturnType<typeof fakeBridge>) => void) => {
  const fake = fakeBridge({
    connected: true,
    loopProjects: { kind: "ok", projects: [project] },
    workspaceRepos: { "/work": project.repo.displayName },
  });
  configure?.(fake);
  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Artifacts" }));
  return { ...fake, user };
};

test("Artifacts sidebar entry, page title, and populated list render Artifacts copy", async () => {
  await openArtifactsPage((fake) => {
    fake.bridge.listDocuments = async () => ({
      documents: [
        {
          documentId: "doc-1",
          title: "Architecture Spec",
          path: "docs/arch.md",
          latestVersion: 2,
          updatedAt: "2026-12-08T10:00:00.000Z",
        },
      ],
    });
  });

  expect(await screen.findByRole("heading", { name: "Artifacts" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reload Artifacts" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Architecture Spec" })).toBeTruthy();
});

test("Artifacts empty state shows Artifacts copy", async () => {
  await openArtifactsPage();

  expect(await screen.findByText("No Artifacts yet")).toBeTruthy();
  expect(
    screen.getByText("Artifacts created in sessions for this project appear here."),
  ).toBeTruthy();
});

test("Artifacts error state shows Artifacts copy", async () => {
  await openArtifactsPage((fake) => {
    fake.bridge.listDocuments = async () => {
      throw new Error("[unavailable] Cloud unreachable");
    };
  });

  expect(await screen.findByText("Could not load Artifacts")).toBeTruthy();
});

test("session Artifact card uses Artifact copy in its accessible label", async () => {
  await openSession([
    {
      sessionUpdate: "_cycle/documents/changed",
      documentId: "doc-1",
      title: "Release Plan",
      version: 1,
      kind: "created",
    } as unknown as SessionUpdate,
  ]);

  expect(
    await screen.findByRole("button", {
      name: "Open Artifact Release Plan (v1, Created)",
    }),
  ).toBeTruthy();
});
