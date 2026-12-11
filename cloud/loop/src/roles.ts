import { readFileSync } from "node:fs";
import { z } from "zod";
import type { SessionRole } from "./types.ts";

const text = z.string().trim().min(1);
const AgentSettings = z.object({ model: text.optional(), effort: text.optional() }).strict();
const HeaderSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    description: text,
    produces: z.enum([
      "progress",
      "verdict",
      "result-doc",
      "review-verdict",
      "research-report",
      "triage",
      "shape",
      "task-graph",
      "diagnosis",
    ]),
    access: z.enum(["readonly", "write"]),
    plugins: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/))
      .min(1)
      .max(8)
      .refine((names) => new Set(names).size === names.length, "a plugin is named twice")
      .optional(),
    agent: z.object({ harness: text }).catchall(AgentSettings),
  })
  .strict();
type AgentSetting = { model?: string | undefined; effort?: string | undefined };
export type RoleAgent = { harness: string } & Record<string, string | AgentSetting>;
export type RoleProfile = Omit<z.infer<typeof HeaderSchema>, "agent"> & {
  agent: RoleAgent;
  instructions: string;
};
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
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
export type RoleNeeds = Pick<RoleProfile, "produces" | "access">;
export const checkRole = (profile: RoleProfile, needs: RoleNeeds, source: string): RoleProfile => {
  if (profile.produces !== needs.produces)
    throw new Error(`${source}: produces ${profile.produces}, the step reads ${needs.produces}`);
  if (profile.access !== needs.access)
    throw new Error(`${source}: access is ${profile.access}, the step needs ${needs.access}`);
  return profile;
};
type Group = "dev" | "qa" | "review";
export const ROLES: Record<SessionRole, { id: string; needs: RoleNeeds; group: Group }> = {
  dev: { id: "dev", needs: { produces: "progress", access: "write" }, group: "dev" },
  qa: { id: "qa", needs: { produces: "verdict", access: "readonly" }, group: "qa" },
  result_doc: {
    id: "result-doc",
    needs: { produces: "result-doc", access: "readonly" },
    group: "qa",
  },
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
  operator: { id: "operator", needs: { produces: "diagnosis", access: "readonly" }, group: "qa" },
};
export type Roles = Record<SessionRole, RoleProfile>;
const builtIn = new Map<string, RoleProfile>();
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
export const loadRoles = (): Roles =>
  Object.fromEntries(
    (Object.keys(ROLES) as SessionRole[]).map((role) => [
      role,
      builtInRole(ROLES[role].id, ROLES[role].needs),
    ]),
  ) as Roles;
export type AgentOverrides = {
  [K in `${Group}${"Agent" | "Model" | "Effort"}`]?: string;
};
export const sessionAgent = (
  config: { roles: Roles } & AgentOverrides,
  role: SessionRole,
  ticketAgent?: string | null,
): { agent: string; model?: string; effort?: string; plugins?: string[] } => {
  const [{ group }, { agent: own, plugins }] = [ROLES[role], config.roles[role]];
  const useTicket = group === "dev" && ticketAgent != null && ticketAgent !== "";
  const agent = useTicket ? ticketAgent : (config[`${group}Agent`] ?? own.harness);
  const entry = agent !== "harness" && Object.hasOwn(own, agent) ? own[agent] : undefined;
  const mine = typeof entry === "object" ? entry : undefined;
  const model = useTicket ? mine?.model : (config[`${group}Model`] ?? mine?.model);
  const effort = useTicket ? mine?.effort : (config[`${group}Effort`] ?? mine?.effort);

  return {
    agent,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(plugins !== undefined ? { plugins } : {}),
  };
};
