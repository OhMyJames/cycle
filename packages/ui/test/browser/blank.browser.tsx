// The blank page of a new session (CYCL-55): where it runs in one line above the box, the folders it already has
// sessions in, and one state with one way on when something stands between it and its first message.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import type { SessionSnapshot } from "../../src/api.ts";
import { applyUpdate, emptyConversation } from "../../src/model/index.ts";
import { fakeBridge, summary } from "../fake-bridge.ts";
import { chosenFolder, openFolders } from "./blank.ts";
import { boxText, press, ready, sleep, write } from "./box.ts";
import { mountApp } from "./mount.tsx";
import { renderApp } from "./render-app.tsx";

afterEach(cleanup);

const mount = (
  configure?: (script: ReturnType<typeof fakeBridge>) => void,
  options: Parameters<typeof mountApp>[0] = {},
) =>
  mountApp(options, {
    configure: (script) => {
      // Two folders with sessions on this computer: /work (newest) and /srv/api.
      script.bridge.sessions = async (locationId: string) => [
        summary("s1", locationId),
        { ...summary("s3", locationId), cwd: "/srv/api", updatedAt: "2019-12-01T00:00:00.000Z" },
      ];
      configure?.(script);
    },
  });

const png = (name: string) =>
  new File([Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: "image/png" });
const picker = () => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("no file input");
  return input;
};

const newSession = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: "New session" }));
  await screen.findByRole("heading", { name: "New session" });
};

test("the folder's menu offers the folders with sessions, and the one chosen is where the session starts", async () => {
  const { user, named } = await mount();
  await newSession(user);
  expect(await chosenFolder()).toBe("/work");
  const menu = await openFolders(user);
  // Newest first, each named by its last part with its path under it; the one chosen is marked.
  const items = within(menu).getAllByRole("menuitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "work/work",
    "api/srv/api",
    "Browse…",
    "Enter a path…",
  ]);
  await user.click(within(menu).getByRole("menuitem", { name: /^api/ }));
  expect(await chosenFolder()).toBe("/srv/api");
  await waitFor(() =>
    expect(document.activeElement?.closest('[data-slot="composer"]')).not.toBeNull(),
  );
  expect(named("track")).toContainEqual(["track", "blank_folder_chosen", { via: "recent" }]);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Fix the build");
  await press(box, "Enter");
  await waitFor(() => expect(named("createSession")).toHaveLength(1));
  expect(named("createSession")[0]?.[2]).toMatchObject({ cwd: "/srv/api" });
  // How long the page was open is reported in a word; nothing of what was written or where.
  const sent = named("track").find((call) => call[1] === "blank_sent");
  expect(sent).toEqual(["track", "blank_sent", { waited: "under_10s" }]);
  expect(JSON.stringify(named("track"))).not.toContain("/srv/api");
  expect(JSON.stringify(named("track"))).not.toContain("Fix the build");
});

test("a path typed is used with Enter, and is reported only as typed", async () => {
  const { user, named } = await mount();
  await newSession(user);
  const menu = await openFolders(user);
  await user.click(within(menu).getByRole("menuitem", { name: "Enter a path…" }));
  const dialog = await screen.findByRole("dialog", { name: "Enter a folder path" });
  const field = within(dialog).getByRole("textbox", { name: "Folder" });
  // The field has the focus, with the folder there is to start from.
  await waitFor(() => expect(document.activeElement).toBe(field));
  expect((field as HTMLInputElement).value).toBe("/work");
  await user.clear(field);
  await user.type(field, "/srv/new{Enter}");
  expect(await chosenFolder()).toBe("/srv/new");
  // With the folder settled, the focus is in the box, to write the message.
  await waitFor(() =>
    expect(document.activeElement?.closest('[data-slot="composer"]')).not.toBeNull(),
  );
  expect(named("track")).toContainEqual(["track", "blank_folder_chosen", { via: "typed" }]);
});

test("the page has no menu of its own: the settings are the box's chips", async () => {
  const { user } = await mount();
  await newSession(user);
  expect(screen.queryByRole("button", { name: "Settings for the new session" })).toBeNull();
  expect(screen.queryByText("The session starts when you send the first message.")).toBeNull();
});

