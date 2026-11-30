import { describe, expect, test } from "bun:test";
import { LoopProjectsListResultSchema } from "@cycle/protocol/loop";
import { type Config, ConfigSchema } from "../src/config.ts";
import { startedColumnRole } from "../src/project.ts";
import { repoDisplayName } from "../src/projects.ts";
import { rpc } from "./rpc.ts";

const TOKENS = ["ghp_SECRETTOKEN_ONE_123", "glpat-SECRETTOKEN_TWO_456"];
const config: Config = ConfigSchema.parse({
  projects: [
    {
      name: "Cycle",
      projectKey: "CYC",
      repo: { url: "https://x-access-token:abc@github.com/clawdot/cycle.git", forge: "github" },
      token: TOKENS[0],
    },
    {
      name: "Docs",
      projectKey: "DOC",
      repo: { url: "git@gitlab.example.com:team/docs.git", forge: "gitlab" },
      token: TOKENS[1],
    },
  ],
});

describe("projects/list", () => {
  test("answers name, projectKey, repo display name and forge, and no token anywhere", async () => {
    const raw = JSON.stringify(await rpc(config, "projects/list"));
    for (const token of TOKENS) expect(raw).not.toContain(token);
    expect(raw).not.toContain("x-access-token");
    expect(raw).not.toContain("github.com");
    const result = LoopProjectsListResultSchema.parse(JSON.parse(raw).result);
    expect(result.projects).toEqual([
      {
        name: "Cycle",
        projectKey: "CYC",
        repo: { displayName: "clawdot/cycle", forge: "github" },
      },
      { name: "Docs", projectKey: "DOC", repo: { displayName: "team/docs", forge: "gitlab" } },
    ]);
  });

  test("an unknown method is -32601", async () => {
    expect((await rpc(config, "nope")).error?.code).toBe(-32601);
  });
});

test("repoDisplayName takes owner/name from https, ssh and scp forms", () => {
  expect(repoDisplayName("https://u:p@github.com/a/b.git")).toBe("a/b");
  expect(repoDisplayName("ssh://git@host.example/a/b")).toBe("a/b");
  expect(repoDisplayName("git@host.example:a/b.git")).toBe("a/b");
});

test("an address that is not owner/name is never echoed, credentials included", () => {
  expect(repoDisplayName("https://ghp_secret@github.com")).toBe("repository");
  expect(repoDisplayName("https://ghp_secret@github.com/")).toBe("repository");
  expect(repoDisplayName("github.com")).toBe("repository");
});

describe("startedColumnRole", () => {
  const columns = [
    { id: 5, stateType: "started", position: 40 },
    { id: 1, stateType: "backlog", position: 10 },
    { id: 4, stateType: "started", position: 30 },
    { id: 3, stateType: "unstarted", position: 20 },
    { id: 6, stateType: "started", position: 50 },
    { id: 7, stateType: "started", position: 60 },
    { id: 8, stateType: "completed", position: 70 },
  ];
  test("the 1st, 2nd and 3rd started column by position are progress, review, blocked; the rest null", () => {
    const roles = Object.fromEntries(columns.map((c) => [c.id, startedColumnRole(columns, c.id)]));
    expect(roles).toEqual({
      1: null,
      3: null,
      4: "progress",
      5: "review",
      6: "blocked",
      7: null,
      8: null,
    });
    expect(startedColumnRole(columns, 99)).toBeNull();
  });
});
