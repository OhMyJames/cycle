// Role Profiles: what a role of the loop is, in one file per role (`cloud/loop/roles/<id>.md`). The YAML header says
// what the role produces, what it may touch and which agent runs it; the body is the role's standing instructions.
// What one task gives it (the work item, the diff), the shape of its answer and how that answer is read stay in code:
// a profile can change how a role works, not what the loop does with the result. Why: see
// .agents/notes/2026-11-28-loop-role-profiles-and-executors.md.
//
// Only the fields the loop uses are accepted; an unknown one fails the start, so a field that does nothing cannot
// look like it does something. The directory is inside the auto-merge floor (guard/floor.ts) and outside biome
// (biome.json), whose Markdown formatting flattens indented YAML in a header.

import { readFileSync } from "node:fs";
import { z } from "zod";

const text = z.string().trim().min(1);

const HeaderSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    description: text,
    /** The answer the role gives, by the name the code that reads it knows. */
    produces: z.enum(["review-verdict"]),
    /** `readonly`: the loop refuses any write (permission mode, command policy, worktree snapshot). */
    access: z.enum(["readonly", "write"]),
    agent: z
      .object({
        /** An agent id of the daemon (`claude`, `codex`, `agy`). */
        harness: text,
        model: text.optional(),
        effort: text.optional(),
      })
      .strict(),
  })
  .strict();

export type RoleProfile = z.infer<typeof HeaderSchema> & { instructions: string };

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/** A profile from its file's text; `source` names it in errors. */
export const parseRoleProfile = (raw: string, source: string): RoleProfile => {
  const match = FRONTMATTER.exec(raw.replace(/\r\n/g, "\n"));
  if (match === null) throw new Error(`${source}: no YAML header between --- lines`);
  let header: unknown;
  try {
    header = Bun.YAML.parse(match[1] ?? "");
  } catch (error) {
    throw new Error(
      `${source}: the header is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = HeaderSchema.safeParse(header);
  if (!parsed.success)
    throw new Error(
      `${source}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "header"}: ${i.message}`).join("; ")}`,
    );
  const instructions = (match[2] ?? "").trim();
  if (instructions === "")
    throw new Error(`${source}: the body (the role's instructions) is empty`);
  return { ...parsed.data, instructions };
};

/** What a step of a flow needs of the role it runs: the answer it reads and the access it allows. */
export type RoleNeeds = Pick<RoleProfile, "produces" | "access">;

/** Refuses a profile that does not give what the step reads, or that may do more than the step allows. */
export const checkRole = (profile: RoleProfile, needs: RoleNeeds, source: string): RoleProfile => {
  if (profile.produces !== needs.produces)
    throw new Error(`${source}: produces ${profile.produces}, the step reads ${needs.produces}`);
  if (needs.access === "readonly" && profile.access !== "readonly")
    throw new Error(`${source}: access is ${profile.access}, the step allows only readonly`);
  return profile;
};

const builtIn = new Map<string, RoleProfile>();

/** A profile shipped with the loop, read once. Its `id` must be its file's name. */
const builtInRole = (id: string, needs: RoleNeeds): RoleProfile => {
  const known = builtIn.get(id);
  if (known !== undefined) return known;
  const source = `cloud/loop/roles/${id}.md`;
  const profile = checkRole(
    parseRoleProfile(readFileSync(new URL(`../roles/${id}.md`, import.meta.url), "utf8"), source),
    needs,
    source,
  );
  if (profile.id !== id) throw new Error(`${source}: id is ${profile.id}, not ${id}`);
  builtIn.set(id, profile);
  return profile;
};

/** The PR review step reads a `<review>` verdict and allows no write (flows/dev/review.ts). */
export const REVIEW_NEEDS: RoleNeeds = { produces: "review-verdict", access: "readonly" };

export const reviewerProfile = (): RoleProfile => builtInRole("reviewer", REVIEW_NEEDS);

/**
 * The review step's config from the reviewer profile. loop.json's `reviewAgent`, `reviewModel` and `reviewEffort`,
 * when written, still win: assemble.ts spreads them after the defaults these are part of.
 */
export const reviewConfigOf = (
  profile: RoleProfile,
): {
  reviewAgent: string;
  reviewModel?: string;
  reviewEffort?: string;
  reviewInstructions: string;
} => ({
  reviewAgent: profile.agent.harness,
  ...(profile.agent.model !== undefined ? { reviewModel: profile.agent.model } : {}),
  ...(profile.agent.effort !== undefined ? { reviewEffort: profile.agent.effort } : {}),
  reviewInstructions: profile.instructions,
});