test("the agent is chosen first, by its logo and name, as a chip like the others, on the page's one left edge (CYCL-220)", async () => {
  const configSchema = {
    type: "object",
    properties: {
      mode: { type: "string", title: "Mode", oneOf: [{ const: "auto", title: "Auto" }] },
    },
  };
  const { user } = await mount((script) => {
    script.bridge.agents = async () => [
      { id: "claude", name: "Claude", available: true, promptCapabilities: {}, configSchema },
      { id: "codex", name: "Codex", available: true, promptCapabilities: {}, configSchema },
    ];
  });
  await newSession(user);
  const agentChip = await screen.findByRole("button", { name: "Agent: Claude" });
  const where = screen.getByRole("group", { name: "Where the session runs" });
  // First in the line, before where it runs.
  expect(where.querySelector("button")).toBe(agentChip);
  expect(agentChip.querySelector('[data-slot="agent-logo"]')).not.toBeNull();
  // The same chip as the folder's and the box's: no edge, the same size and colour.
  const folder = await screen.findByRole("button", { name: /^(Folder: |Choose a folder)/ });
  const mode = await screen.findByRole("button", { name: /^Mode: / });
  const look = (el: Element) => {
    const s = getComputedStyle(el);
    return [s.fontSize, s.fontWeight, s.color, s.height, s.borderTopColor, s.backgroundColor];
  };
  expect(look(agentChip)).toEqual(look(folder));
  expect(look(agentChip)).toEqual(look(mode));
  expect(getComputedStyle(agentChip).borderTopColor).toBe("rgba(0, 0, 0, 0)");

  await user.click(agentChip);
  await user.click(await screen.findByRole("menuitemradio", { name: "Codex" }));
  const chosen = await screen.findByRole("button", { name: "Agent: Codex" });
  expect(chosen.textContent).toBe("Codex");

  // One left edge: the box's outer border. The heading's words, the chips' contents and the bar's start on it.
  const hero = screen.getByRole("heading", { name: "What should we work on?" });
  const box = document.querySelector('[data-slot="composer-box"]');
  if (box === null) throw new Error("no box");
  const edge = box.getBoundingClientRect().left;
  // Where an element's content starts: inside its border and padding.
  const start = (el: Element) => {
    const s = getComputedStyle(el);
    return (
      el.getBoundingClientRect().left +
      Number.parseFloat(s.borderLeftWidth) +
      Number.parseFloat(s.paddingLeft)
    );
  };
  expect(start(hero)).toBeCloseTo(edge, 0);
  expect(start(chosen)).toBeCloseTo(edge, 0);
  // The bar is drawn again for the agent now chosen.
  const bar = await screen.findByRole("button", { name: /^Mode: / });
  expect(start(bar)).toBeCloseTo(edge, 0);
  // The page's heading, larger than the title bar's.
  const title = screen.getByRole("heading", { name: "New session" });
  expect(Number.parseFloat(getComputedStyle(hero).fontSize)).toBeGreaterThan(
    Number.parseFloat(getComputedStyle(title).fontSize),
  );
});

