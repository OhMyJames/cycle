import { Button } from "@ui-sdk/react/button";
import {
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  FileContent,
  FileEntry,
  FileListing,
  FileReadScope,
  FileSearch,
  WorkspaceFile,
} from "../api.ts";
import { type FilesState, foldersOf, type LineTarget } from "../files-view.ts";
import type { Translator } from "../i18n.ts";
import { viewKey } from "../store/index.ts";
import { type Load, reasonOf, WorkspaceMark } from "./diff.tsx";
import { useI18n } from "./i18n.tsx";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  MessageIcon,
  RefreshIcon,
} from "./icons.tsx";
import { Markdown } from "./markdown.tsx";
import { PanelAction, PanelBar, PathLabel } from "./panel-parts.tsx";
import { SearchField } from "./search-field.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Counts } from "./tool.tsx";

const COLOURED = 200_000;

const MARKDOWN = new Set(["md", "markdown", "mdx"]);

const LANGUAGES: Record<string, string> = {
  mjs: "js",
  cjs: "js",
  mts: "ts",
  cts: "ts",
  yml: "yaml",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  rs: "rust",
  py: "python",
  rb: "ruby",
  kt: "kotlin",
  zsh: "bash",
  sh: "bash",
};

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const fenced = (text: string, language: string): string => {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
};

export const sizeOf = (bytes: number, number: Translator["number"]): string =>
  bytes < 1024
    ? number(bytes, { style: "unit", unit: "byte", unitDisplay: "narrow" })
    : bytes < 1024 * 1024
      ? number(bytes / 1024, { style: "unit", unit: "kilobyte", maximumFractionDigits: 1 })
      : number(bytes / (1024 * 1024), {
          style: "unit",
          unit: "megabyte",
          maximumFractionDigits: 1,
        });

export type PreviewKind = "text" | "markdown" | "image" | "binary" | "too_large";

const kindOf = (content: FileContent): PreviewKind =>
  content.kind === "text"
    ? MARKDOWN.has(extensionOf(content.path))
      ? "markdown"
      : "text"
    : content.kind === "image"
      ? content.data === undefined
        ? "too_large"
        : "image"
      : "binary";

export function Files() {
  const { t } = useI18n();
  const store = useAppStore();
  const locationId = useAppState((s) => s.selectedLocation);
  const sessionId = useAppState((s) => s.selectedSession);
  const status = useAppState((s) => (locationId !== undefined ? s.status[locationId] : undefined));
  const session = useAppState((s) =>
    locationId !== undefined
      ? s.sessions[locationId]?.find((x) => x.sessionId === sessionId)
      : undefined,
  );
  const key =
    locationId !== undefined && sessionId !== undefined
      ? viewKey(locationId, sessionId)
      : undefined;
  const views = store.filesViews;
  const read = useCallback(() => (key !== undefined ? views.get(key) : undefined), [key, views]);
  const view = useSyncExternalStore(views.subscribe, read, read);

  if (!key || !locationId || !sessionId || !view)
    return (
      <div data-slot="files">
        <StateBlock tone="empty" size="inline" title={t("overview.noSession")} />
      </div>
    );
  if (status?.state !== "connected")
    return (
      <div data-slot="files">
        <StateBlock tone="away" size="inline" title={t("files.away")} />
      </div>
    );
  if (status.capabilities?.fs !== true)
    return (
      <div data-slot="files">
        <StateBlock
          tone="empty"
          size="inline"
          title={t("files.tooOld")}
          body={t("files.tooOld.body")}
        />
      </div>
    );
  return (
    <SessionFiles
      key={key}
      where={{ locationId, sessionId, key }}
      view={view}
      running={session?.state === "running"}
    />
  );
}

function SessionFiles({
  where,
  view,
  running,
}: {
  where: Where;
  view: FilesState;
  running: boolean;
}) {
  const [turnsEnded, setTurnsEnded] = useState(0);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setTurnsEnded((n) => n + 1);
    wasRunning.current = running;
  }, [running]);
  return (
    <div data-slot="files">
      {}
      <Tree where={where} view={view} turnsEnded={turnsEnded} hidden={view.file !== undefined} />
      {view.file !== undefined ? (
        <Preview
          key={`${view.scope ?? "cwd"}:${view.file}`}
          where={where}
          path={view.file}
          scope={view.scope}
          lines={view.lines}
          turnsEnded={turnsEnded}
        />
      ) : null}
    </div>
  );
}

