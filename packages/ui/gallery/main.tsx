// The gallery page: `index.html?s=<scenario>` draws that scenario with the real components over a scripted
// bridge, `?s=tokens` draws the tokens, and no `s` lists the scenarios. `&theme=light|dark` forces a scheme.
import { App, StoreProvider } from "@cycle/ui/react";
import { AppStore, BLANK_KEY, viewKey } from "@cycle/ui/store";
import { createRoot } from "react-dom/client";
import { fakeBridge } from "../test/fake-bridge.ts";
import { LOCAL, type Scenario, scenarios, sessionSnapshotOf, UP } from "./scenarios.ts";

const params = new URLSearchParams(location.search);
const name = params.get("s");
const theme = params.get("theme");
if (theme === "light" || theme === "dark") document.documentElement.style.colorScheme = theme;
// `&platform=darwin` draws it as it is on a Mac (the title bar); otherwise as the user agent says.
document.documentElement.dataset.platform =
  params.get("platform") ?? (/Mac/.test(navigator.userAgent) ? "darwin" : "other");

const root = document.getElementById("root");
if (root === null) throw new Error("no #root");

const bridgeFor = (scenario: Scenario) => {
  // The open workspace is the first Loop Project's repository, so the sidebar has its Console, Kanban and Timeline.
  const loopRepo =
    scenario.loop?.projects?.kind === "ok"
      ? scenario.loop.projects.projects[0]?.repo.displayName
      : undefined;
  const script = fakeBridge({
    connected: true,
    ...(scenario.update ? { update: scenario.update } : {}),
    ...(scenario.analytics ? { analytics: { available: true, enabled: true, noticed: true } } : {}),
    ...(scenario.language ? { preferences: { language: scenario.language } } : {}),
    ...(scenario.connectors ? { connectors: scenario.connectors } : {}),
    ...(scenario.plugins ? { plugins: scenario.plugins } : {}),
    ...(scenario.account ? { account: scenario.account } : {}),
    ...(scenario.environments ? { environments: structuredClone(scenario.environments) } : {}),
    ...(scenario.loop?.projects ? { loopProjects: scenario.loop.projects } : {}),
    ...(loopRepo !== undefined ? { workspaceRepos: { "/work": loopRepo } } : {}),
    ...(scenario.loop?.boards ? { loopBoards: scenario.loop.boards } : {}),
    ...(scenario.loop?.tickets ? { loopTickets: scenario.loop.tickets } : {}),
    ...(scenario.loop?.notices ? { loopNotices: scenario.loop.notices } : {}),
    ...(scenario.loop?.runs ? { loopRuns: scenario.loop.runs } : {}),
  });
  const locations = scenario.locations ?? [LOCAL];
  const status =
    scenario.status ??
    locations.map((h) =>
      scenario.trust !== undefined
        ? {
            ...UP(h.id),
            capabilities: { queue: true, files: true, folders: true, trust: true },
          }
        : UP(h.id),
    );
  if (scenario.trust !== undefined) {
    const trusted = scenario.trust;
    script.bridge.readTrust = async (_location, path) => ({
      path,
      trusted,
      from: trusted === null ? null : path,
    });
  }
  const sessions = Object.fromEntries(
    locations.map((location) => [
      location.id,
      (scenario.sessions ?? []).filter((session) => session.locationId === location.id),
    ]),
  );
  const planUsage = scenario.planUsage ?? {};
  script.bridge.planUsage = async () => planUsage;
  script.bridge.locations = async () => ({ locations, status, sessions });
  script.bridge.sessions = async (locationId) => sessions[locationId] ?? [];
  script.bridge.openSession = async (_locationId, sessionId) =>
    sessionSnapshotOf(scenario, sessionId);
  script.bridge.agents = async () =>
    scenario.noAgents
      ? []
      : [
          {
            id: "claude",
            name: "Claude",
            available: true,
            ...(scenario.attach ? { promptCapabilities: { image: {} } } : {}),
            configSchema: {
              type: "object",
              properties: {
                model: {
                  type: "string",
                  title: "Model",
                  oneOf: [
                    {
                      const: "default",
                      title: "Default model",
                      description: "Uses your Claude Code default.",
                    },
                    {
                      const: "sonnet",
                      title: "Sonnet",
                      description: "Balanced speed for everyday coding.",
                    },
                    {
                      const: "opus",
                      title: "Opus",
                      description: "Most capable for complex work.",
                    },
                    {
                      const: "haiku",
                      title: "Haiku",
                      description: "Fastest for quick edits and lookups.",
                    },
                  ],
                  default: "default",
                },
                effort: {
                  type: "string",
                  title: "Effort",
                  oneOf: [
                    {
                      const: "default",
                      title: "Default",
                      description: "Model default reasoning depth.",
                    },
                    {
                      const: "low",
                      title: "Low",
                      description: "Minimal reasoning for quick tasks.",
                    },
                    {
                      const: "medium",
                      title: "Medium",
                      description: "Balanced depth and speed.",
                    },
                    {
                      const: "high",
                      title: "High",
                      description: "Deeper reasoning for complex changes.",
                    },
                    {
                      const: "xhigh",
                      title: "XHigh",
                      description: "Extended reasoning for hard problems.",
                    },
                    {
                      const: "max",
                      title: "Max",
                      description: "Maximum depth for this session.",
                    },
                  ],
                  default: "default",
                },
                mode: {
                  type: "string",
                  title: "Permission mode",
                  oneOf: [
                    {
                      const: "auto",
                      title: "Auto",
                      description: "Reviews actions automatically; asks when unsure.",
                      _meta: { "cycle/recommended": true },
                    },
                    {
                      const: "default",
                      title: "Ask before acting",
                      description: "Asks before editing files or running commands.",
                    },
                    {
                      const: "plan",
                      title: "Plan mode",
                      description: "Plans changes first; waits for approval.",
                    },
                    {
                      const: "bypassPermissions",
                      title: "Bypass permissions",
                      description: "Runs all edits and commands without asking.",
                      _meta: { "cycle/danger": true },
                    },
                  ],
                  default: "auto",
                },
              },
            },
          },
        ];
  if (scenario.secondAgent) {
    const first = script.bridge.agents;
    script.bridge.agents = async (locationId) => [
      ...(await first(locationId)),
      { id: "codex", name: "Codex", available: true, configSchema: {} },
      { id: "agy", name: "Antigravity", available: true, configSchema: {} },
    ];
  }
  return script;
};