test("a location that drops says so with a way back, and the draft and its images stay", async () => {
  const { user, named, emit } = await mount((script) => {
    script.bridge.agents = async () => [
      {
        id: "fake",
        name: "Fake",
        available: true,
        promptCapabilities: { image: {} },
        configSchema: {},
      },
    ];
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "keep this");
  await user.upload(picker(), png("shot.png"));
  expect(await screen.findByRole("button", { name: "Remove shot.png" })).toBeTruthy();
  await emit({
    type: "location-status",
    locationId: "local",
    state: "closed",
    error: "connection refused",
  });
  expect(await screen.findByText("Not connected to Local.")).toBeTruthy();
  // The draft can still be written: said here, once, and not by the box.
  expect(screen.getAllByText("You can keep editing your draft.")).toHaveLength(1);
  expect(screen.getAllByText("connection refused").length).toBeGreaterThan(0);
  // The page's own way back, beside what it says (the sidebar has one too).
  const stage = document.querySelector<HTMLElement>('[data-slot="blank-stage"]');
  if (stage === null) throw new Error("no blank page");
  await user.click(within(stage).getByRole("button", { name: "Connect again" }));
  expect(named("connect")).toHaveLength(1);
  expect(named("track")).toContainEqual(["track", "blank_connect_pressed", {}]);
  await emit({
    type: "location-status",
    locationId: "local",
    state: "connected",
    capabilities: { queue: true, files: true, folders: true },
  });
  await waitFor(() => expect(screen.queryByText("Not connected to Local.")).toBeNull());
  expect(boxText(box)).toBe("keep this");
  expect(screen.getByRole("button", { name: "Remove shot.png" })).toBeTruthy();
  expect(await chosenFolder()).toBe("/work");
  // And it goes as it was written, with its image.
  await press(box, "Enter");
  await waitFor(() => expect(named("prompt")).toHaveLength(1));
  const sent = named("prompt")[0]?.[3] as { type: string }[];
  expect(sent.map((block) => block.type)).toEqual(["text", "image"]);
});

test("with no agent the page says why once, and the box takes nothing", async () => {
  let asked = 0;
  const { user } = await mount((script) => {
    script.bridge.agents = async () => {
      asked += 1;
      return [];
    };
  });
  await newSession(user);
  expect(await screen.findByText("No agent is available on Local.")).toBeTruthy();
  // One reason, not a second one under it about the folder.
  expect(screen.queryByText("Choose a folder for the agent to work in.")).toBeNull();
  const box = await screen.findByRole("textbox", { name: "Message" });
  expect(box.getAttribute("contenteditable")).toBe("false");
  const before = asked;
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(asked).toBeGreaterThan(before));
});

test("a page opened in a folder starts with the box focused; one with no folder, with the folder", async () => {
  const { user } = await mount();
  await newSession(user);
  await waitFor(() =>
    expect(document.activeElement?.closest('[data-slot="composer"]')).not.toBeNull(),
  );
  cleanup();
  const again = await mount((script) => {
    script.bridge.sessions = async () => [];
  });
  await newSession(again.user);
  const folder = await screen.findByRole("button", { name: /^Choose a folder/ });
  await waitFor(() => expect(document.activeElement).toBe(folder));
});

test("a failed start sent again is reported as sent once, when its session is made", async () => {
  const { user, named, bridge } = await mount();
  let refuse = true;
  const create = bridge.createSession;
  bridge.createSession = async (...args) => {
    if (refuse) throw new Error("No such folder");
    return create(...args);
  };
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "hi");
  await press(box, "Enter");
  expect(await screen.findByText("No such folder")).toBeTruthy();
  expect(named("track").filter((call) => call[1] === "blank_sent")).toHaveLength(0);
  refuse = false;
  await waitFor(() => expect(boxText(box)).toBe("hi"));
  await press(box, "Enter");
  await waitFor(() => expect(named("prompt")).toHaveLength(1));
  expect(named("track").filter((call) => call[1] === "blank_sent")).toHaveLength(1);
});

test("the folders offered are this location's with sessions that are not archived", async () => {
  const { user } = await mount((script) => {
    script.bridge.sessions = async (locationId: string) => [
      summary("s1", locationId),
      { ...summary("s4", locationId), cwd: "/old", archived: true },
    ];
  });
  await newSession(user);
  const menu = await openFolders(user);
  expect(within(menu).queryByRole("menuitem", { name: /^old/ })).toBeNull();
  expect(within(menu).getByRole("menuitem", { name: /^work/ })).toBeTruthy();
});

