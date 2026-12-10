import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import type {
  LoopBoardAnswer,
  LoopProjectInfo,
  LoopSaveTicketStepsInput,
  LoopTicket,
  LoopTicketDetail,
} from "../../src/api.ts";
import { fakeBridge } from "../fake-bridge.ts";
import { renderApp } from "./render-app.tsx";

afterEach(cleanup);

const cycle: LoopProjectInfo = {
  name: "Cycle",
  projectKey: "CYC",
  repo: { displayName: "clawdot/cycle", forge: "github" },
};

const ticket = (n: number, column: string): LoopTicket => ({
  identifier: `CYC-${n}`,
  title: `Ticket ${n}`,
  priority: "high",
  column,
});

const detailOf = (
  base: LoopTicket,
  extra: Partial<LoopTicketDetail> = {},
): { kind: "ok"; ticket: LoopTicketDetail } => {
  const { graph: _summaryGraph, ...rest } = base;
  return {
    kind: "ok",
    ticket: {
      ...rest,
      actions: [],
      chat: "none",
      body: "Original description",
      acceptance: [],
      links: [],
      updatedAt: "2026-12-10T00:00:00.000Z",
      ...extra,
    },
  };
};

const makeBoard = (tickets: Record<string, LoopTicket[]>): LoopBoardAnswer => ({
  kind: "ok",
  stale: false,
  columns: [
    { id: 1, name: "Backlog", stateType: "backlog", tickets: tickets.Backlog ?? [], more: false },
    { id: 2, name: "Todo", stateType: "unstarted", tickets: tickets.Todo ?? [], more: false },
    {
      id: 3,
      name: "In Progress",
      stateType: "started",
      tickets: tickets["In Progress"] ?? [],
      more: false,
    },
    { id: 4, name: "Done", stateType: "completed", tickets: tickets.Done ?? [], more: false },
  ],
});

const BODY_WITH_GRAPH = `Keep this intro paragraph.

## 执行图

\`\`\`json
{
  "nodes": [
    {
      "id": "schema",
      "title": "Define protocol schema",
      "goal": "Add zod schemas for step validation.",
      "dependsOn": [],
      "verify": ["bun test ./packages/protocol/test/protocol.test.ts"]
    },
    {
      "id": "ui",
      "title": "Build drawer editor",
      "goal": "Render editable steps list in ticket drawer.",
      "dependsOn": ["schema"],
      "verify": ["bun run test:browser", "bun run check"]
    }
  ]
}
\`\`\`
`;

const switchKanbanView = async (
  user: ReturnType<typeof userEvent.setup>,
  view: "Board" | "Backlog" | "Epics",
) => {
  const group = await screen.findByRole("radiogroup", { name: "View" });
  await user.click(within(group).getByRole("radio", { name: new RegExp(`^${view}\\b`) }));
};

const at = <T,>(list: readonly T[], index: number): T => {
  const item = list[index];
  if (item === undefined) throw new Error(`Expected item at index ${index}`);
  return item;
};

