import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import { createAdapter } from "../src/agent.ts";
import type { AdapterConfig } from "../src/server.ts";
import {
  SESSION_SKILLS_DIR,
  sessionSkillsFolder,
  withSessionPlugins,
} from "../src/session-plugins.ts";
import { defaultInitResult, defaultSessionResponse, FakeV1Agent } from "./fake-v1.ts";

/**
 * Session plugins for agy (docs/protocol.md §6 "会话插件"): their skills, copied into a folder agy finds skills in
 * (`.agents/skills/`), given to that session as a directory. Checked against agy 1.5.19 by hand: see the decision note.
 */

const root = mkdtempSync(join(tmpdir(), "cycle-agy-session-plugins-test-"));
const home = join(root, "agy-home");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const plugin = (name: string, skills: string[]) => {
  const dir = join(root, name);
  for (const skill of skills) {
    mkdirSync(join(dir, "skills", skill), { recursive: true });
    writeFileSync(
      join(dir, "skills", skill, "SKILL.md"),
      `---\nname: ${skill}\n---\n${name}/${skill}\n`,
    );
  }
  return { name, dir, marketplace: "cycle-session" };
};

test("the skills are copied into .agents/skills of a folder of their own, once per set of plugins", () => {
  // Left by an adapter that was killed (no such process): removed when this one first makes a folder.
  const left = join(home, SESSION_SKILLS_DIR, "999999999-1");
  mkdirSync(left, { recursive: true });
  const shape = plugin("cycle-shape", ["shape"]);
  const research = plugin("cycle-research", ["research"]);
  const folder = sessionSkillsFolder(home, [shape, research]);
  expect(readFileSync(join(folder, ".agents", "skills", "shape", "SKILL.md"), "utf8")).toContain(
    "cycle-shape/shape",
  );
  expect(existsSync(join(folder, ".agents", "skills", "research", "SKILL.md"))).toBe(true);
  // A copy under agy's HOME: what the session may write there is not the shipped file.
  expect(folder.startsWith(join(home, SESSION_SKILLS_DIR, `${process.pid}-`))).toBe(true);
  expect(sessionSkillsFolder(home, [shape, research])).toBe(folder);
  expect(sessionSkillsFolder(home, [shape])).not.toBe(folder);
  expect(existsSync(left)).toBe(false);
});

test("two skills of one name are refused: agy names a skill without its plugin", () => {
  const a = plugin("cycle-a", ["same"]);
  const b = plugin("cycle-b", ["same"]);
  expect(() => sessionSkillsFolder(home, [a, b])).toThrow(/skill named same/);
  // Refused again, not taken from a half-made copy; and the half-made copy is gone.
  expect(() => sessionSkillsFolder(home, [a, b])).toThrow(/skill named same/);
  for (const folder of readdirSync(join(home, SESSION_SKILLS_DIR)))
    expect(existsSync(join(home, SESSION_SKILLS_DIR, folder, ".agents", "skills", "same"))).toBe(
      false,
    );
});

test("a request that names none is as it was; one that does gets the folder after its own directories", () => {
  const params = { cwd: "/w", additionalDirectories: ["/extra"] };
  expect(withSessionPlugins(params, home)).toBe(params);
  const shape = plugin("cycle-shape-2", ["shape"]);
  const given = withSessionPlugins({ ...params, _meta: { "cycle/plugins": [shape] } }, home);
  expect(given.additionalDirectories?.[0]).toBe("/extra");
  expect(given.additionalDirectories?.[1]).toBe(sessionSkillsFolder(home, [shape]));
});

test("agy is given the folder on session/new and session/resume; a bad list is refused", async () => {
  const shape = plugin("cycle-shape-3", ["shape"]);
  let fake: FakeV1Agent | undefined;
  const config: AdapterConfig = {
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    agyExecutable: "/usr/local/bin/agy",
    pluginServers: async () => [],
    connect: (handlers) => {
      fake = new FakeV1Agent(handlers, (method) => {
        if (method === "initialize") return defaultInitResult("1.5.15");
        if (method === "session/new" || method === "session/resume")
          return defaultSessionResponse("agy-1");
        return {};
      });
      return fake;
    },
  };
  const adapter = createAdapter(config);
  try {
    await client().connectWith(adapter.app, async (agent) => {
      await agent.request(methods.agent.initialize, {
        protocolVersion: 2,
        capabilities: {},
        info: { name: "test", version: "1" },
      });
      const _meta = { "cycle/plugins": [shape] };
      await agent.request(methods.agent.session.new, { cwd: "/tmp/work", _meta } as never);
      await agent.request(methods.agent.session.resume, {
        sessionId: "agy-1",
        cwd: "/tmp/work",
        _meta,
      } as never);
      await expect(
        agent.request(methods.agent.session.new, {
          cwd: "/tmp/work",
          _meta: { "cycle/plugins": [{ name: "x" }] },
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
    });
  } finally {
    adapter.close();
  }
  const sent = (fake?.requests ?? [])
    .filter((r) => r.method === "session/new" || r.method === "session/resume")
    .map((r) => r.params as { additionalDirectories?: string[]; _meta?: Record<string, unknown> });
  expect(sent).toHaveLength(2);
  for (const params of sent) {
    expect(params.additionalDirectories).toEqual([sessionSkillsFolder(home, [shape])]);
    // Cycle's own `_meta` is not agy's.
    expect(params._meta?.["cycle/plugins"]).toBeUndefined();
  }
});
