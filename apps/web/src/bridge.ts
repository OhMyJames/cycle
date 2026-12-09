export type WebUser = {
  id: string;
  email: string;
  name: string;
  role: "admin" | "member";
};

export type WebSessionInfo = {
  user: WebUser;
  csrfToken: string;
  expiresAt: string;
};

export type WebProject = {
  key: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

export type WebDocument = {
  id: string;
  projectKey: string;
  path: string;
  title?: string | undefined;
  createdBy: string;
  createdAt: string;
  updatedAt?: string | undefined;
  latestVersion: number;
};

export type WebDocumentVersion = {
  documentId: string;
  version: number;
  size: number;
  sha256: string;
  contentType: string;
  createdBy: string;
  sessionId: string | null;
  createdAt: string;
  via: string;
};

export type WebDocumentRead = {
  document: WebDocument;
  version: WebDocumentVersion;
  encoding: "utf8" | "base64";
  content: string;
};

export class WebUnauthorizedError extends Error {
  constructor(message = "Authentication required") {
    super(message);
    this.name = "WebUnauthorizedError";
  }
}

export type WebBridge = {
  getSession(): Promise<WebSessionInfo | null>;
  signIn(nextPath?: string): void;
  signOut(csrfToken: string): Promise<void>;
  listProjects(): Promise<WebProject[]>;
  listDocuments(projectKey: string): Promise<WebDocument[]>;
  getDocument(projectKey: string, documentId: string, version?: number): Promise<WebDocumentRead>;
  listDocumentVersions(projectKey: string, documentId: string): Promise<WebDocumentVersion[]>;
};

export function inferGatewayBase(pathname: string, appPath = "/app"): string {
  const norm = appPath.startsWith("/") ? appPath.replace(/\/+$/, "") : `/${appPath}`;
  if (norm === "" || norm === "/") return "";
  if (pathname === norm || pathname.startsWith(`${norm}/`)) return "";
  const marker = `${norm}/`;
  const idx = pathname.lastIndexOf(marker);
  if (idx >= 0) return pathname.slice(0, idx);
  if (pathname.endsWith(norm)) return pathname.slice(0, pathname.length - norm.length);
  return "";
}

export function documentUpdatedAt(doc: WebDocument): string {
  return doc.updatedAt ?? doc.createdAt;
}

export function sortDocumentsNewestFirst(docs: readonly WebDocument[]): WebDocument[] {
  return [...docs].sort((a, b) => {
    const aMs = Date.parse(documentUpdatedAt(a));
    const bMs = Date.parse(documentUpdatedAt(b));
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return bMs - aMs;
    const cmp = documentUpdatedAt(b).localeCompare(documentUpdatedAt(a));
    return cmp !== 0 ? cmp : a.path.localeCompare(b.path);
  });
}

export function documentTitleOf(doc: Pick<WebDocument, "path" | "title">): string {
  if (doc.title && doc.title.trim() !== "") return doc.title.trim();
  const last = doc.path.slice(doc.path.lastIndexOf("/") + 1);
  return last || doc.path;
}

export function formatShortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.message === "string" && body.message !== "") return body.message;
    if (typeof body.error === "string" && body.error !== "") return body.error;
  } catch {
    // ignore non-JSON body
  }
  return `HTTP ${res.status}`;
}

export function createHttpWebBridge(opts?: {
  gatewayBase?: string;
  fetchImpl?: typeof fetch;
  navigate?: (url: string) => void;
  currentPath?: () => string;
}): WebBridge {
  const base = (opts?.gatewayBase ?? inferGatewayBase(window.location.pathname)).replace(
    /\/+$/,
    "",
  );
  const doFetch = opts?.fetchImpl ?? ((input, init) => fetch(input, init));
  const navigate = opts?.navigate ?? ((url: string) => window.location.assign(url));
  const currentPath =
    opts?.currentPath ?? (() => `${window.location.pathname}${window.location.search}`);

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await doFetch(`${base}${path}`, {
      credentials: "same-origin",
      ...init,
      headers: {
        accept: "application/json",
        ...init?.headers,
      },
    });
    if (res.status === 401) throw new WebUnauthorizedError();
    if (!res.ok) throw new Error(await readErrorDetail(res));
    return (await res.json()) as T;
  }

  return {
    async getSession() {
      const res = await doFetch(`${base}/web/session`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (res.status === 401) return null;
      if (!res.ok) throw new Error(await readErrorDetail(res));
      return (await res.json()) as WebSessionInfo;
    },

    signIn(nextPath) {
      const next = nextPath ?? currentPath();
      const query = next ? `?next=${encodeURIComponent(next)}` : "";
      navigate(`${base}/web/login${query}`);
    },

    async signOut(csrfToken) {
      const res = await doFetch(`${base}/web/logout`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          accept: "application/json",
          "x-csrf-token": csrfToken,
        },
      });
      if (res.status === 401) return;
      if (!res.ok) throw new Error(await readErrorDetail(res));
    },

    async listProjects() {
      const data = await requestJson<{ projects: WebProject[] }>("/v1/projects");
      return data.projects;
    },

    async listDocuments(projectKey) {
      const key = encodeURIComponent(projectKey);
      const data = await requestJson<{ documents: WebDocument[] }>(`/v1/projects/${key}/documents`);
      return data.documents;
    },

    async getDocument(projectKey, documentId, version) {
      const key = encodeURIComponent(projectKey);
      const id = encodeURIComponent(documentId);
      const query = version !== undefined ? `?version=${encodeURIComponent(String(version))}` : "";
      return requestJson<WebDocumentRead>(`/v1/projects/${key}/documents/${id}${query}`);
    },

    async listDocumentVersions(projectKey, documentId) {
      const key = encodeURIComponent(projectKey);
      const id = encodeURIComponent(documentId);
      const data = await requestJson<{ versions: WebDocumentVersion[] }>(
        `/v1/projects/${key}/documents/${id}/versions`,
      );
      return data.versions;
    },
  };
}
