import { realpath } from "node:fs/promises";
import { z } from "zod";
import { type GitResult, repositoryOf, runGit } from "../git.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15_000;
const MAX_SESSION_CACHE_ENTRIES = 1_000;
export const GATEWAY_PROJECTS_PATH = "/v1/projects";
const ALLOWED_URL_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);
const SCP_SSH_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(.+)$/;

const ProjectForgeSchema = z.enum(["github", "gitlab"]);
const ProjectEntrySchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  repo: z.object({
    forge: ProjectForgeSchema,
    url: z.string(),
  }),
});
const ProjectsResponseSchema = z.object({
  projects: z.array(z.unknown()),
});

export type ProjectForge = z.infer<typeof ProjectForgeSchema>;
export type ProjectFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type TrustCheck = (repository: string) => boolean;
export type GitRunner = (
  dir: string,
  top: string,
  args: readonly string[],
) => Promise<GitResult | undefined>;

export type RepoIdentity = {
  host: string;
  path: string;
  canonical: string;
  forge?: ProjectForge;
};

export type CloudProjectEntry = z.infer<typeof ProjectEntrySchema>;

export type ProjectResolution =
  | {
      status: "resolved";
      projectKey: string;
      source: "repo" | "fallback";
      transient?: true;
    }
  | {
      status: "unavailable";
      reason: string;
      conflicts?: readonly string[];
      transient?: true;
    };

export type ProjectResolverOptions = {
  baseUrl: string | (() => string | undefined | Promise<string | undefined>);
  getToken: () => string | undefined | Promise<string | undefined>;
  fallbackProjectKey?: string | (() => string | undefined | Promise<string | undefined>);
  trusts?: TrustCheck;
  fetch?: ProjectFetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  negativeCacheTtlMs?: number;
  now?: () => number;
  resolveRepo?: (cwd: string) => Promise<RepoIdentity | undefined>;
};

export type ResolveProjectInput = {
  sessionId?: string;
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
  return segments.join("/");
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

export const normalizeGatewayBaseUrl = (raw: string): string | undefined => {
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

const readFirstLine = (bytes: Uint8Array): string | undefined =>
  new TextDecoder()
    .decode(bytes)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0);

export const resolveRepoIdentityFromCwd = async (
  cwd: string,
  trusts: TrustCheck = () => false,
  execGit: GitRunner = runGit,
): Promise<RepoIdentity | undefined> => {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed.includes("\0")) return undefined;
  const real = await realpath(trimmed).catch(() => undefined);
  if (!real) return undefined;
  const top = await repositoryOf(real).catch(() => undefined);
  if (!top || !trusts(top)) return undefined;

  const origin = await execGit(real, top, ["remote", "get-url", "origin"]);
  if (origin?.code === 0) {
    const url = readFirstLine(origin.stdout);
    if (url) return normalizeRepoUrl(url);
  }

  const remotes = await execGit(real, top, ["remote"]);
  if (remotes?.code !== 0) return undefined;
  const names = new TextDecoder()
    .decode(remotes.stdout)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .sort();
  const first = names[0];
  if (!first) return undefined;
  const fallback = await execGit(real, top, ["remote", "get-url", first]);
  if (fallback?.code !== 0) return undefined;
  const url = readFirstLine(fallback.stdout);
  return url ? normalizeRepoUrl(url) : undefined;
};

const fallbackResolution = (
  fallbackProjectKey: string | undefined,
  unavailableReason: string,
): ProjectResolution => {
  const fallback = fallbackProjectKey?.trim();
  if (fallback) {
    return { status: "resolved", projectKey: fallback, source: "fallback" };
  }
  return { status: "unavailable", reason: unavailableReason };
};

export const matchProjectForRepo = (
  projects: readonly CloudProjectEntry[],
  repo: RepoIdentity,
  fallbackProjectKey?: string,
): ProjectResolution => {
  const targetHost = repo.host.trim().toLowerCase();
  const targetPath = normalizeRepoPath(repo.path);
  const fallback = fallbackProjectKey?.trim() || undefined;
  if (!targetHost || !targetPath) {
    return fallbackResolution(
      fallback,
      "Repository remote could not be normalized and documents.projectKey is not configured.",
    );
  }
  const targetCanonical = `${targetHost}/${targetPath}`;

  const matchedKeys = new Set<string>();
  for (const project of projects) {
    const key = project.key.trim();
    if (!key) continue;
    if (!ProjectForgeSchema.safeParse(project.repo.forge).success) continue;
    if (repo.forge !== undefined && project.repo.forge !== repo.forge) continue;

    const projectRepo = normalizeRepoUrl(project.repo.url);
    if (!projectRepo) continue;
    if (projectRepo.host !== targetHost || projectRepo.path !== targetPath) continue;

    matchedKeys.add(key);
  }

  const matches = [...matchedKeys].sort();
  if (matches.length === 1) {
    return { status: "resolved", projectKey: matches[0] as string, source: "repo" };
  }
  if (matches.length > 1) {
    if (fallback && matches.includes(fallback)) {
      return { status: "resolved", projectKey: fallback, source: "fallback" };
    }
    return {
      status: "unavailable",
      reason: `Multiple projects match repository ${targetCanonical}: ${matches.join(", ")}. Set documents.projectKey to choose one.`,
      conflicts: matches,
    };
  }

  return fallbackResolution(
    fallback,
    `No project matches repository ${targetCanonical} and documents.projectKey is not configured.`,
  );
};

