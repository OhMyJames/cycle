// D10 (spec §8): a session starts on its role's model and effort. They go with `session/new`, so an agent that serves
// the owner's models (`team/<id>`) begins on the right provider; `setConfig` afterwards would be too late.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, listenUnix } from "@cycle/daemon";
import { fakeAgent } from "../../../apps/daemon/test/fake-agent.ts";
import { DaemonSessions } from "../src/ports/sessions.ts";

let dir: string;
let cleanup: (() => Promise<void>)[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "al-start-model-"));
});
afterEach(async () => {
  for (const clean of cleanup.reverse()) await clean();
  cleanup = [];
  await rm(dir, { recursive: true, force: true });
});

/** Codex's schema marks `model` and `effort` open (harness/codex/src/settings.ts): any id, `team/<id>` included. */
const OPEN = {
  type: "string",
  oneOf: [{ const: "default", title: "Default" }],
  _meta: { "cycle/open": true },
};

const setup = async () => {
  const fake = fakeAgent(
    {},
    {
      configOptions: [],
      configSchema: {
        type: "object",
        properties: { model: OPEN, effort: OPEN, mode: { type: "string" } },
      },
    },
  );
  const daemon = await Daemon.start({
    dataDir: dir,
    agents: [{ ...fake.definition, id: "codex" }],
  });
  const socket = join(dir, "d.sock");
  const server = await listenUnix({
    path: socket,
    onConnection: ({ stream }) => void daemon.accept(stream),
  });
  const sessions = new DaemonSessions(socket, () => {});
  await sessions.start();
  cleanup.push(async () => {
    await sessions.close();
    server.close();
    await daemon.close();
  });
  const startedWith = () =>
    fake.log.news.map((n) => (n._meta as Record<string, unknown> | undefined)?.["cycle/model"]);
  return { fake, sessions, startedWith };
};

test("the session is started on the configured team model, not switched to it afterwards", async () => {
  const { sessions, startedWith, fake } = await setup();
  await sessions.create({
    role: "dev",
    agent: "codex",
    model: "team/magpie/gpt-6.1-sol",
    effort: "high",
    title: "t",
    cwd: "/tmp",
  });
  expect(startedWith()).toEqual(["team/magpie/gpt-6.1-sol"]);
  expect(fake.log.configs.map((c) => [c.configId, c.value])).toContainEqual(["effort", "high"]);
});

test("QA and review can start on a model other than Dev's", async () => {
  const { sessions, startedWith } = await setup();
  await sessions.create({ role: "dev", agent: "codex", model: "team/a", title: "t", cwd: "/tmp" });
  await sessions.create({ role: "qa", agent: "codex", model: "team/b", title: "t", cwd: "/tmp" });
  await sessions.create({
    role: "review",
    agent: "codex",
    model: "team/b",
    title: "t",
    cwd: "/tmp",
  });
  expect(startedWith()).toEqual(["team/a", "team/b", "team/b"]);
});

test("with no model or effort, session/new carries no configuration", async () => {
  const { sessions, fake } = await setup();
  await sessions.create({ role: "dev", agent: "codex", title: "t", cwd: "/tmp" });
  expect(fake.log.configs).toEqual([]);
  expect(
    fake.log.news.map((n) => (n._meta as Record<string, unknown> | undefined)?.["cycle/model"]),
  ).toEqual([undefined]);
});
