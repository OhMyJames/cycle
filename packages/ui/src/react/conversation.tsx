import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import {
  createContext,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { resourceName } from "../attachments.ts";
import { MENTION_META, wordAt } from "../draft.ts";
import { targetInFiles } from "../file-reference.ts";
import { SESSION_URI_PREFIX, sessionChipText, sessionIdOfUri } from "../mention.ts";
import {
  type Block,
  type BlockCache,
  blocksOf,
  type Conversation,
  type DocumentCardItem,
  type FoldCache,
  foldedBlocks,
  type LaidBlock,
  offsetOf,
  type Resend,
  resendOf,
  type Slice,
  shownBlocks,
  sliceOf,
  spaceOf,
  type TicketCardItem,
  textOf,
} from "../model/index.ts";
import { blockHolds, heldIds, reveal } from "../reveal.ts";
import { BLANK_KEY } from "../store/index.ts";
import { CopyButton } from "./copy-button.tsx";
import { useI18n } from "./i18n.tsx";
import {
  ArrowDownIcon,
  AttachIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  KanbanIcon,
} from "./icons.tsx";
import { ImageBlockView } from "./image.tsx";
import { LoaderClaims, LoaderClaimsProvider } from "./loader-claim.ts";
import { type FileLinks, FileLinksContext, Markdown } from "./markdown.tsx";
import { SessionMentionView } from "./mention-node.tsx";
import { MessageTime } from "./message-time.tsx";
import { PlanBlock } from "./plan.tsx";
import { ReviewCard } from "./review.tsx";
import { useScopedArtifactDir, useScopedFilesRoot, useSessionScope } from "./session-scope.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { SubagentCard, subagentWorkOf } from "./subagent.tsx";
import { ThoughtText, useDisplayMode } from "./thought.tsx";
import { Tip } from "./tip.tsx";
import { durationOf, ToolCard, useRevealOpen } from "./tool.tsx";
import { EndBlock, Notice, StepLine, WorkBlock } from "./turn.tsx";

export { toolSummary } from "./tool.tsx";

const mentionSaid = (block: Block): string | undefined => {
  const said = (block._meta as Record<string, unknown> | undefined)?.[MENTION_META];
  return typeof said === "string" && said !== "" ? said : undefined;
};
const isMention = (block: Block, text: string): boolean => {
  const path = block.type === "resource_link" ? mentionSaid(block) : undefined;
  return path !== undefined && text.includes(`@${path}`);
};
const hasWords = (block: Block): boolean =>
  block.type === "text" && String(block.text).trim() !== "";
const isAttached = (block: Block): boolean => block.type === "image" || block.type === "resource";

type SessionMention = { said: string; name: string; sessionId: string | undefined };

const sessionMentionsOf = (blocks: readonly Block[]): SessionMention[] =>
  blocks.flatMap((block) => {
    const said = mentionSaid(block);
    return block.type === "resource_link" &&
      typeof block.uri === "string" &&
      block.uri.startsWith(SESSION_URI_PREFIX) &&
      said !== undefined
      ? [
          {
            said,
            name: typeof block.name === "string" && block.name !== "" ? block.name : said,
            sessionId: sessionIdOfUri(block.uri),
          },
        ]
      : [];
  });

const OpenSessionContext = createContext<
  ((locationId: string, sessionId: string) => void) | undefined
>(undefined);
const OpenTicketContext = createContext<
  ((projectKey: string, ticketKey: string) => void) | undefined
>(undefined);

function SessionChip({ said, name, sessionId }: SessionMention) {
  const store = useAppStore();
  const onOpenSession = useContext(OpenSessionContext);
  const scope = useSessionScope();
  const locationId = useAppState((s) => scope.locationId ?? s.blank?.locationId);
  const canOpen = useAppState(
    (s) =>
      scope.hasSidePanel &&
      locationId !== undefined &&
      sessionId !== undefined &&
      !(
        s.blank === undefined &&
        scope.locationId === locationId &&
        scope.sessionId === sessionId
      ) &&
      (s.sessions[locationId]?.some((item) => item.sessionId === sessionId) ?? false),
  );
  const open =
    canOpen && locationId !== undefined && sessionId !== undefined
      ? () => {
          void store.selectSession(locationId, sessionId);
          const after = store.getState();
          if (after.selectedLocation === locationId && after.selectedSession === sessionId) {
            onOpenSession?.(locationId, sessionId);
            store.track("session_opened_from_mention", {});
          }
        }
      : undefined;
  return <SessionMentionView shown={sessionChipText(said)} fullName={name} onClick={open} />;
}

type Chip = { said: string; chip: (key: string) => ReactNode };

const withChips = (text: string, mentions: readonly Chip[]): ReactNode => {
  if (mentions.length === 0) return text;
  const words = [...mentions].sort((a, b) => b.said.length - a.said.length);
  const parts: ReactNode[] = [];
  let from = 0;
  let at = 0;
  while (from < text.length) {
    let found: { index: number; mention: Chip } | undefined;
    for (const mention of words) {
      const index = wordAt(text, `@${mention.said}`, from);
      if (index !== -1 && (!found || index < found.index)) found = { index, mention };
    }
    if (!found) break;
    if (found.index > from) parts.push(text.slice(from, found.index));
    parts.push(found.mention.chip(`chip-${at++}`));
    from = found.index + found.mention.said.length + 1;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
};

const linkName = (b: Block): string =>
  typeof b.name === "string" && b.name !== "" ? b.name : typeof b.uri === "string" ? b.uri : b.type;

function Blocks({ blocks }: { blocks: Block[] }) {
  const { t } = useI18n();
  const store = useAppStore();
  const filesRoot = useScopedFilesRoot();
  const artifactDir = useScopedArtifactDir();
  const words = blocks.map((b) => (b.type === "text" ? String(b.text) : "")).join("");
  const chips: Chip[] = [
    ...sessionMentionsOf(blocks).map((m) => ({
      said: m.said,
      chip: (k: string) => <SessionChip key={k} {...m} />,
    })),
    ...blocks.flatMap((block) => {
      const said = mentionSaid(block);
      if (
        block.type !== "resource_link" ||
        typeof block.uri !== "string" ||
        !block.uri.startsWith("file://") ||
        !said ||
        !filesRoot
      )
        return [];
      const folder = block.uri.endsWith("/");
      const target = targetInFiles(block.uri, filesRoot, folder ? undefined : artifactDir);
      if (!target) return [];
      const label = folder && !said.endsWith("/") ? `${said}/` : said;
      const scope = target.scope;
      return [
        {
          said: label,
          chip: (key: string) => (
            <button
              type="button"
              key={key}
              data-slot="mention-chip"
              data-kind={folder ? "folder" : "file"}
              title={scope === "artifact" ? t("files.showArtifactInFiles") : t("files.showInFiles")}
              onClick={() => {
                store.showInFiles(target.path, { folder, scope });
                store.track("file_shown_from_conversation", {
                  target: folder ? "folder" : "file",
                  from: "mention",
                  line: false,
                  ...(scope === "artifact" ? { scope: "artifact" } : {}),
                });
              }}
            >
              {folder ? <FolderIcon size={12} /> : <FileIcon size={12} />}
              <span data-slot="mention-label">{label}</span>
            </button>
          ),
        },
      ];
    }),
  ];
  return blocks.map((block, i) => {
    const key = `${block.type}-${i}`;
    if (block.type === "text") return <span key={key}>{withChips(String(block.text), chips)}</span>;
    if (isMention(block, words)) return null;
    const sm = sessionMentionsOf([block])[0];
    if (sm) return <SessionChip key={key} {...sm} />;
    return (
      <span data-slot="block-note" key={key}>
        [{block.type === "resource_link" ? linkName(block) : block.type}]
      </span>
    );
  });
}

function Attached({ blocks }: { blocks: Block[] }) {
  const { t } = useI18n();
  const keyed = blocks.map((block, i) => ({ block, key: `${block.type}-${i}` }));
  const images = keyed.filter(({ block }) => block.type === "image");
  const set = images.map(({ block }) => block);
  return (
    <section data-slot="message-attachments" aria-label={t("message.attachments")}>
      {images.length > 0 ? (
        <ul data-slot="image-grid">
          {images.map(({ block, key }) => (
            <li key={key}>
              <ImageBlockView block={block} from="user" set={set} />
            </li>
          ))}
        </ul>
      ) : null}
      {keyed
        .filter(({ block }) => block.type === "resource")
        .map(({ block, key }) => (
          <span key={key} data-slot="file-chip" title={resourceName(block)}>
            <AttachIcon size={12} />
            <span data-slot="attachment-name">{resourceName(block) ?? block.type}</span>
          </span>
        ))}
    </section>
  );
}

function AgentBlocks({ blocks, streaming }: { blocks: Block[]; streaming: boolean }) {
  const parts: { key: string; text?: string; image?: Block }[] = [];
  for (const [i, block] of blocks.entries()) {
    if (block.type === "image") parts.push({ key: `image-${i}`, image: block });
    else if (parts.at(-1)?.text !== undefined)
      (parts.at(-1) as { text: string }).text += textOf([block]);
    else parts.push({ key: `text-${i}`, text: textOf([block]) });
  }
  const set = blocks.filter((b) => b.type === "image");
  return parts.map((p, at) =>
    p.image ? (
      <ImageBlockView key={p.key} block={p.image} from="agent" set={set} />
    ) : (
      <Markdown key={p.key} text={p.text ?? ""} streaming={streaming && at === parts.length - 1} />
    ),
  );
}

function MessageActions({
  kind,
  text,
  at,
}: {
  kind: "agent" | "user";
  text?: () => string;
  at?: number;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  if (!text && at === undefined) return null;
  const time = <MessageTime at={at} kind={kind === "user" ? "sent" : "finished"} />;
  return (
    <div data-slot="message-actions" data-role={kind}>
      {kind === "user" ? time : null}
      {text ? (
        <CopyButton
          slot="message-copy"
          label={t(`message.copy.${kind}`)}
          text={text}
          onCopied={() => store.track("message_copied", { kind })}
        />
      ) : null}
      {kind === "agent" ? time : null}
    </div>
  );
}

function SubagentWork({ conversation, live }: { conversation: Conversation; live: boolean }) {
  const blocks = useMemo(() => blocksOf(conversation), [conversation]);
  return blocks.map((b) => <BlockView key={b.key} block={b} streaming={false} live={live} />);
}

function FoldBlock({ block }: { block: Extract<LaidBlock, { kind: "fold" }> }) {
  const i18n = useI18n();
  const { t } = i18n;
  const store = useAppStore();
  const [open, setOpen] = useState(false);
  useRevealOpen(heldIds(block), setOpen);
  return (
    <Collapsible
      data-kind="fold"
      open={open}
      onOpenChange={(next) => {
        if (next) store.track("turn_work_opened", {});
        setOpen(next);
      }}
    >
      <CollapsibleTrigger>
        <span data-slot="fold-label">
          {block.ms !== undefined
            ? t("turn.worked", { duration: durationOf(i18n, block.ms) })
            : t("turn.workedPlain")}
        </span>
        <ChevronRightIcon size={12} data-slot="tool-chevron" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {block.blocks.map((inner) => (
          <div key={inner.key} data-slot="block">
            <BlockView block={inner} streaming={false} live={false} ended />
          </div>
        ))}
        <div data-slot="fold-rule">{t("turn.result")}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function DocumentCard({ item }: { item: DocumentCardItem }) {
  const { t } = useI18n();
  const store = useAppStore();
  const scope = useSessionScope();
  const locationId = useAppState((s) => scope.locationId ?? s.selectedLocation);
  const open =
    locationId !== undefined
      ? () => {
          store.requestStoredDoc(locationId, item.documentId, item.version);
          store.track("doc_opened", { from: "card" });
        }
      : undefined;
  const status = t(item.change === "created" ? "documentCard.created" : "documentCard.updated");
  const version = t("documentCard.version", { version: item.version });
  return (
    <button
      type="button"
      data-slot="document-card"
      data-change={item.change}
      data-opens="doc"
      disabled={open === undefined}
      aria-label={`${t("documentCard.open", { title: item.title })} (${version}, ${status})`}
      onClick={open}
    >
      <span data-slot="document-card-icon" aria-hidden="true">
        <FileIcon size={16} />
      </span>
      <span data-slot="document-card-body">
        <span data-slot="document-card-title" title={item.title}>
          {item.title}
        </span>
        <span data-slot="document-card-meta">
          <span data-slot="document-card-kind">{status}</span>
          <span data-slot="document-card-sep" aria-hidden="true">
            ·
          </span>
          <span data-slot="document-card-version">{version}</span>
        </span>
      </span>
      <ChevronRightIcon size={14} data-slot="document-card-chevron" aria-hidden="true" />
    </button>
  );
}

function TicketChangeCard({ item }: { item: TicketCardItem }) {
  const { t, list } = useI18n();
  const onOpenTicket = useContext(OpenTicketContext);
  const status = t(item.change === "created" ? "ticketCard.created" : "ticketCard.updated");
  const fields =
    item.change === "updated"
      ? item.changedFields.map((field) => t(`ticketCard.field.${field}`))
      : [];
  const titleChanged =
    item.change === "updated" &&
    item.previousTitle !== undefined &&
    item.previousTitle !== item.title;
  const open =
    onOpenTicket !== undefined ? () => onOpenTicket(item.project, item.ticketKey) : undefined;
  return (
    <button
      type="button"
      data-slot="ticket-card"
      data-change={item.change}
      disabled={open === undefined}
      aria-label={`${status} ${item.ticketKey}: ${item.title}`}
      onClick={open}
    >
      <span data-slot="ticket-card-icon" aria-hidden="true">
        <KanbanIcon size={16} />
      </span>
      <span data-slot="ticket-card-body">
        <span data-slot="ticket-card-meta">
          <span data-slot="ticket-card-key">{item.ticketKey}</span>
          <span data-slot="ticket-card-sep" aria-hidden="true">
            ·
          </span>
          <span data-slot="ticket-card-kind">{status}</span>
          {fields.length > 0 ? (
            <>
              <span data-slot="ticket-card-sep" aria-hidden="true">
                ·
              </span>
              <span data-slot="ticket-card-fields">{list(fields)}</span>
            </>
          ) : null}
        </span>
        <span data-slot="ticket-card-titles" data-diff={titleChanged ? "" : undefined}>
          {titleChanged ? (
            <>
              <span data-slot="ticket-card-prev-title" title={item.previousTitle}>
                {item.previousTitle}
              </span>
              <span data-slot="ticket-card-arrow" aria-hidden="true">
                →
              </span>
            </>
          ) : null}
          <span data-slot="ticket-card-title" title={item.title}>
            {item.title}
          </span>
        </span>
      </span>
      {open !== undefined ? (
        <ChevronRightIcon size={14} data-slot="ticket-card-chevron" aria-hidden="true" />
      ) : null}
    </button>
  );
}

const BlockView = memo(function BlockView(props: {
  block: LaidBlock;
  streaming: boolean;
  live: boolean;
  resend?: Resend | undefined;
  replyOf?: ((turn: number) => string) | undefined;
  ended?: boolean | undefined;
}) {
  const { block, streaming, live, resend, replyOf, ended } = props;
  const { t } = useI18n();
  switch (block.kind) {
    case "user": {
      const blocks = block.item.blocks;
      const attached = blocks.filter(isAttached);
      const said = blocks.filter((b) => !isAttached(b));
      return (
        <>
          {attached.length > 0 ? <Attached blocks={attached} /> : null}
          {said.length > 0 ? (
            <div data-slot="message" data-role="user">
              <Blocks blocks={said} />
            </div>
          ) : null}
          <MessageActions
            kind="user"
            {...(blocks.some(hasWords) ? { text: () => textOf(blocks) } : {})}
            {...(block.item.at !== undefined ? { at: block.item.at } : {})}
          />
        </>
      );
    }
    case "agent":
      return (
        <>
          <div data-slot="message" data-role="agent">
            <AgentBlocks blocks={block.item.blocks} streaming={streaming} />
          </div>
          {replyOf ? (
            <MessageActions
              kind="agent"
              text={() => replyOf(block.turn)}
              {...(() => {
                const at = ended ? (block.item.lastAt ?? block.item.at) : undefined;
                return at !== undefined ? { at } : {};
              })()}
            />
          ) : null}
        </>
      );
    case "thought":
      return <ThoughtText item={block.item} live={streaming} />;
    case "work":
      return <WorkBlock tools={block.tools} live={live} />;
    case "subagent": {
      const sub = block.tool.subagent;
      const work = subagentWorkOf(block.tool);
      const going = sub?.state === "running" && (live || sub.background);
      return (
        <SubagentCard
          tool={block.tool}
          work={work ? <SubagentWork conversation={work} live={going} /> : undefined}
        />
      );
    }
    case "review":
      return <ReviewCard tool={block.tool} review={block.review} />;
    case "failed":
      return <ToolCard tool={block.tool} />;
    case "end":
      return <EndBlock stop={block.stop} resend={resend} />;
    case "plan":
      return <PlanBlock item={block.item} />;
    case "compaction":
      return (
        <Notice
          severity={block.item.status === "failed" ? "error" : "info"}
          title={t(`compaction.${block.item.status}`)}
        />
      );
    case "notice":
      return <Notice severity={block.item.severity} title={block.item.title} />;
    case "document-card":
      return <DocumentCard item={block.item} />;
    case "ticket-card":
      return <TicketChangeCard item={block.item} />;
    case "fold":
      return <FoldBlock block={block} />;
  }
});

type Reading = {
  top: number | "bottom";
  heights: Map<string, number>;
  pinned: Set<string>;
  width: number;
};
const readings = new Map<string, Reading>();
export const clearReadings = () => readings.clear();
const remember = (key: string, reading: Reading) => {
  if (key === BLANK_KEY) return;
  readings.delete(key);
  readings.set(key, reading);
  const oldest = readings.keys().next();
  if (readings.size > 50 && !oldest.done) readings.delete(oldest.value);
};

const LEAD_PX = 800,
  GUESS_PX = 96,
  VIEW_PX = 800,
  NEAR_END_PX = 48,
  ACTED_MS = 600,
  AWAY_PX = 240;

type Plan = { sizes: number[]; slice: Slice; kept: number[]; hidden: number };

const planOf = (
  blocks: readonly LaidBlock[],
  heights: ReadonlyMap<string, number>,
  pinned: ReadonlySet<string>,
  view: { top: number; height: number; gap: number },
  stuck: boolean,
): Plan => {
  let known = 0,
    count = 0,
    total = 0;
  for (const b of blocks) {
    const h = heights.get(b.key);
    if (h !== undefined) {
      known += h;
      count += 1;
    }
  }
  const guess = count > 0 ? known / count : GUESS_PX;
  const sizes = blocks.map((b) => {
    const s = heights.get(b.key) ?? guess;
    total += s;
    return s;
  });
  const slice = sliceOf(
    sizes,
    view.gap,
    stuck ? Number.POSITIVE_INFINITY : view.top,
    view.height,
    LEAD_PX,
  );
  const near = new Set<number>();
  for (let i = slice.start; i < slice.end; i++) near.add(i);
  if (pinned.size > 0) {
    for (let i = 0; i < blocks.length; i++) if (pinned.has(blocks[i]?.key ?? "")) near.add(i);
  }
  const kept = pinned.size > 0 ? [...near].sort((a, b) => a - b) : [...near];
  const shown = kept.reduce((sum, i) => sum + (sizes[i] ?? 0), 0);
  return { sizes, slice, kept, hidden: Math.max(0, total - shown) };
};

export function ConversationView(props: {
  conversation: Conversation;
  loading: boolean;
  awaitingApproval: boolean;
  sessionKey: string;
  follow: number;
  onOpenSession?: ((locationId: string, sessionId: string) => void) | undefined;
  onOpenTicket?: ((projectKey: string, ticketKey: string) => void) | undefined;
}) {
  const {
    conversation,
    loading,
    awaitingApproval,
    sessionKey,
    follow,
    onOpenSession,
    onOpenTicket,
  } = props;
  const { t } = useI18n();
  const cache = useRef<BlockCache>(new Map());
  const mode = useDisplayMode(sessionKey);
  const [claims] = useState(() => new LoaderClaims());
  const laidOut = useMemo(() => blocksOf(conversation, cache.current), [conversation]);
  const folds = useRef<FoldCache>(new Map());
  const blocks = useMemo(
    () => foldedBlocks(shownBlocks(laidOut, mode), conversation.stops, folds.current),
    [laidOut, mode, conversation.stops],
  );
  const resend = useMemo(() => resendOf(conversation), [conversation]);

  const saved = useRef(sessionKey === BLANK_KEY ? undefined : readings.get(sessionKey)).current;
  const ref = useRef<HTMLDivElement>(null);
  const heights = useRef(saved?.heights ?? new Map<string, number>()).current;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const stuck = useRef(saved === undefined || saved.top === "bottom");
  const view = useRef({
    top: saved === undefined || saved.top === "bottom" ? 0 : saved.top,
    height: VIEW_PX,
    gap: 12,
  });
  const pinned = useRef(saved?.pinned ?? new Set<string>()).current;
  const width = useRef(saved?.width ?? 0);
  const firstKey = useRef(blocks[0]?.key);
  if (blocks[0] !== undefined && firstKey.current !== blocks[0].key) {
    if (firstKey.current !== undefined) {
      heights.clear();
      pinned.clear();
    }
    firstKey.current = blocks[0].key;
  }
  const plan = planOf(blocks, heights, pinned, view.current, stuck.current);
  const { sizes } = plan;
  const lastSeen = useRef({ height: 0, top: 0 });
  const restored = useRef(false);
  const seenFollow = useRef(follow);
  const laid = useRef({ blocks, plan });
  laid.current = { blocks, plan };
  const keyOf = useRef(sessionKey);
  keyOf.current = sessionKey;
  const saveReading = useCallback(
    (top: number, key = keyOf.current) =>
      remember(key, { top: stuck.current ? "bottom" : top, heights, pinned, width: width.current }),
    [heights, pinned],
  );

  const refit = useCallback(
    (quiet = false) => {
      const el = ref.current;
      if (!el) return;
      view.current.top = el.scrollTop;
      view.current.height = el.clientHeight > 0 ? el.clientHeight : VIEW_PX;
      if (el.clientWidth > 0) width.current = el.clientWidth;
      const now = laid.current.plan;
      const next = planOf(laid.current.blocks, heights, pinned, view.current, stuck.current);
      if (
        next.slice.start === now.slice.start &&
        next.slice.end === now.slice.end &&
        next.kept.length === now.kept.length &&
        Math.abs(next.hidden - now.hidden) < 1
      )
        return;
      if (quiet) el.setAttribute("aria-live", "off");
      redraw();
    },
    [heights, pinned],
  );

  const measure = useRef<ResizeObserver | undefined>(undefined);
  const measured = useRef(0);
  const observeBlock = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || typeof ResizeObserver === "undefined") return;
      measure.current ??= new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.blockKey;
          const box = entry.target.getBoundingClientRect();
          if (!key || box.height === 0 || !ref.current || ref.current.clientHeight === 0) continue;
          const height =
            box.height + (Number.parseFloat(getComputedStyle(entry.target).marginTop) || 0);
          if (Math.abs((heights.get(key) ?? -1) - height) > 0.5) changed = true;
          heights.set(key, height);
        }
        if (changed && measured.current === 0)
          measured.current = requestAnimationFrame(() => {
            measured.current = 0;
            refit();
            if (ref.current) saveReading(ref.current.scrollTop);
          });
      });
      measure.current.observe(node);
      return () => measure.current?.unobserve(node);
    },
    [heights, refit, saveReading],
  );

  useLayoutEffect(() => {
    const el = ref.current;
    if (el?.getAttribute("aria-live") === "off")
      requestAnimationFrame(() => el.removeAttribute("aria-live"));
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const gap = Number.parseFloat(getComputedStyle(el).rowGap);
    if (Number.isFinite(gap)) view.current.gap = gap;
    refit();
    return () => {
      cancelAnimationFrame(measured.current);
      measured.current = 0;
      saveReading(view.current.top);
    };
  }, [refit, saveReading]);

  const centerBlock = useCallback((el: HTMLElement, curSizes: number[], at: number) => {
    const mid = offsetOf(curSizes, view.current.gap, at) + (curSizes[at] ?? 0) / 2;
    el.scrollTop = Math.max(0, mid - el.clientHeight / 2);
  }, []);
  const revealing = useRef<{ id: string; serial: number } | undefined>(undefined);
  useEffect(
    () =>
      reveal.subscribe(() => {
        const asked = reveal.get();
        if (!asked || asked.sessionKey !== sessionKey) return;
        const { blocks: curBlocks, plan: curPlan } = laid.current;
        const at = curBlocks.findIndex((b) => blockHolds(b as never, asked.itemId));
        if (at === -1) return reveal.done(asked.serial);
        stuck.current = false;
        if (ref.current && (at < curPlan.slice.start || at >= curPlan.slice.end)) {
          centerBlock(ref.current, curPlan.sizes, at);
          view.current.top = ref.current.scrollTop;
        }
        if (curBlocks[at]) pinned.add(curBlocks[at].key);
        revealing.current = { id: asked.itemId, serial: asked.serial };
        redraw();
      }),
    [sessionKey, pinned, centerBlock],
  );
  useEffect(() => {
    const asked = revealing.current;
    const el = ref.current;
    if (!asked || !el) return;
    const { id, serial } = asked;
    revealing.current = undefined;
    let settling = 0,
      frames = 0;
    const find = () => {
      const now = reveal.get();
      if (!el.isConnected || (now && now.serial !== serial)) return reveal.done(serial);
      const node = el.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
      if (!node) {
        const { blocks: curBlocks, plan: curPlan } = laid.current;
        const at = curBlocks.findIndex((b) => blockHolds(b as never, id));
        if (at === -1) return reveal.done(serial);
        if (frames === 0 && (at < curPlan.slice.start || at >= curPlan.slice.end))
          centerBlock(el, curPlan.sizes, at);
        return ++frames >= 30 ? reveal.done(serial) : void requestAnimationFrame(find);
      }
      node.scrollIntoView?.({ block: "center" });
      if (settling++ < 2) return void requestAnimationFrame(find);
      reveal.done(serial);
      node.setAttribute("data-revealed", "");
      setTimeout(() => node.removeAttribute("data-revealed"), 1200);
    };
    find();
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || loading || restored.current) return;
    restored.current = true;
    if (saved && saved.width !== el.clientWidth) {
      heights.clear();
      stuck.current = true;
      redraw();
    } else if (saved && saved.top !== "bottom") {
      stuck.current = false;
      el.scrollTop = saved.top;
    }
  }, [loading, saved, heights]);

  useEffect(() => {
    if (follow === seenFollow.current) return;
    seenFollow.current = follow;
    stuck.current = true;
    redraw();
  }, [follow]);

  const stickToEnd = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastSeen.current.top = el.scrollTop;
    view.current.top = el.scrollTop;
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (
      !el ||
      loading ||
      !stuck.current ||
      (blocks.length === 0 && conversation.status === "idle" && follow === 0)
    )
      return;
    stickToEnd(el);
  }, [blocks, conversation.status, follow, loading, stickToEnd]);

  const acted = useRef(0);
  const following = useRef({ loading });
  following.current.loading = loading;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    lastSeen.current = { height: el.clientHeight, top: el.scrollTop };
    if (typeof ResizeObserver === "undefined") return;
    const keep = new ResizeObserver(() => {
      lastSeen.current.height = el.clientHeight;
      refit();
      if (!stuck.current || following.current.loading) return;
      if (performance.now() - acted.current < ACTED_MS) {
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END_PX;
        return;
      }
      stickToEnd(el);
    });
    for (const child of Array.from(el.children)) keep.observe(child);
    keep.observe(el);
    const children = new MutationObserver((changes) => {
      for (const c of changes) {
        for (const n of Array.from(c.addedNodes)) if (n instanceof Element) keep.observe(n);
        for (const n of Array.from(c.removedNodes)) if (n instanceof Element) keep.unobserve(n);
      }
    });
    children.observe(el, { childList: true });
    let release: ReturnType<typeof setTimeout> | undefined;
    const act = (e: Event) => {
      if (!(e.target instanceof Element) || !e.target.closest("button, summary, [role='button']"))
        return;
      acted.current = performance.now();
      el.dataset.acted = "";
      clearTimeout(release);
      release = setTimeout(() => delete el.dataset.acted, ACTED_MS);
    };
    const pin = (e: Event) => {
      const block =
        e.target instanceof Element ? e.target.closest<HTMLElement>('[data-slot="block"]') : null;
      const key = block?.dataset.blockKey;
      if (!block || !key) return;
      requestAnimationFrame(() =>
        block.querySelector('[aria-expanded="true"]') ? pinned.add(key) : pinned.delete(key),
      );
    };
    el.addEventListener("click", pin);
    el.addEventListener("pointerdown", act, true);
    el.addEventListener("keydown", act, true);
    return () => {
      clearTimeout(release);
      keep.disconnect();
      children.disconnect();
      el.removeEventListener("pointerdown", act, true);
      el.removeEventListener("keydown", act, true);
      el.removeEventListener("click", pin);
    };
  }, [refit, pinned, stickToEnd]);

  const store = useAppStore();
  const [away, setAway] = useState(false);
  const [fresh, setFresh] = useState(false);
  const returning = useRef(false);
  const seen = useRef(conversation.items);
  useEffect(() => {
    if (seen.current === conversation.items) return;
    seen.current = conversation.items;
    const el = ref.current;
    if (!el || loading || stuck.current) return;
    const far = el.scrollHeight - el.scrollTop - el.clientHeight > AWAY_PX;
    setAway(far);
    if (far) setFresh(true);
  }, [conversation.items, loading]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ended = () => {
      if (!returning.current) return;
      returning.current = false;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 1) stickToEnd(el);
    };
    el.addEventListener("scrollend", ended);
    return () => el.removeEventListener("scrollend", ended);
  }, [stickToEnd]);
  const toEnd = () => {
    const el = ref.current;
    if (!el) return;
    store.track("back_to_bottom_used", { fresh });
    if (el.contains(document.activeElement)) el.focus({ preventScroll: true });
    const reduced =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    returning.current = !reduced;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "instant" : "smooth" });
  };

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const was = lastSeen.current;
    view.current.top = el.scrollTop;
    lastSeen.current = { height: el.clientHeight, top: el.scrollTop };
    const fromEnd = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (
      stuck.current &&
      !following.current.loading &&
      el.scrollTop >= was.top &&
      performance.now() - acted.current >= ACTED_MS &&
      (el.clientHeight !== was.height || fromEnd >= NEAR_END_PX)
    ) {
      stickToEnd(el);
      refit();
      return;
    }
    setAway(fromEnd > AWAY_PX);
    if (fromEnd < NEAR_END_PX) setFresh(false);
    stuck.current = fromEnd < NEAR_END_PX;
    saveReading(el.scrollTop, sessionKey);
    refit(!stuck.current);
  };

  const working = conversation.status !== "idle";
  const lastAgent = blocks.findLastIndex((b) => b.kind === "agent");
  const pastEnds = useRef({ turns: -1, mode: "", ends: new Map<number, string>(), scanFrom: 0 });
  const replyEnds = useMemo(() => {
    const activeTurn = conversation.turns;
    let base = pastEnds.current;
    if (
      base.turns !== activeTurn ||
      base.mode !== mode ||
      base.scanFrom > blocks.length ||
      (base.scanFrom > 0 && (blocks[base.scanFrom - 1]?.turn ?? activeTurn) >= activeTurn)
    ) {
      const ends = new Map<number, string>();
      let scanFrom = blocks.length;
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i] as LaidBlock;
        if (b.turn >= activeTurn) {
          scanFrom = i;
          break;
        }
        if (b.kind === "agent" && b.item.blocks.some(hasWords)) ends.set(b.turn, b.key);
      }
      base = pastEnds.current = { turns: activeTurn, mode, ends, scanFrom };
    }
    const out = new Set(base.ends.values());
    let activeKey: string | undefined;
    for (let i = base.scanFrom; i < blocks.length; i++) {
      const b = blocks[i] as LaidBlock;
      if (b.kind === "agent" && b.item.blocks.some(hasWords)) activeKey = b.key;
    }
    if (activeKey) out.add(activeKey);
    return out;
  }, [blocks, conversation.turns, mode]);
  const replyOf = useCallback(
    (turn: number) =>
      laid.current.blocks
        .flatMap((b) => (b.kind === "fold" ? b.blocks : [b]))
        .flatMap((b) => (b.kind === "agent" && b.turn === turn ? [textOf(b.item.blocks)] : []))
        .filter((s) => s.trim() !== "")
        .join("\n\n"),
    [],
  );

  const lastItem = conversation.items.at(-1);
  const filesRoot = useScopedFilesRoot();
  const artifactDir = useScopedArtifactDir();
  const fileLinks = useMemo<FileLinks | undefined>(
    () =>
      filesRoot === undefined
        ? undefined
        : {
            root: filesRoot,
            artifactDir,
            open: (file) => {
              const folder = file.folder === true;
              store.showInFiles(file.path, {
                folder,
                line: file.line,
                end: file.end,
                scope: file.scope,
              });
              store.track("file_shown_from_conversation", {
                target: folder ? "folder" : "file",
                from: "message",
                line: file.line !== undefined,
                ...(file.scope === "artifact" ? { scope: "artifact" } : {}),
              });
            },
          },
    [filesRoot, artifactDir, store],
  );
  const rows: ReactNode[] = [];
  const gapOf = (from: number, to: number) => (
    <div
      key={`\0gap-${from}`}
      data-slot="spacer"
      aria-hidden="true"
      style={{ height: spaceOf(sizes, view.current.gap, from, to) }}
    />
  );
  let prev = -1;
  for (const index of plan.kept) {
    const block = blocks[index];
    if (!block) continue;
    if (index > prev + 1) rows.push(gapOf(prev + 1, index));
    prev = index;
    const isActive = working && block.turn === conversation.turns;
    rows.push(
      <div
        key={block.key}
        ref={observeBlock}
        data-slot="block"
        data-block-key={block.key}
        data-turn-start={(block.startsTurn && index > 0) || undefined}
      >
        <BlockView
          block={block}
          streaming={
            isActive && (block.kind === "thought" ? block.item === lastItem : index === lastAgent)
          }
          live={isActive}
          resend={block.kind === "end" && resend?.turn === block.turn ? resend : undefined}
          replyOf={replyEnds.has(block.key) && !isActive ? replyOf : undefined}
          ended={block.turn < conversation.turns}
        />
      </div>,
    );
  }
  if (prev < blocks.length - 1) rows.push(gapOf(prev + 1, blocks.length));
  return (
    <OpenSessionContext.Provider value={onOpenSession}>
      <OpenTicketContext.Provider value={onOpenTicket}>
        <FileLinksContext.Provider value={fileLinks}>
          <LoaderClaimsProvider value={claims}>
            <div
              data-slot="conversation"
              ref={ref}
              onScroll={onScroll}
              role="log"
              tabIndex={-1}
              aria-label={t("conversation.label")}
              aria-busy={loading}
            >
              {loading ? (
                <div data-slot="loading">
                  <StateBlock tone="loading" title={t("conversation.loading")} />
                </div>
              ) : null}
              {!loading && conversation.items.length === 0 ? (
                <div data-slot="conversation-empty">
                  <StateBlock tone="empty" title={t("conversation.empty")} />
                </div>
              ) : null}
              {rows}
              {!loading ? (
                <StepLine
                  conversation={conversation}
                  awaitingApproval={awaitingApproval}
                  sessionKey={sessionKey}
                />
              ) : null}
              <div data-slot="to-end">
                {away && !loading ? (
                  <Tip label={fresh ? t("conversation.toEndFresh") : t("conversation.toEnd")}>
                    <button
                      type="button"
                      data-slot="to-end-button"
                      data-fresh={fresh || undefined}
                      onClick={toEnd}
                    >
                      <ArrowDownIcon size={16} />
                    </button>
                  </Tip>
                ) : null}
              </div>
            </div>
          </LoaderClaimsProvider>
        </FileLinksContext.Provider>
      </OpenTicketContext.Provider>
    </OpenSessionContext.Provider>
  );
}
