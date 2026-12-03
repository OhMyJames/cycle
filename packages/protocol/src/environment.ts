import { z } from "zod";

export const ScriptsSchema = z.object({
  default: z.string().optional(),
  macos: z.string().optional(),
  linux: z.string().optional(),
  windows: z.string().optional(),
});
export type Scripts = z.infer<typeof ScriptsSchema>;

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const EnvironmentVariableSchema = z.object({ name: z.string(), value: z.string() });
export type EnvironmentVariable = z.infer<typeof EnvironmentVariableSchema>;

export const EnvironmentSecretSchema = z.object({ name: z.string(), from: z.string().optional() });
export type EnvironmentSecret = z.infer<typeof EnvironmentSecretSchema>;

export const secretKey = (secret: EnvironmentSecret): string => secret.from ?? secret.name;

export const EnvironmentActionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().optional(),
  command: ScriptsSchema,
});
export type EnvironmentAction = z.infer<typeof EnvironmentActionSchema>;

export const SessionEnvironmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  variables: z.array(EnvironmentVariableSchema).default([]),
  secrets: z.array(EnvironmentSecretSchema).default([]),
  actions: z.array(EnvironmentActionSchema).default([]),
  setup: ScriptsSchema.optional(),
  cleanup: ScriptsSchema.optional(),
});
export type SessionEnvironment = z.infer<typeof SessionEnvironmentSchema>;

export const SessionEnvironmentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  variableNames: z.array(z.string()),
  secretNames: z.array(z.string()).default([]),
  actions: z.array(z.object({ id: z.string(), name: z.string(), icon: z.string().optional() })),
});
export type SessionEnvironmentSummary = z.infer<typeof SessionEnvironmentSummarySchema>;

export const ENVIRONMENT_MAX_BYTES = 64 * 1024;

export const RESERVED_VARIABLES: readonly string[] = [
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TERM",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_ENV_FILE",
  "ZDOTDIR",
  "BASH_ENV",
  "CODEX_HOME",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

export const isReservedVariable = (name: string): boolean =>
  RESERVED_VARIABLES.includes(name) || name.startsWith("CYCLE_");

export type EnvironmentProblem =
  | { reason: "invalid_environment"; detail: string }
  | { reason: "reserved_variable"; name: string }
  | { reason: "invalid_variable"; name: string }
  | { reason: "too_large"; limit: number };

export const checkEnvironment = (
  value: unknown,
): { ok: true; environment: SessionEnvironment } | { ok: false; problem: EnvironmentProblem } => {
  const parsed = SessionEnvironmentSchema.safeParse(value);
  if (!parsed.success)
    return { ok: false, problem: { reason: "invalid_environment", detail: parsed.error.message } };
  const environment = parsed.data;
  if (new TextEncoder().encode(JSON.stringify(environment)).length > ENVIRONMENT_MAX_BYTES)
    return { ok: false, problem: { reason: "too_large", limit: ENVIRONMENT_MAX_BYTES } };
  const seen = new Set<string>();
  const named = [
    ...environment.variables.map(({ name, value }) => ({ name, text: value })),
    ...environment.secrets.map(({ name }) => ({ name, text: "" })),
  ];
  for (const { name, from } of environment.secrets)
    if (from !== undefined && !VARIABLE_NAME.test(from))
      return { ok: false, problem: { reason: "invalid_variable", name } };
  for (const { name, text } of named) {
    if (!VARIABLE_NAME.test(name) || seen.has(name) || text.includes("\0"))
      return { ok: false, problem: { reason: "invalid_variable", name } };
    if (isReservedVariable(name))
      return { ok: false, problem: { reason: "reserved_variable", name } };
    seen.add(name);
  }
  const actionIds = new Set<string>();
  for (const action of environment.actions) {
    if (actionIds.has(action.id))
      return {
        ok: false,
        problem: { reason: "invalid_environment", detail: `Two actions have the id ${action.id}` },
      };
    actionIds.add(action.id);
  }
  return { ok: true, environment };
};

export const environmentVariables = (
  environment: SessionEnvironment | undefined,
): Record<string, string> =>
  Object.fromEntries((environment?.variables ?? []).map(({ name, value }) => [name, value]));

export const summarizeEnvironment = (
  environment: SessionEnvironment,
): SessionEnvironmentSummary => ({
  id: environment.id,
  name: environment.name,
  variableNames: environment.variables.map((v) => v.name),
  secretNames: environment.secrets.map((s) => s.name),
  actions: environment.actions.map(({ id, name, icon }) => ({
    id,
    name,
    ...(icon !== undefined ? { icon } : {}),
  })),
});

export const parseSecretsFile = (text: string): Record<string, string> => {
  const found: Record<string, string> = Object.create(null);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals === -1) continue;
    const name = line.slice(0, equals).trim();
    if (!VARIABLE_NAME.test(name)) continue;
    let value = line.slice(equals + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote))
      value = value.slice(1, -1);
    found[name] = value;
  }
  return found;
};
