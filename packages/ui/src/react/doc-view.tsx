import { isComposing } from "@ui-sdk/core";
import { Button } from "@ui-sdk/react/button";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "@ui-sdk/react/menu";
import { Textarea } from "@ui-sdk/react/textarea";
import {
  type CSSProperties,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DocAnchor, DocIntent, DocRead, DocThread, DocumentReadResult } from "../api.ts";
import { alignText } from "../doc/align.ts";
import { anchorOf, rangeOf, type SelectionRefusal } from "../doc/selection.ts";
import { byPlace } from "../doc/sort.ts";
import { type DocStage, stageOf } from "../doc/stage.ts";
import type { Item } from "../model/index.ts";
import { docKey, viewKey } from "../store/state.ts";
import { DocMarkdown } from "./doc-markdown.tsx";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon } from "./icons.tsx";
import { Markdown } from "./markdown.tsx";
import { PathLabel } from "./panel-parts.tsx";
import { SessionTime } from "./session-time.tsx";
import { ShellSidebar, ShellTitle } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";
import { StatusDot } from "./status.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const ESCAPE_KEY = "Esc";

const SETTLE_MS = 250;

type Load =
  | { state: "loading" }
  | { state: "ok"; doc: DocRead }
  | { state: "error"; reason: string | undefined; detail: string };

const refusalOf = (error: unknown): { reason: string | undefined; detail: string } => {
  const message = error instanceof Error ? error.message : String(error);
  const found = /^\[(\w+)\] ([\s\S]*)$/.exec(message);
  return found === null
    ? { reason: undefined, detail: message }
    : { reason: found[1], detail: found[2] ?? "" };
};

const paint = (name: string, ranges: readonly Range[]): (() => void) => {
  const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const make = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (registry === undefined || make === undefined) return () => undefined;
  registry.set(name, new make(...ranges));
  return () => {
    registry.delete(name);
  };
};

type Draft = {
  anchor: DocAnchor;
  x: number;
  y: number;
  range: Range;
};

const placeOf = (draft: Draft): CSSProperties =>
  ({ "--doc-x": `${draft.x}px`, "--doc-y": `${draft.y}px` }) as CSSProperties;

const titleOf = (doc: DocRead): string => {
  const heading = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(doc.text)?.[1];
  return heading ?? doc.path.slice(doc.path.lastIndexOf("/") + 1);
};

type StoredLoad =
  | { state: "loading" }
  | { state: "ok"; doc: DocumentReadResult }
  | { state: "error"; reason: string | undefined; detail: string };

const useEscapeToClose = (onClose: () => void) => {
  const back = useRef(onClose);
  back.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      const target = event.target as Node | null;
      const inFrame =
        target instanceof Element &&
        target.closest('[data-slot="main"], [data-slot="sidebar"]') !== null;
      if (target !== null && target !== document.body && !inFrame) return;
      if (document.querySelector('[role="menu"]') !== null) return;
      event.preventDefault();
      back.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
};

