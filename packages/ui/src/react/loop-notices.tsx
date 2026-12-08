import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import type { LoopNotice } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import {
  ChevronRightIcon,
  ErrorCircleIcon,
  RefreshIcon,
  ShieldAlertIcon,
  WarningIcon,
} from "./icons.tsx";
import { ColumnAge } from "./loop-ticket.tsx";
import { LoopNoticeBanner, MoreMenu } from "./page-primitives.tsx";

const URGENCY: Record<string, number> = {
  permission: 0,
  blocked: 1,
  stuck: 2,
  intent_stuck: 3,
  supervisor: 4,
  review: 5,
  operator: 6,
};
const BOARD_ALERT_LIMIT = 3;
const isOpenable = (n: LoopNotice): boolean => n.identifier !== null || n.session !== null;
const isExpandableNote = (kind: LoopNotice["kind"]): boolean =>
  kind === "supervisor" || kind === "operator";
export const noticeUrgency = (n: LoopNotice): number => URGENCY[n.kind] ?? 7;
const isDestructiveNotice = (kind: LoopNotice["kind"]): boolean =>
  kind === "blocked" || kind === "intent_stuck";

const NoticeIcon = ({ kind, size = 16 }: { kind: LoopNotice["kind"]; size?: number }) =>
  kind === "permission" ? (
    <ShieldAlertIcon size={size} />
  ) : isDestructiveNotice(kind) ? (
    <ErrorCircleIcon size={size} />
  ) : (
    <WarningIcon size={size} />
  );

export type RetryIntents = (
  projectKey: string,
  identifier: string,
) => Promise<{ ok: boolean; message: string }>;

export function RetryFeedback({
  feedback,
  onDismiss,
}: {
  feedback: { ok: boolean; message: string };
  onDismiss: () => void;
}) {
  return (
    <LoopNoticeBanner tone={feedback.ok ? "info" : "error"} onDismiss={onDismiss}>
      {feedback.message}
    </LoopNoticeBanner>
  );
}

function IntentRetryButton({
  identifier,
  retrying,
  onRetry,
}: {
  identifier: string;
  retrying: string | undefined;
  onRetry: (identifier: string) => void;
}) {
  const { t } = useI18n();
  return (
    <Button
      data-variant="outline"
      data-kind="loop-intent-retry"
      data-busy={retrying === identifier ? "" : undefined}
      disabled={retrying !== undefined}
      aria-label={t("loop.notices.retryWriteLabel", { id: identifier })}
      onClick={() => onRetry(identifier)}
    >
      <RefreshIcon size={12} />
      <span>{t("loop.notices.retryWrite")}</span>
    </Button>
  );
}

export const joinsSession = (n: LoopNotice): boolean =>
  n.session !== null && (n.kind === "permission" || n.kind === "blocked" || n.identifier === null);

export type BlockedNoticeActions = {
  onViewTicket: (identifier: string) => void;
  onPutBackInTodo: (identifier: string) => void;
  canPutBackInTodo: (identifier: string) => boolean;
  onDismissRun: (notice: LoopNotice & { identifier: string }) => void;
  busyIdentifiers?: ReadonlySet<string> | undefined;
};

export type NoteNoticeActions = {
  onViewTicket: (notice: LoopNotice & { identifier: string }) => void;
  onIgnore: (notice: LoopNotice) => void;
  busyIds?: ReadonlySet<string> | undefined;
  busyAll?: boolean | undefined;
};

