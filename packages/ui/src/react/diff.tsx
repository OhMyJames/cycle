import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { WorkspaceFile, WorkspacePatch, WorkspaceStatus } from "../api.ts";
import { insideFolder, shownPath } from "../files-view.ts";
import { diffLines, type SessionEdit, sessionEdits, type TurnEdits } from "../model/index.ts";
import { reveal, revealInDiff } from "../reveal.ts";
import { filesRootOf, viewKey } from "../store/index.ts";
import { useI18n } from "./i18n.tsx";
import {
  ChevronRightIcon,
  FolderIcon,
  FoldIcon,
  RefreshIcon,
  UnfoldIcon,
  WrapIcon,
} from "./icons.tsx";
import { PanelAction, PanelBar, PathLabel } from "./panel-parts.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Counts, DiffView } from "./tool.tsx";

export type DiffMode = "session" | "workspace";

export type Load<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "error"; reason: string };

export const reasonOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const EXPAND_ALL = 100;

const READ_AT_ONCE = 4;

type Queue = <T>(run: () => Promise<T>) => Promise<T>;

const queueOf = (atOnce: number): Queue => {
  let running = 0;
  const waiting: (() => void)[] = [];
  return (run) =>
    new Promise((resolve, reject) => {
      const start = () => {
        running += 1;
        run()
          .then(resolve, reject)
          .finally(() => {
            running -= 1;
            waiting.shift()?.();
          });
      };
      if (running < atOnce) start();
      else waiting.push(start);
    });
};

function useOpenFiles(ids: readonly string[], view: DiffMode) {
  const store = useAppStore();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const set = useCallback((id: string, next: boolean) => {
    setOpen((old) => {
      if (old.has(id) === next) return old;
      const now = new Set(old);
      if (next) now.add(id);
      else now.delete(id);
      return now;
    });
  }, []);
  const some = ids.some((id) => open.has(id));
  const toggleAll = () => {
    setOpen(some ? new Set() : new Set(ids.slice(0, EXPAND_ALL)));
    store.track("diff_all_toggled", { open: !some, view });
  };
  return { open, set, some, toggleAll };
}

