import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  DocumentListItem,
  LoopLegacyDocument,
  LoopTicketDocument,
  LoopTicketDocumentFailure,
  LoopTicketDocumentPin,
} from "../api.ts";
import type { Translator } from "../i18n.ts";
import { FormDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { AttachIcon, ChevronRightIcon, PlusIcon, WarningIcon } from "./icons.tsx";
import { AreaField, SimpleSelect, TextField } from "./page-primitives.tsx";
import { PathLabel } from "./panel-parts.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const KNOWN_DOC_REASONS = new Set([
  "no_server",
  "unreachable",
  "offline",
  "forbidden",
  "not_found",
  "conflict",
  "invalid_request",
  "unsupported",
]);

const formatDocFailure = (
  failure: Pick<LoopTicketDocumentFailure, "reason" | "message">,
  t: Translator["t"],
): string => {
  const msg = failure.message?.trim();
  if (msg) return msg;
  if (KNOWN_DOC_REASONS.has(failure.reason)) return t(`loop.docs.fail.${failure.reason}`);
  return failure.reason;
};

const errorDetailOf = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  const matched = /^\[(\w+)\] ([\s\S]*)$/.exec(raw);
  return matched?.[2]?.trim() || raw;
};

export const resolveTicketDocPath = (identifier: string, rawInput: string): string => {
  const trimmed = rawInput.trim();
  if (trimmed === "" || trimmed.endsWith("/")) return "";
  const ticketDir = `tickets/${identifier}`;
  if (trimmed === ticketDir) return "";
  const prefix = `${ticketDir}/`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
};

type TicketDocsLoad =
  | { state: "loading" }
  | { state: "ok"; documents: LoopTicketDocument[] }
  | { state: "error"; failure: LoopTicketDocumentFailure };

type ProjectDocsLoad =
  | { state: "loading" }
  | { state: "ok"; documents: DocumentListItem[] }
  | { state: "error"; detail: string };

