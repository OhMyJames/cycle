import type { AgentAuthMode, AgentSignInMode } from "@cycle/ui";

type AuthTarget = { host: string; paths: readonly string[] };

const AGENT_AUTH_TARGETS: Readonly<Record<string, readonly AuthTarget[]>> = {
  claude: [
    { host: "claude.com", paths: ["/cai/oauth/authorize"] },
    { host: "claude.ai", paths: ["/oauth/authorize"] },
    { host: "platform.claude.com", paths: ["/oauth/authorize"] },
  ],
  codex: [{ host: "auth.openai.com", paths: ["/oauth/authorize", "/codex/device"] }],
  agy: [{ host: "accounts.google.com", paths: ["/o/oauth2/auth", "/o/oauth2/v2/auth"] }],
};

const AGENT_AUTH_REDIRECT_HOSTS: Readonly<Record<string, readonly string[]>> = {
  claude: ["platform.claude.com", "console.anthropic.com", "claude.ai", "claude.com"],
  codex: ["localhost", "127.0.0.1"],
  agy: ["antigravity.google"],
};

export type ValidatedAuthUrl =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: "untrusted_url" };

const UNTRUSTED: ValidatedAuthUrl = { ok: false, reason: "untrusted_url" };

const redirectAllowed = (agent: string, raw: string): boolean => {
  let redirect: URL;
  try {
    redirect = new URL(raw);
  } catch {
    return false;
  }
  if (redirect.username !== "" || redirect.password !== "") return false;
  const hosts = AGENT_AUTH_REDIRECT_HOSTS[agent] ?? [];
  if (!hosts.includes(redirect.hostname.toLowerCase())) return false;
  const loopback = redirect.hostname === "localhost" || redirect.hostname === "127.0.0.1";
  return loopback
    ? redirect.protocol === "http:"
    : redirect.protocol === "https:" && redirect.port === "";
};

export const validateAgentAuthUrl = (agent: string, rawUrl: string): ValidatedAuthUrl => {
  if (!Object.hasOwn(AGENT_AUTH_TARGETS, agent)) return UNTRUSTED;
  const targets = AGENT_AUTH_TARGETS[agent] ?? [];

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return UNTRUSTED;
  }

  if (parsed.protocol !== "https:") return UNTRUSTED;
  if (parsed.username !== "" || parsed.password !== "") return UNTRUSTED;
  if (parsed.port !== "") return UNTRUSTED;

  const host = parsed.hostname.toLowerCase();
  const target = targets.find((t) => t.host === host);
  if (target === undefined) return UNTRUSTED;
  const path = parsed.pathname.replace(/\/$/, "");
  if (!target.paths.includes(path)) return UNTRUSTED;
  const redirects = parsed.searchParams.getAll("redirect_uri");
  if (redirects.some((r) => !redirectAllowed(agent, r))) return UNTRUSTED;

  return { ok: true, url: parsed.toString(), host };
};

export const selectAgentSignInMode = (
  locationKind: "local" | "remote",
  signInModes: readonly AgentSignInMode[],
): AgentAuthMode | undefined => {
  const compatible =
    locationKind === "local"
      ? signInModes
      : signInModes.filter((entry) => !entry.requiresLocalLoopback);
  return compatible[0]?.mode;
};
