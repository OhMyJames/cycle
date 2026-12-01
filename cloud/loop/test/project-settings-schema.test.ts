// A cloud Project's settings (spec §2; DECISIONS D21.1): what `create_project` / `update_project` store is checked by
// `ProjectSettingsSchema` (strict) and read by `projectConfigFile`. The fields this work adds must go through it.

import { expect, test } from "bun:test";
import { type CloudProject, ProjectSettingsSchema, projectConfigFile } from "../src/config-file.ts";
import type { Verification } from "../src/verify-rules.ts";

const PY: Verification = {
  install: ["uv", "sync", "--frozen"],
  gate: [["uv", "run", "pytest", "-q"]],
  allow: [{ argv: ["uv", "run", "pytest"], rest: "pytest-nodes", evidence: "pytest" }],
};

export const project = (
  settings: unknown,
  forge: "github" | "gitlab" = "gitlab",
): CloudProject => ({
  projectKey: "infra.HUB",
  planUrl: "https://plan.example/api/mcp",
  planKey: "k",
  repo: {
    forge,
    url: forge === "gitlab" ? "https://code.example.com/g/hub" : "https://github.com/o/hub",
    defaultBranch: "main",
    ...(forge === "gitlab" ? { token: "t" } : {}),
  },
  settings,
});

test("a Project's settings take its verification, and the Loop reads it", () => {
  expect(ProjectSettingsSchema.safeParse({ verification: PY }).success).toBe(true);
  expect(projectConfigFile(project({ verification: PY })).verification).toEqual(PY);
});

test("a misspelt or unsafe verification is refused with its field path", () => {
  expect(() => projectConfigFile(project({ verificaton: PY }))).toThrow(
    /Unrecognized key|verificaton/,
  );
  expect(() =>
    projectConfigFile(
      project({ verification: { ...PY, allow: [{ argv: ["bash"], rest: "none" }] } }),
    ),
  ).toThrow(/settings\.verification\.allow\.0\.argv/);
});

test("settings without the new fields are read as before", () => {
  expect(projectConfigFile(project({}, "github")).verification).toBeUndefined();
});
