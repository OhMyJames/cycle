import { expect, test } from "bun:test";
import {
  checkRole,
  parseRoleProfile,
  REVIEW_NEEDS,
  reviewConfigOf,
  reviewerProfile,
} from "../src/roles.ts";
import { config } from "./helpers.ts";

const profile = (header: string, body = "Do the review.") => `---\n${header}\n---\n${body}\n`;
const REVIEWER = `id: reviewer
description: Reviews
produces: review-verdict
access: readonly
agent:
  harness: codex
  model: gpt-5.4
  effort: high`;

test("a profile is its YAML header and its body as the instructions", () => {
  const p = parseRoleProfile(profile(REVIEWER, "Line one.\n\nLine two."), "t.md");
  expect(p).toEqual({
    id: "reviewer",
    description: "Reviews",
    produces: "review-verdict",
    access: "readonly",
    agent: { harness: "codex", model: "gpt-5.4", effort: "high" },
    instructions: "Line one.\n\nLine two.",
  });
  // CRLF files read the same.
  expect(parseRoleProfile(profile(REVIEWER).replace(/\n/g, "\r\n"), "t.md").id).toBe("reviewer");
});

test("a field the loop does not use, a missing field, a bad value or an empty body fails, naming the file", () => {
  expect(() => parseRoleProfile(profile(`${REVIEWER}\nskills: [a]`), "r.md")).toThrow(/^r\.md: /);
  expect(() =>
    parseRoleProfile(
      profile(REVIEWER.replace("  effort: high", "  effort: high\n  tools: [x]")),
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

test("a step refuses a profile that may write where it allows only reading, or that answers in another shape", () => {
  const writer = parseRoleProfile(
    profile(REVIEWER.replace("access: readonly", "access: write")),
    "w.md",
  );
  expect(() => checkRole(writer, REVIEW_NEEDS, "w.md")).toThrow(/only readonly/);
  const reader = parseRoleProfile(profile(REVIEWER), "r.md");
  expect(checkRole(reader, REVIEW_NEEDS, "r.md")).toBe(reader);
});

test("the shipped reviewer is read-only, answers a review verdict, and tells the session it is read-only", () => {
  const p = reviewerProfile();
  expect(p.id).toBe("reviewer");
  expect(p.access).toBe("readonly");
  expect(p.produces).toBe("review-verdict");
  expect(p.instructions).toContain("READ-ONLY");
  expect(p.instructions).toContain("REVIEW.md");
  // The contract stays in code, not in the profile.
  expect(p.instructions).not.toContain("<review>");
});

test("the review config comes from the profile; loop.json's fields are spread over it", () => {
  const fromCodex = reviewConfigOf(parseRoleProfile(profile(REVIEWER, "Be strict."), "r.md"));
  expect(fromCodex).toEqual({
    reviewAgent: "codex",
    reviewModel: "gpt-5.4",
    reviewEffort: "high",
    reviewInstructions: "Be strict.",
  });
  const bare = reviewConfigOf(
    parseRoleProfile(profile(REVIEWER.replace("\n  model: gpt-5.4\n  effort: high", "")), "r.md"),
  );
  expect("reviewModel" in bare || "reviewEffort" in bare).toBe(false);

  // Without loop.json fields the defaults are the shipped profile's; assemble.ts spreads loop.json's over them.
  const base = config();
  expect(base.reviewAgent).toBe(reviewerProfile().agent.harness);
  expect(base.reviewModel).toBe(reviewerProfile().agent.model);
  expect(base.reviewInstructions).toBe(reviewerProfile().instructions);
});
