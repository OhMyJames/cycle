import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DocMarkdown,
  PathLabel,
  StateBlock,
} from "@cycle/ui/web";
import { Button } from "@ui-sdk/react/button";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  documentTitleOf,
  documentUpdatedAt,
  formatShortDate,
  sortDocumentsNewestFirst,
  type WebBridge,
  type WebDocument,
  type WebProject,
  type WebSessionInfo,
  WebUnauthorizedError,
} from "./bridge.ts";
import { formatHashRoute, parseHashRoute, type WebRoute } from "./route.ts";

type SessionState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "error"; detail: string }
  | { kind: "ready"; session: WebSessionInfo };

type AsyncLoad<T> =
  | { kind: "loading" }
  | { kind: "error"; detail: string }
  | { kind: "ready"; data: T };

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function useAsyncLoad<T>(
  loader: () => Promise<T>,
  onUnauthorized: () => void,
): { load: AsyncLoad<T>; retry: () => void } {
  const [load, setLoad] = useState<AsyncLoad<T>>({ kind: "loading" });
  const serial = useRef(0);

  const run = useCallback(() => {
    const id = ++serial.current;
    setLoad({ kind: "loading" });
    loader().then(
      (data) => {
        if (serial.current === id) setLoad({ kind: "ready", data });
      },
      (err: unknown) => {
        if (serial.current !== id) return;
        if (err instanceof WebUnauthorizedError) {
          onUnauthorized();
          return;
        }
        setLoad({ kind: "error", detail: errorMessage(err) });
      },
    );
  }, [loader, onUnauthorized]);

  useEffect(() => {
    run();
  }, [run]);

  return { load, retry: run };
}