test("a -32000 auth error keeps the draft, shows cycle login command, and tracks copy (CYCL-172)", async () => {
  const copied: string[] = [];
  const { user, named, bridge } = await mount((script) => {
    script.bridge.agents = async () => [
      {
        id: "agy",
        name: "Antigravity",
        available: true,
        promptCapabilities: {},
        configSchema: {},
      },
    ];
    script.bridge.copyText = async (text: string) => {
      copied.push(text);
      return true;
    };
  });
  bridge.createSession = async () => {
    throw Object.assign(
      new Error("Authentication required. Run `cycle login agy` on the daemon's machine. (-32000)"),
      { code: -32000 },
    );
  };
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "secret draft for agy");
  await press(box, "Enter");
  expect(await screen.findByText("Antigravity is not signed in on Local.")).toBeTruthy();
  expect(screen.getByText("cycle login agy")).toBeTruthy();
  await waitFor(() => expect(boxText(box)).toBe("secret draft for agy"));
  await user.click(screen.getByRole("button", { name: "Copy command" }));
  await waitFor(() => expect(copied).toEqual(["cycle login agy"]));
  expect(named("track")).toContainEqual([
    "track",
    "agent_setup_command_copied",
    { agent: "agy", kind: "login" },
  ]);
  expect(JSON.stringify(named("track"))).not.toContain("secret draft for agy");
  expect(JSON.stringify(named("track"))).not.toContain("cycle login agy");
});

test("a -32000 auth error offers Subscriptions, where the agent is signed in", async () => {
  const script = fakeBridge({
    connected: true,
    capabilities: { queue: true, files: true, folders: true, agentSetup: true },
  });
  script.bridge.agents = async () => [
    { id: "agy", name: "Antigravity", available: true, promptCapabilities: {}, configSchema: {} },
  ];
  script.bridge.createSession = async () => {
    throw Object.assign(new Error("Authentication required. (-32000)"), { code: -32000 });
  };
  await renderApp(script.bridge);
  const user = userEvent.setup();
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "hello");
  await press(box, "Enter");
  await user.click(await screen.findByRole("button", { name: "Open subscriptions" }));
  expect(await screen.findByRole("heading", { name: "Subscriptions", level: 2 })).toBeTruthy();
});

test("selecting an unavailable agy agent disables sending and shows the install command (CYCL-172)", async () => {
  let asked = 0;
  const { user } = await mount((script) => {
    script.bridge.agents = async () => {
      asked += 1;
      return [
        {
          id: "claude",
          name: "Claude Code",
          available: true,
          promptCapabilities: {},
          configSchema: {},
        },
        {
          id: "agy",
          name: "Antigravity",
          available: false,
          promptCapabilities: {},
          configSchema: {},
        },
      ];
    };
  });
  await newSession(user);
  await user.click(await screen.findByRole("button", { name: "Agent: Claude Code" }));
  await user.click(
    await screen.findByRole("menuitemradio", { name: "Antigravity (not installed)" }),
  );
  // The chip says what is chosen, with what stands in its way.
  expect(
    await screen.findByRole("button", { name: "Agent: Antigravity (not installed)" }),
  ).toBeTruthy();
  expect(await screen.findByText("Antigravity is not available on Local.")).toBeTruthy();
  expect(
    screen.getByText("curl -fsSL https://antigravity.google/cli/install.sh | bash"),
  ).toBeTruthy();
  const box = await screen.findByRole("textbox", { name: "Message" });
  expect(box.getAttribute("contenteditable")).toBe("false");
  const before = asked;
  await user.click(screen.getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(asked).toBeGreaterThan(before));
});

const userSnapshot = (text: string): SessionSnapshot => ({
  conversation: applyUpdate(emptyConversation(), {
    sessionUpdate: "user_message",
    messageId: "m1",
    content: [{ type: "text", text }],
  } as never),
  permissions: [],
  version: 1,
});

