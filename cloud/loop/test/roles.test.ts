import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { readOnlyMode } from "../src/ports/sessions.ts";
import { checkRole, loadRoles, parseRoleProfile, ROLES, sessionAgent } from "../src/roles.ts";
import type { SessionRole } from "../src/types.ts";
import { config } from "./helpers.ts";

const profile = (header: string, body = "Do the review.") => `---\n${header}\n---\n${body}\n`;
const REVIEWER = `id: reviewer
description: Reviews
produces: review-verdict
access: readonly
agent:
  harness: codex
  codex:
    model: gpt-5.4
    effort: high`;
const ALL = Object.keys(ROLES) as SessionRole[];

test("a profile is its YAML header and its body as the instructions", () => {
  const p = parseRoleProfile(profile(REVIEWER, "Line one.\n\nLine two."), "t.md");
  expect(p).toEqual({
    id: "reviewer",
    description: "Reviews",
    produces: "review-verdict",
    access: "readonly",
    agent: { harness: "codex", codex: { model: "gpt-5.4", effort: "high" } },
    instructions: "Line one.\n\nLine two.",
  });
  // CRLF files read the same.
  expect(parseRoleProfile(profile(REVIEWER).replace(/\n/g, "\r\n"), "t.md").id).toBe("reviewer");
});

test("a field the loop does not use, a missing field, a bad value or an empty body fails, naming the file", () => {
  expect(() => parseRoleProfile(profile(`${REVIEWER}\nskills: [a]`), "r.md")).toThrow(/^r\.md: /);
  expect(() =>
    parseRoleProfile(
      profile(REVIEWER.replace("    effort: high", "    effort: high\n    tools: [x]")),
      "r.md",
    ),
  ).toThrow(/agent/);
  for (const bad of [
    "  tools: [x]",
    "  codex: high",
    "  codex: { model: '' }",
    "  codex: { tools: x }",
  ])
    expect(() =>
      parseRoleProfile(
        profile(REVIEWER.replace("  codex:\n    model: gpt-5.4\n    effort: high", bad)),
        "r.md",
      ),
    ).toThrow(/agent/);
  expect(() =>
    parseRoleProfile(profile(REVIEWER.replace("access: readonly", "access: all")), "r.md"),
  ).toThrow(/access/);
  expect(() =>
    parseRoleProfile(profile(REVIEWER.replace("produces: review-verdict\n", "")), "r.md"),
  ).toThrow(/produces/);
  expect(() => parseRoleProfile(profile(REVIEWER, "  "), "r.md")).toThrow(/body/);
  expect(() => parseRoleProfile("no header\n", "r.md")).toThrow(/YAML header/);
  expect(() => parseRoleProfile(profile("id: [unclosed"), "r.md")).toThrow(/YAML/);
});

test("a step takes only a profile with its answer and exactly its access", () => {
  const reader = parseRoleProfile(profile(REVIEWER), "r.md");
  const writer = parseRoleProfile(
    profile(REVIEWER.replace("access: readonly", "access: write")),
    "w.md",
  );
  expect(checkRole(reader, ROLES.review.needs, "r.md")).toBe(reader);
  expect(() => checkRole(writer, ROLES.review.needs, "w.md")).toThrow(/needs readonly/);
  // A read-only profile cannot be the developer: the policy would refuse every write it makes.
  expect(() => checkRole({ ...reader, produces: "progress" }, ROLES.dev.needs, "d.md")).toThrow(
    /needs write/,
  );
  expect(() => checkRole(reader, ROLES.qa.needs, "q.md")).toThrow(/reads verdict/);
});

test("every role has a shipped profile, and its access is what the session policy enforces", () => {
  const roles = loadRoles();
  for (const role of ALL) {
    const p = roles[role];
    expect(p.id).toBe(ROLES[role].id);
    expect(p.produces).toBe(ROLES[role].needs.produces);
    // ports/sessions.ts puts exactly the read-only roles in a mode that asks the policy (READ_ONLY_ROLES).
    expect(p.access === "readonly").toBe(readOnlyMode(role, "claude") !== undefined);
  }
});

