import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import type { AccountStatus, DocumentListItem } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import { ChevronRightIcon, RefreshIcon } from "./icons.tsx";
import { PageGroup, PageRows } from "./page-layout.tsx";
import { PathLabel } from "./panel-parts.tsx";
import { SessionTime } from "./session-time.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

export type DocumentsLoad =
  | { state: "loading" }
  | { state: "ok"; documents: readonly DocumentListItem[] }
  | { state: "error"; reason: string | undefined; detail: string };

export type DocumentsPageViewState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "empty" }
  | { kind: "data"; documents: readonly DocumentListItem[] }
  | { kind: "error"; reason: string | undefined; detail: string; canRetry: true };

const refusalOf = (error: unknown): { reason: string | undefined; detail: string } => {
  const message = error instanceof Error ? error.message : String(error);
  const found = /^\[(\w+)\] ([\s\S]*)$/.exec(message);
  return found === null
    ? { reason: undefined, detail: message }
    : { reason: found[1], detail: found[2] ?? "" };
};

export const documentsPageViewState = ({
  accountState,
  load,
}: {
  accountState: AccountStatus["state"] | undefined;
  load: DocumentsLoad;
}): DocumentsPageViewState => {
  if (accountState === "signed-out" || accountState === "reauth") {
    return { kind: "signed-out" };
  }
  if (load.state === "loading") return { kind: "loading" };
  if (load.state === "error") {
    if (load.reason === "unauthenticated") return { kind: "signed-out" };
    return { kind: "error", reason: load.reason, detail: load.detail, canRetry: true };
  }
  const visible = load.documents.filter((doc) => !doc.path.toLowerCase().endsWith(".review.yaml"));
  if (visible.length === 0) return { kind: "empty" };
  return { kind: "data", documents: visible };
};

export function DocumentsPage({
  projectKey,
  locationId,
  onOpenDocument,
}: {
  projectKey: string;
  locationId: string | undefined;
  onOpenDocument: (locationId: string, documentId: string, version?: number) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const account = useAppState((s) => s.account);
  const locations = useAppState((s) => s.locations);
  const status = useAppState((s) => s.status);
  const [load, setLoad] = useState<DocumentsLoad>({ state: "loading" });
  const [round, setRound] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const effectiveLocationId =
    locationId ??
    locations.find((loc) => status[loc.id]?.state === "connected")?.id ??
    locations[0]?.id;

  const accountState = account?.state;
  const signedOut = accountState === "signed-out" || accountState === "reauth";

  const reading = useRef(0);
  useEffect(() => {
    if (signedOut) return;
    const serial = ++reading.current;
    if (effectiveLocationId === undefined) {
      setLoad({
        state: "error",
        reason: "unavailable",
        detail: t("documents.noLocation"),
      });
      return;
    }
    if (round === 0) setLoad({ state: "loading" });
    else setRefreshing(true);
    store.listDocuments(effectiveLocationId, projectKey).then(
      (result) => {
        if (reading.current !== serial) return;
        setLoad({ state: "ok", documents: result.documents });
        setRefreshing(false);
      },
      (error: unknown) => {
        if (reading.current !== serial) return;
        setLoad({ state: "error", ...refusalOf(error) });
        setRefreshing(false);
      },
    );
  }, [store, effectiveLocationId, projectKey, round, signedOut, t]);

  const retry = () => setRound((n) => n + 1);
  const view = documentsPageViewState({ accountState, load });

  return (
    <div data-slot="documents-page">
      {view.kind === "loading" ? (
        <StateBlock tone="loading" title={t("documents.loading")} />
      ) : view.kind === "signed-out" ? (
        <StateBlock
          tone="empty"
          title={t("documents.signedOut.title")}
          body={t("documents.signedOut.body")}
          action={{ label: t("documents.retry"), onAction: retry }}
        />
      ) : view.kind === "error" ? (
        view.reason === "not_configured" ? (
          <StateBlock
            tone="error"
            title={t("documents.notConfigured.title")}
            body={t("documents.notConfigured.body")}
            reason={view.detail}
            action={{ label: t("documents.retry"), onAction: retry }}
          />
        ) : (
          <StateBlock
            tone="error"
            title={t("documents.error.title")}
            reason={view.detail}
            action={{ label: t("documents.retry"), onAction: retry }}
          />
        )
      ) : view.kind === "empty" ? (
        <StateBlock
          tone="empty"
          title={t("documents.empty.title")}
          body={t("documents.empty.body")}
          action={{ label: t("documents.refresh"), onAction: retry }}
        />
      ) : (
        <PageGroup
          title={t("documents.title")}
          action={
            <Button
              data-variant="outline"
              data-kind="documents-refresh"
              data-busy={refreshing ? "" : undefined}
              disabled={refreshing}
              onClick={retry}
            >
              <RefreshIcon size={14} />
              <span>{t("documents.refresh")}</span>
            </Button>
          }
        >
          <PageRows>
            <ul data-slot="documents-list">
              {view.documents.map((doc) => (
                <li key={doc.documentId} data-slot="documents-row">
                  <button
                    type="button"
                    data-slot="documents-row-open"
                    data-opens="doc"
                    aria-label={t("documents.open", { title: doc.title })}
                    onClick={() => {
                      if (effectiveLocationId !== undefined) {
                        onOpenDocument(effectiveLocationId, doc.documentId, doc.latestVersion);
                      }
                    }}
                  >
                    <span data-slot="documents-row-main">
                      <span data-slot="documents-row-title" title={doc.title}>
                        {doc.title}
                      </span>
                      <PathLabel path={doc.path} />
                    </span>
                    <span data-slot="documents-row-meta">
                      <span data-slot="documents-version">
                        {t("documents.version", { version: doc.latestVersion })}
                      </span>
                      <SessionTime at={doc.updatedAt} />
                      <ChevronRightIcon size={14} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </PageRows>
        </PageGroup>
      )}
    </div>
  );
}
