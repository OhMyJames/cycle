import { expect, test } from "bun:test";
import { PortalClient, PortalError } from "@cycle/model-gateway";
import { Unreachable } from "@cycle/oidc";
import type { TeamStatus } from "@cycle/protocol";
import { type TeamClient, TeamModelsManager, teamTokenLabel } from "../src/main/team-models.ts";

const GATEWAY = "http://127.0.0.1:9";
const empty: TeamStatus = {
  state: "disconnected",
  sub: null,
  tokenId: null,
  label: null,
  reason: null,
  syncedAt: null,
  models: [],
};

/** A fake llm-portal over `fetch`: tokens of several labels, and who revoked what. */
const portal = (existing: { id: number; label: string }[]) => {
  const revoked: number[] = [];
  const minted: string[] = [];
  const calls: string[] = [];
  let nextId = 100;
  let modelsStatus = 200;
  const fake = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (method === "POST" && path === "/v1/tokens") {
      const label = JSON.parse(String(init?.body)).label as string;
      minted.push(label);
      const id = nextId++;
      existing.push({ id, label });
      return Response.json({ id, token: `vk-${id}`, label });
    }
    if (method === "GET" && path === "/v1/tokens")
      return Response.json({
        tokens: existing.map((t) => ({
          ...t,
          revoked_at: revoked.includes(t.id) ? "2026-01-01" : null,
        })),
      });
    if (method === "DELETE") {
      revoked.push(Number(path.split("/").pop()));
      return Response.json({});
    }
    if (path === "/v1/models")
      return modelsStatus === 200
        ? Response.json({ data: [{ id: "deepseek/deepseek-chat" }] })
        : new Response("{}", { status: modelsStatus });
    return new Response("{}", { status: 404 });
  };
  return {
    client: new PortalClient(GATEWAY, { fetch: fake }),
    revoked,
    minted,
    calls,
    failModels: () => {
      modelsStatus = 500;
    },
  };
};

const fakeDaemon = () => {
  let status: TeamStatus = empty;
  const log: string[] = [];
  const client: TeamClient = {
    teamStatus: async () => status,
    setTeamCredentials: async (c) => {
      log.push(`set ${c.label}`);
      status = {
        ...empty,
        state: "connected",
        sub: c.sub,
        tokenId: c.tokenId,
        label: c.label,
        models: [
          {
            id: "deepseek/deepseek-chat",
            ref: "team/deepseek/deepseek-chat",
            name: "DeepSeek Chat",
            vendor: "deepseek",
            vendorName: "DeepSeek",
            contextWindow: 128000,
            efforts: [],
          },
        ],
      };
      return status;
    },
    clearTeamCredentials: async (o) => {
      log.push(o?.revoke ? "clear+revoke" : "clear");
      status = empty;
      return status;
    },
    refreshTeamModels: async () => status,
  };
  return { client, log, preset: (s: TeamStatus) => (status = s) };
};

const setup = (existing: { id: number; label: string }[] = [], sub: string | undefined = "u1") => {
  const p = portal(existing);
  const daemon = fakeDaemon();
  const events: [string, Record<string, unknown>][] = [];
  const state: { sub: string | undefined; gate?: Promise<void> } = { sub };
  const manager = new TeamModelsManager({
    account: {
      sub: () => state.sub,
      accessToken: async () => {
        await state.gate;
        return "sso-token";
      },
    },
    portal: p.client,
    gatewayUrl: GATEWAY,
    connected: () => ["local"],
    clientOf: () => daemon.client,
    describe: () => ({ name: "My Mac", kind: "local" }),
    localId: "abcdef123456",
    track: (name, props) => events.push([name, props as Record<string, unknown>]),
    log: () => {},
  });
  return { p, daemon, events, manager, state };
};

test("label: cycle@name#id6, within 100 characters, one per environment", () => {
  expect(teamTokenLabel("My Mac", "abcdef123456")).toBe("cycle@My-Mac#abcdef");
  expect(teamTokenLabel("x".repeat(300), "abcdef123456").length).toBeLessThanOrEqual(100);
  expect(teamTokenLabel("a", "111111aaa")).not.toBe(teamTokenLabel("a", "222222aaa"));
});

test("mints, checks the models, hands over, and revokes only older keys of the same label", async () => {
  const label = teamTokenLabel("My Mac", "abcdef123456");
  const { p, daemon, events, manager } = setup([
    { id: 1, label },
    { id: 2, label: "cycle@other#zzzzzz" },
    { id: 3, label: "shrimpdot-durable@My-Mac" },
  ]);
  const status = await manager.sync("local", "auto");
  expect(status.state).toBe("connected");
  expect(daemon.log).toEqual([`set ${label}`]);
  expect(p.minted).toEqual([label]);
  expect(p.revoked).toEqual([1]);
  const order = p.calls.map((c) => c.split(" ")[1]);
  expect(order.indexOf("/v1/models")).toBeLessThan(order.lastIndexOf("/v1/tokens"));
  expect(events).toEqual([
    [
      "team_models_synced",
      { result: "ok", reason: "none", trigger: "auto", location: "local", model_count: 1 },
    ],
  ]);
});

test("an auto sync reuses a connected key; reconnect mints another", async () => {
  const { p, manager } = setup();
  await manager.sync("local", "auto");
  await manager.sync("local", "auto");
  expect(p.minted.length).toBe(1);
  await manager.reconnect("local");
  expect(p.minted.length).toBe(2);
  expect(p.revoked).toEqual([100]);
});

test("concurrent syncs of one environment share one mint", async () => {
  const { p, manager } = setup();
  await Promise.all([manager.sync("local"), manager.sync("local"), manager.sync("local")]);
  expect(p.minted.length).toBe(1);
});

