import { expect, test } from "bun:test";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import { CycleErrorCode, META } from "@cycle/protocol";
import {
  type BuiltinBundle,
  ConnectorService,
  Daemon,
  type PluginProvider,
  type ProviderPlugin,
} from "../src/index.ts";
import { connectClient, until } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { daemonHarness } from "./support.ts";

/**
 * Session plugins (docs/protocol.md §6 "会话插件"): named by the client, found by the daemon among the ones it ships, told
 * to the agent of that session only, on every start; never the person's to see or change.
 */

let dir: string;
const open = daemonHarness<Daemon>((made) => {
  dir = made;
});

const BUNDLE: BuiltinBundle = {
  root: "/shipped/session-plugins",
  marketplace: "cycle-session",
  plugins: [
    {
      name: "cycle-research",
      version: "0.1.0",
      dir: "/shipped/session-plugins/plugins/cycle-research",
    },
    { name: "cycle-shape", version: "0.1.0", dir: "/shipped/session-plugins/plugins/cycle-shape" },
  ],
};

const SHAPE = {
  name: "cycle-shape",
  dir: "/shipped/session-plugins/plugins/cycle-shape",
  marketplace: "cycle-session",
};

/** An agent's plugin machinery with one plugin of the person's and the session plugins installed, off. */
const provider = () => {
  const calls: string[] = [];
  const control = { failSession: false };
  const mine: ProviderPlugin = {
    id: "mine@market",
    name: "mine",
    sourceId: "market",
    installed: true,
    enabled: true,
    scope: "user",
  };
  const hidden: ProviderPlugin = {
    id: "cycle-shape@cycle-session",
    name: "cycle-shape",
    sourceId: "cycle-session",
    installed: true,
    enabled: false,
    scope: "user",
  };
  const plugins: PluginProvider = {
    snapshot: async () => ({
      sources: [
        { id: "market", name: "market", kind: "directory" as const, removable: true },
        { id: "cycle-session", name: "cycle-session", kind: "directory" as const, removable: true },
      ],
      installed: [mine, hidden],
      available: [mine, hidden],
    }),
    installed: async () => [mine, hidden],
    install: async (id) => void calls.push(`install ${id}`),
    uninstall: async (id) => void calls.push(`uninstall ${id}`),
    update: async (id) => {
      calls.push(`update ${id}`);
      return { updated: false };
    },
    setEnabled: async (id, enabled) => void calls.push(`${enabled ? "enable" : "disable"} ${id}`),
    addSource: async () => "x",
    removeSource: async (id) => void calls.push(`remove ${id}`),
    refreshSource: async (id) => void calls.push(`refresh ${id ?? "*"}`),
    ensureSession: async (bundle) => {
      calls.push(`ensureSession ${bundle.marketplace}`);
      if (control.failSession) throw new Error("codex is not installed");
    },
  };
  return { plugins, calls, control };
};

const start = async (
  options: { sessionPlugins?: boolean; withProvider?: ReturnType<typeof provider> } = {},
) => {
  const fake = fakeAgent();
  const given = options.withProvider;
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [
      {
        ...fake.definition,
        ...(options.sessionPlugins === false ? {} : { sessionPlugins: true }),
        ...(given !== undefined ? { plugins: given.plugins } : {}),
      },
    ],
    connectors: await ConnectorService.load(dir),
    sessionPlugins: BUNDLE,
  });
  open.push(daemon);
  return { daemon, fake, c: await connectClient(daemon) };
};

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: number; message: string; data?: { reason?: string; name?: string } };
  }
  throw new Error("it did not fail");
};

test("the daemon says it takes session plugins when it ships some, and not otherwise", async () => {
  const { c } = await start();
  const caps = (c.init._meta as Record<string, Record<string, unknown>>)[META.capabilities];
  expect(caps?.sessionPlugins).toBe(true);
  const fake = fakeAgent();
  const without = await Daemon.start({ dataDir: `${dir}/b`, agents: [fake.definition] });
  open.push(without);
  const d = await connectClient(without);
  const none = (d.init._meta as Record<string, Record<string, unknown>>)[META.capabilities];
  expect(none?.sessionPlugins).toBeUndefined();
});

test("a session plugin asked for reaches that session's agent, by its folder here, on creation and after a restart", async () => {
  const first = await start();
  const { sessionId } = await first.c.agent.request(methods.agent.session.new, {
    cwd: "/tmp",
    _meta: { [META.plugins]: ["cycle-shape"] },
  });
  expect(first.fake.log.news[0]?._meta).toMatchObject({ [META.plugins]: [SHAPE] });
  // A session that asks for none is told of none.
  await first.c.agent.request(methods.agent.session.new, { cwd: "/tmp" });
  const plain = (first.fake.log.news[1]?._meta ?? {}) as Record<string, unknown>;
  expect(plain[META.plugins]).toBeUndefined();
  await first.daemon.close();
  open.length = 0;

  // On record: the agent started again for the session is told again.
  const second = await start();
  await second.c.agent.request(methods.agent.session.resume, { sessionId, cwd: "/tmp" });
  await second.c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "go on" }],
  });
  await until(() => second.fake.log.resumes.length === 1, "the agent to be resumed");
  expect(second.fake.log.resumes[0]?._meta).toMatchObject({ [META.plugins]: [SHAPE] });
});