const list = () => {
  root.innerHTML = "";
  const ul = document.createElement("ul");
  ul.style.cssText = "font: 14px system-ui; padding: 1rem 2rem; line-height: 1.8";
  const all: [string, { title: string }][] = [
    ["tokens", { title: "Tokens, type, spacing, controls" }],
    ...Object.entries(scenarios),
  ];
  for (const [key, s] of all) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = `?s=${key}`;
    a.textContent = key;
    li.append(a, ` - ${s.title}`);
    ul.append(li);
  }
  root.append(ul);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scenario = async (key: string) => {
  const s = scenarios[key];
  if (s === undefined) return list();
  const script = bridgeFor(s);
  const store = new AppStore(script.bridge);
  createRoot(root).render(
    <StoreProvider store={store}>
      <App />
    </StoreProvider>,
  );
  await store.start();
  // The first session is chosen, as a click would.
  if (s.history !== undefined && (s.sessions ?? []).length > 0) {
    for (let i = 0; i < 100 && root.querySelector('[role="option"]') === null; i++) await sleep(30);
    (root.querySelector('[role="option"]') as HTMLElement | null)?.click();
    const first = s.sessions?.[0];
    if (s.sidePanel && first !== undefined)
      store.sidePanels.show(viewKey(first.locationId, first.sessionId), "overview");
  }
  if (s.blank !== undefined) {
    if (s.blank.starting !== undefined) script.bridge.createSession = () => new Promise(() => {});
    store.openBlank({ locationId: "local", cwd: s.blank.cwd });
    if (s.blank.starting !== undefined) {
      await sleep(100);
      store.drafts.setText(BLANK_KEY, s.blank.starting);
      void store.send();
    }
  }
  if (s.fails !== undefined) {
    const first = s.sessions?.[0];
    const words = s.fails;
    script.bridge.prompt = async () => {
      throw new Error(words);
    };
    await sleep(200);
    if (first !== undefined) {
      store.drafts.setText(viewKey(first.locationId, first.sessionId), "Run the tests again");
      await store.send();
    }
  }
  const opened = s.sessions?.[0];
  if (s.draft !== undefined && opened !== undefined) {
    // A draft is kept in the page's storage: these scenarios' sessions have ids of their own, so it reaches no other.
    const draftKey = viewKey(opened.locationId, opened.sessionId);
    store.drafts.setText(draftKey, s.draft.text);
    if (s.draft.attachments !== undefined)
      store.drafts.setAttachments(draftKey, s.draft.attachments);
  }
  await sleep(300);
  await s.after?.(root, script.emit);
  await sleep(400);
  document.title = "ready";
};

if (name === null) list();
else if (name === "tokens")
  void import("./tokens.tsx").then(({ drawTokens }) => {
    drawTokens(root);
    document.title = "ready";
  });
else void scenario(name);
