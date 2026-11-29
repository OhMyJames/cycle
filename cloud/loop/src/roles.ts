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
import type { SessionRole } from "./types.ts";

const text = z.string().trim().min(1);

/** The model and effort a role uses with one agent; each names that agent's own models. */
const AgentSettings = z.object({ model: text.optional(), effort: text.optional() }).strict();

const HeaderSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    description: text,
    /** The answer the role gives, by the name the code that reads it knows. */
    produces: z.enum([
      "progress",
      "verdict",
      "review-verdict",
      "research-report",
      "triage",
      "shape",
      "task-graph",
      "diagnosis",
    ]),
    /** `readonly`: the loop refuses any write (permission mode, command policy, worktree snapshot). */
    access: z.enum(["readonly", "write"]),
    /**
     * Session plugins the role's sessions load, by name (packages/clawdot-plugins/session-plugins, docs/protocol.md §6
     * "会话插件"): skills beside the project's, for this role only. A daemon without one refuses the session.
     */
    plugins: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/))
      .min(1)
      .max(8)
      .refine((names) => new Set(names).size === names.length, "a plugin is named twice")
      .optional(),
    agent: z
      .object({
        /** The default agent id of the daemon (`claude`, `codex`, `agy`). */
        harness: text,
      })
      // Any other key is an agent id with that agent's model and effort; a non-object or an unknown field fails.
      .catchall(AgentSettings),
  })
  .strict();

type AgentSetting = { model?: string | undefined; effort?: string | undefined };

/** `agent`: the default `harness`, and the settings of each agent id the profile configures. */
export type RoleAgent = { harness: string } & Record<string, string | AgentSetting>;

export type RoleProfile = Omit<z.infer<typeof HeaderSchema>, "agent"> & {
  agent: RoleAgent;
  instructions: string;
};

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
  return { ...parsed.data, agent: parsed.data.agent as RoleAgent, instructions };
};

/** What a step of a flow needs of the role it runs: the answer it reads and the access it allows. */
export type RoleNeeds = Pick<RoleProfile, "produces" | "access">;

/**
 * Refuses a profile that does not give what the step reads, or whose access is not the step's: a read-only step
 * takes no writer, and a writing step no read-only role (the policy in ports/sessions.ts would refuse its work).
 */
export const checkRole = (profile: RoleProfile, needs: RoleNeeds, source: string): RoleProfile => {
  if (profile.produces !== needs.produces)
    throw new Error(`${source}: produces ${profile.produces}, the step reads ${needs.produces}`);
  if (profile.access !== needs.access)
    throw new Error(`${source}: access is ${profile.access}, the step needs ${needs.access}`);
  return profile;
};

/** Which loop.json fields still set a role's agent, model and effort: as before Role Profiles, by group. */
type Group = "dev" | "qa" | "review";

/** Every session role: its profile file, what its step reads and allows, and its loop.json group. */
export const ROLES: Record<SessionRole, { id: string; needs: RoleNeeds; group: Group }> = {
  dev: { id: "dev", needs: { produces: "progress", access: "write" }, group: "dev" },
  qa: { id: "qa", needs: { produces: "verdict", access: "readonly" }, group: "qa" },
  review: {
    id: "reviewer",
    needs: { produces: "review-verdict", access: "readonly" },
    group: "review",
  },
  research: {
    id: "researcher",
    needs: { produces: "research-report", access: "readonly" },
    group: "dev",
  },
  research_qa: {
    id: "research-qa",
    needs: { produces: "verdict", access: "readonly" },
    group: "qa",
  },
  triage: { id: "triage", needs: { produces: "triage", access: "readonly" }, group: "dev" },
  shape: { id: "shaper", needs: { produces: "shape", access: "readonly" }, group: "dev" },
  shape_qa: { id: "shape-qa", needs: { produces: "verdict", access: "readonly" }, group: "qa" },
  graph_planner: {
    id: "graph-planner",
    needs: { produces: "task-graph", access: "readonly" },
    group: "dev",
  },
  // CYC-486: woken by the supervisor; runs on loop.json's qa agent, as it did before its profile.
  operator: { id: "operator", needs: { produces: "diagnosis", access: "readonly" }, group: "qa" },
};

export type Roles = Record<SessionRole, RoleProfile>;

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

/** Every role's shipped profile, checked against its step; a bad one fails the start. */
export const loadRoles = (): Roles =>
  Object.fromEntries(
    (Object.keys(ROLES) as SessionRole[]).map((role) => [
      role,
      builtInRole(ROLES[role].id, ROLES[role].needs),
    ]),
  ) as Roles;

/** loop.json's per-group fields, when written (assemble.ts sets only those). */
export type AgentOverrides = {
  [K in `${Group}${"Agent" | "Model" | "Effort"}`]?: string;
};

/**
 * The agent, model and effort a role's session is made with, and the session plugins it loads. A loop.json field of
 * the role's group wins over the profile. The profile's model and effort are those written for the agent that
 * actually runs (loop.json's, else the profile's `harness`); an agent the profile does not list gets none of another
 * agent's (they name that agent's models), only loop.json's. The plugins are the role's
 * whatever the agent: each agent loads them its own way.
 */
export const sessionAgent = (
  config: { roles: Roles } & AgentOverrides,
  role: SessionRole,
): { agent: string; model?: string; effort?: string; plugins?: string[] } => {
  const { group } = ROLES[role];
  const { agent: own, plugins } = config.roles[role];
  const agent = config[`${group}Agent`] ?? own.harness;
  const entry = agent !== "harness" && Object.hasOwn(own, agent) ? own[agent] : undefined;
  const mine = typeof entry === "object" ? entry : undefined;
  const model = config[`${group}Model`] ?? mine?.model;
  const effort = config[`${group}Effort`] ?? mine?.effort;
  return {
    agent,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(plugins !== undefined ? { plugins } : {}),
  };
};
