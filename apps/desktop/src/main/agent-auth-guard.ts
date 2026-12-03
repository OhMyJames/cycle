import type { AgentAuthMode, AgentSignInMode } from "@cycle/ui";

const TARGETS: Readonly<Record<string, readonly { host: string; paths: readonly string[] }[]>> = {
  claude: [
    { host: "claude.com", paths: ["/cai/oauth/authorize"] },
    { host: "claude.ai", paths: ["/oauth/authorize"] },
    { host: "platform.claude.com", paths: ["/oauth/authorize"] },
  ],
  codex: [{ host: "auth.openai.com", paths: ["/oauth/authorize", "/codex/device"] }],
  agy: [{ host: "accounts.google.com", paths: ["/o/oauth2/auth", "/o/oauth2/v2/auth"] }],
};

const REDIRECT_HOSTS: Readonly<Record<string, readonly string[]>> = {
  claude: ["platform.claude.com", "console.anthropic.com", "claude.ai", "claude.com"],
  codex: ["localhost", "127.0.0.1"],
  agy: ["antigravity.google"],
};

export type ValidatedAuthUrl =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: "untrusted_url" };
const UNTRUSTED: ValidatedAuthUrl = { ok: false, reason: "untrusted_url" };

const redirectAllowed = (agent: string, raw: string): boolean => {
  try {
    const r = new URL(raw);
    if (
      r.username ||
      r.password ||
      !(REDIRECT_HOSTS[agent] ?? []).includes(r.hostname.toLowerCase())
    )
      return false;
    return r.hostname === "localhost" || r.hostname === "127.0.0.1"
      ? r.protocol === "http:"
      : r.protocol === "https:" && r.port === "";
  } catch {
    return false;
  }
};

export const validateAgentAuthUrl = (agent: string, rawUrl: string): ValidatedAuthUrl => {
  if (!Object.hasOwn(TARGETS, agent)) return UNTRUSTED;
  try {
    const p = new URL(rawUrl);
    if (p.protocol !== "https:" || p.username || p.password || p.port !== "") return UNTRUSTED;
    const host = p.hostname.toLowerCase();
    const target = (TARGETS[agent] ?? []).find((t) => t.host === host);
    if (!target?.paths.includes(p.pathname.replace(/\/$/, ""))) return UNTRUSTED;
    if (p.searchParams.getAll("redirect_uri").some((r) => !redirectAllowed(agent, r)))
      return UNTRUSTED;
    return { ok: true, url: p.toString(), host };
  } catch {
    return UNTRUSTED;
  }
};

export const selectAgentSignInMode = (
  kind: "local" | "remote",
  modes: readonly AgentSignInMode[],
): AgentAuthMode | undefined =>
  (kind === "local" ? modes : modes.filter((e) => !e.requiresLocalLoopback))[0]?.mode;