test("promoting a blank session keeps composer focus, collapses blank-where while starting, and avoids layout jump", async () => {
  let resolveOpen: (snapshot: SessionSnapshot) => void = () => {};
  const { user } = await mount((script) => {
    script.bridge.openSession = () =>
      new Promise<SessionSnapshot>((resolve) => {
        resolveOpen = resolve;
      });
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Ship the release");
  await press(box, "Enter");

  // While openSession is pending, the blank stage is starting with the first message visible and blank-where collapsed.
  expect(await screen.findByText("Ship the release")).toBeTruthy();
  const stage = document.querySelector<HTMLElement>('[data-slot="blank-stage"]');
  expect(stage?.hasAttribute("data-starting")).toBe(true);
  expect(stage?.hasAttribute("data-settling")).toBe(true);
  const where = document.querySelector<HTMLElement>('[data-slot="blank-where"]');
  expect(where).not.toBeNull();
  expect(where?.getBoundingClientRect().height).toBe(0);
  expect(getComputedStyle(where as Element).opacity).toBe("0");

  // Wait for the 200ms composer settle animation to finish, then record resting coordinates before promotion.
  await sleep(260);
  const startingComposerBox = document
    .querySelector<HTMLElement>('[data-slot="composer-box"]')
    ?.getBoundingClientRect();
  const startingMessage = screen.getByText("Ship the release").getBoundingClientRect();
  if (startingComposerBox === undefined) throw new Error("no starting composer box");

  resolveOpen(userSnapshot("Ship the release"));
  await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());

  // Formal session composer holds focus, accepts immediate typing, and lands at the same resting coordinates without a jump.
  const formalBox = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(document.activeElement).toBe(formalBox));
  expect(formalBox.getAttribute("contenteditable")).toBe("true");
  const formalComposerBox = document
    .querySelector<HTMLElement>('[data-slot="composer-box"]')
    ?.getBoundingClientRect();
  const formalMessage = screen.getByText("Ship the release").getBoundingClientRect();
  if (formalComposerBox === undefined) throw new Error("no formal composer box");
  expect(Math.abs(formalComposerBox.top - startingComposerBox.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(formalComposerBox.bottom - startingComposerBox.bottom)).toBeLessThanOrEqual(2);
  expect(Math.abs(formalMessage.top - startingMessage.top)).toBeLessThanOrEqual(2);
  await user.keyboard("follow up");
  await waitFor(() => expect(boxText(formalBox)).toBe("follow up"));
});

test("promoting a blank session does not steal focus if the user moved focus to the sidebar while starting", async () => {
  let resolveOpen: (snapshot: SessionSnapshot) => void = () => {};
  const { user } = await mount((script) => {
    script.bridge.openSession = () =>
      new Promise<SessionSnapshot>((resolve) => {
        resolveOpen = resolve;
      });
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Check focus");
  await press(box, "Enter");
  expect(await screen.findByText("Check focus")).toBeTruthy();

  const searchButton = screen.getByRole("button", { name: /Search/ });
  searchButton.focus();
  expect(document.activeElement).toBe(searchButton);

  resolveOpen(userSnapshot("Check focus"));
  await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());
  expect(document.activeElement).toBe(searchButton);
});

test("under prefers-reduced-motion: reduce, entering starting skips composer displacement animation", async () => {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    let resolveOpen: (snapshot: SessionSnapshot) => void = () => {};
    const { user } = await mount((script) => {
      script.bridge.openSession = () =>
        new Promise<SessionSnapshot>((resolve) => {
          resolveOpen = resolve;
        });
    });
    await newSession(user);
    const box = await screen.findByRole("textbox", { name: "Message" });
    await ready(box);
    await write(box, "Quiet transition");
    await press(box, "Enter");

    expect(await screen.findByText("Quiet transition")).toBeTruthy();
    const stage = document.querySelector<HTMLElement>('[data-slot="blank-stage"]');
    expect(stage?.hasAttribute("data-starting")).toBe(true);
    expect(stage?.hasAttribute("data-settling")).toBe(false);
    const composer = document.querySelector<HTMLElement>('[data-slot="composer"]');
    expect(getComputedStyle(composer as Element).animationName).toBe("none");
    const startingBox = document
      .querySelector<HTMLElement>('[data-slot="composer-box"]')
      ?.getBoundingClientRect();
    if (startingBox === undefined) throw new Error("no composer box");

    resolveOpen(userSnapshot("Quiet transition"));
    await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());
    const formalBox = document
      .querySelector<HTMLElement>('[data-slot="composer-box"]')
      ?.getBoundingClientRect();
    if (formalBox === undefined) throw new Error("no formal composer box");
    expect(Math.abs(formalBox.top - startingBox.top)).toBeLessThanOrEqual(2);
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

/**
 * Watches the sessions pane across every DOM commit during blank-to-session promotion and records any flash of
 * empty/loading states or disappearance/duplication of the first user message once it has appeared.
 */
const observeTransition = (expectedText: string) => {
  const pane = document.querySelector<HTMLElement>('[data-slot="place"][data-place="sessions"]');
  if (pane === null) throw new Error("no sessions pane");
  let sawMessage = false;
  const violations: string[] = [];
  const sample = () => {
    const userMessages = Array.from(
      pane.querySelectorAll<HTMLElement>('[data-slot="message"][data-role="user"]'),
    );
    const matches = userMessages.filter((el) => el.textContent?.includes(expectedText));
    if (matches.length > 0) sawMessage = true;
    if (!sawMessage) return;
    if (matches.length !== 1) violations.push(`expected 1 user message, saw ${matches.length}`);
    if (pane.querySelector('[data-slot="loading"]') !== null) violations.push("saw loading state");
    if (pane.querySelector('[data-slot="conversation-empty"]') !== null)
      violations.push("saw conversation-empty state");
    if (pane.querySelector('[data-slot="empty"]') !== null) violations.push("saw NoSession empty");
    if (pane.querySelector('[data-slot="conversation"][aria-busy="true"]') !== null)
      violations.push("saw conversation aria-busy=true");
  };
  const observer = new MutationObserver(sample);
  observer.observe(pane, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-busy", "data-slot", "hidden"],
  });
  return {
    sample,
    stop: () => {
      sample();
      observer.disconnect();
      return { sawMessage, violations };
    },
  };
};

test("end-to-end blank promotion keeps the first user message continuously visible with no loading or empty flash while streaming live updates", async () => {
  let resolveOpen: (snapshot: SessionSnapshot) => void = () => {};
  const { user, emit, named } = await mount(undefined, {
    snapshot: (_locationId, sessionId) => {
      if (sessionId === "s2") {
        return new Promise<SessionSnapshot>((resolve) => {
          resolveOpen = resolve;
        });
      }
      return { conversation: emptyConversation(), permissions: [], version: 0 };
    },
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Deploy to staging");

  const watcher = observeTransition("Deploy to staging");
  await press(box, "Enter");

  // Wait until openSession is in flight; first message is already shown on the blank stage.
  await waitFor(() => expect(named("openSession")).toHaveLength(1));
  expect(await screen.findByText("Deploy to staging")).toBeTruthy();
  watcher.sample();

  // Daemon announces the new session in the list (mounting SessionHeader on promotion) and streams live updates while openSession is still pending.
  await emit({
    type: "sessions",
    locationId: "local",
    sessions: [summary("s2", "local"), summary("s1", "local")],
  });
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 1,
    update: {
      sessionUpdate: "user_message",
      messageId: "m1",
      content: [{ type: "text", text: "Deploy to staging" }],
    } as never,
  });
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 2,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "a1",
      content: { type: "text", text: "Starting " },
    } as never,
  });

  // Record settled blank-stage geometry right before promotion.
  await sleep(260);
  const startingComposer = document
    .querySelector<HTMLElement>('[data-slot="composer-box"]')
    ?.getBoundingClientRect();
  const startingMessage = screen.getByText("Deploy to staging").getBoundingClientRect();
  if (startingComposer === undefined) throw new Error("no starting composer");

  resolveOpen(userSnapshot("Deploy to staging"));
  await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());
  expect(await screen.findByText("Starting")).toBeTruthy();

  // Subsequent live chunk after promotion appends seamlessly with no duplication.
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 3,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "a1",
      content: { type: "text", text: "deploy now." },
    } as never,
  });
  expect(await screen.findByText("Starting deploy now.")).toBeTruthy();

  const formalBox = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(document.activeElement).toBe(formalBox));
  const formalComposer = document
    .querySelector<HTMLElement>('[data-slot="composer-box"]')
    ?.getBoundingClientRect();
  const formalMessage = screen.getByText("Deploy to staging").getBoundingClientRect();
  if (formalComposer === undefined) throw new Error("no formal composer");
  expect(Math.abs(formalComposer.top - startingComposer.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(formalComposer.bottom - startingComposer.bottom)).toBeLessThanOrEqual(2);
  expect(Math.abs(formalMessage.top - startingMessage.top)).toBeLessThanOrEqual(2);

  const { sawMessage, violations } = watcher.stop();
  expect(sawMessage).toBe(true);
  expect(violations).toEqual([]);
});

