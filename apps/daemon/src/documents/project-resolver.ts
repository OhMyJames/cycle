import { z } from "zod";
import { repositoryOf, runGit } from "../git.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const PROJECTS_LIST_METHOD = "loop/projects/list";
const ALLOWED_URL_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);
const SCP_SSH_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(.+)$/;

const ProjectForgeSchema = z.enum(["github", "gitlab"]);
const ProjectEntrySchema = z.object({
  projectKey: z.string().min(1),
  name: z.string().min(1),
  repo: z.object({
    displayName: z.string().min(1),
    forge: ProjectForgeSchema,
  }),
});
const ProjectsListResultSchema = z.object({
  projects: z.array(ProjectEntrySchema),
});

type ProjectForge = z.infer<typeof ProjectForgeSchema>;
const FORGE_HOSTS: Record<ProjectForge, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
};

export type ProjectFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type RepoIdentity = {
  host: string;
  path: string;
  canonical: string;
};

export type CloudProjectEntry = z.infer<typeof ProjectEntrySchema>;

export type ProjectResolverOptions = {
  baseUrl: string | (() => string | undefined | Promise<string | undefined>);
  getToken: () => string | undefined | Promise<string | undefined>;
  fallbackProjectKey?: string | (() => string | undefined | Promise<string | undefined>);
  fetch?: ProjectFetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
  resolveRepo?: (cwd: string) => Promise<RepoIdentity | undefined>;
};

export type ResolveProjectInput = {
  cwd?: string;
  repo?: RepoIdentity | string;
};

const hasUnsafeSegmentChar = (seg: string): boolean => {
  for (let i = 0; i < seg.length; i++) {
    const code = seg.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
};

const normalizeRepoPath = (raw: string): string | undefined => {
  let cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  cleaned = cleaned.replace(/\.git$/i, "").replace(/\/+$/g, "");
  if (!cleaned) return undefined;
  const segments = cleaned.split("/");
  if (segments.length < 2) return undefined;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || hasUnsafeSegmentChar(seg)) {
      return undefined;
    }
  }
  return segments.join("/").toLowerCase();
};

export const normalizeRepoUrl = (raw: string): RepoIdentity | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (!host) return undefined;
    const path = normalizeRepoPath(parsed.pathname);
    if (!path) return undefined;
    return { host, path, canonical: `${host}/${path}` };
  }

  const scp = SCP_SSH_RE.exec(trimmed);
  if (!scp) return undefined;
  const host = scp[1]?.toLowerCase();
  const path = scp[2] ? normalizeRepoPath(scp[2]) : undefined;
  if (!host || !path) return undefined;
  return { host, path, canonical: `${host}/${path}` };
};

const readFirstLine = (bytes: Uint8Array): string | undefined => {
  const line = new TextDecoder()
    .decode(bytes)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return line;
};

export const resolveRepoIdentityFromCwd = async (
  cwd: string,
): Promise<RepoIdentity | undefined> => {
  const trimmed = cwd.trim();
  if (!trimmed) return undefined;
  const top = await repositoryOf(trimmed).catch(() => undefined);
  if (!top) return undefined;

  const origin = await runGit(trimmed, top, ["remote", "get-url", "origin"]);
  if (origin?.code === 0) {
    const url = readFirstLine(origin.stdout);
    if (url) return normalizeRepoUrl(url);
  }

  const remotes = await runGit(trimmed, top, ["remote"]);
  if (remotes?.code !== 0) return undefined;
  const names = new TextDecoder()
    .decode(remotes.stdout)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .sort();
  const first = names[0];
  if (!first) return undefined;
  const fallback = await runGit(trimmed, top, ["remote", "get-url", first]);
  if (fallback?.code !== 0) return undefined;
  const url = readFirstLine(fallback.stdout);
  return url ? normalizeRepoUrl(url) : undefined;
};

export const matchProjectForRepo = (
  projects: readonly CloudProjectEntry[],
  repo: RepoIdentity,
): string | undefined => {
  const targetHost = repo.host.trim().toLowerCase();
  const targetPath = normalizeRepoPath(repo.path);
  if (!targetHost || !targetPath) return undefined;

  let bestKey: string | undefined;

  for (const project of projects) {
    const key = project.projectKey.trim();
    if (!key) continue;
    if (targetHost !== FORGE_HOSTS[project.repo.forge]) continue;

    const displayPath = normalizeRepoPath(project.repo.displayName);
    if (!displayPath || displayPath !== targetPath) continue;

    if (bestKey === undefined || key < bestKey) {
      bestKey = key;
    }
  }

  return bestKey;
};

const normalizeGatewayBaseUrl = (raw: string): string | undefined => {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
};

