import { expect, test } from "bun:test";
import { type CloudProject, ProjectSettingsSchema, projectConfigFile } from "../src/config-file.ts";
import type { Verification } from "../src/verify-rules.ts";

const PY: Verification = {
  install: ["uv", "sync", "--frozen"],
  gate: [["uv", "run", "pytest", "-q"]],
  allow: [{ argv: ["uv", "run", "pytest"], rest: "pytest-nodes", evidence: "pytest" }],
};

const project = (settings: unknown, forge: "github" | "gitlab" = "gitlab"): CloudProject => ({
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

test("a Project's settings take the onboarding fields, and the Loop reads them", () => {
  const settings = {
    verification: PY,
    repo: { autoMerge: false, ciChecks: ["check"] },
    delivery: { moveToDoneOnMerge: true },
    graphFromIssueBody: true,
  };
  expect(ProjectSettingsSchema.safeParse(settings).success).toBe(true);
  const file = projectConfigFile(project(settings));
  expect(file.verification).toEqual(PY);
  expect(file.repo?.autoMerge).toBe(false);
  expect(file.delivery).toEqual({ moveToDoneOnMerge: true });
  expect(file.graphFromIssueBody).toBe(true);
});

test("a misspelt or unsafe field is refused with its path", () => {
  expect(() => projectConfigFile(project({ verificaton: PY }))).toThrow(
    /Unrecognized key|verificaton/,
  );
  expect(() =>
    projectConfigFile(
      project({ verification: { ...PY, allow: [{ argv: ["bash"], rest: "none" }] } }),
    ),
  ).toThrow(/settings\.verification\.allow\.0\.argv/);
  expect(() => projectConfigFile(project({ delivery: { moveToDone: true } }))).toThrow(/delivery/);
});

test("settings without the new fields are read as before", () => {
  const file = projectConfigFile(project({}, "github"));
  expect(file.verification).toBeUndefined();
  expect(file.repo?.autoMerge).toBeUndefined();
  expect(file.delivery).toBeUndefined();
  expect(file.graphFromIssueBody).toBeUndefined();
});