test("Todo ticket supports adding, reordering, setting dependencies, deleting, saving steps and tracks enum-only analytics", async () => {
  const todoItem = ticket(656, "Todo");
  const savedCalls: [string, string, LoopSaveTicketStepsInput][] = [];
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: makeBoard({ Todo: [todoItem] }) },
    loopTickets: {
      "CYC-656": detailOf(todoItem, { body: "Plain body without graph" }),
    },
    loopSaveTicketSteps: (projectKey, identifier, input) => {
      savedCalls.push([projectKey, identifier, input]);
      return {
        kind: "ok",
        identifier,
        body: `${input.body}\n\n## 执行图\n\n\`\`\`json\n${JSON.stringify({ nodes: input.steps }, null, 2)}\n\`\`\`\n`,
        updatedAt: "2026-12-10T01:00:00.000Z",
      };
    },
  });

  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 656" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-656" });

  const stepsSection = (
    await within(drawer).findByRole("heading", { name: "Execution Steps" })
  ).closest("section");
  if (!stepsSection) throw new Error("Expected Execution Steps section");

  expect(within(stepsSection).getByText(/let Loop plan/i)).toBeTruthy();

  await user.click(within(stepsSection).getByRole("button", { name: "Add step" }));
  await user.click(within(stepsSection).getByRole("button", { name: "Add step" }));
  await user.click(within(stepsSection).getByRole("button", { name: "Add step" }));

  const stepItems = () => within(stepsSection).getAllByRole("listitem");
  expect(stepItems()).toHaveLength(3);

  // Fill step 1
  await user.type(within(at(stepItems(), 0)).getByRole("textbox", { name: "Title" }), "First step");
  await user.type(
    within(at(stepItems(), 0)).getByRole("textbox", { name: "Goal" }),
    "Do first work",
  );
  await user.type(
    within(at(stepItems(), 0)).getByRole("textbox", { name: "Verify commands" }),
    "bun test ./a.test.ts",
  );

  // Fill step 2
  await user.type(
    within(at(stepItems(), 1)).getByRole("textbox", { name: "Title" }),
    "Second step",
  );
  await user.type(
    within(at(stepItems(), 1)).getByRole("textbox", { name: "Goal" }),
    "Do second work",
  );
  await user.type(
    within(at(stepItems(), 1)).getByRole("textbox", { name: "Verify commands" }),
    "bun run check",
  );

  // Fill step 3
  await user.type(within(at(stepItems(), 2)).getByRole("textbox", { name: "Title" }), "Third step");
  await user.type(
    within(at(stepItems(), 2)).getByRole("textbox", { name: "Goal" }),
    "Temporary step",
  );

  // Set step 2 to depend on step 1 via dependency dropdown
  const depTrigger = within(at(stepItems(), 1)).getByRole("button", { name: /Depends on/ });
  await user.click(depTrigger);
  await user.click(await screen.findByRole("menuitemcheckbox", { name: "First step" }));
  await user.keyboard("{Escape}");
  expect(depTrigger.textContent).toContain("First step");

  // Reorder: move step 3 up to position 2
  await user.click(within(at(stepItems(), 2)).getByRole("button", { name: "Move step 3 up" }));
  expect(
    (within(at(stepItems(), 1)).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value,
  ).toBe("Third step");

  // Delete step 2 ("Third step")
  await user.click(within(at(stepItems(), 1)).getByRole("button", { name: "Remove step 2" }));
  expect(stepItems()).toHaveLength(2);
  expect(
    (within(at(stepItems(), 1)).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value,
  ).toBe("Second step");

  // Save steps
  await user.click(within(stepsSection).getByRole("button", { name: "Save steps" }));

  await waitFor(() => expect(savedCalls).toHaveLength(1));
  expect(savedCalls[0]).toEqual([
    "CYC",
    "CYC-656",
    {
      steps: [
        {
          id: "step-1",
          title: "First step",
          goal: "Do first work",
          dependsOn: [],
          verify: ["bun test ./a.test.ts"],
        },
        {
          id: "step-2",
          title: "Second step",
          goal: "Do second work",
          dependsOn: ["step-1"],
          verify: ["bun run check"],
        },
      ],
      body: "Plain body without graph",
      expectedUpdatedAt: "2026-12-10T00:00:00.000Z",
      column: "Todo",
      stateType: "unstarted",
    },
  ]);

  const stepEvents = fake
    .named("track")
    .filter(([, event]) => event === "loop_steps_edited")
    .map(([, , props]) => props);
  expect(stepEvents).toEqual([
    { action: "add" },
    { action: "add" },
    { action: "add" },
    { action: "reorder" },
    { action: "remove" },
  ]);
});