function ProjectsView({
  bridge,
  onSelectProject,
  onUnauthorized,
}: {
  bridge: WebBridge;
  onSelectProject: (project: WebProject) => void;
  onUnauthorized: () => void;
}) {
  const loader = useCallback(() => bridge.listProjects(), [bridge]);
  const { load, retry } = useAsyncLoad(loader, onUnauthorized);

  if (load.kind === "loading") {
    return <StateBlock tone="loading" title="Loading projects" />;
  }
  if (load.kind === "error") {
    return (
      <StateBlock
        tone="error"
        title="Couldn't load projects"
        reason={load.detail}
        action={{ label: "Retry", onAction: retry }}
      />
    );
  }
  if (load.data.length === 0) {
    return (
      <StateBlock
        tone="empty"
        title="No projects yet"
        body="Projects you have access to will appear here."
        action={{ label: "Refresh", onAction: retry }}
      />
    );
  }

  return (
    <section data-slot="web-section" aria-labelledby="web-projects-heading">
      <div data-slot="web-section-head">
        <h1 id="web-projects-heading" data-slot="web-heading">
          Projects
        </h1>
        <span data-slot="web-count">{load.data.length}</span>
      </div>
      <ul data-slot="web-list">
        {load.data.map((project) => (
          <li key={project.key} data-slot="web-list-item">
            <button type="button" data-slot="web-row" onClick={() => onSelectProject(project)}>
              <span data-slot="web-row-main">
                <span data-slot="web-row-title">{project.name || project.key}</span>
                <span data-slot="web-row-sub">
                  <span data-slot="web-meta-mono">{project.key}</span>
                  <span data-slot="web-meta-time">{formatShortDate(project.updatedAt)}</span>
                </span>
              </span>
              <ChevronRightIcon size={14} data-slot="web-row-chevron" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DocumentsView({
  bridge,
  projectKey,
  projectName,
  onSelectDocument,
  onUnauthorized,
}: {
  bridge: WebBridge;
  projectKey: string;
  projectName?: string | undefined;
  onSelectDocument: (doc: WebDocument) => void;
  onUnauthorized: () => void;
}) {
  const loader = useCallback(
    () => bridge.listDocuments(projectKey).then(sortDocumentsNewestFirst),
    [bridge, projectKey],
  );
  const { load, retry } = useAsyncLoad(loader, onUnauthorized);

  if (load.kind === "loading") {
    return <StateBlock tone="loading" title="Loading documents" />;
  }
  if (load.kind === "error") {
    return (
      <StateBlock
        tone="error"
        title="Couldn't load documents"
        reason={load.detail}
        action={{ label: "Retry", onAction: retry }}
      />
    );
  }
  if (load.data.length === 0) {
    return (
      <StateBlock
        tone="empty"
        title="No documents yet"
        body="Documents added to this project will appear here."
        action={{ label: "Refresh", onAction: retry }}
      />
    );
  }

  return (
    <section data-slot="web-section" aria-labelledby="web-documents-heading">
      <div data-slot="web-section-head">
        <h1 id="web-documents-heading" data-slot="web-heading">
          {projectName || projectKey}
        </h1>
        <span data-slot="web-count">{load.data.length}</span>
      </div>
      <ul data-slot="web-list">
        {load.data.map((doc) => (
          <li key={doc.id} data-slot="web-list-item">
            <button type="button" data-slot="web-row" onClick={() => onSelectDocument(doc)}>
              <span data-slot="web-row-main">
                <span data-slot="web-row-title">{documentTitleOf(doc)}</span>
                <span data-slot="web-row-sub">
                  <PathLabel path={doc.path} />
                  <span data-slot="web-badge">v{doc.latestVersion}</span>
                  <span data-slot="web-meta-time">{formatShortDate(documentUpdatedAt(doc))}</span>
                </span>
              </span>
              <ChevronRightIcon size={14} data-slot="web-row-chevron" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DocumentReaderView({
  bridge,
  projectKey,
  documentId,
  requestedVersion,
  onSelectVersion,
  onUnauthorized,
}: {
  bridge: WebBridge;
  projectKey: string;
  documentId: string;
  requestedVersion?: number | undefined;
  onSelectVersion: (version: number) => void;
  onUnauthorized: () => void;
}) {
  const versionSelectId = useId();
  const loader = useCallback(
    () =>
      Promise.all([
        bridge.getDocument(projectKey, documentId, requestedVersion),
        bridge.listDocumentVersions(projectKey, documentId),
      ]).then(([read, versions]) => ({
        read,
        versions: [...versions].sort((a, b) => b.version - a.version),
      })),
    [bridge, projectKey, documentId, requestedVersion],
  );
  const { load, retry } = useAsyncLoad(loader, onUnauthorized);

  if (load.kind === "loading") {
    return <StateBlock tone="loading" title="Loading document" />;
  }
  if (load.kind === "error") {
    return (
      <StateBlock
        tone="error"
        title="Couldn't load document"
        reason={load.detail}
        action={{ label: "Retry", onAction: retry }}
      />
    );
  }

  const { read, versions } = load.data;
  const latestVersion = read.document.latestVersion;
  const activeVersion = read.version.version;
  const versionOptions = versions.length > 0 ? versions : [read.version];

  return (
    <article data-slot="web-doc" aria-labelledby="web-doc-heading">
      <div data-slot="web-doc-meta">
        <div data-slot="web-doc-title-block">
          <h1 id="web-doc-heading" data-slot="web-heading">
            {documentTitleOf(read.document)}
          </h1>
          <PathLabel path={read.document.path} />
        </div>
        <div data-slot="web-version-control">
          <label htmlFor={versionSelectId} data-slot="web-version-label">
            Version
          </label>
          <select
            id={versionSelectId}
            data-slot="web-version-select"
            value={String(activeVersion)}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isInteger(next) && next > 0) onSelectVersion(next);
            }}
          >
            {versionOptions.map((ver) => {
              const suffix = ver.version === latestVersion ? " (latest)" : "";
              return (
                <option key={ver.version} value={String(ver.version)}>
                  v{ver.version}
                  {suffix} · {formatShortDate(ver.createdAt)}
                </option>
              );
            })}
          </select>
        </div>
      </div>

      <div data-slot="doc-paper">
        {read.encoding === "base64" ? (
          <StateBlock
            tone="empty"
            size="inline"
            title="Binary file"
            body="This document cannot be previewed in the web reader."
          />
        ) : read.content.trim() === "" ? (
          <StateBlock
            tone="empty"
            size="inline"
            title="Empty document"
            body="This version has no content."
          />
        ) : (
          <div data-slot="doc-text">
            <DocMarkdown source={read.content} />
          </div>
        )}
      </div>
    </article>
  );
}

export function WebApp({
  bridge,
  initialRoute,
  syncHash = true,
  autoSignIn = false,
}: {
  bridge: WebBridge;
  initialRoute?: WebRoute | undefined;
  syncHash?: boolean;
  autoSignIn?: boolean;
}) {
  const [sessionState, setSessionState] = useState<SessionState>({ kind: "loading" });
  const [signingOut, setSigningOut] = useState(false);
  const [projectNames, setProjectNames] = useState<Record<string, string>>({});
  const [route, setRoute] = useState<WebRoute>(
    () => initialRoute ?? (syncHash ? parseHashRoute(window.location.hash) : { view: "projects" }),
  );
  const sessionSerial = useRef(0);
  const signedOutManually = useRef(false);

  const navigate = useCallback(
    (next: WebRoute) => {
      setRoute(next);
      if (syncHash) {
        const hash = formatHashRoute(next);
        if (window.location.hash !== hash) window.location.hash = hash;
      }
    },
    [syncHash],
  );

  useEffect(() => {
    if (!syncHash) return;
    const onHashChange = () => setRoute(parseHashRoute(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [syncHash]);

  const checkSession = useCallback(() => {
    const id = ++sessionSerial.current;
    setSessionState({ kind: "loading" });
    bridge.getSession().then(
      (session) => {
        if (sessionSerial.current !== id) return;
        if (session === null) {
          setSessionState({ kind: "signed-out" });
          if (autoSignIn && !signedOutManually.current) {
            bridge.signIn();
          }
          return;
        }
        setSessionState({ kind: "ready", session });
      },
      (err: unknown) => {
        if (sessionSerial.current !== id) return;
        if (err instanceof WebUnauthorizedError) {
          setSessionState({ kind: "signed-out" });
          return;
        }
        setSessionState({ kind: "error", detail: errorMessage(err) });
      },
    );
  }, [bridge, autoSignIn]);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  const handleUnauthorized = useCallback(() => {
    setSessionState({ kind: "signed-out" });
  }, []);

  const handleSignIn = useCallback(() => {
    signedOutManually.current = false;
    bridge.signIn();
  }, [bridge]);

  const handleSignOut = useCallback(async () => {
    if (sessionState.kind !== "ready" || signingOut) return;
    setSigningOut(true);
    try {
      await bridge.signOut(sessionState.session.csrfToken);
      signedOutManually.current = true;
      setSessionState({ kind: "signed-out" });
    } catch {
      // Keep current session if logout failed; user can retry.
    } finally {
      setSigningOut(false);
    }
  }, [bridge, sessionState, signingOut]);

  const backTarget = useMemo<{ label: string; to: WebRoute } | null>(() => {
    if (route.view === "documents") return { label: "Projects", to: { view: "projects" } };
    if (route.view === "document") {
      return {
        label: "Documents",
        to: { view: "documents", projectKey: route.projectKey },
      };
    }
    return null;
  }, [route]);

  return (
    <div data-slot="web-shell">
      <header data-slot="web-header">
        <div data-slot="web-header-left">
          {sessionState.kind === "ready" && backTarget !== null ? (
            <Button data-variant="ghost" data-size="sm" onClick={() => navigate(backTarget.to)}>
              <ChevronLeftIcon size={14} />
              <span>{backTarget.label}</span>
            </Button>
          ) : (
            <span data-slot="web-brand">Cycle</span>
          )}
        </div>
        {sessionState.kind === "ready" ? (
          <div data-slot="web-header-right">
            <span data-slot="web-user" title={sessionState.session.user.email}>
              {sessionState.session.user.name || sessionState.session.user.email}
            </span>
            <Button
              data-variant="ghost"
              data-size="sm"
              disabled={signingOut}
              onClick={() => void handleSignOut()}
            >
              Sign out
            </Button>
          </div>
        ) : null}
      </header>

      <main data-slot="web-main">
        {sessionState.kind === "loading" ? (
          <StateBlock tone="loading" title="Checking session" />
        ) : sessionState.kind === "signed-out" ? (
          <StateBlock
            tone="away"
            title="Sign in to Cycle"
            body="Use your team account to view your projects and documents."
            action={{ label: "Sign in", onAction: handleSignIn }}
          />
        ) : sessionState.kind === "error" ? (
          <StateBlock
            tone="error"
            title="Couldn't check session"
            reason={sessionState.detail}
            action={{ label: "Retry", onAction: checkSession }}
          />
        ) : route.view === "projects" ? (
          <ProjectsView
            bridge={bridge}
            onSelectProject={(project) => {
              setProjectNames((prev) => ({ ...prev, [project.key]: project.name }));
              navigate({ view: "documents", projectKey: project.key });
            }}
            onUnauthorized={handleUnauthorized}
          />
        ) : route.view === "documents" ? (
          <DocumentsView
            bridge={bridge}
            projectKey={route.projectKey}
            projectName={projectNames[route.projectKey]}
            onSelectDocument={(doc) =>
              navigate({
                view: "document",
                projectKey: route.projectKey,
                documentId: doc.id,
              })
            }
            onUnauthorized={handleUnauthorized}
          />
        ) : (
          <DocumentReaderView
            bridge={bridge}
            projectKey={route.projectKey}
            documentId={route.documentId}
            requestedVersion={route.version}
            onSelectVersion={(version) =>
              navigate({
                view: "document",
                projectKey: route.projectKey,
                documentId: route.documentId,
                version,
              })
            }
            onUnauthorized={handleUnauthorized}
          />
        )}
      </main>
    </div>
  );
}