export function StoredDocPage({
  locationId,
  documentId,
  version,
  onVersionChange,
  onClose,
}: {
  locationId: string;
  documentId: string;
  version?: number | undefined;
  onVersionChange?: ((version: number) => void) | undefined;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(version);
  const [load, setLoad] = useState<StoredLoad>({ state: "loading" });
  const [round, setRound] = useState(0);

  useEffect(() => {
    setSelectedVersion(version);
  }, [version]);

  const reading = useRef(0);
  useEffect(() => {
    void round;
    const serial = ++reading.current;
    setLoad((prev) =>
      prev.state === "ok" && prev.doc.documentId === documentId ? prev : { state: "loading" },
    );
    store.readDocument(locationId, documentId, selectedVersion).then(
      (doc) => {
        if (reading.current === serial) setLoad({ state: "ok", doc });
      },
      (error: unknown) => {
        if (reading.current === serial) setLoad({ state: "error", ...refusalOf(error) });
      },
    );
  }, [store, locationId, documentId, selectedVersion, round]);

  useEscapeToClose(onClose);

  const selectVersion = (next: number) => {
    if (next === selectedVersion) return;
    setSelectedVersion(next);
    onVersionChange?.(next);
  };

  const doc = load.state === "ok" ? load.doc : undefined;
  const retry = () => setRound((n) => n + 1);
  return (
    <>
      <ShellSidebar>
        <div data-slot="sidebar-actions">
          <Button data-variant="ghost" data-kind="sidebar-action" onClick={onClose}>
            <ChevronLeftIcon />
            {t("docs.back")}
            <kbd>{ESCAPE_KEY}</kbd>
          </Button>
        </div>
        <h1 data-slot="page-title">{t("documents.title")}</h1>
      </ShellSidebar>
      <ShellTitle>
        <span data-slot="doc-name" title={doc?.title ?? documentId}>
          {doc?.title ?? t("documents.title")}
        </span>
      </ShellTitle>
      <div data-slot="doc-page">
        {doc !== undefined ? (
          <StoredDocPaper doc={doc} onSelectVersion={selectVersion} />
        ) : load.state === "error" ? (
          <StoredDocFailure reason={load.reason} detail={load.detail} onRetry={retry} />
        ) : (
          <StateBlock tone="loading" title={t("documents.loading")} />
        )}
      </div>
    </>
  );
}

function StoredDocFailure({
  reason,
  detail,
  onRetry,
}: {
  reason: string | undefined;
  detail: string;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const retry = { label: t("documents.retry"), onAction: onRetry };
  if (reason === "not_found") {
    return (
      <StateBlock
        tone="error"
        title={t("documents.notFound.title")}
        body={t("documents.notFound.body")}
      />
    );
  }
  if (reason === "unauthenticated") {
    return (
      <StateBlock
        tone="empty"
        title={t("documents.signedOut.title")}
        body={t("documents.signedOut.body")}
        action={retry}
      />
    );
  }
  if (reason === "not_configured") {
    return (
      <StateBlock
        tone="error"
        title={t("documents.notConfigured.title")}
        body={t("documents.notConfigured.body")}
        reason={detail}
        action={retry}
      />
    );
  }
  return (
    <StateBlock tone="error" title={t("documents.error.title")} reason={detail} action={retry} />
  );
}

export function StoredDocPaper({
  doc,
  onSelectVersion,
}: {
  doc: DocumentReadResult;
  onSelectVersion: (version: number) => void;
}) {
  const { t } = useI18n();
  const versions = useMemo(() => {
    const raw =
      doc.versions && doc.versions.length > 0
        ? doc.versions.map((v) => v.version)
        : Array.from({ length: doc.latestVersion }, (_, i) => i + 1);
    const unique = Array.from(new Set([...raw, doc.version, doc.latestVersion]));
    return unique.sort((a, b) => b - a);
  }, [doc.versions, doc.version, doc.latestVersion]);

  const currentLabel =
    doc.version === doc.latestVersion
      ? t("documents.versionLatest", { version: doc.version })
      : t("documents.version", { version: doc.version });

  return (
    <div data-slot="doc-layout" data-variant="stored">
      <section data-slot="doc-paper" aria-label={doc.title}>
        <header data-slot="doc-paper-head">
          <PathLabel path={doc.path} />
          <div data-slot="doc-version-switcher">
            <Menu>
              <MenuTrigger
                data-variant="outline"
                data-kind="doc-version"
                aria-label={t("documents.selectVersion")}
              >
                <span>{currentLabel}</span>
                <ChevronDownIcon size={12} />
              </MenuTrigger>
              <MenuContent>
                <MenuRadioGroup
                  value={String(doc.version)}
                  onValueChange={(next) => {
                    const parsed = Number.parseInt(next, 10);
                    if (Number.isInteger(parsed) && parsed > 0) onSelectVersion(parsed);
                  }}
                >
                  {versions.map((v) => (
                    <MenuRadioItem key={v} value={String(v)}>
                      {v === doc.latestVersion
                        ? t("documents.versionLatest", { version: v })
                        : t("documents.version", { version: v })}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuContent>
            </Menu>
          </div>
        </header>
        <div data-slot="doc-text">
          <DocMarkdown source={doc.content} />
        </div>
      </section>
    </div>
  );
}

export function DocPage({
  locationId,
  sessionId,
  path,
  onClose,
}: {
  locationId: string;
  sessionId: string;
  path: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [round, setRound] = useState(0);
  const changed = useAppState((s) => s.docChanges[docKey(locationId, sessionId, path)]);
  const conversation = useAppState((s) => s.views[viewKey(locationId, sessionId)]?.conversation);

  const reading = useRef(0);
  const asked = `${round}:${changed?.at ?? 0}`;
  const lastAsked = useRef(asked);
  useEffect(() => {
    lastAsked.current = asked;
    const serial = ++reading.current;
    store.docRead(locationId, sessionId, path).then(
      (doc) => {
        if (reading.current === serial) setLoad({ state: "ok", doc });
      },
      (error: unknown) => {
        if (reading.current === serial) setLoad({ state: "error", ...refusalOf(error) });
      },
    );
  }, [store, locationId, sessionId, path, asked]);

  const counted = useRef<number | undefined>(undefined);
  const intents = useRef(new Map<string, DocIntent>());
  useEffect(() => {
    const done = changed?.comment;
    if (changed === undefined || done === undefined || counted.current === changed.at) return;
    counted.current = changed.at;
    const intent = intents.current.get(done.commentId);
    if (intent !== undefined) store.track("doc_comment_done", { intent, outcome: done.outcome });
  }, [changed, store]);

  useEscapeToClose(onClose);

  const doc = load.state === "ok" ? load.doc : undefined;
  return (
    <>
      <ShellSidebar>
        <div data-slot="sidebar-actions">
          <Button data-variant="ghost" data-kind="sidebar-action" onClick={onClose}>
            <ChevronLeftIcon />
            {t("docs.back")}
            <kbd>{ESCAPE_KEY}</kbd>
          </Button>
        </div>
        <h1 data-slot="page-title">{t("docs.title")}</h1>
      </ShellSidebar>
      <ShellTitle>
        <span data-slot="doc-name" title={path}>
          {path.slice(path.lastIndexOf("/") + 1)}
        </span>
      </ShellTitle>
      <div data-slot="doc-page">
        {doc !== undefined ? (
          <DocBody
            doc={doc}
            locationId={locationId}
            sessionId={sessionId}
            items={conversation?.items}
            busy={conversation !== undefined && conversation.status !== "idle"}
            onSent={(commentId, intent) => {
              intents.current.set(commentId, intent);
              setRound((n) => n + 1);
            }}
          />
        ) : load.state === "error" ? (
          <DocFailure
            reason={load.reason}
            detail={load.detail}
            onRetry={() => setRound((n) => n + 1)}
          />
        ) : (
          <StateBlock tone="loading" title={t("docs.loading")} />
        )}
      </div>
    </>
  );
}

function DocFailure({
  reason,
  detail,
  onRetry,
}: {
  reason: string | undefined;
  detail: string;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const retry = { label: t("docs.retry"), onAction: onRetry };
  if (reason === "conflict_markers")
    return (
      <StateBlock
        tone="error"
        title={t("docs.conflict")}
        body={t("docs.conflictBody")}
        action={retry}
      />
    );
  if (reason === "not_markdown") return <StateBlock tone="error" title={t("docs.notMarkdown")} />;
  if (reason === "too_large") return <StateBlock tone="error" title={t("docs.tooLarge")} />;
  return <StateBlock tone="error" title={t("docs.readFailed")} reason={detail} action={retry} />;
}

function DocBody({
  doc,
  locationId,
  sessionId,
  items,
  busy,
  onSent,
}: {
  doc: DocRead;
  locationId: string;
  sessionId: string;
  items: readonly Item[] | undefined;
  busy: boolean;
  onSent: (commentId: string, intent: DocIntent) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const root = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLElement>(null);
  const rail = useRef<HTMLElement>(null);
  const [draft, setDraft] = useState<Draft | undefined>();
  const [box, setBox] = useState<{ draft: Draft; intent: DocIntent } | undefined>();
  const [refusal, setRefusal] = useState<SelectionRefusal | undefined>();
  const [active, setActive] = useState<string | undefined>();
  const ranges = useRef(new Map<string, Range>());
  const threads = useMemo(() => byPlace(doc.threads), [doc.threads]);

  const boxOpen = box !== undefined;
  useEffect(() => {
    if (boxOpen) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      const selection = window.getSelection();
      const el = root.current;
      if (selection === null || el === null || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (range.collapsed || !el.contains(range.commonAncestorContainer)) return;
      const answer = anchorOf(el, doc.text, alignText(el, doc.text), range);
      if (!answer.ok) {
        setRefusal(answer.reason === "empty" ? undefined : answer.reason);
        return;
      }
      const edge = range.getBoundingClientRect();
      const sheet = paper.current?.getBoundingClientRect();
      if (sheet === undefined) return;
      setRefusal(undefined);
      setDraft({
        anchor: answer.anchor,
        x: edge.left - sheet.left,
        y: edge.bottom - sheet.top + 6,
        range: range.cloneRange(),
      });
    };
    const onChange = () => {
      clearTimeout(timer);
      setDraft(undefined);
      setRefusal(undefined);
      timer = setTimeout(settle, SETTLE_MS);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [boxOpen, doc.text]);

  const marked = box?.draft ?? draft;
  useEffect(
    () => (marked === undefined ? undefined : paint("doc-draft", [marked.range])),
    [marked],
  );

  useEffect(() => {
    const el = root.current;
    if (el === null) return;
    const maps = alignText(el, doc.text);
    const open: Range[] = [];
    const resolved: Range[] = [];
    const current: Range[] = [];
    const found = new Map<string, Range>();
    for (const thread of doc.threads) {
      if (thread.anchor.lost) continue;
      const range = rangeOf(el, doc.text, maps, thread.anchor);
      if (range === undefined) continue;
      found.set(thread.id, range);
      (thread.id === active ? current : thread.resolved ? resolved : open).push(range);
    }
    ranges.current = found;
    const undo = [
      paint("doc-open", open),
      paint("doc-resolved", resolved),
      paint("doc-current", current),
    ];
    return () => {
      for (const u of undo) u();
    };
  }, [doc.text, doc.threads, active]);

  useEffect(() => {
    const el = root.current;
    if (el === null) return;
    const onClick = (event: MouseEvent) => {
      if (window.getSelection()?.isCollapsed === false) return;
      const at = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (at === null || at === undefined) return;
      for (const [id, range] of ranges.current)
        if (range.isPointInRange(at.startContainer, at.startOffset)) {
          setActive(id);
          rail.current
            ?.querySelector(`[data-thread="${CSS.escape(id)}"]`)
            ?.scrollIntoView({ block: "nearest" });
          return;
        }
      setActive(undefined);
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, []);

  const showThread = (thread: DocThread) => {
    setActive(thread.id);
    ranges.current
      .get(thread.id)
      ?.startContainer.parentElement?.scrollIntoView({ block: "center" });
  };

  const open = doc.threads.filter((x) => !x.resolved).length;
  const lastUser = items === undefined ? -1 : items.findLastIndex((i) => i.kind === "user");
  const stage: DocStage | undefined =
    busy && items !== undefined ? stageOf(items, lastUser) : undefined;

  const send = useCallback(
    async (target: Draft, intent: DocIntent, text: string): Promise<string | undefined> => {
      try {
        const { commentId } = await store.docComment(locationId, sessionId, {
          path: doc.path,
          version: doc.version,
          anchor: target.anchor,
          intent,
          text,
        });
        store.track("doc_comment_sent", { intent });
        window.getSelection()?.removeAllRanges();
        setBox(undefined);
        setDraft(undefined);
        onSent(commentId, intent);
        return undefined;
      } catch (error) {
        const why = refusalOf(error);
        return why.reason === "stale" ? t("docs.stale") : `${t("docs.sendFailed")}: ${why.detail}`;
      }
    },
    [store, locationId, sessionId, doc.path, doc.version, onSent, t],
  );

  return (
    <div data-slot="doc-layout">
      <section data-slot="doc-paper" ref={paper} aria-label={titleOf(doc)}>
        <header data-slot="doc-paper-head">
          <PathLabel path={doc.path} />
          <p data-slot="doc-counts">
            {t("docs.counts", { open, resolved: doc.threads.length - open })}
          </p>
        </header>
        <div data-slot="doc-text">
          <DocMarkdown source={doc.text} root={root} />
        </div>
        {draft !== undefined && box === undefined ? (
          <div data-slot="doc-toolbar" style={placeOf(draft)}>
            <Button
              data-variant="outline"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setBox({ draft, intent: "ask" })}
            >
              {t("docs.ask")}
            </Button>
            <Button
              data-variant="outline"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setBox({ draft, intent: "edit" })}
            >
              {t("docs.edit")}
            </Button>
          </div>
        ) : null}
        {box !== undefined ? (
          <CommentBox
            key={`${box.draft.anchor.startLine}:${box.draft.anchor.startColumn}:${box.intent}`}
            draft={box.draft}
            intent={box.intent}
            onSend={(text) => send(box.draft, box.intent, text)}
            onCancel={() => {
              setBox(undefined);
              setDraft(undefined);
            }}
          />
        ) : null}
        {refusal !== undefined ? (
          <p data-slot="doc-hint" role="status">
            {t(refusal === "across" ? "docs.selectionAcross" : "docs.selectionCode")}
          </p>
        ) : null}
      </section>
      <aside data-slot="doc-rail" ref={rail} aria-label={t("docs.title")}>
        {threads.length === 0 ? (
          <StateBlock
            tone="empty"
            size="inline"
            align="start"
            title={t("docs.empty")}
            body={t("docs.emptyBody")}
          />
        ) : (
          threads.map((thread) => (
            <Thread
              key={thread.id}
              thread={thread}
              active={thread.id === active}
              stage={
                busy && !thread.resolved && thread.comments.at(-1)?.authorKind === "human"
                  ? (stage ?? "working")
                  : undefined
              }
              onShow={() => showThread(thread)}
            />
          ))
        )}
      </aside>
    </div>
  );
}

function CommentBox({
  draft,
  intent,
  onSend,
  onCancel,
}: {
  draft: Draft;
  intent: DocIntent;
  onSend: (text: string) => Promise<string | undefined>;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const said = text.trim();
    if (said === "" || busy) return;
    setBusy(true);
    setProblem(await onSend(said));
    setBusy(false);
  };

  const label = t(intent === "ask" ? "docs.askPlaceholder" : "docs.editPlaceholder");
  return (
    <form data-slot="doc-box" data-intent={intent} style={placeOf(draft)} onSubmit={submit}>
      <Textarea
        ref={field}
        value={text}
        rows={2}
        aria-label={label}
        placeholder={label}
        disabled={busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (isComposing(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      {problem !== undefined ? (
        <p data-slot="doc-problem" role="alert">
          {problem}
        </p>
      ) : null}
      <div data-slot="doc-box-actions">
        <Button type="button" data-variant="ghost" onClick={onCancel}>
          {t("docs.cancel")}
        </Button>
        <Button type="submit" data-variant="solid" disabled={busy || text.trim() === ""}>
          {t("docs.send")}
        </Button>
      </div>
    </form>
  );
}

function Thread({
  thread,
  active,
  stage,
  onShow,
}: {
  thread: DocThread;
  active: boolean;
  stage: DocStage | undefined;
  onShow: () => void;
}) {
  const { t } = useI18n();
  const first = thread.comments[0];
  return (
    <article
      data-slot="doc-thread"
      data-thread={thread.id}
      data-active={active || undefined}
      data-resolved={thread.resolved || undefined}
      data-lost={thread.anchor.lost || undefined}
    >
      <button type="button" data-slot="doc-quote" onClick={onShow} disabled={thread.anchor.lost}>
        {thread.anchor.quote}
      </button>
      {thread.anchor.lost ? <p data-slot="doc-note">{t("docs.textGone")}</p> : null}
      {thread.comments.map((comment, index) => (
        <div key={comment.id} data-slot="doc-comment" data-kind={comment.authorKind}>
          <div data-slot="doc-comment-head">
            <span data-slot="doc-author">{comment.author}</span>
            {index === 0 && first?.intent !== undefined ? (
              <span data-slot="doc-tag">
                {t(first.intent === "ask" ? "docs.askTag" : "docs.editTag")}
              </span>
            ) : null}
            <SessionTime at={comment.timestamp} />
          </div>
          <Markdown text={comment.text} />
        </div>
      ))}
      {stage !== undefined ? (
        <p data-slot="doc-working" role="status">
          <StatusDot tone="accent" shape="pulse" />
          {stage === "working" ? t("docs.working") : t(`docs.stage.${stage}`)}
        </p>
      ) : null}
      {thread.resolved ? (
        <p data-slot="doc-resolved-note">
          <CheckIcon size={12} aria-hidden="true" />
          {first?.intent === "edit" ? t("docs.changedAndResolved") : t("docs.resolved")}
        </p>
      ) : null}
    </article>
  );
}