test("Backlog ticket pre-fills existing body graph and validation failure keeps user input and shows reasons", async () => {
  const backlogItem = ticket(657, "Backlog");
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: makeBoard({ Backlog: [backlogItem] }) },
    loopTickets: {
      "CYC-657": detailOf(backlogItem, { body: BODY_WITH_GRAPH }),
    },
    loopSaveTicketSteps: () => ({
      kind: "failed",
      reason: "invalid_graph",
      reasons: ["Cycle detected between schema and ui", "Verify command not allowed: rm -rf /"],
    }),
  });

  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await switchKanbanView(user, "Backlog");
  await user.click(await screen.findByRole("button", { name: "Ticket 657" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-657" });

  const stepsSection = (
    await within(drawer).findByRole("heading", { name: "Execution Steps" })
  ).closest("section");
  if (!stepsSection) throw new Error("Expected Execution Steps section");

  const items = within(stepsSection).getAllByRole("listitem");
  expect(items).toHaveLength(2);
  const firstStep = at(items, 0);
  const secondStep = at(items, 1);
  expect(
    (within(firstStep).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value,
  ).toBe("Define protocol schema");
  expect(
    (within(secondStep).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value,
  ).toBe("Build drawer editor");
  expect(within(secondStep).getByRole("button", { name: /Depends on/ }).textContent).toContain(
    "Define protocol schema",
  );

  // Edit first step with invalid verify command and click Save
  const verifyInput = within(firstStep).getByRole("textbox", {
    name: "Verify commands",
  }) as HTMLTextAreaElement;
  await user.clear(verifyInput);
  await user.type(verifyInput, "rm -rf /");
  const titleInput = within(firstStep).getByRole("textbox", { name: "Title" }) as HTMLInputElement;
  await user.clear(titleInput);
  await user.type(titleInput, "Unsaved edited title");

  await user.click(within(stepsSection).getByRole("button", { name: "Save steps" }));

  const alert = await within(stepsSection).findByRole("alert");
  expect(alert.textContent).toContain("Cycle detected between schema and ui");
  expect(alert.textContent).toContain("Verify command not allowed: rm -rf /");

  // All user-typed values remain intact
  expect(titleInput.value).toBe("Unsaved edited title");
  expect(verifyInput.value).toBe("rm -rf /");
});

test("Running (In Progress) ticket shows execution steps read-only without edit controls", async () => {
  const runningItem = ticket(658, "In Progress");
  const fake = fakeBridge({
    connected: true,
    workspaceRepos: { "/work": cycle.repo.displayName },
    loopProjects: { kind: "ok", projects: [cycle] },
    loopBoards: { CYC: makeBoard({ "In Progress": [runningItem] }) },
    loopTickets: {
      "CYC-658": detailOf(runningItem, { body: BODY_WITH_GRAPH }),
    },
  });

  await renderApp(fake.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Kanban" }));
  await user.click(await screen.findByRole("button", { name: "Ticket 658" }));
  const drawer = await screen.findByRole("complementary", { name: "CYC-658" });

  const stepsSection = (
    await within(drawer).findByRole("heading", { name: "Execution Steps" })
  ).closest("section");
  if (!stepsSection) throw new Error("Expected Execution Steps section");

  const items = Array.from(
    stepsSection.querySelectorAll<HTMLLIElement>('[data-slot="loop-step-readonly"]'),
  );
  expect(items).toHaveLength(2);
  expect(within(at(items, 0)).getByText("Define protocol schema")).toBeTruthy();
  expect(within(at(items, 1)).getByText("Build drawer editor")).toBeTruthy();
  expect(within(at(items, 1)).getByText("Define protocol schema")).toBeTruthy();
  expect(within(stepsSection).getByText("bun run test:browser")).toBeTruthy();

  // No editable controls
  expect(within(stepsSection).queryByRole("button", { name: "Add step" })).toBeNull();
  expect(within(stepsSection).queryByRole("button", { name: "Save steps" })).toBeNull();
  expect(within(stepsSection).queryByRole("textbox")).toBeNull();
});