export function Notices({
  projectKey,
  notices,
  activeIdentifier,
  onOpen,
  onRetryIntents,
  blockedActions,
  noteActions,
}: {
  projectKey: string;
  notices: LoopNotice[];
  activeIdentifier?: string | undefined;
  onOpen: (notice: LoopNotice) => void;
  onRetryIntents?: RetryIntents | undefined;
  blockedActions?: BlockedNoticeActions | undefined;
  noteActions?: NoteNoticeActions | undefined;
}) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState<string | undefined>();
  const [openBlocked, setOpenBlocked] = useState<string | undefined>();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const shownFor = useRef(projectKey);

  useEffect(() => {
    if (shownFor.current === projectKey) return;
    shownFor.current = projectKey;
    setExpandedIds(new Set());
  }, [projectKey]);

  if (notices.length === 0) return null;

  const toggleExpanded = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const retry = async (identifier: string) => {
    if (!onRetryIntents) return;
    setRetrying(identifier);
    try {
      await onRetryIntents(projectKey, identifier);
    } finally {
      setRetrying(undefined);
    }
  };

  return (
    <ul data-slot="loop-notice-list" data-kind="loop-notices">
      {notices.map((notice) => {
        const { identifier } = notice;
        const expandable = noteActions !== undefined && isExpandableNote(notice.kind);
        const expanded = expandable && expandedIds.has(notice.id);
        const openable = !expandable && isOpenable(notice);
        const clickable = expandable || openable;
        const Body = clickable ? "button" : "div";
        const isBusy =
          identifier !== null && blockedActions?.busyIdentifiers?.has(identifier) === true;
        const isIgnoreBusy =
          expandable &&
          (noteActions.busyAll === true || noteActions.busyIds?.has(notice.id) === true);
        return (
          <li
            key={notice.id}
            data-slot="loop-notice"
            data-notice={notice.kind}
            data-id={identifier ?? undefined}
            data-active={identifier !== null && activeIdentifier === identifier ? "" : undefined}
            data-expandable={expandable ? "" : undefined}
            data-expanded={expanded ? "" : undefined}
          >
            <Body
              {...(expandable
                ? {
                    type: "button" as const,
                    "aria-expanded": expanded,
                    onClick: () => toggleExpanded(notice.id),
                  }
                : openable
                  ? { type: "button" as const, onClick: () => onOpen(notice) }
                  : {})}
              data-slot="loop-notice-open"
            >
              <span data-slot="loop-notice-icon" aria-hidden="true">
                <NoticeIcon kind={notice.kind} />
              </span>
              <span data-slot="loop-notice-body">
                <span data-slot="loop-notice-head">
                  {identifier !== null ? (
                    <span data-slot="loop-ticket-id">{identifier}</span>
                  ) : null}
                  <span data-slot="loop-notice-kind" data-notice={notice.kind}>
                    {t(`loop.notice.${notice.kind}`)}
                  </span>
                </span>
                {!expanded && notice.text !== "" ? (
                  <span data-slot="loop-notice-detail">{notice.text}</span>
                ) : null}
              </span>
              {openable ? (
                <span data-slot="loop-notice-go">
                  {t(joinsSession(notice) ? "loop.console.join" : "loop.console.view")}
                </span>
              ) : null}
              {notice.at !== undefined ? <ColumnAge since={notice.at} /> : null}
              {clickable ? <ChevronRightIcon size={14} /> : null}
            </Body>
            {notice.kind === "intent_stuck" &&
            identifier !== null &&
            onRetryIntents !== undefined ? (
              <div data-slot="loop-notice-action">
                <IntentRetryButton
                  identifier={identifier}
                  retrying={retrying}
                  onRetry={(id) => void retry(id)}
                />
              </div>
            ) : null}
            {notice.kind === "blocked" && identifier !== null && blockedActions !== undefined ? (
              <div data-slot="loop-notice-action" data-kind="loop-blocked-action">
                <MoreMenu
                  label={t("loop.blocked.actions", { id: identifier })}
                  kind="loop-blocked-actions"
                  iconSize={14}
                  ariaDisabled={isBusy}
                  open={openBlocked === identifier && !isBusy}
                  onOpenChange={(next) => setOpenBlocked(next && !isBusy ? identifier : undefined)}
                  onAction={(value) => {
                    if (isBusy) return;
                    if (value === "view") blockedActions.onViewTicket(identifier);
                    else if (value === "to_todo") blockedActions.onPutBackInTodo(identifier);
                    else if (value === "dismiss")
                      blockedActions.onDismissRun({ ...notice, identifier });
                  }}
                  items={[
                    { value: "view", label: t("loop.blocked.viewTicket") },
                    blockedActions.canPutBackInTodo(identifier) && {
                      value: "to_todo",
                      label: t("loop.act.to_todo"),
                    },
                    "separator",
                    { value: "dismiss", label: t("loop.blocked.dismiss"), destructive: true },
                  ]}
                />
              </div>
            ) : null}
            {expandable ? (
              <div data-slot="loop-notice-action" data-kind="loop-notice-ignore-action">
                <Button
                  data-variant="ghost"
                  data-kind="loop-notice-ignore"
                  disabled={isIgnoreBusy}
                  aria-label={
                    identifier !== null
                      ? t("loop.notice.ignoreLabel", { id: identifier })
                      : undefined
                  }
                  onClick={() => noteActions.onIgnore(notice)}
                >
                  {t("loop.notice.ignore")}
                </Button>
              </div>
            ) : null}
            {expanded ? (
              <div data-slot="loop-notice-expanded">
                {notice.text !== "" ? <p data-slot="loop-notice-full">{notice.text}</p> : null}
                {joinsSession(notice) || identifier !== null ? (
                  <div data-slot="loop-notice-expanded-actions">
                    {joinsSession(notice) ? (
                      <Button
                        data-variant="outline"
                        data-kind="loop-notice-join-session"
                        onClick={() => onOpen(notice)}
                      >
                        {t("loop.console.join")}
                      </Button>
                    ) : null}
                    {identifier !== null ? (
                      <Button
                        data-variant="outline"
                        data-kind="loop-notice-view-ticket"
                        onClick={() => noteActions.onViewTicket({ ...notice, identifier })}
                      >
                        {t("loop.notice.viewTicket")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function BoardAlerts({
  projectKey,
  notices,
  onOpen,
  onRetryIntents,
  onOpenConsole,
}: {
  projectKey: string;
  notices: LoopNotice[];
  onOpen: (notice: LoopNotice) => void;
  onRetryIntents?: RetryIntents | undefined;
  onOpenConsole?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState<string | undefined>();
  const [feedback, setFeedback] = useState<{ projectKey: string; ok: boolean; message: string }>();
  const projectRef = useRef(projectKey);
  projectRef.current = projectKey;

  useEffect(() => {
    setRetrying(undefined);
    setFeedback((prev) => (prev?.projectKey === projectKey ? prev : undefined));
  }, [projectKey]);

  const urgent = notices.filter((n) => n.kind !== "operator");
  const activeFeedback = feedback?.projectKey === projectKey ? feedback : undefined;
  if (urgent.length === 0 && activeFeedback === undefined) return null;

  const sorted = [...urgent].sort((a, b) => noticeUrgency(a) - noticeUrgency(b));
  const shown = sorted.slice(0, BOARD_ALERT_LIMIT);
  const rest = sorted.length - shown.length;
  const urgentTone = sorted.some((n) => isDestructiveNotice(n.kind)) ? "error" : "warning";
  const moreLabel = t("loop.notices.more", { count: rest });
  const openLabel = t("loop.notices.openConsole");
  const consoleLabel = rest > 0 ? moreLabel : openLabel;

  const retry = async (identifier: string) => {
    if (!onRetryIntents) return;
    const requestedFor = projectKey;
    setRetrying(identifier);
    setFeedback(undefined);
    try {
      const result = await onRetryIntents(requestedFor, identifier);
      if (projectRef.current === requestedFor) setFeedback({ projectKey: requestedFor, ...result });
    } finally {
      if (projectRef.current === requestedFor) setRetrying(undefined);
    }
  };

  return (
    <>
      {sorted.length > 0 ? (
        <div data-slot="loop-board-alerts" data-tone={urgentTone}>
          <span data-slot="loop-board-alerts-lead">
            {urgentTone === "error" ? <ErrorCircleIcon size={14} /> : <WarningIcon size={14} />}
            <span>{t("loop.notices.count", { count: sorted.length })}</span>
          </span>
          <div data-slot="loop-board-alerts-items">
            {shown.map((notice) => {
              const { identifier } = notice;
              const openable = isOpenable(notice);
              const Chip = openable ? "button" : "span";
              return (
                <span key={notice.id} data-slot="loop-board-alert-group">
                  <Chip
                    {...(openable
                      ? { type: "button" as const, onClick: () => onOpen(notice) }
                      : {})}
                    data-slot="loop-board-alert-chip"
                    data-notice={notice.kind}
                    title={identifier === null && notice.text !== "" ? notice.text : undefined}
                  >
                    {identifier !== null ? (
                      <span data-slot="loop-ticket-id">{identifier}</span>
                    ) : null}
                    <span>{t(`loop.notice.${notice.kind}`)}</span>
                  </Chip>
                  {notice.kind === "intent_stuck" &&
                  identifier !== null &&
                  onRetryIntents !== undefined ? (
                    <IntentRetryButton
                      identifier={identifier}
                      retrying={retrying}
                      onRetry={(id) => void retry(id)}
                    />
                  ) : null}
                </span>
              );
            })}
          </div>
          {onOpenConsole !== undefined ? (
            <Button data-variant="ghost" data-kind="loop-alerts-more" onClick={onOpenConsole}>
              {consoleLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
      {activeFeedback !== undefined ? (
        <RetryFeedback feedback={activeFeedback} onDismiss={() => setFeedback(undefined)} />
      ) : null}
    </>
  );
}