test("a session is not made without what it asked for: an unknown plugin, an agent that cannot load one, a bad list", async () => {
  const { c, fake } = await start();
  const unknown = await errorOf(
    c.agent.request(methods.agent.session.new, {
      cwd: "/tmp",
      _meta: { [META.plugins]: ["cycle-nope"] },
    }),
  );
  expect(unknown.code).toBe(-32602);
  expect(unknown.data).toMatchObject({ reason: "unknown_plugin", name: "cycle-nope" });
  for (const bad of [
    ["../etc"],
    ["/shipped/session-plugins/plugins/cycle-shape"],
    ["cycle-shape", "cycle-shape"],
    [],
  ])
    expect(
      (
        await errorOf(
          c.agent.request(methods.agent.session.new, {
            cwd: "/tmp",
            _meta: { [META.plugins]: bad },
          }),
        )
      ).code,
    ).toBe(-32602);
  expect(fake.log.news).toEqual([]);
  await open[0]?.close();
  open.length = 0;

  const without = await start({ sessionPlugins: false });
  const refused = await errorOf(
    without.c.agent.request(methods.agent.session.new, {
      cwd: "/tmp",
      _meta: { [META.plugins]: ["cycle-shape"] },
    }),
  );
  expect(refused.code).toBe(-32602);
  expect(refused.data?.reason).toBe("unsupported");
  expect(without.fake.log.news).toEqual([]);
});

test("for an agent that loads a plugin once installed, they are made ready before each session; a failure is the session's", async () => {
  const given = provider();
  given.control.failSession = true;
  const { c, fake } = await start({ withProvider: given });
  const failed = await errorOf(
    c.agent.request(methods.agent.session.new, {
      cwd: "/tmp",
      _meta: { [META.plugins]: ["cycle-shape"] },
    }),
  );
  expect(failed.message).toContain("could not be made ready");
  expect(fake.log.news).toEqual([]);

  given.control.failSession = false;
  await c.agent.request(methods.agent.session.new, {
    cwd: "/tmp",
    _meta: { [META.plugins]: ["cycle-shape"] },
  });
  await c.agent.request(methods.agent.session.new, {
    cwd: "/tmp",
    _meta: { [META.plugins]: ["cycle-research"] },
  });
  // Each time: something outside Cycle (the Codex CLI, its config.toml) may have changed them since.
  expect(given.calls.filter((call) => call.startsWith("ensureSession"))).toEqual([
    "ensureSession cycle-session",
    "ensureSession cycle-session",
    "ensureSession cycle-session",
  ]);
  expect(fake.log.news).toHaveLength(2);
});

test("the session plugins are not the person's: not listed, and nothing can be done to them", async () => {
  const given = provider();
  const { c } = await start({ withProvider: given });
  const call = <T>(method: string, params: object) =>
    c.agent.request(method as never, params as never) as Promise<T>;
  const listed = await call<{ sources: { id: string }[]; plugins: { id: string }[] }>(
    "_cycle/plugins/list",
    { agentId: "fake" },
  );
  expect(listed.plugins.map((p) => p.id)).toEqual(["mine@market"]);
  expect(listed.sources.map((s) => s.id)).toEqual(["market"]);
  const available = await call<{ plugins: { id: string }[] }>("_cycle/plugins/available", {
    agentId: "fake",
  });
  expect(available.plugins.map((p) => p.id)).toEqual(["mine@market"]);
  for (const [method, params] of [
    ["_cycle/plugins/set_enabled", { id: "cycle-shape@cycle-session", enabled: true }],
    ["_cycle/plugins/uninstall", { id: "cycle-shape@cycle-session" }],
    ["_cycle/plugins/update", { id: "cycle-shape@cycle-session" }],
    ["_cycle/plugins/install", { id: "cycle-shape@cycle-session", acknowledged: true }],
    ["_cycle/plugins/sources/remove", { id: "cycle-session" }],
    ["_cycle/plugins/sources/refresh", { id: "cycle-session" }],
  ] as const) {
    const refused = await errorOf(call(method, { agentId: "fake", ...params }));
    expect(refused.message).toContain("No such plugin");
  }
  expect(given.calls.filter((call) => !call.startsWith("ensureSession"))).toEqual([]);
});

test("a resumed session has them made ready again: after an update the agent is not left with an old copy or none", async () => {
  const given = provider();
  const first = await start({ withProvider: given });
  const { sessionId } = await first.c.agent.request(methods.agent.session.new, {
    cwd: "/tmp",
    _meta: { [META.plugins]: ["cycle-shape"] },
  });
  await first.daemon.close();
  open.length = 0;

  // The next daemon (an update, say) cannot make them ready: the session does not start without them.
  const again = provider();
  again.control.failSession = true;
  const second = await start({ withProvider: again });
  await second.c.agent.request(methods.agent.session.resume, { sessionId, cwd: "/tmp" });
  const refused = await errorOf(
    second.c.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "go on" }],
    }),
  );
  expect(refused.code).toBe(CycleErrorCode.AgentUnavailable);
  expect(second.fake.log.resumes).toEqual([]);

  // Once it can, the session goes on, told of them.
  again.control.failSession = false;
  await second.c.agent.request(methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "go on" }],
  });
  await until(() => second.fake.log.resumes.length === 1, "the agent to be resumed");
  expect(second.fake.log.resumes[0]?._meta).toMatchObject({ [META.plugins]: [SHAPE] });
  expect(again.calls.filter((call) => call.startsWith("ensureSession"))).toHaveLength(2);
});
