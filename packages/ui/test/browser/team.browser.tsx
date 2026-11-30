import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import type { TeamStatus } from "../../src/api.ts";
import { fakeBridge } from "../fake-bridge.ts";
import { openSettings } from "./account-menu.ts";
import { renderApp } from "./render-app.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const model = (
  id: string,
  name: string,
  vendor: string,
  vendorName: string,
  contextWindow: number,
) => ({
  id,
  ref: `team/${id}`,
  name,
  vendor,
  vendorName,
  contextWindow,
  efforts: ["low", "high"],
});

const connected: TeamStatus = {
  state: "connected",
  sub: "u1",
  tokenId: 1,
  label: "cycle@local#abc123",
  reason: null,
  syncedAt: "2026-11-29T00:00:00.000Z",
  models: [
    model("magpie/gpt-6.1-sol", "GPT-6.1 Sol", "openai", "OpenAI", 272_000),
    model("magpie-claude-code/claude-x", "Claude X", "anthropic", "Anthropic", 1_000_000),
    model("deepseek/deepseek-chat", "DeepSeek Chat", "deepseek", "DeepSeek", 128_000),
    model("magpie/glm-5", "GLM 5", "zai", "Z.AI", 200_000),
  ],
};
const idle: TeamStatus = {
  state: "disconnected",
  sub: null,
  tokenId: null,
  label: null,
  reason: null,
  syncedAt: null,
  models: [],
};

const openTeam = async (status: TeamStatus) => {
  const script = fakeBridge({ connected: true });
  script.bridge.teamModelsStatus = async () => status;
  await renderApp(script.bridge);
  const user = userEvent.setup();
  await openSettings(user);
  await user.click(await screen.findByRole("tab", { name: /Team/ }));
  await screen.findByRole("heading", { name: "Team", level: 2 });
  return { user, script };
};

test("Team shows the models by the maker that serves them, with their context", async () => {
  await openTeam(connected);
  expect(await screen.findByText("Connected")).toBeTruthy();
  const expected: [string, string, string][] = [
    ["OpenAI", "GPT-6.1 Sol", "272K"],
    ["Anthropic", "Claude X", "1M"],
    ["DeepSeek", "DeepSeek Chat", "128K"],
    ["Z.AI", "GLM 5", "200K"],
  ];
  for (const [vendor, name, size] of expected) {
    const group = within(await screen.findByRole("region", { name: vendor }));
    expect(group.getByText(name)).toBeTruthy();
    expect(group.getByText(`${size} context`)).toBeTruthy();
  }
  expect(document.body.textContent).not.toMatch(/magpie|sub2api/);
});

test("Team: Refresh and Reconnect call the bridge", async () => {
  const { user, script } = await openTeam(connected);
  await user.click(await screen.findByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(script.named("refreshTeamModels").length).toBe(1));
  await user.click(screen.getByRole("button", { name: "Reconnect" }));
  await waitFor(() => expect(script.named("reconnectTeamModels").length).toBe(1));
});

test("Team: not connected is told from failed, and Refresh is off", async () => {
  await openTeam(idle);
  expect(await screen.findByText("Not connected")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  cleanup();
  await openTeam({ ...idle, state: "error", reason: "unreachable" });
  expect(await screen.findByText("Connection failed")).toBeTruthy();
  expect(screen.getByText(/cannot be reached from here/i)).toBeTruthy();
  expect(screen.getByText(/NetBird/i)).toBeTruthy();
});

test("Team: renders clear copy for every TeamReason and uses unified cloud gateway wording", async () => {
  const cases: [NonNullable<TeamStatus["reason"]>, RegExp][] = [
    ["unauthorized", /revoked|rejected/i],
    ["account_disabled", /disabled/i],
    ["unreachable", /NetBird/i],
    ["rate_limited", /rate-limited/i],
    ["budget_exceeded", /budget|quota/i],
    ["not_configured", /configured/i],
    ["gateway_error", /cloud gateway returned an error/i],
    ["empty_catalog", /lists no models/i],
    ["renewal_throttled", /paused.*Reconnect/i],
    ["other", /Could not connect to the cloud gateway/i],
  ];

  for (const [reason, pattern] of cases) {
    await openTeam({ ...idle, state: "error", reason });
    expect(await screen.findByText("Connection failed")).toBeTruthy();
    expect(screen.getByText(pattern)).toBeTruthy();
    // Unified cloud gateway wording: no mention of making a separate key per location.
    expect(document.body.textContent).toMatch(/cloud gateway credential/i);
    expect(document.body.textContent).not.toMatch(/key is made for/i);
    cleanup();
  }
});

test("the model menu of a new session groups the company's models by maker", async () => {
  const script = fakeBridge({ connected: true });
  script.bridge.agents = async () => [
    {
      id: "codex",
      name: "Codex",
      available: true,
      promptCapabilities: {},
      configSchema: {
        type: "object",
        properties: {
          model: {
            type: "string",
            title: "Model",
            default: "gpt-5",
            oneOf: [
              { const: "gpt-5", title: "GPT-5" },
              ...connected.models.map((m) => ({
                const: m.ref,
                title: m.name,
                _meta: {
                  "cycle/efforts": m.efforts,
                  "cycle/provider": { id: `team:${m.vendor}`, name: m.vendorName },
                },
              })),
            ],
          },
        },
      },
    },
  ];
  await renderApp(script.bridge);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New session" }));
  await screen.findByRole("heading", { name: "New session" });
  await user.click(await screen.findByRole("button", { name: /^Model: / }));
  const menu = within(await screen.findByRole("menu", { name: "Model" }));
  const headings = [...document.querySelectorAll('[data-slot="menu-group-label"]')].map(
    (h) => h.textContent,
  );
  expect(headings).toEqual(["Model", "OpenAI", "Anthropic", "DeepSeek", "Z.AI"]);
  expect(document.body.textContent).not.toMatch(/magpie|sub2api/);
  await user.click(menu.getByRole("menuitemradio", { name: "Claude X" }));
});