type Where = { locationId: string; sessionId: string; key: string };

function Tree({
  where,
  view,
  turnsEnded,
  hidden,
}: {
  where: Where;
  view: FilesState;
  turnsEnded: number;
  hidden: boolean;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [folders, setFolders] = useState<ReadonlyMap<string, Load<FileListing>>>(new Map());
  const asked = useRef(new Map<string, number>());
  const load = useCallback(
    (path: string) => {
      const serial = (asked.current.get(path) ?? 0) + 1;
      asked.current.set(path, serial);
      setFolders((old) =>
        old.get(path)?.state === "ok" ? old : new Map(old).set(path, { state: "loading" }),
      );
      store.listFiles(where.locationId, where.sessionId, path).then(
        (value) => {
          if (asked.current.get(path) === serial)
            setFolders((old) => new Map(old).set(path, { state: "ok", value }));
        },
        (error: unknown) => {
          if (asked.current.get(path) === serial)
            setFolders((old) =>
              new Map(old).set(path, { state: "error", reason: reasonOf(error) }),
            );
        },
      );
    },
    [store, where.locationId, where.sessionId],
  );
  const [refreshed, setRefreshed] = useState(0);
  const round = refreshed + turnsEnded;
  const readIn = useRef(new Map<string, number>());
  const openKey = ["", ...view.expanded].join("\0");
  useEffect(() => {
    if (hidden) return;
    for (const path of openKey.split("\0")) {
      if (readIn.current.get(path) === round) continue;
      readIn.current.set(path, round);
      load(path);
    }
  }, [openKey, round, load, hidden]);
  const top = folders.get("");
  const root = top?.state === "ok" ? top.value.root : undefined;
  const canMark = useAppState((s) => s.status[where.locationId]?.capabilities?.diff === true);
  const [changed, setChanged] = useState<Changed>(UNMARKED);
  const markedIn = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!canMark || hidden || markedIn.current === round) return;
    markedIn.current = round;
    store.workspaceStatus(where.locationId, where.sessionId).then(
      (status) => {
        if (markedIn.current === round)
          setChanged(status.state === "ok" ? changedOf(status.files) : UNMARKED);
      },
      () => {
        if (markedIn.current === round) setChanged(UNMARKED);
      },
    );
  }, [store, where.locationId, where.sessionId, canMark, hidden, round]);
  const canFind = useAppState((s) => s.status[where.locationId]?.capabilities?.files === true);
  const [query, setQuery] = useState("");
  const finding = query.trim() !== "";
  const revealed = view.revealed;
  useEffect(() => {
    if (revealed !== undefined) setQuery("");
  }, [revealed]);
  const counted = useRef(false);
  const onFound = useCallback(() => {
    if (counted.current) return;
    counted.current = true;
    store.track("files_found", {});
  }, [store]);
  return (
    <div data-slot="files-tree" hidden={hidden}>
      <PanelBar
        actions={
          <PanelAction label={t("files.refresh")} onClick={() => setRefreshed((n) => n + 1)}>
            <RefreshIcon />
          </PanelAction>
        }
      >
        <span data-slot="panel-bar-title" title={root}>
          {root !== undefined ? nameOf(root) || root : t("files.title")}
        </span>
      </PanelBar>
      {canFind ? (
        <div data-slot="files-find">
          <SearchField value={query} onChange={setQuery} label={t("files.find")} />
        </div>
      ) : null}
      {finding ? (
        <Found query={query.trim()} where={where} changed={changed} onFound={onFound} />
      ) : (
        <Folder
          path=""
          folders={folders}
          where={where}
          view={view}
          retry={load}
          changed={changed}
        />
      )}
    </div>
  );
}

type Paths = ReadonlySet<string>;

type Changed = { folders: Paths; files: ReadonlyMap<string, WorkspaceFile> };

const UNMARKED: Changed = { folders: new Set(), files: new Map() };

const changedOf = (files: readonly WorkspaceFile[]): Changed => ({
  folders: new Set(
    files.flatMap((file) =>
      file.folder === true ? [...foldersOf(file.path), file.path] : foldersOf(file.path),
    ),
  ),
  files: new Map(files.map((file) => [file.path, file])),
});

