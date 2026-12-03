import { z } from "zod";
import { fields, words } from "./shape.ts";

const S = z.string();
const S1 = S.min(1);
export const ScriptsSchema = z.object(fields("default macos linux windows", S.optional()));
export type Scripts = z.infer<typeof ScriptsSchema>;

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const EnvironmentVariableSchema = z.object(fields("name value", S));
export type EnvironmentVariable = z.infer<typeof EnvironmentVariableSchema>;
export const EnvironmentSecretSchema = z.object({ name: S, from: S.optional() });
export type EnvironmentSecret = z.infer<typeof EnvironmentSecretSchema>;
export const secretKey = (s: EnvironmentSecret): string => s.from ?? s.name;

export const EnvironmentActionSchema = z.object({
  ...fields("id name", S1),
  icon: S.optional(),
  command: ScriptsSchema,
});
export type EnvironmentAction = z.infer<typeof EnvironmentActionSchema>;

export const SessionEnvironmentSchema = z.object({
  ...fields("id name", S1),
  variables: z.array(EnvironmentVariableSchema).default([]),
  secrets: z.array(EnvironmentSecretSchema).default([]),
  actions: z.array(EnvironmentActionSchema).default([]),
  ...fields("setup cleanup", ScriptsSchema.optional()),
});
export type SessionEnvironment = z.infer<typeof SessionEnvironmentSchema>;

export const SessionEnvironmentSummarySchema = z.object({
  ...fields("id name", S),
  variableNames: z.array(S),
  secretNames: z.array(S).default([]),
  actions: z.array(z.object({ ...fields("id name", S), icon: S.optional() })),
});
export type SessionEnvironmentSummary = z.infer<typeof SessionEnvironmentSummarySchema>;

export const ENVIRONMENT_MAX_BYTES = 64 * 1024;
export const RESERVED_VARIABLES: readonly string[] = words(
  "PATH HOME SHELL USER LOGNAME TMPDIR TERM CLAUDE_CONFIG_DIR CLAUDE_ENV_FILE ZDOTDIR BASH_ENV CODEX_HOME ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY OPENAI_BASE_URL CODEX_API_KEY GEMINI_API_KEY GOOGLE_API_KEY",
);
export const isReservedVariable = (name: string): boolean =>
  RESERVED_VARIABLES.includes(name) || name.startsWith("CYCLE_");

export type EnvironmentProblem =
  | { reason: "invalid_environment"; detail: string }
  | { reason: "reserved_variable"; name: string }
  | { reason: "invalid_variable"; name: string }
  | { reason: "too_large"; limit: number };

const bad = (problem: EnvironmentProblem) => ({ ok: false as const, problem });
export const checkEnvironment = (
  value: unknown,
): { ok: true; environment: SessionEnvironment } | { ok: false; problem: EnvironmentProblem } => {
  const parsed = SessionEnvironmentSchema.safeParse(value);
  if (!parsed.success) return bad({ reason: "invalid_environment", detail: parsed.error.message });
  const env = parsed.data;
  if (new TextEncoder().encode(JSON.stringify(env)).length > ENVIRONMENT_MAX_BYTES)
    return bad({ reason: "too_large", limit: ENVIRONMENT_MAX_BYTES });
  const seen = new Set<string>();
  for (const { name, from } of env.secrets)
    if (from !== undefined && !VARIABLE_NAME.test(from))
      return bad({ reason: "invalid_variable", name });
  for (const [name, text] of [
    ...env.variables.map((v) => [v.name, v.value] as const),
    ...env.secrets.map((s) => [s.name, ""] as const),
  ]) {
    if (!VARIABLE_NAME.test(name) || seen.has(name) || text.includes("\0"))
      return bad({ reason: "invalid_variable", name });
    if (isReservedVariable(name)) return bad({ reason: "reserved_variable", name });
    seen.add(name);
  }
  const ids = new Set<string>();
  for (const a of env.actions) {
    if (ids.has(a.id))
      return bad({ reason: "invalid_environment", detail: `Two actions have the id ${a.id}` });
    ids.add(a.id);
  }
  return { ok: true, environment: env };
};

export const environmentVariables = (env: SessionEnvironment | undefined): Record<string, string> =>
  Object.fromEntries((env?.variables ?? []).map(({ name, value }) => [name, value]));

export const summarizeEnvironment = (env: SessionEnvironment): SessionEnvironmentSummary => ({
  id: env.id,
  name: env.name,
  variableNames: env.variables.map((v) => v.name),
  secretNames: env.secrets.map((s) => s.name),
  actions: env.actions.map(({ id, name, icon }) => ({
    id,
    name,
    ...(icon !== undefined ? { icon } : {}),
  })),
});

export const parseSecretsFile = (text: string): Record<string, string> => {
  const found: Record<string, string> = Object.create(null);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    const eq = line === "" || line.startsWith("#") ? -1 : line.indexOf("=");
    if (eq === -1) continue;
    const name = line.slice(0, eq).trim();
    if (!VARIABLE_NAME.test(name)) continue;
    let val = line.slice(eq + 1).trim();
    const q = val[0];
    if ((q === '"' || q === "'") && val.length >= 2 && val.endsWith(q)) val = val.slice(1, -1);
    found[name] = val;
  }
  return found;
};