test("the shipped instructions hold no answer format: those stay in code with what reads them", () => {
  const roles = loadRoles();
  for (const role of ALL) {
    const text = roles[role].instructions;
    for (const block of [
      "<review>",
      "<verdict>",
      "<progress>",
      "<triage>",
      "<summary>",
      "<split>",
      "<diagnosis>",
      "```json",
      "What I checked",
    ])
      if (!(role === "qa" && block === "What I checked")) expect(text).not.toContain(block);
    expect(text).not.toContain("${");
  }
  expect(roles.review.instructions).toContain("READ-ONLY");
  expect(roles.qa.instructions).toContain("READ-ONLY");
  expect(roles.result_doc.instructions).toContain("READ-ONLY");
  expect(roles.dev.instructions).toContain("Do not push");
});

test("agents resolve as before Role Profiles: loop.json's dev, qa and review fields cover the same roles", () => {
  // Before: devAgent for dev, graph planner, research, triage and shaping; qaAgent for the three QA roles and the
  // operator (CYC-486);
  // reviewAgent for the review; each "claude" when not written, and model and effort only from loop.json.
  const before = (
    o: Record<string, string | undefined>,
    role: SessionRole,
  ): { agent: string; model?: string; effort?: string } => {
    const group = ["qa", "result_doc", "research_qa", "shape_qa", "operator"].includes(role)
      ? "qa"
      : role === "review"
        ? "review"
        : "dev";
    const model = o[`${group}Model`];
    const effort = o[`${group}Effort`];
    return {
      agent: o[`${group}Agent`] ?? "claude",
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  };
  const cases: Record<string, string>[] = [
    {},
    { devAgent: "codex" },
    { qaAgent: "agy", qaModel: "m", qaEffort: "high" },
    { reviewAgent: "codex", devModel: "opus", devEffort: "low" },
  ];
  for (const over of cases)
    for (const role of ALL) {
      // The session plugins are new with Role Profiles; the agent, model and effort are as before.
      const { plugins: _plugins, ...agent } = sessionAgent(config(over), role);
      // Profiles now set model, effort and (dev) the agent per agent; loop.json still wins, so compare what it sets.
      const was = before(over, role);
      expect({ role, agent: agent.agent }).toEqual({
        role,
        agent: role === "dev" && over.devAgent === undefined ? "agy" : was.agent,
      });
      if (over[`${ROLES[role].group}Model`] !== undefined) expect(agent.model).toBe(was.model);
      if (over[`${ROLES[role].group}Effort`] !== undefined) expect(agent.effort).toBe(was.effort);
    }
});

test("a role's session plugins go to its sessions whatever the agent, and only the five roles that use a skill have any", () => {
  const roles = loadRoles();
  expect(
    Object.fromEntries(
      ALL.flatMap((role) => (roles[role].plugins ? [[role, roles[role].plugins]] : [])),
    ),
  ).toEqual({
    dev: ["cycle-dev"],
    research: ["cycle-research"],
    research_qa: ["cycle-research"],
    shape: ["cycle-shape"],
    shape_qa: ["cycle-shape"],
  });
  for (const over of [{}, { devAgent: "codex" }, { qaAgent: "agy" }]) {
    expect(sessionAgent(config(over), "shape_qa").plugins).toEqual(["cycle-shape"]);
    expect(sessionAgent(config(over), "dev").plugins).toEqual(["cycle-dev"]);
  }
  expect(sessionAgent(config({}), "qa")).not.toHaveProperty("plugins");
});

test("each session plugin a profile names ships with Cycle, and its body tells the role to use its skill", () => {
  const roles = loadRoles();
  // Read as files: the loop does not import the package (cloud/ and packages/ meet only at L1).
  const shipped = new URL(
    "../../../packages/clawdot-plugins/session-plugins/plugins/",
    import.meta.url,
  );
  for (const role of ALL)
    for (const name of roles[role].plugins ?? []) {
      const skills = readdirSync(new URL(`${name}/skills/`, shipped));
      expect(skills.length).toBeGreaterThan(0);
      for (const skill of skills)
        expect(roles[role].instructions).toContain(`Use the ${skill} skill`);
    }
});

test("a profile's plugins are names, each once", () => {
  const withPlugins = (list: string) =>
    parseRoleProfile(
      profile(REVIEWER.replace("access: readonly", `access: readonly\nplugins: ${list}`)),
      "r.md",
    );
  expect(withPlugins("[cycle-shape]").plugins).toEqual(["cycle-shape"]);
  expect(() => withPlugins("[../x]")).toThrow(/plugins/);
  expect(() => withPlugins("[a, a]")).toThrow(/twice/);
  expect(() => withPlugins("[]")).toThrow(/plugins/);
});

test("shipped profiles: every role has explicit model and effort tiers, with loop.json overrides winning", () => {
  const roles = loadRoles();
  for (const role of ALL) expect(roles[role].agent.harness).toBe(role === "dev" ? "agy" : "claude");
  expect(roles.dev.agent).toEqual({
    harness: "agy",
    agy: { model: "gemini-4-neon", effort: "medium" },
    claude: { model: "sonnet", effort: "high" },
  });
  expect(roles.review.agent).toEqual({
    harness: "claude",
    claude: { model: "opus", effort: "high" },
  });
  expect(roles.triage.agent).toEqual({
    harness: "claude",
    claude: { model: "sonnet", effort: "low" },
  });
  expect(roles.research.agent).toEqual({
    harness: "claude",
    claude: { model: "sonnet", effort: "high" },
  });
  for (const role of [
    "qa",
    "result_doc",
    "graph_planner",
    "shape",
    "shape_qa",
    "research_qa",
    "operator",
  ] as const)
    expect(roles[role].agent).toEqual({
      harness: "claude",
      claude: { model: "sonnet", effort: "medium" },
    });
  expect(sessionAgent(config({ roles }), "dev")).toEqual({
    agent: "agy",
    model: "gemini-4-neon",
    effort: "medium",
    plugins: ["cycle-dev"],
  });
  expect(sessionAgent(config({ roles }), "qa")).toEqual({
    agent: "claude",
    model: "sonnet",
    effort: "medium",
  });
  expect(sessionAgent(config({ roles }), "review")).toEqual({
    agent: "claude",
    model: "opus",
    effort: "high",
  });
  expect(sessionAgent(config({ roles, devAgent: "claude" }), "dev")).toEqual({
    agent: "claude",
    model: "sonnet",
    effort: "high",
    plugins: ["cycle-dev"],
  });
  expect(sessionAgent(config({ roles, devAgent: "codex" }), "dev")).toEqual({
    agent: "codex",
    plugins: ["cycle-dev"],
  });
  expect(sessionAgent(config({ roles, devModel: "m", devEffort: "low" }), "dev")).toEqual({
    agent: "agy",
    model: "m",
    effort: "low",
    plugins: ["cycle-dev"],
  });
  expect(sessionAgent(config({ roles }), "triage")).toEqual({
    agent: "claude",
    model: "sonnet",
    effort: "low",
  });
  expect(sessionAgent(config({ roles }), "graph_planner")).toEqual({
    agent: "claude",
    model: "sonnet",
    effort: "medium",
  });
  expect(sessionAgent(config({ roles }), "research")).toEqual({
    agent: "claude",
    model: "sonnet",
    effort: "high",
    plugins: ["cycle-research"],
  });
  // Switching a sonnet role to an unconfigured agent never leaks claude's model/effort.
  expect(sessionAgent(config({ roles, devAgent: "codex" }), "triage")).toEqual({ agent: "codex" });
});

test("a profile's model and effort go with its own agent only", () => {
  const own = parseRoleProfile(profile(REVIEWER), "r.md");
  const roles = { ...loadRoles(), review: own };
  expect(sessionAgent(config({ roles }), "review")).toEqual({
    agent: "codex",
    model: "gpt-5.4",
    effort: "high",
  });
  // loop.json names another agent: the profile's codex model is not sent to it.
  expect(sessionAgent(config({ roles, reviewAgent: "claude" }), "review")).toEqual({
    agent: "claude",
  });
  // loop.json names the same agent: the profile's model stays unless loop.json gives one.
  expect(
    sessionAgent(config({ roles, reviewAgent: "codex", reviewModel: "gpt-5.5" }), "review"),
  ).toEqual({ agent: "codex", model: "gpt-5.5", effort: "high" });
});