function ListActions({
  files,
  some,
  onToggleAll,
}: {
  files: number;
  some: boolean;
  onToggleAll: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const wrap = useSyncExternalStore(store.diffModes.subscribe, store.diffModes.wraps);
  if (files === 0) return null;
  return (
    <>
      <PanelAction label={t(some ? "diff.collapseAll" : "diff.expandAll")} onClick={onToggleAll}>
        {some ? <FoldIcon /> : <UnfoldIcon />}
      </PanelAction>
      <PanelAction
        label={t("diff.wrap")}
        pressed={wrap}
        onClick={() => {
          store.diffModes.setWrap(!wrap);
          store.track("diff_wrap_toggled", { wrap: !wrap });
        }}
      >
        <WrapIcon />
      </PanelAction>
    </>
  );
}

export function Diff() {
  const { t } = useI18n();
  const store = useAppStore();
  const locationId = useAppState((s) => s.selectedLocation);
  const sessionId = useAppState((s) => s.selectedSession);
  const key =
    locationId !== undefined && sessionId !== undefined
      ? viewKey(locationId, sessionId)
      : undefined;
  const session = useAppState((s) =>
    locationId !== undefined
      ? s.sessions[locationId]?.find((x) => x.sessionId === sessionId)
      : undefined,
  );
  const canWorkspace = useAppState((s) =>
    locationId !== undefined ? s.status[locationId]?.capabilities?.diff === true : false,
  );
  const mode =
    useSyncExternalStore(store.diffModes.subscribe, () =>
      key !== undefined ? store.diffModes.get(key) : undefined,
    ) ?? "session";
  const wrap = useSyncExternalStore(store.diffModes.subscribe, store.diffModes.wraps);
  const shown: DiffMode = canWorkspace ? mode : "session";

  if (key === undefined || locationId === undefined || sessionId === undefined)
    return (
      <div data-slot="diff">
        <StateBlock tone="empty" size="inline" title={t("overview.noSession")} />
      </div>
    );
  const running = session?.state === "running";
  const views = canWorkspace ? (
    <SegmentedControl
      value={shown}
      aria-label={t("diff.view")}
      onValueChange={(next) => {
        if ((next === "session" || next === "workspace") && next !== shown) {
          store.diffModes.set(key, next);
          store.track("diff_view_changed", { view: next });
        }
      }}
    >
      <SegmentedControlIndicator />
      <SegmentedControlItem value="session">{t("diff.view.session")}</SegmentedControlItem>
      <SegmentedControlItem value="workspace">{t("diff.view.workspace")}</SegmentedControlItem>
    </SegmentedControl>
  ) : (
    <span data-slot="panel-bar-title">{t("diff.view.session")}</span>
  );
  return (
    <div data-slot="diff" data-wrap={wrap || undefined}>
      {shown === "session" ? (
        <SessionView sessionKey={key} cwd={session?.cwd} views={views} />
      ) : (
        <WorkspaceView
          key={key}
          locationId={locationId}
          sessionId={sessionId}
          running={running}
          views={views}
        />
      )}
    </div>
  );
}

const NO_TURNS: TurnEdits[] = [];

function SessionView({
  sessionKey,
  cwd,
  views,
}: {
  sessionKey: string;
  cwd: string | undefined;
  views: ReactNode;
}) {
  const { t } = useI18n();
  const hasConversation = useAppState((s) => s.views[sessionKey]?.conversation !== undefined);
  const turns = useAppState((s) => {
    const c = s.views[sessionKey]?.conversation;
    return c !== undefined ? sessionEdits(c) : NO_TURNS;
  });
  const ids = useMemo(() => turns.flatMap((turn) => turn.edits.map((e) => e.toolId)), [turns]);
  const files = useOpenFiles(ids, "session");
  const additions = turns.reduce((n, turn) => n + turn.additions, 0);
  const deletions = turns.reduce((n, turn) => n + turn.deletions, 0);
  return (
    <>
      <PanelBar
        actions={<ListActions files={ids.length} some={files.some} onToggleAll={files.toggleAll} />}
      >
        {views}
        {ids.length > 0 ? <Counts additions={additions} deletions={deletions} /> : null}
      </PanelBar>
      {!hasConversation ? (
        <StateBlock tone="loading" size="inline" title={t("overview.loading")} />
      ) : turns.length === 0 ? (
        <StateBlock tone="empty" size="inline" title={t("diff.session.empty")} />
      ) : (
        turns.map((turn) => (
          <TurnSection
            key={turn.turn}
            turn={turn}
            sessionKey={sessionKey}
            cwd={cwd}
            open={files.open}
            onOpen={files.set}
          />
        ))
      )}
      {}
      {hasConversation ? <p data-slot="diff-scope">{t("diff.session.scope")}</p> : null}
    </>
  );
}

function TurnSection({
  turn,
  sessionKey,
  cwd,
  open,
  onOpen,
}: {
  turn: TurnEdits;
  sessionKey: string;
  cwd: string | undefined;
  open: ReadonlySet<string>;
  onOpen: (id: string, open: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <section data-slot="diff-turn">
      <div data-slot="diff-turn-head">
        <h2 title={turn.prompt}>{turn.prompt ?? t("diff.turn.untitled")}</h2>
        <Counts additions={turn.additions} deletions={turn.deletions} />
      </div>
      <ul data-slot="diff-files">
        {turn.edits.map((edit) => (
          <li key={edit.toolId}>
            <EditRow
              edit={edit}
              sessionKey={sessionKey}
              cwd={cwd}
              open={open.has(edit.toolId)}
              onOpen={onOpen}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Status({ letter, word, tone }: { letter: string; word: string; tone: "new" | "gone" }) {
  return (
    <span data-slot="diff-status" data-tone={tone} title={word}>
      <span aria-hidden="true">{letter}</span>
      <span data-slot="visually-hidden">{word}</span>
    </span>
  );
}

function FileRow({
  path,
  mark,
  open,
  onOpenChange,
  children,
  ref,
}: {
  path: string;
  mark: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <Collapsible ref={ref} data-kind="diff-file" open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger data-kind="diff-row">
        <ChevronRightIcon size={12} data-slot="diff-chevron" aria-hidden="true" />
        <PathLabel path={path} />
        {mark}
      </CollapsibleTrigger>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

function EditRow({
  edit,
  sessionKey,
  cwd,
  open,
  onOpen,
}: {
  edit: SessionEdit;
  sessionKey: string;
  cwd: string | undefined;
  open: boolean;
  onOpen: (id: string, open: boolean) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const check = () => {
      const asked = revealInDiff.get();
      if (asked === undefined || asked.sessionKey !== sessionKey || asked.itemId !== edit.toolId)
        return;
      revealInDiff.done(asked.serial);
      onOpen(edit.toolId, true);
      requestAnimationFrame(() => {
        row.current?.scrollIntoView({ block: "nearest" });
        row.current
          ?.querySelector<HTMLElement>('[data-kind="diff-row"]')
          ?.focus({ preventScroll: true });
      });
    };
    check();
    return revealInDiff.subscribe(check);
  }, [sessionKey, edit.toolId, onOpen]);
  const path = edit.path !== undefined ? shownPath(edit.path, cwd) : t("diff.noPath");
  const filesRoot = useAppState(filesRootOf);
  const inFiles =
    edit.path !== undefined && filesRoot !== undefined && !edit.staged
      ? insideFolder(edit.path, filesRoot)
      : undefined;
  return (
    <FileRow
      ref={row}
      path={path}
      open={open}
      onOpenChange={(next) => {
        onOpen(edit.toolId, next);
        if (next) store.track("diff_file_opened", { view: "session" });
      }}
      mark={
        <>
          {edit.staged ? (
            <span data-slot="diff-status">{t("tool.facts.staged")}</span>
          ) : edit.created ? (
            <Status letter="A" word={t("diff.status.created")} tone="new" />
          ) : null}
          <Counts additions={edit.additions} deletions={edit.deletions} />
        </>
      }
    >
      {edit.lines !== undefined ? (
        <DiffView lines={edit.lines} />
      ) : (
        <p data-slot="tool-note">{t("tool.diff.tooLarge")}</p>
      )}
      <div data-slot="diff-links">
        <button
          type="button"
          data-slot="diff-link"
          onClick={() => {
            store.track("diff_edit_revealed", {});
            reveal.request(sessionKey, edit.toolId);
          }}
        >
          {t("overview.showInConversation")}
        </button>
        {inFiles !== undefined ? (
          <button type="button" data-slot="diff-link" onClick={() => store.showInFiles(inFiles)}>
            {t("files.showInFiles")}
          </button>
        ) : null}
      </div>
    </FileRow>
  );
}

function WorkspaceView({
  locationId,
  sessionId,
  running,
  views,
}: {
  locationId: string;
  sessionId: string;
  running: boolean;
  views: ReactNode;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [status, setStatus] = useState<Load<WorkspaceStatus>>({ state: "loading" });
  const [round, setRound] = useState(0);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setRound((n) => n + 1);
    wasRunning.current = running;
  }, [running]);
  useEffect(() => {
    let current = true;
    setStatus((old) => (round > 0 && old.state === "ok" ? old : { state: "loading" }));
    store.workspaceStatus(locationId, sessionId).then(
      (value) => {
        if (current) setStatus({ state: "ok", value });
      },
      (error: unknown) => {
        if (current) setStatus({ state: "error", reason: reasonOf(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [store, locationId, sessionId, round]);
  const value = status.state === "ok" && status.value.state === "ok" ? status.value : undefined;
  const ids = useMemo(
    () => (value?.files ?? []).filter((f) => f.folder !== true).map((f) => f.path),
    [value],
  );
  const files = useOpenFiles(ids, "workspace");
  const [queue] = useState(() => queueOf(READ_AT_ONCE));
  const again = () => setRound((n) => n + 1);
  const bar = (
    <PanelBar
      actions={
        <>
          <ListActions files={ids.length} some={files.some} onToggleAll={files.toggleAll} />
          {value !== undefined ? (
            <PanelAction label={t("files.refresh")} onClick={again}>
              <RefreshIcon />
            </PanelAction>
          ) : null}
        </>
      }
    >
      {views}
      {value !== undefined && value.files.length > 0 ? (
        <Counts
          additions={value.files.reduce((n, f) => n + (f.additions ?? 0), 0)}
          deletions={value.files.reduce((n, f) => n + (f.deletions ?? 0), 0)}
        />
      ) : null}
    </PanelBar>
  );
  return (
    <>
      {bar}
      {status.state === "loading" ? (
        <StateBlock tone="loading" size="inline" title={t("diff.workspace.loading")} />
      ) : status.state === "error" ? (
        <StateBlock
          tone="error"
          size="inline"
          title={t("diff.workspace.failed")}
          reason={status.reason}
          action={{ label: t("files.retry"), onAction: again }}
        />
      ) : status.value.state === "not_git" ? (
        <StateBlock
          tone="empty"
          size="inline"
          title={t("diff.workspace.notGit")}
          body={t("diff.workspace.notGitBody")}
          action={{ label: t("diff.workspace.checkAgain"), onAction: again }}
        />
      ) : status.value.state === "untrusted" ? (
        <StateBlock
          tone="empty"
          size="inline"
          title={t("diff.workspace.untrusted")}
          body={t("diff.workspace.untrustedBody", { folder: status.value.repository })}
          action={{ label: t("diff.workspace.checkAgain"), onAction: again }}
        />
      ) : (
        <>
          {status.value.files.length === 0 ? (
            <StateBlock tone="empty" size="inline" title={t("diff.workspace.clean")} />
          ) : (
            <ul data-slot="diff-files">
              {status.value.files.map((file) => (
                <li key={file.path}>
                  <WorkspaceRow
                    file={file}
                    locationId={locationId}
                    sessionId={sessionId}
                    round={round}
                    queue={queue}
                    open={files.open.has(file.path)}
                    onOpen={files.set}
                  />
                </li>
              ))}
              {status.value.truncated ? (
                <li data-slot="files-quiet">
                  {t("diff.workspace.truncated", { count: status.value.files.length })}
                </li>
              ) : null}
            </ul>
          )}
          <p data-slot="diff-scope">
            {status.value.head !== null
              ? t("diff.workspace.against", { commit: status.value.head.slice(0, 7) })
              : t("diff.workspace.noCommit")}
          </p>
        </>
      )}
    </>
  );
}

const STATUS_KEY = {
  added: "diff.status.added",
  modified: "diff.status.modified",
  deleted: "diff.status.deleted",
  untracked: "diff.status.untracked",
} as const;

const STATUS_LETTER = { added: "A", modified: "M", deleted: "D", untracked: "U" } as const;

export function WorkspaceMark({ status }: { status: WorkspaceFile["status"] }) {
  const { t } = useI18n();
  const word = t(STATUS_KEY[status]);
  if (status === "modified") return <span data-slot="visually-hidden">{word}</span>;
  return (
    <Status
      letter={STATUS_LETTER[status]}
      word={word}
      tone={status === "deleted" ? "gone" : "new"}
    />
  );
}

function WorkspaceRow({
  file,
  locationId,
  sessionId,
  round,
  queue,
  open,
  onOpen,
}: {
  file: WorkspaceFile;
  locationId: string;
  sessionId: string;
  round: number;
  queue: Queue;
  open: boolean;
  onOpen: (id: string, open: boolean) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [patch, setPatch] = useState<Load<WorkspacePatch> | undefined>(undefined);
  const reading = useRef(0);
  useEffect(
    () => () => {
      reading.current += 1;
    },
    [],
  );
  const load = useCallback(() => {
    reading.current += 1;
    const serial = reading.current;
    setPatch((old) => (old?.state === "ok" ? old : { state: "loading" }));
    void queue(async () => {
      if (reading.current !== serial) return;
      try {
        const value = await store.workspaceFile(locationId, sessionId, file.path);
        if (reading.current === serial) setPatch({ state: "ok", value });
      } catch (error) {
        if (reading.current === serial) setPatch({ state: "error", reason: reasonOf(error) });
      }
    });
  }, [store, locationId, sessionId, file.path, queue]);
  const readIn = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!open || readIn.current === round) return;
    readIn.current = round;
    load();
  }, [open, round, load]);
  const lines = useMemo(() => (patch?.state === "ok" ? diffLines(patch.value.patch) : []), [patch]);
  if (file.folder === true)
    return (
      <button
        type="button"
        data-kind="diff-row"
        title={t("files.showInFiles")}
        onClick={() => store.showInFiles(file.path, { folder: true })}
      >
        <FolderIcon size={12} data-slot="diff-chevron" />
        <PathLabel path={file.path} />
        <WorkspaceMark status={file.status} />
      </button>
    );
  return (
    <FileRow
      path={file.path}
      open={open}
      onOpenChange={(next) => {
        onOpen(file.path, next);
        if (next) store.track("diff_file_opened", { view: "workspace" });
      }}
      mark={
        <>
          <WorkspaceMark status={file.status} />
          {file.binary === true ? (
            <span data-slot="diff-status">{t("diff.binary")}</span>
          ) : (
            <Counts additions={file.additions} deletions={file.deletions} />
          )}
        </>
      }
    >
      {patch === undefined || patch.state === "loading" ? (
        <StateBlock tone="loading" size="inline" align="start" title={t("files.reading")} />
      ) : patch.state === "error" ? (
        <StateBlock
          tone="error"
          size="inline"
          align="start"
          title={t("diff.workspace.fileFailed")}
          reason={patch.reason}
          action={{ label: t("files.retry"), onAction: load }}
        />
      ) : patch.value.binary ? (
        <p data-slot="tool-note">{t("diff.binaryBody")}</p>
      ) : lines.length === 0 ? (
        <p data-slot="tool-note">{t("diff.noChange")}</p>
      ) : (
        <>
          <DiffView lines={lines} />
          {patch.value.truncated ? <p data-slot="tool-note">{t("diff.truncated")}</p> : null}
        </>
      )}
      {file.status !== "deleted" ? (
        <div data-slot="diff-links">
          <button type="button" data-slot="diff-link" onClick={() => store.showInFiles(file.path)}>
            {t("files.showInFiles")}
          </button>
        </div>
      ) : null}
    </FileRow>
  );
}