test("a key that cannot list the models is revoked and never handed over", async () => {
  const { p, daemon, events, manager } = setup();
  p.failModels();
  const status = await manager.sync("local", "reconnect");
  expect(status.state).toBe("error");
  expect(status.reason).toBe("gateway_error");
  expect(daemon.log).toEqual([]);
  expect(p.revoked).toEqual([100]);
  expect(events[0]?.[1]).toMatchObject({ result: "error", reason: "gateway_error" });
  expect(JSON.stringify(events)).not.toContain("vk-");
});

test("sign-out revokes the key minted this run and clears the daemon", async () => {
  const { p, daemon, events, manager } = setup();
  await manager.sync("local");
  await manager.signOut();
  expect(p.revoked).toContain(100);
  expect(daemon.log.at(-1)).toBe("clear");
  expect(events.at(-1)).toEqual([
    "team_models_cleared",
    { trigger: "sign_out", revoke_result: "ok" },
  ]);
});

test("sign-out after a restart has the daemon revoke; a gateway failure does not stop it", async () => {
  const { daemon, events, manager } = setup();
  daemon.preset({ ...empty, state: "connected", sub: "u1", tokenId: 7, label: "l" });
  await manager.signOut();
  expect(daemon.log).toEqual(["clear+revoke"]);
  expect(events.at(-1)?.[0]).toBe("team_models_cleared");

  const again = setup();
  await again.manager.sync("local");
  // The gateway is gone: the revoke fails, the key is still removed.
  const broken = new TeamModelsManager({
    account: { sub: () => "u1", accessToken: async () => "t" },
    portal: {
      mint: async () => ({ id: 5, token: "vk-5" }),
      models: async () => [],
      tokens: async () => [],
      revoke: async () => {
        throw new PortalError("down", { network: true });
      },
    },
    gatewayUrl: GATEWAY,
    connected: () => ["local"],
    clientOf: () => again.daemon.client,
    describe: () => ({ name: "m", kind: "remote" }),
    localId: "x",
    track: (n, p) => again.events.push([n, p as Record<string, unknown>]),
    log: () => {},
  });
  await broken.reconnect("local");
  await broken.signOut({ switched: true });
  expect(again.daemon.log.at(-1)).toBe("clear");
  expect(again.events.at(-1)).toEqual([
    "team_models_cleared",
    { trigger: "account_switched", revoke_result: "failed" },
  ]);
});

test("a connection with a key of another account is cleared; signed out too", async () => {
  const other = setup([], "u2");
  other.daemon.preset({ ...empty, state: "connected", sub: "u1", tokenId: 7, label: "l" });
  await other.manager.sync("local", "auto");
  expect(other.daemon.log[0]).toBe("clear+revoke");
  expect(other.events[0]).toEqual([
    "team_models_cleared",
    { trigger: "mismatch", revoke_result: "skipped" },
  ]);
  expect(other.daemon.log[1]).toStartWith("set ");

  const off = setup([]);
  off.state.sub = undefined;
  off.daemon.preset({ ...empty, state: "connected", sub: "u1", tokenId: 7, label: "l" });
  await off.manager.sync("local", "auto");
  expect(off.daemon.log).toEqual(["clear+revoke"]);
  expect(off.p.minted).toEqual([]);
});

test("an older daemon (-32601) is quietly not connected", async () => {
  const { manager, daemon } = setup();
  daemon.client.teamStatus = async () => {
    throw Object.assign(new Error("Method not found"), { code: -32601 });
  };
  expect((await manager.sync("local")).state).toBe("disconnected");
  expect((await manager.status("local")).state).toBe("disconnected");
});

test("a gateway address that is plain http beyond loopback is refused", () => {
  expect(() => new PortalClient("http://llm-portal.example.com")).toThrow();
  expect(() => new PortalClient("http://127.0.0.1:8080")).not.toThrow();
});

test("a sign-out during a sync: the key just minted is revoked and never handed over", async () => {
  const { p, daemon, manager, state } = setup();
  const revokedBefore = p.revoked.length;
  let open: () => void = () => {};
  state.gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const sync = manager.sync("local", "auto");
  const out = manager.signOut();
  open();
  await Promise.all([sync, out]);
  expect(daemon.log.some((line) => line.startsWith("set "))).toBe(false);
  expect(p.revoked.length).toBe(revokedBefore + 1);
});

test("a sign-in as someone new syncs every connected environment", async () => {
  const { daemon, manager, state } = setup();
  manager.onAccount("u1");
  await manager.syncAll("auto");
  const sets = () => daemon.log.filter((line) => line.startsWith("set ")).length;
  expect(sets()).toBe(1);
  state.sub = "u2";
  manager.onAccount("u2");
  await manager.syncAll("auto");
  expect(sets()).toBeGreaterThan(1);
});

test("a failed sync tells the page, and an unreachable SSO is not 'unauthorized'", async () => {
  const { manager, state, events } = setup();
  const changed: string[] = [];
  const unreachable = new TeamModelsManager({
    account: {
      sub: () => state.sub,
      accessToken: async () => {
        throw new Unreachable("down");
      },
    },
    portal: {
      mint: async () => ({ id: 1, token: "t" }),
      models: async () => [],
      tokens: async () => [],
      revoke: async () => true,
    },
    gatewayUrl: GATEWAY,
    connected: () => ["local"],
    clientOf: () => setup().daemon.client,
    describe: () => ({ name: "m", kind: "local" }),
    localId: "x",
    track: (n, p) => events.push([n, p as Record<string, unknown>]),
    changed: (id) => changed.push(id),
    log: () => {},
  });
  await unreachable.sync("local");
  expect(changed).toEqual(["local"]);
  expect(events.at(-1)?.[1]).toMatchObject({ result: "error", reason: "unreachable" });
  void manager;
});