function AttachTicketDocDialog({
  projectKey,
  identifier,
  locationId,
  attachedIds,
  open,
  onAttached,
  onClose,
}: {
  projectKey: string;
  identifier: string;
  locationId: string | undefined;
  attachedIds: ReadonlySet<string>;
  open: boolean;
  onAttached: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const fieldId = useId();
  const [load, setLoad] = useState<ProjectDocsLoad>({ state: "loading" });
  const [round, setRound] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const serialRef = useRef(0);

  useEffect(() => {
    if (!open) {
      setSelectedId("");
      setProblem(undefined);
      return;
    }
    void round;
    const serial = ++serialRef.current;
    if (locationId === undefined) {
      setLoad({
        state: "error",
        detail: t("loop.docs.fail.noLocation"),
      });
      return;
    }
    setLoad({ state: "loading" });
    store.listDocuments(locationId, projectKey).then(
      (res) => {
        if (serialRef.current !== serial) return;
        const visible = res.documents.filter(
          (doc) => !doc.path.toLowerCase().endsWith(".review.yaml"),
        );
        setLoad({ state: "ok", documents: visible });
      },
      (error: unknown) => {
        if (serialRef.current !== serial) return;
        setLoad({ state: "error", detail: errorDetailOf(error) });
      },
    );
  }, [open, round, locationId, projectKey, store, t]);

  const candidates = useMemo(
    () =>
      load.state === "ok" ? load.documents.filter((doc) => !attachedIds.has(doc.documentId)) : [],
    [load, attachedIds],
  );

  const effectiveSelectedId =
    selectedId !== "" && candidates.some((c) => c.documentId === selectedId)
      ? selectedId
      : (candidates[0]?.documentId ?? "");

  const items = useMemo(
    () =>
      candidates.map((doc) => ({
        value: doc.documentId,
        label:
          doc.title.trim() !== "" && doc.title.trim() !== doc.path
            ? `${doc.title} (${doc.path})`
            : doc.path,
      })),
    [candidates],
  );

  return (
    <FormDialog
      open={open}
      kind="loop-attach-doc"
      title={t("loop.docs.attachDialog.title")}
      description={t("loop.docs.attachDialog.body", { id: identifier })}
      ready={load.state === "ok" && effectiveSelectedId !== ""}
      submitLabel={t("loop.docs.attachDialog.submit")}
      problem={problem}
      onSubmit={async () => {
        if (effectiveSelectedId === "") return false;
        setProblem(undefined);
        const res = await store.attachLoopTicketDocument(
          projectKey,
          identifier,
          effectiveSelectedId,
        );
        if (res.kind === "failed") {
          setProblem(formatDocFailure(res, t));
          return false;
        }
        store.track("loop_ticket_document_acted", { action: "attach" });
        onAttached();
        return true;
      }}
      onClose={onClose}
    >
      {load.state === "loading" ? (
        <StateBlock size="inline" tone="loading" title={t("loop.docs.attachDialog.loading")} />
      ) : load.state === "error" ? (
        <StateBlock
          size="inline"
          tone="error"
          title={t("loop.docs.attachDialog.loadFailed")}
          reason={load.detail}
          action={{ label: t("loop.reload"), onAction: () => setRound((n) => n + 1) }}
        />
      ) : candidates.length === 0 ? (
        <p data-slot="loop-detail-empty">{t("loop.docs.attachDialog.empty")}</p>
      ) : (
        <Field name="documentId">
          <FieldLabel id={fieldId}>{t("loop.docs.attachDialog.field")}</FieldLabel>
          <SimpleSelect
            items={items}
            value={effectiveSelectedId}
            ariaLabelledBy={fieldId}
            onChange={(next) => setSelectedId(next)}
          />
        </Field>
      )}
    </FormDialog>
  );
}

function CreateTicketDocDialog({
  projectKey,
  identifier,
  open,
  onCreated,
  onClose,
}: {
  projectKey: string;
  identifier: string;
  open: boolean;
  onCreated: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [problem, setProblem] = useState<string | undefined>();

  useEffect(() => {
    if (!open) {
      setName("");
      setContent("");
      setProblem(undefined);
    }
  }, [open]);

  const fullPath = resolveTicketDocPath(identifier, name);

  return (
    <FormDialog
      open={open}
      kind="loop-create-doc"
      title={t("loop.docs.createDialog.title")}
      description={t("loop.docs.createDialog.body", { id: identifier })}
      ready={fullPath !== ""}
      submitLabel={t("loop.docs.createDialog.submit")}
      problem={problem}
      onSubmit={async () => {
        if (fullPath === "") return false;
        setProblem(undefined);
        const res = await store.createLoopTicketDocument(projectKey, identifier, {
          path: fullPath,
          content,
          contentType: "text/markdown",
        });
        if (res.kind === "failed") {
          setProblem(formatDocFailure(res, t));
          return false;
        }
        store.track("loop_ticket_document_acted", { action: "create" });
        onCreated();
        return true;
      }}
      onClose={onClose}
    >
      <TextField
        name="path"
        label={t("loop.docs.createDialog.path")}
        autoFocus
        maxLength={255}
        value={name}
        onChange={(e) => setName(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isComposing(e)) e.preventDefault();
        }}
      />
      {fullPath !== "" ? (
        <p data-slot="loop-doc-path-hint">
          {t("loop.docs.createDialog.pathHint", { path: fullPath })}
        </p>
      ) : null}
      <AreaField
        name="content"
        label={t("loop.docs.createDialog.content")}
        kind="loop-ticket-body"
        rows={8}
        value={content}
        onChange={(e) => setContent(e.currentTarget.value)}
      />
    </FormDialog>
  );
}

export function TicketDocumentsSection({
  projectKey,
  identifier,
  locationId,
  legacyDocuments,
  documentPins,
  onChanged,
  closing = false,
  version,
}: {
  projectKey: string;
  identifier: string;
  locationId?: string | undefined;
  legacyDocuments?: readonly LoopLegacyDocument[] | undefined;
  documentPins?: readonly LoopTicketDocumentPin[] | undefined;
  onChanged?: (() => void) | undefined;
  closing?: boolean;
  version: number;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const locations = useAppState((s) => s.locations);
  const status = useAppState((s) => s.status);
  const [load, setLoad] = useState<TicketDocsLoad>({ state: "loading" });
  const [round, setRound] = useState(0);
  const [attaching, setAttaching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [detachingId, setDetachingId] = useState<string | undefined>();
  const [actionProblem, setActionProblem] = useState<string | undefined>();

  const effectiveLocationId =
    locationId ??
    locations.find((loc) => status[loc.id]?.state === "connected")?.id ??
    locations[0]?.id;

  useEffect(() => {
    void version;
    void round;
    if (closing) return;
    let live = true;
    void store.loadLoopTicketDocuments(projectKey, identifier).then((answer) => {
      if (!live) return;
      if (answer.kind === "ok") {
        setLoad({ state: "ok", documents: answer.documents });
      } else {
        setLoad((prev) => (prev.state === "ok" ? prev : { state: "error", failure: answer }));
      }
    });
    return () => {
      live = false;
    };
  }, [store, projectKey, identifier, version, round, closing]);

  const docs = load.state === "ok" ? load.documents : [];
  const pinByDoc = useMemo(
    () => new Map((documentPins ?? []).map((pin) => [pin.documentId, pin])),
    [documentPins],
  );
  const attachedIds = useMemo(() => new Set(docs.map((d) => d.id)), [docs]);
  const activeLegacy = useMemo(
    () => (legacyDocuments ?? []).filter((d) => !d.archived),
    [legacyDocuments],
  );

  const reload = () => {
    setActionProblem(undefined);
    setRound((n) => n + 1);
    onChanged?.();
  };

  const handleOpen = (doc: LoopTicketDocument) => {
    setActionProblem(undefined);
    if (effectiveLocationId === undefined) {
      setActionProblem(t("loop.docs.fail.noLocation"));
      return;
    }
    store.track("loop_ticket_document_acted", { action: "view" });
    store.requestStoredDoc(effectiveLocationId, doc.id, doc.latestVersion);
  };

  const handleDetach = async (doc: LoopTicketDocument) => {
    if (detachingId !== undefined) return;
    setActionProblem(undefined);
    setDetachingId(doc.id);
    try {
      const res = await store.detachLoopTicketDocument(projectKey, identifier, doc.id);
      if (res.kind === "failed") {
        setActionProblem(formatDocFailure(res, t));
        return;
      }
      store.track("loop_ticket_document_acted", { action: "detach" });
      setLoad((prev) =>
        prev.state === "ok"
          ? { state: "ok", documents: prev.documents.filter((item) => item.id !== doc.id) }
          : prev,
      );
      setRound((n) => n + 1);
      onChanged?.();
    } finally {
      setDetachingId(undefined);
    }
  };

  return (
    <section data-slot="loop-detail-section" data-kind="loop-ticket-docs">
      <header data-slot="loop-detail-section-head" data-kind="loop-docs-head">
        <span data-slot="loop-docs-heading">
          <h4>{t("loop.docs.title")}</h4>
          {docs.length > 0 ? <span data-slot="loop-column-count">{docs.length}</span> : null}
        </span>
        <span data-slot="loop-docs-actions">
          <Button
            data-variant="outline"
            data-kind="loop-doc-attach"
            onClick={() => {
              setActionProblem(undefined);
              setAttaching(true);
            }}
          >
            <AttachIcon size={13} />
            <span>{t("loop.docs.attach")}</span>
          </Button>
          <Button
            data-variant="outline"
            data-kind="loop-doc-create"
            onClick={() => {
              setActionProblem(undefined);
              setCreating(true);
            }}
          >
            <PlusIcon size={13} />
            <span>{t("loop.docs.create")}</span>
          </Button>
        </span>
      </header>

      {actionProblem !== undefined ? (
        <p data-slot="loop-problem" data-kind="loop-doc-problem" role="alert">
          {actionProblem}
        </p>
      ) : null}

      {load.state === "loading" ? (
        <StateBlock size="inline" tone="loading" title={t("loop.docs.loading")} />
      ) : load.state === "error" ? (
        <StateBlock
          size="inline"
          tone="error"
          title={t("loop.docs.loadFailed")}
          reason={formatDocFailure(load.failure, t)}
          action={{
            label: t("loop.reload"),
            onAction: () => {
              setLoad({ state: "loading" });
              reload();
            },
          }}
        />
      ) : docs.length === 0 ? (
        <p data-slot="loop-detail-empty" data-kind="loop-docs-empty">
          {t("loop.docs.empty")}
        </p>
      ) : (
        <ul data-slot="loop-docs-list">
          {docs.map((doc) => {
            const pin = pinByDoc.get(doc.id);
            const pinnedVersion = doc.pinnedVersion ?? pin?.pinnedVersion ?? null;
            const updatedAfterPin = doc.updatedAfterPin ?? pin?.updatedAfterPin ?? false;
            return (
              <li key={doc.id} data-slot="loop-doc-row">
                <button
                  type="button"
                  data-slot="loop-doc-open"
                  data-opens="doc"
                  aria-label={t("loop.docs.openAria", { path: doc.path })}
                  onClick={() => handleOpen(doc)}
                >
                  <PathLabel path={doc.path} />
                  <span data-slot="loop-doc-meta">
                    {updatedAfterPin ? (
                      <span data-slot="loop-doc-updated-badge">
                        <WarningIcon size={12} />
                        <span>{t("loop.docs.updatedAfterPin")}</span>
                      </span>
                    ) : null}
                    {pinnedVersion !== null ? (
                      <span data-slot="loop-doc-pinned">
                        {t("loop.docs.pinnedVersion", { version: pinnedVersion })}
                      </span>
                    ) : null}
                    <span data-slot="loop-doc-version">
                      {t("loop.docs.version", { version: doc.latestVersion })}
                    </span>
                    <ChevronRightIcon size={13} />
                  </span>
                </button>
                <Button
                  data-variant="ghost"
                  data-kind="loop-doc-detach"
                  disabled={detachingId !== undefined}
                  aria-label={t("loop.docs.detachAria", { path: doc.path })}
                  onClick={() => void handleDetach(doc)}
                >
                  {t("loop.docs.detach")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {activeLegacy.length > 0 ? (
        <div data-slot="loop-legacy-docs">
          <header data-slot="loop-legacy-docs-head">
            <h5>{t("loop.docs.legacyTitle")}</h5>
            <span data-slot="loop-column-count">{activeLegacy.length}</span>
          </header>
          <p data-slot="loop-legacy-docs-note">{t("loop.docs.legacyNote")}</p>
          <ul data-slot="loop-legacy-docs-list">
            {activeLegacy.map((doc) => (
              <li key={doc.id} data-slot="loop-legacy-doc-row">
                <span data-slot="loop-legacy-doc-title" title={doc.title}>
                  {doc.title}
                </span>
                <span data-slot="loop-doc-version">
                  {t("loop.docs.version", { version: doc.version })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <AttachTicketDocDialog
        projectKey={projectKey}
        identifier={identifier}
        locationId={effectiveLocationId}
        attachedIds={attachedIds}
        open={attaching}
        onAttached={reload}
        onClose={() => setAttaching(false)}
      />

      <CreateTicketDocDialog
        projectKey={projectKey}
        identifier={identifier}
        open={creating}
        onCreated={reload}
        onClose={() => setCreating(false)}
      />
    </section>
  );
}