type FetchProjectsResult = { ok: true; projects: readonly CloudProjectEntry[] } | { ok: false };

const parseProjectsRpcResponse = (raw: unknown): FetchProjectsResult => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false };
  const envelope = raw as Record<string, unknown>;
  if (envelope.error !== undefined) return { ok: false };
  const parsed = ProjectsListResultSchema.safeParse(envelope.result);
  if (!parsed.success) return { ok: false };
  return { ok: true, projects: parsed.data.projects };
};

export class DocumentProjectResolver {
  readonly #baseUrl: ProjectResolverOptions["baseUrl"];
  readonly #getToken: ProjectResolverOptions["getToken"];
  readonly #fallbackProjectKey: ProjectResolverOptions["fallbackProjectKey"];
  readonly #fetch: ProjectFetch;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #now: () => number;
  readonly #resolveRepo: (cwd: string) => Promise<RepoIdentity | undefined>;
  #cache: { key: string; projects: readonly CloudProjectEntry[]; expiresAt: number } | undefined;
  #inFlight: { key: string; promise: Promise<readonly CloudProjectEntry[]> } | undefined;
  #cacheGen = 0;

  constructor(options: ProjectResolverOptions) {
    this.#baseUrl = options.baseUrl;
    this.#getToken = options.getToken;
    this.#fallbackProjectKey = options.fallbackProjectKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
    this.#resolveRepo = options.resolveRepo ?? resolveRepoIdentityFromCwd;
  }

  clearCache(): void {
    this.#cacheGen += 1;
    this.#cache = undefined;
    this.#inFlight = undefined;
  }

  async listProjects(): Promise<readonly CloudProjectEntry[]> {
    const conn = await this.#resolveConnection();
    if (!conn) return [];
    const cacheKey = `${conn.baseUrl}\0${conn.token}`;
    if (this.#cache && this.#cache.key === cacheKey && this.#now() < this.#cache.expiresAt) {
      return this.#cache.projects;
    }
    if (this.#inFlight && this.#inFlight.key === cacheKey) {
      return this.#inFlight.promise;
    }
    const gen = this.#cacheGen;
    const promise = (async (): Promise<readonly CloudProjectEntry[]> => {
      const result = await this.#fetchProjects(conn.baseUrl, conn.token);
      if (!result.ok) return [];
      if (this.#cacheGen === gen) {
        this.#cache = {
          key: cacheKey,
          projects: result.projects,
          expiresAt: this.#now() + this.#cacheTtlMs,
        };
      }
      return result.projects;
    })().finally(() => {
      if (this.#inFlight?.promise === promise) {
        this.#inFlight = undefined;
      }
    });
    this.#inFlight = { key: cacheKey, promise };
    return promise;
  }

  async resolve(input: ResolveProjectInput = {}): Promise<string | undefined> {
    const repo = await this.#resolveInputRepo(input);
    if (repo) {
      const projects = await this.listProjects();
      const matched = matchProjectForRepo(projects, repo);
      if (matched) return matched;
    }
    return this.#resolveFallback();
  }

  async #resolveInputRepo(input: ResolveProjectInput): Promise<RepoIdentity | undefined> {
    if (typeof input.repo === "string") {
      return normalizeRepoUrl(input.repo);
    }
    if (input.repo !== undefined) {
      return input.repo;
    }
    if (input.cwd !== undefined) {
      try {
        return await this.#resolveRepo(input.cwd);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  async #resolveFallback(): Promise<string | undefined> {
    try {
      const raw =
        typeof this.#fallbackProjectKey === "function"
          ? await this.#fallbackProjectKey()
          : this.#fallbackProjectKey;
      const trimmed = raw?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : undefined;
    } catch {
      return undefined;
    }
  }

  async #resolveConnection(): Promise<{ baseUrl: string; token: string } | undefined> {
    try {
      const rawBaseUrl =
        typeof this.#baseUrl === "function" ? await this.#baseUrl() : this.#baseUrl;
      const baseUrl = rawBaseUrl ? normalizeGatewayBaseUrl(rawBaseUrl) : undefined;
      if (!baseUrl) return undefined;
      const token = (await this.#getToken())?.trim();
      if (!token) return undefined;
      return { baseUrl, token };
    } catch {
      return undefined;
    }
  }

  async #fetchProjects(baseUrl: string, token: string): Promise<FetchProjectsResult> {
    try {
      const res = await this.#fetch(`${baseUrl}/loop/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: PROJECTS_LIST_METHOD,
        }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) return { ok: false };
      const body = (await res.json()) as unknown;
      return parseProjectsRpcResponse(body);
    } catch {
      return { ok: false };
    }
  }
}