test("promoting when openSession returns an empty snapshot keeps the seeded first message visible and replaces it cleanly on daemon echo", async () => {
  let resolveOpen: (snapshot: SessionSnapshot) => void = () => {};
  const { user, emit, named } = await mount(undefined, {
    snapshot: () =>
      new Promise<SessionSnapshot>((resolve) => {
        resolveOpen = resolve;
      }),
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Run the suite");

  const watcher = observeTransition("Run the suite");
  await press(box, "Enter");
  await waitFor(() => expect(named("openSession")).toHaveLength(1));
  expect(await screen.findByText("Run the suite")).toBeTruthy();

  // Snapshot returns empty before the daemon echoes the user message.
  resolveOpen({ conversation: emptyConversation(), permissions: [], version: 0 });
  await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());
  expect(screen.getByText("Run the suite")).toBeTruthy();

  // Daemon then emits status, echoes the real user message, and streams a reply.
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 1,
    update: { sessionUpdate: "state_update", state: "running" } as never,
  });
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 2,
    update: {
      sessionUpdate: "user_message",
      messageId: "real-u1",
      content: [{ type: "text", text: "Run the suite" }],
    } as never,
  });
  await emit({
    type: "update",
    locationId: "local",
    sessionId: "s2",
    version: 3,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "a1",
      content: { type: "text", text: "Running tests." },
    } as never,
  });
  await waitFor(() =>
    expect(
      document.querySelector('[data-slot="message"][data-role="agent"]')?.textContent,
    ).toContain("Running tests."),
  );

  const formalBox = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(document.activeElement).toBe(formalBox));

  const { sawMessage, violations } = watcher.stop();
  expect(sawMessage).toBe(true);
  expect(violations).toEqual([]);
});

