import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { META } from "@cycle/protocol";
import { mockPortal } from "../../../packages/model-gateway/test/mock-portal.ts";
import { teamProviderPath } from "../src/data-dir.ts";
import { ModelProviders, withProviderModels } from "../src/providers.ts";
import { protectedFiles } from "../src/secrets.ts";
import { TeamProvider } from "../src/team-provider.ts";

let dir: string;
let portal: ReturnType<typeof mockPortal>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cycle-team-"));
  portal = mockPortal();
});
afterEach(async () => {
  portal.stop();
  await rm(dir, { recursive: true, force: true });
});

const path = () => teamProviderPath(dir);
const creds = (token: string, id = 1) => ({
  sub: "user-1",
  tokenId: id,
  token,
  label: "cycle@local#abc123",
  gatewayUrl: portal.url,
});

test("a key goes in once: 0600 on disk, protected from agents, in no answer", async () => {
  const minted = portal.seed("cycle@local#abc123");
  const team = await TeamProvider.load(path());
  const status = await team.set(creds(minted.token, minted.id));
  expect(status.state).toBe("connected");
  expect(status.sub).toBe("user-1");
  expect(status.models.length).toBeGreaterThan(0);
  expect(JSON.stringify(status)).not.toContain(minted.token);
  expect(JSON.stringify(team.models())).not.toContain(minted.token);
  expect((await stat(path())).mode & 0o777).toBe(0o600);
  expect(await Bun.file(path()).text()).toContain(minted.token);
  expect(protectedFiles(dir)).toContain(path());
  await team.close();
});

test("models are grouped by the maker, not the route", async () => {
  const minted = portal.seed("x");
  const team = await TeamProvider.load(path());
  await team.set(creds(minted.token, minted.id));
  const groups = new Set(team.models().map((info) => info.provider.name));
  expect(
    [...groups].every((name) => ["OpenAI", "Anthropic", "DeepSeek", "Z.AI"].includes(name)),
  ).toBe(true);
  expect(groups.size).toBeGreaterThan(1);
  for (const info of team.models()) {
    expect(info.id.startsWith("team/")).toBe(true);
    expect(info.provider.id.startsWith("team:")).toBe(true);
    expect(info.id.startsWith("team/typesafe/")).toBe(false);
  }
  await team.close();
});

test("a key the gateway refuses is an error with a word, and no models", async () => {
  const team = await TeamProvider.load(path());
  const status = await team.set(creds("vk-wrong"));
  expect(status).toMatchObject({ state: "error", reason: "unauthorized", models: [] });
  expect(JSON.stringify(status)).not.toContain("vk-wrong");
  await team.close();
});

test("an unreachable gateway is reported as unreachable", async () => {
  const minted = portal.seed("x");
  const team = await TeamProvider.load(path());
  portal.stop();
  const status = await team.set(creds(minted.token, minted.id));
  expect(status).toMatchObject({ state: "error", reason: "unreachable" });
  portal = mockPortal();
  await team.close();
});

test("clear removes the key and the models at once; revoke asks the gateway once", async () => {
  const minted = portal.seed("cycle@local#abc123");
  const team = await TeamProvider.load(path());
  let changes = 0;
  team.onChange(() => changes++);
  await team.set(creds(minted.token, minted.id));
  const status = await team.clear(true);
  expect(changes).toBeGreaterThan(0);
  expect(status).toMatchObject({ state: "disconnected", sub: null, models: [] });
  expect(team.models()).toEqual([]);
  expect(minted.revoked).toBe(true);
  expect(await Bun.file(path()).text()).not.toContain(minted.token);
  await team.close();
});

test("a failed revoke does not keep the key", async () => {
  const minted = portal.seed("x");
  const team = await TeamProvider.load(path());
  await team.set(creds(minted.token, minted.id));
  portal.stop();
  expect((await team.clear(true)).state).toBe("disconnected");
  expect(await Bun.file(path()).text()).not.toContain(minted.token);
  portal = mockPortal();
  await team.close();
});

test("the saved key is read again at start, and refresh reads the catalog again", async () => {
  const minted = portal.seed("x");
  const first = await TeamProvider.load(path());
  await first.set(creds(minted.token, minted.id));
  await first.close();
  const second = await TeamProvider.load(path());
  expect(second.status().state).toBe("connecting");
  expect((await second.refresh()).state).toBe("connected");
  expect(second.status().models.length).toBeGreaterThan(0);
  await second.close();
});

test("the team's models join the owner's, are offered to Codex by maker and resolve for the gateway", async () => {
  const minted = portal.seed("x");
  const team = await TeamProvider.load(path());
  const providers = await ModelProviders.load(join(dir, "providers.json"), team);
  expect(providers.adapterConfig()).toBeUndefined();
  let announced = 0;
  providers.onChange(() => announced++);
  await team.set(creds(minted.token, minted.id));
  expect(announced).toBeGreaterThan(0);
  const own = providers.adapterConfig();
  expect(own?.models.length).toBe(team.models().length);
  const schema = { properties: { model: { oneOf: [] as unknown[] } } };
  const out = withProviderModels(schema, providers.models()) as typeof schema;
  const first = out.properties.model.oneOf[0] as { _meta: Record<string, { id: string }> };
  expect(first._meta[META.provider]?.id.startsWith("team:")).toBe(true);
  // The key is the gateway's to use, never in what Codex is told of the models.
  expect(JSON.stringify(own?.models)).not.toContain(minted.token);
  const model = team.status().models[0];
  const resolved = team.resolve(model?.id ?? "");
  expect(resolved?.apiKey).toBe(minted.token);
  await team.clear();
  expect(providers.adapterConfig()).toBeUndefined();
  expect(providers.models()).toEqual([]);
  await providers.close();
});

test("an owner's provider never takes the id `team`", async () => {
  const providers = await ModelProviders.load(join(dir, "providers.json"));
  const saved = await providers.save({
    name: "Team",
    kind: "custom",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    models: [
      { id: "m", name: "m", reasoning: false, images: false, contextWindow: 1000, maxTokens: 100 },
    ],
  });
  expect(saved.id).toBe("team-2");
  await providers.close();
});

test("a catalog read that fails for the network keeps the last good catalog", async () => {
  const minted = portal.seed("x");
  const team = await TeamProvider.load(path());
  await team.set(creds(minted.token, minted.id));
  const count = team.status().models.length;
  expect(count).toBeGreaterThan(0);
  portal.stop();
  const status = await team.refresh();
  expect(status).toMatchObject({ state: "error", reason: "unreachable" });
  expect(status.models.length).toBe(count);
  portal = mockPortal();
  await team.close();
});