function ChangeMark({ file }: { file: WorkspaceFile | undefined }) {
  if (file === undefined) return null;
  return (
    <>
      <WorkspaceMark status={file.status} />
      {file.binary === true ? null : (
        <Counts additions={file.additions} deletions={file.deletions} />
      )}
    </>
  );
}

const FIND_MS = 150;

function Found({
  query,
  where,
  changed,
  onFound,
}: {
  query: string;
  where: Where;
  changed: Changed;
  onFound: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [found, setFound] = useState<{ value: FileSearch | undefined } | undefined>(undefined);
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      void store.searchFiles(query).then((value) => {
        if (!current) return;
        setFound({ value });
        if (value !== undefined) onFound();
      });
    }, FIND_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [store, query, onFound]);
  if (found === undefined)
    return <StateBlock tone="loading" size="inline" align="start" title={t("files.finding")} />;
  if (found.value === undefined)
    return <StateBlock tone="error" size="inline" align="start" title={t("files.findFailed")} />;
  const { entries, truncated } = found.value;
  if (entries.length === 0)
    return <StateBlock tone="empty" size="inline" title={t("files.findNone")} />;
  return (
    <ul data-slot="files-list" data-kind="found">
      {entries.map((hit) => (
        <li key={`${hit.kind}:${hit.path}`}>
          <button
            type="button"
            data-slot="files-row"
            data-kind={hit.kind}
            onClick={() => {
              if (hit.kind === "folder") {
                store.filesViews.reveal(where.key, hit.path);
                store.track("files_folder_revealed", { from: "found" });
              } else store.filesViews.show(where.key, hit.path);
            }}
          >
            {hit.kind === "folder" ? <FolderIcon size={14} /> : <FileIcon size={14} />}
            <PathLabel path={hit.path} />
            <ChangeMark file={hit.kind === "file" ? changed.files.get(hit.path) : undefined} />
          </button>
        </li>
      ))}
      {truncated ? (
        <li data-slot="files-quiet">{t("files.findTruncated", { count: entries.length })}</li>
      ) : null}
    </ul>
  );
}