test("promoting a blank session preserves composer focus even when openSession resolves immediately", async () => {
  const { user } = await mount(undefined, {
    snapshot: () => userSnapshot("Instant promotion"),
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Instant promotion");

  const watcher = observeTransition("Instant promotion");
  await press(box, "Enter");

  await waitFor(() => expect(document.querySelector('[data-slot="blank-stage"]')).toBeNull());
  const formalBox = await screen.findByRole("textbox", { name: "Message" });
  await waitFor(() => expect(document.activeElement).toBe(formalBox));
  await user.keyboard("still typing");
  await waitFor(() => expect(boxText(formalBox)).toBe("still typing"));

  const { sawMessage, violations } = watcher.stop();
  expect(sawMessage).toBe(true);
  expect(violations).toEqual([]);
});

test("switching to another session while blank promotion is pending does not pull the user back or steal focus", async () => {
  let resolveNew: (snapshot: SessionSnapshot) => void = () => {};
  const { user, named } = await mount(undefined, {
    snapshot: (_locationId, sessionId) => {
      if (sessionId === "s2") {
        return new Promise<SessionSnapshot>((resolve) => {
          resolveNew = resolve;
        });
      }
      return userSnapshot("Existing session s1");
    },
  });
  await newSession(user);
  const box = await screen.findByRole("textbox", { name: "Message" });
  await ready(box);
  await write(box, "Background start");
  await press(box, "Enter");
  await waitFor(() => expect(named("openSession").some((c) => c[2] === "s2")).toBe(true));

  // User navigates to an existing session in the sidebar while s2 is still preloading.
  const row = await screen.findByRole("option", { name: /work/ });
  await user.click(row);
  expect(await screen.findByText("Existing session s1")).toBeTruthy();

  const searchButton = screen.getByRole("button", { name: /Search/ });
  searchButton.focus();
  expect(document.activeElement).toBe(searchButton);

  // s2's openSession finishes later: must neither switch away from s1 nor steal focus.
  resolveNew(userSnapshot("Background start"));
  await sleep(40);
  expect(screen.getByText("Existing session s1")).toBeTruthy();
  expect(screen.queryByText("Background start")).toBeNull();
  expect(document.activeElement).toBe(searchButton);
});
