import type {
  Environment,
  EnvironmentProblem,
  EnvironmentScripts,
  EnvironmentSecret,
} from "./api.ts";

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

export const ENVIRONMENT_MAX_BYTES = 64 * 1024;

export const SCRIPT_SYSTEMS = ["default", "macos", "linux", "windows"] as const;
export type ScriptSystem = (typeof SCRIPT_SYSTEMS)[number];

export type VariableLineProblem =
  | { line: number; problem: "no_equals" }
  | { line: number; problem: "unclosed_quote" }
  | { line: number; problem: "invalid_name"; name: string }
  | { line: number; problem: "reserved"; name: string }
  | { line: number; problem: "duplicate"; name: string; first: number };

const unescapeDouble = (text: string): string =>
  text.replace(/\\([\\"nrt])/g, (_, c: string) =>
    c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
  );

export const parseVariables = (
  text: string,
): {
  variables: { name: string; value: string }[];
  secrets: EnvironmentSecret[];
  problems: VariableLineProblem[];
} => {
  const variables: { name: string; value: string }[] = [];
  const secrets: EnvironmentSecret[] = [];
  const problems: VariableLineProblem[] = [];
  const seen = new Map<string, number>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const body = trimmed.replace(/^export\s+/, "");
    const equals = body.indexOf("=");
    const alias = equals === -1 ? /^(\S+)\s+as\s+(\S+)$/.exec(body) : null;
    if (equals === -1 && alias === null && !VARIABLE_NAME.test(body)) {
      problems.push({ line, problem: "no_equals" });
      return;
    }
    const name =
      alias !== null ? (alias[2] as string) : equals === -1 ? body : body.slice(0, equals).trim();
    let rest = equals === -1 ? "" : body.slice(equals + 1).trim();
    let value: string;
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      let end = -1;
      for (let i = 1; i < rest.length; i++) {
        if (quote === '"' && rest[i] === "\\") {
          i++;
          continue;
        }
        if (rest[i] === quote) {
          end = i;
          break;
        }
      }
      const after = end === -1 ? "" : rest.slice(end + 1).trim();
      if (end === -1 || (after !== "" && !after.startsWith("#"))) {
        problems.push({ line, problem: "unclosed_quote" });
        return;
      }
      const inner = rest.slice(1, end);
      value = quote === '"' ? unescapeDouble(inner) : inner;
    } else {
      const comment = rest.search(/\s#/);
      if (comment !== -1) rest = rest.slice(0, comment).trimEnd();
      value = rest;
    }
    if (!VARIABLE_NAME.test(name)) {
      problems.push({ line, problem: "invalid_name", name });
      return;
    }
    if (isReservedVariable(name)) {
      problems.push({ line, problem: "reserved", name });
      return;
    }
    const first = seen.get(name);
    if (first !== undefined) {
      problems.push({ line, problem: "duplicate", name, first });
      return;
    }
    if (alias !== null && !VARIABLE_NAME.test(alias[1] as string)) {
      problems.push({ line, problem: "invalid_name", name: alias[1] as string });
      return;
    }
    seen.set(name, line);
    if (alias !== null) secrets.push({ name, from: alias[1] as string });
    else if (equals === -1) secrets.push({ name });
    else variables.push({ name, value });
  });
  return { variables, secrets, problems };
};

export const formatVariables = (
  variables: readonly { name: string; value: string }[],
  secrets: readonly EnvironmentSecret[] = [],
): string =>
  [
    ...variables.map(({ name, value }) => {
      const safe =
        value === value.trim() &&
        !/^["']/.test(value) &&
        !/\s#/.test(value) &&
        !/[\n\r]/.test(value);
      if (safe) return `${name}=${value}`;
      const escaped = value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
      return `${name}="${escaped}"`;
    }),
    ...secrets.map(({ name, from }) =>
      from !== undefined && from !== name ? `${from} as ${name}` : name,
    ),
  ].join("\n");

export const scriptsOrNone = (
  scripts: EnvironmentScripts | undefined,
): EnvironmentScripts | undefined => {
  if (scripts === undefined) return undefined;
  const kept: EnvironmentScripts = {};
  for (const system of SCRIPT_SYSTEMS) {
    const text = scripts[system];
    if (text !== undefined && text.trim() !== "") kept[system] = text;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
};

export const environmentSnapshot = (environment: Environment): Environment => {
  const setup = scriptsOrNone(environment.setup);
  const cleanup = scriptsOrNone(environment.cleanup);
  return {
    id: environment.id,
    name: environment.name,
    variables: environment.variables.map(({ name, value }) => ({ name, value })),
    secrets: environment.secrets.map(({ name, from }) => ({
      name,
      ...(from !== undefined ? { from } : {}),
    })),
    actions: environment.actions.map(({ id, name, icon, command }) => ({
      id,
      name,
      ...(icon !== undefined ? { icon } : {}),
      command: scriptsOrNone(command) ?? {},
    })),
    ...(setup !== undefined ? { setup } : {}),
    ...(cleanup !== undefined ? { cleanup } : {}),
  };
};

export const environmentProblem = (environment: Environment): EnvironmentProblem | undefined => {
  if (environment.name.trim() === "") return { problem: "name_missing" };
  const seen = new Set<string>();
  const named = [
    ...environment.variables,
    ...environment.secrets.map(({ name }) => ({ name, value: "" })),
  ];
  for (const { name, from } of environment.secrets)
    if (from !== undefined && !VARIABLE_NAME.test(from))
      return { problem: "invalid_variable", name };
  for (const { name, value } of named) {
    if (!VARIABLE_NAME.test(name) || value.includes("\0"))
      return { problem: "invalid_variable", name };
    if (isReservedVariable(name)) return { problem: "reserved_variable", name };
    if (seen.has(name)) return { problem: "duplicate_variable", name };
    seen.add(name);
  }
  const actionIds = new Set<string>();
  for (const action of environment.actions) {
    if (action.id === "" || actionIds.has(action.id)) return { problem: "action_id_invalid" };
    actionIds.add(action.id);
    if (action.name.trim() === "") return { problem: "action_name_missing" };
    if (scriptsOrNone(action.command) === undefined)
      return { problem: "action_command_missing", action: action.name };
  }
  const bytes = new TextEncoder().encode(JSON.stringify(environmentSnapshot(environment))).length;
  if (bytes > ENVIRONMENT_MAX_BYTES) return { problem: "too_large", limit: ENVIRONMENT_MAX_BYTES };
  return undefined;
};

export const newEnvironmentId = (
  prefix: string,
  taken: ReadonlySet<string> = new Set(),
): string => {
  for (;;) {
    const id = `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
    if (!taken.has(id)) return id;
  }
};

export const ACTION_ICONS = [
  "terminal",
  "play",
  "test",
  "build",
  "database",
  "server",
  "refresh",
  "clean",
] as const;
export type ActionIcon = (typeof ACTION_ICONS)[number];

export const actionIconOf = (icon: string | undefined): ActionIcon =>
  ACTION_ICONS.find((known) => known === icon) ?? "terminal";

export const workspaceKey = (cwd: string): string => {
  const bare = cwd.replace(/\/+$/, "");
  return bare === "" && cwd.startsWith("/") ? "/" : bare;
};