function Folder({
  path,
  folders,
  where,
  view,
  retry,
  changed,
}: {
  path: string;
  folders: ReadonlyMap<string, Load<FileListing>>;
  where: Where;
  view: FilesState;
  retry: (path: string) => void;
  changed: Changed;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const listing = folders.get(path);
  if (listing === undefined || listing.state === "loading")
    return <StateBlock tone="loading" size="inline" align="start" title={t("files.loading")} />;
  if (listing.state === "error")
    return (
      <StateBlock
        tone="error"
        size="inline"
        align="start"
        title={t("files.listFailed")}
        reason={listing.reason}
        action={{ label: t("files.retry"), onAction: () => retry(path) }}
      />
    );
  const { entries, truncated } = listing.value;
  if (entries.length === 0 && path === "")
    return <StateBlock tone="empty" size="inline" title={t("files.empty")} />;
  if (entries.length === 0) return <p data-slot="files-quiet">{t("files.emptyFolder")}</p>;
  return (
    <ul data-slot="files-list" role={path === "" ? "list" : undefined}>
      {entries.map((entry) => {
        const full = path === "" ? entry.name : `${path}/${entry.name}`;
        return (
          <li key={entry.name}>
            <Row
              entry={entry}
              open={view.expanded.has(full)}
              mark={
                entry.kind === "folder" ? (
                  changed.folders.has(full) ? (
                    <span data-slot="files-dot">
                      <span data-slot="visually-hidden">{t("files.changedInside")}</span>
                    </span>
                  ) : null
                ) : (
                  <ChangeMark file={changed.files.get(full)} />
                )
              }
              onOpen={() => {
                if (entry.kind === "folder") store.filesViews.toggle(where.key, full);
                else if (entry.kind === "file") store.filesViews.show(where.key, full);
              }}
            />
            {entry.kind === "folder" && view.expanded.has(full) ? (
              <div data-slot="files-nest">
                <Folder
                  path={full}
                  folders={folders}
                  where={where}
                  view={view}
                  retry={retry}
                  changed={changed}
                />
              </div>
            ) : null}
          </li>
        );
      })}
      {truncated ? (
        <li data-slot="files-quiet">{t("files.truncated", { count: entries.length })}</li>
      ) : null}
    </ul>
  );
}

function Row({
  entry,
  open,
  mark,
  onOpen,
}: {
  entry: FileEntry;
  open: boolean;
  mark: ReactNode;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const lead =
    entry.kind === "folder" ? (
      <>
        <ChevronRightIcon size={12} data-slot="files-chevron" aria-hidden="true" />
        <FolderIcon size={14} />
      </>
    ) : (
      <>
        <span data-slot="files-chevron" aria-hidden="true" />
        <FileIcon size={14} />
      </>
    );
  const name = (
    <span data-slot="files-name" title={entry.name}>
      {entry.name}
    </span>
  );
  if (entry.kind === "other")
    return (
      <span data-slot="files-row" data-kind="other" title={t("files.cannotOpen")}>
        {lead}
        {name}
      </span>
    );
  return (
    <button
      type="button"
      data-slot="files-row"
      data-kind={entry.kind}
      data-ignored={entry.ignored === true || undefined}
      aria-expanded={entry.kind === "folder" ? open : undefined}
      onClick={onOpen}
    >
      {lead}
      {name}
      {mark}
      {entry.ignored === true ? (
        <span data-slot="visually-hidden">{t("files.ignored")}</span>
      ) : null}
    </button>
  );
}

const MARK_MS = 1600;

const DRAW_MS = 1000;

type Box = { top: number; left: number; width: number; height: number };

type Mark = Box & { serial: number };

const lineCountOf = (text: string): number => text.replace(/\n$/, "").split("\n").length;

const measure = (box: HTMLElement, start: number, end: number): Box | undefined => {
  const outer = box.getBoundingClientRect();
  const body = box.querySelector('[data-streamdown="code-block-body"]');
  if (body !== null) {
    const code = body.querySelector("pre > code");
    const drawn = code?.children.length ?? 0;
    if (start > drawn) return undefined;
    const first = code?.children[start - 1];
    const last = code?.children[Math.min(end, drawn) - 1];
    if (first === undefined || last === undefined) return undefined;
    if (first.checkVisibility?.({ contentVisibilityAuto: true }) === false) return undefined;
    const from = first.getBoundingClientRect();
    const across = body.getBoundingClientRect();
    return {
      top: from.top - outer.top,
      height: last.getBoundingClientRect().bottom - from.top,
      left: across.left - outer.left,
      width: across.width,
    };
  }
  const plain = box.querySelector<HTMLElement>('[data-slot="files-plain"]');
  if (plain === null) return undefined;
  const style = getComputedStyle(plain);
  const line = Number.parseFloat(style.lineHeight);
  if (!(line > 0)) return undefined;
  const across = plain.getBoundingClientRect();
  return {
    top:
      across.top -
      outer.top +
      plain.clientTop +
      Number.parseFloat(style.paddingTop) +
      (start - 1) * line,
    height: (end - start + 1) * line,
    left: across.left - outer.left,
    width: across.width,
  };
};

const scrollerOf = (from: HTMLElement): HTMLElement | undefined => {
  for (let at = from.parentElement; at !== null; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if (overflowY === "auto" || overflowY === "scroll") return at;
  }
  return undefined;
};

const scrollTo = (box: HTMLElement, lines: Box): void => {
  const scroller = scrollerOf(box);
  if (scroller === undefined) return;
  const seen = scroller.getBoundingClientRect();
  const head =
    box.parentElement?.querySelector(':scope > [data-slot="panel-bar"]')?.getBoundingClientRect()
      .height ?? 0;
  const room = seen.height - head;
  const under = lines.height >= room ? head : head + (room - lines.height) / 2;
  const top = box.getBoundingClientRect().top + lines.top - seen.top;
  const reduced =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  scroller.scrollTo({
    top: scroller.scrollTop + top - under,
    behavior: reduced ? "instant" : "smooth",
  });
};

function Preview({
  where,
  path,
  scope,
  lines,
  turnsEnded,
}: {
  where: Where;
  path: string;
  scope: FileReadScope | undefined;
  lines: LineTarget | undefined;
  turnsEnded: number;
}) {
  const { t, number } = useI18n();
  const store = useAppStore();
  const [content, setContent] = useState<Load<FileContent>>({ state: "loading" });
  const box = useRef<HTMLDivElement>(null);
  const [mark, setMark] = useState<Mark>();
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const [refreshed, setRefreshed] = useState(0);
  const tracked = useRef(false);
  const canComment =
    useAppState((s) => s.status[where.locationId]?.capabilities?.docs === true) &&
    scope !== "artifact";
  const round = refreshed + turnsEnded;
  const reading = useRef(0);
  useEffect(() => {
    reading.current += 1;
    const serial = reading.current;
    let current = true;
    setMore("idle");
    setContent((old) => (round > 0 && old.state === "ok" ? old : { state: "loading" }));
    store.readFile(where.locationId, where.sessionId, path, undefined, scope).then(
      (value) => {
        if (!current) return;
        setContent({ state: "ok", value });
        if (!tracked.current) {
          tracked.current = true;
          store.track("file_previewed", { kind: kindOf(value) });
        }
      },
      (error: unknown) => {
        if (current) setContent({ state: "error", reason: reasonOf(error) });
      },
    );
    return () => {
      current = false;
      if (reading.current === serial) reading.current += 1;
    };
  }, [store, where.locationId, where.sessionId, path, scope, round]);

  useEffect(() => {
    if (lines === undefined || content.state !== "ok") return;
    const shown = content.value;
    const land = () => store.filesViews.landed(where.key, lines.serial);
    if (shown.kind !== "text" || shown.text === "" || MARKDOWN.has(extensionOf(shown.path))) {
      land();
      return;
    }
    const count = lineCountOf(shown.text);
    if (lines.start > count) {
      land();
      return;
    }
    const end = Math.min(lines.end, count);
    let frame = 0;
    const until = performance.now() + DRAW_MS;
    let last: (Box & { whole: number }) | undefined;
    const seek = () => {
      const drawn = box.current === null ? undefined : measure(box.current, lines.start, end);
      const at =
        drawn === undefined ? undefined : { ...drawn, whole: box.current?.offsetHeight ?? 0 };
      const still =
        at !== undefined &&
        last !== undefined &&
        Math.abs(at.top - last.top) < 0.5 &&
        Math.abs(at.height - last.height) < 0.5 &&
        at.whole === last.whole;
      last = at;
      if (!still && performance.now() < until) {
        frame = requestAnimationFrame(seek);
        return;
      }
      if (drawn !== undefined && box.current !== null) {
        setMark({ ...drawn, serial: lines.serial });
        scrollTo(box.current, drawn);
      }
      land();
    };
    frame = requestAnimationFrame(seek);
    return () => cancelAnimationFrame(frame);
  }, [content, lines, store, where.key]);
  useEffect(() => {
    if (mark === undefined) return;
    const timer = setTimeout(() => setMark(undefined), MARK_MS);
    return () => clearTimeout(timer);
  }, [mark]);

  const readMore = () => {
    if (content.state !== "ok" || content.value.kind !== "text" || content.value.next === null)
      return;
    const shown = content.value;
    const serial = reading.current;
    setMore("loading");
    store.readFile(where.locationId, where.sessionId, path, shown.next ?? 0, scope).then(
      (piece) => {
        if (reading.current !== serial) return;
        if (piece.kind !== "text" || piece.mtimeMs !== shown.mtimeMs) {
          setRefreshed((n) => n + 1);
          return;
        }
        setContent({
          state: "ok",
          value: { ...shown, text: shown.text + piece.text, next: piece.next },
        });
        setMore("idle");
      },
      () => {
        if (reading.current === serial) setMore("failed");
      },
    );
  };

  return (
    <>
      <PanelBar
        actions={
          <>
            {canComment && content.state === "ok" && extensionOf(content.value.path) === "md" ? (
              <PanelAction
                label={t("docs.open")}
                opens="doc"
                onClick={() => {
                  store.track("doc_opened", { from: "files" });
                  store.requestDoc(where.locationId, where.sessionId, content.value.path);
                }}
              >
                <MessageIcon />
              </PanelAction>
            ) : null}
            <PanelAction label={t("files.refresh")} onClick={() => setRefreshed((n) => n + 1)}>
              <RefreshIcon />
            </PanelAction>
          </>
        }
      >
        <PanelAction label={t("files.back")} onClick={() => store.filesViews.back(where.key)}>
          <ChevronLeftIcon />
        </PanelAction>
        <Crumbs
          path={path}
          onFolder={
            scope === "artifact"
              ? undefined
              : (folder) => {
                  store.filesViews.reveal(where.key, folder);
                  store.track("files_folder_revealed", { from: "crumb" });
                }
          }
        />
      </PanelBar>
      {content.state === "loading" ? (
        <StateBlock tone="loading" size="inline" title={t("files.reading")} />
      ) : content.state === "error" ? (
        <StateBlock
          tone="error"
          size="inline"
          title={t("files.readFailed")}
          reason={content.reason}
          action={{ label: t("files.retry"), onAction: () => setRefreshed((n) => n + 1) }}
        />
      ) : (
        <Shown
          content={content.value}
          size={sizeOf(content.value.size, number)}
          unfold={lines?.serial ?? 0}
          box={box}
          mark={
            mark === undefined ? null : (
              <div
                key={mark.serial}
                data-slot="files-line-mark"
                aria-hidden="true"
                style={{ top: mark.top, left: mark.left, width: mark.width, height: mark.height }}
              />
            )
          }
        />
      )}
      {content.state === "ok" && content.value.kind === "text" && content.value.next !== null ? (
        <div data-slot="files-more">
          <span>
            {t("files.partShown", {
              shown: sizeOf(content.value.next, number),
              size: sizeOf(content.value.size, number),
            })}
          </span>
          <Button data-variant="outline" disabled={more === "loading"} onClick={readMore}>
            {more === "failed" ? t("files.retry") : t("files.readMore")}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function Crumbs({
  path,
  onFolder,
}: {
  path: string;
  onFolder?: ((folder: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const parts = path.split("/");
  return (
    <nav data-slot="files-crumbs" aria-label={t("files.path")} title={path}>
      <span data-slot="files-crumbs-row">
        {parts.map((part, at) => {
          const upTo = parts.slice(0, at + 1).join("/");
          return at < parts.length - 1 ? (
            <Fragment key={upTo}>
              {onFolder !== undefined ? (
                <button type="button" data-slot="files-crumb" onClick={() => onFolder(upTo)}>
                  {part}
                </button>
              ) : (
                <span data-slot="files-crumb">{part}</span>
              )}
              <span aria-hidden="true">/</span>
            </Fragment>
          ) : (
            <span key={upTo} data-slot="files-crumb" aria-current="page">
              {part}
            </span>
          );
        })}
      </span>
    </nav>
  );
}

function Shown({
  content,
  size,
  unfold,
  box,
  mark,
}: {
  content: FileContent;
  size: string;
  unfold: number;
  box: RefObject<HTMLDivElement | null>;
  mark: ReactNode;
}) {
  const { t } = useI18n();
  if (content.kind === "binary")
    return <StateBlock tone="empty" size="inline" title={t("files.binary")} body={size} />;
  if (content.kind === "image")
    return content.data === undefined ? (
      <StateBlock tone="empty" size="inline" title={t("files.imageTooLarge")} body={size} />
    ) : (
      <div data-slot="files-image">
        <img src={`data:${content.mimeType};base64,${content.data}`} alt={nameOf(content.path)} />
      </div>
    );
  if (content.text === "")
    return <StateBlock tone="empty" size="inline" title={t("files.emptyFile")} />;
  const extension = extensionOf(content.path);
  if (MARKDOWN.has(extension))
    return (
      <div data-slot="files-markdown">
        <Markdown text={content.text} />
      </div>
    );
  const plain = content.text.length >= COLOURED;
  return (
    <div data-slot="files-text" ref={box}>
      {plain ? (
        <pre data-slot="files-plain">{content.text}</pre>
      ) : (
        <Code
          text={content.text}
          language={LANGUAGES[extension] ?? extension}
          unfold={unfold + 1}
        />
      )}
      {mark}
    </div>
  );
}

const Code = memo(function Code({
  text,
  language,
  unfold,
}: {
  text: string;
  language: string;
  unfold: number;
}) {
  return (
    <div data-slot="files-code">
      <Markdown text={fenced(text, language)} unfold={unfold} />
    </div>
  );
});