type FetchProjectsResult = { ok: true; projects: readonly CloudProjectEntry[] } | { ok: false };

const parseProjectsResponse = (raw: unknown): FetchProjectsResult => {
  const parsed = ProjectsResponseSchema.safeParse(raw);
  if (!parsed.success) return { ok: false };
  const projects: CloudProjectEntry[] = [];
  for (const item of parsed.data.projects) {
    const entry = ProjectEntrySchema.safeParse(item);
    if (entry.success) projects.push(entry.data);
  }
  return { ok: true, projects };
};

const setBoundedSession = (
  map: Map<string, ProjectResolution>,
  sessionId: string,
  resolution: ProjectResolution,
): void => {
  if (map.has(sessionId)) map.delete(sessionId);
  else if (map.size >= MAX_SESSION_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(sessionId, resolution);
};

export class DocumentProjectResolver {
  readonly #baseUrl: ProjectResolverOptions["baseUrl"];
  readonly #getToken: ProjectResolverOptions["getToken"];
  readonly #fallbackProjectKey: ProjectResolverOptions["fallbackProjectKey"];
  readonly #fetch: ProjectFetch;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #negativeCacheTtlMs: number;
  readonly #now: () => number;
  readonly #resolveRepo: (cwd: string) => Promise<RepoIdentity | undefined>;
  #cache:
    | { key: string; ok: boolean; projects: readonly CloudProjectEntry[]; expiresAt: number }
    | undefined;
  #inFlight: { key: string; promise: Promise<FetchProjectsResult> } | undefined;
  readonly #sessionCache = new Map<string, ProjectResolution>();
  #cacheGen = 0;

  constructor(options: ProjectResolverOptions) {
    this.#baseUrl = options.baseUrl;
    this.#getToken = options.getToken;
    this.#fallbackProjectKey = options.fallbackProjectKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.#negativeCacheTtlMs = options.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
    const trusts = options.trusts ?? (() => false);
    this.#resolveRepo = options.resolveRepo ?? ((cwd) => resolveRepoIdentityFromCwd(cwd, trusts));
  }

  clearCache(): void {
    this.#cacheGen += 1;
    this.#cache = undefined;
    this.#inFlight = undefined;
    this.#sessionCache.clear();
  }

  forgetSession(sessionId: string): void {
    this.#sessionCache.delete(sessionId);
  }

  async listProjects(): Promise<readonly CloudProjectEntry[]> {
    const result = await this.#fetchProjectList();
    return result.ok ? result.projects : [];
  }

  async #fetchProjectList(): Promise<FetchProjectsResult> {
    const conn = await this.#resolveConnection();
    if (!conn) return { ok: false };
    const cacheKey = `${conn.baseUrl}\0${conn.token}`;
    if (this.#cache && this.#cache.key === cacheKey && this.#now() < this.#cache.expiresAt) {
      return this.#cache.ok ? { ok: true, projects: this.#cache.projects } : { ok: false };
    }
    if (this.#inFlight && this.#inFlight.key === cacheKey) {
      return this.#inFlight.promise;
    }
    const gen = this.#cacheGen;
    const promise = (async (): Promise<FetchProjectsResult> => {
      const result = await this.#fetchProjects(conn.baseUrl, conn.token);
      if (this.#cacheGen === gen) {
        this.#cache = result.ok
          ? {
              key: cacheKey,
              ok: true,
              projects: result.projects,
              expiresAt: this.#now() + this.#cacheTtlMs,
            }
          : {
              key: cacheKey,
              ok: false,
              projects: [],
              expiresAt: this.#now() + this.#negativeCacheTtlMs,
            };
      }
      return result;
    })().finally(() => {
      if (this.#inFlight?.promise === promise) {
        this.#inFlight = undefined;
      }
    });
    this.#inFlight = { key: cacheKey, promise };
    return promise;
  }

  async resolveOutcome(input: ResolveProjectInput = {}): Promise<ProjectResolution> {
    const sessionId = input.sessionId?.trim();
    if (sessionId) {
      const cached = this.#sessionCache.get(sessionId);
      if (cached !== undefined) return cached;
    }

    const gen = this.#cacheGen;
    const [repo, fallback] = await Promise.all([
      this.#resolveInputRepo(input),
      this.#resolveFallback(),
    ]);

    let outcome: ProjectResolution;
    if (repo) {
      const fetched = await this.#fetchProjectList();
      const base = matchProjectForRepo(fetched.ok ? fetched.projects : [], repo, fallback);
      outcome = fetched.ok ? base : { ...base, transient: true };
    } else {
      outcome = fallbackResolution(
        fallback,
        "No matching cloud project found and documents.projectKey is not configured.",
      );
    }

    if (sessionId && this.#cacheGen === gen && !outcome.transient) {
      setBoundedSession(this.#sessionCache, sessionId, outcome);
    }
    return outcome;
  }

  async resolve(input: ResolveProjectInput = {}): Promise<string | undefined> {
    const outcome = await this.resolveOutcome(input);
    return outcome.status === "resolved" ? outcome.projectKey : undefined;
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
      const res = await this.#fetch(`${baseUrl}${GATEWAY_PROJECTS_PATH}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!res.ok) return { ok: false };
      const body = (await res.json()) as unknown;
      return parseProjectsResponse(body);
    } catch {
      return { ok: false };
    }
  }
}
