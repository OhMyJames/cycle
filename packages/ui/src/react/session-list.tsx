import type { EventProps } from "@cycle/analytics/events";
import { Button } from "@ui-sdk/react/button";
import { Listbox, ListboxGroup, ListboxGroupLabel, ListboxItem } from "@ui-sdk/react/listbox";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/react/menu";
import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SessionOrigin, SessionSummary } from "../api.ts";
import type {
  SessionTree,
  TicketGroupKind,
  TicketTreeNode,
  TreeGroupCounts,
} from "../session-tree.ts";
import { markOf, type SessionGroup, type SessionList, sessionKey } from "../sessions.ts";
import { useI18n } from "./i18n.tsx";
import { ChevronRightIcon, DraftIcon, MoreIcon, PinIcon, PlusIcon, UnpinIcon } from "./icons.tsx";
import { RenameField, RenameProblem, useRename } from "./rename-field.tsx";
import { SessionAgent } from "./session-agent.tsx";
import { COPY_VALUES, SessionCopyMenu } from "./session-copy-menu.tsx";
import { SessionTime } from "./session-time.tsx";
import { MARK_STYLE, MARK_WORD, StatusDot } from "./status.tsx";
import { useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";
import { useHasDraft } from "./use-has-draft.ts";

const place = (cwd: string): string => cwd.split("/").filter(Boolean).at(-1) ?? cwd;

export const sessionTitle = (session: SessionSummary): string => {
  if (session.title !== undefined && session.title !== "") return session.title;
  return place(session.cwd);
};

export type Away = { name: string; word: string };

export type RowAction = "pin" | "unpin" | "turn-into-ticket" | "archive" | "restore" | "delete";

const keep = (event: SyntheticEvent) => event.stopPropagation();
const KEEP = { onPointerDown: keep, onMouseDown: keep, onKeyDown: keep, onDoubleClick: keep };

function RowActions({
  session,
  pinned,
  away,
  onAction,
  onRename,
  row,
}: {
  session: SessionSummary;
  pinned: boolean;
  away: boolean;
  onAction: (action: RowAction) => void;
  onRename: () => void;
  row: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useI18n();
  return (
    <span data-slot="session-actions">
      <Tip label={t(pinned ? "session.unpinTip" : "session.pinTip")}>
        <Button
          data-variant="ghost"
          data-kind="row-action"
          tabIndex={-1}
          {...KEEP}
          onClick={(event) => {
            keep(event);
            onAction(pinned ? "unpin" : "pin");
          }}
        >
          {pinned ? <UnpinIcon /> : <PinIcon />}
        </Button>
      </Tip>
      {away ? null : (
        <Menu
          onAction={(value) => {
            if (COPY_VALUES.includes(value)) return;
            if (value === "rename") onRename();
            else onAction(value as RowAction);
          }}
        >
          <Tip label={t("session.moreActions")}>
            <MenuTrigger
              data-variant="ghost"
              data-kind="row-action"
              tabIndex={-1}
              {...KEEP}
              onClick={keep}
            >
              <MoreIcon />
            </MenuTrigger>
          </Tip>
          <MenuContent
            align="start"
            side="right"
            sideOffset={6}
            {...KEEP}
            onClick={keep}
            finalFocus={() =>
              row.current?.querySelector<HTMLElement>('[data-kind="rename-field"]') ?? row.current
            }
          >
            <MenuItem value={pinned ? "unpin" : "pin"}>
              {t(pinned ? "session.unpin" : "session.pin")}
            </MenuItem>
            <MenuItem value="rename">{t("session.rename")}</MenuItem>
            <MenuItem value="turn-into-ticket">{t("session.turnIntoTicket")}</MenuItem>
            <SessionCopyMenu session={session} />
            <MenuItem value={session.archived ? "restore" : "archive"}>
              {t(session.archived ? "session.restore" : "session.archive")}
            </MenuItem>
            <MenuSeparator />
            <MenuItem value="delete" data-destructive>
              {t("session.delete")}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </span>
  );
}

function Row({
  session,
  away,
  pinned,
  open,
  onAction,
}: {
  session: SessionSummary;
  away: Away | undefined;
  pinned: boolean;
  open: boolean;
  onAction: (session: SessionSummary, action: RowAction) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const title = sessionTitle(session);
  const { shown, problem, finish } = useRename(title, (next) =>
    store.renameSession(session.sessionId, next, "sidebar", session.locationId),
  );
  const [editing, setEditing] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const tip =
    away !== undefined ? t("session.away", { location: away.name, state: away.word }) : undefined;
  const mark = away !== undefined ? undefined : markOf(session);
  const style = mark !== undefined ? MARK_STYLE[mark] : undefined;
  const hasDraft = useHasDraft(sessionKey(session)) && away === undefined && !open;
  return (
    <ListboxItem
      ref={rowRef}
      value={sessionKey(session)}
      data-session={session.sessionId}
      data-location={session.locationId}
      data-archived={session.archived || undefined}
      data-mark={mark}
      data-away={away !== undefined || undefined}
      data-editing={editing || undefined}
      data-pinned={pinned || undefined}
      title={tip}
      onDoubleClick={() => away === undefined && setEditing(true)}
      onKeyDown={(event) => {
        if (event.key !== "F2" || away !== undefined) return;
        event.preventDefault();
        setEditing(true);
      }}
    >
      <span data-slot="session-lead">
        {}
        <SessionAgent session={session} quiet={away !== undefined} />
      </span>
      {mark !== undefined ? <span data-slot="visually-hidden">{t(MARK_WORD[mark])}. </span> : null}
      {hasDraft ? <span data-slot="visually-hidden">{t("session.hasDraft")}. </span> : null}
      {editing ? (
        <RenameField
          initial={title}
          onDone={(text, byKey) => {
            setEditing(false);
            finish(text);
            if (byKey) requestAnimationFrame(() => rowRef.current?.focus());
          }}
        />
      ) : (
        <>
          <span data-slot="session-title">{shown}</span>
          {}
          {hasDraft ? (
            <span data-slot="session-draft">
              <DraftIcon size={12} />
            </span>
          ) : null}
          {}
          {style !== undefined ? (
            <span data-slot="session-dot">
              <StatusDot tone={style.tone} shape={style.shape} />
            </span>
          ) : (
            <SessionTime at={session.updatedAt} />
          )}
        </>
      )}
      {editing ? null : (
        <RowActions
          session={session}
          pinned={pinned}
          away={away !== undefined}
          onAction={(action) => onAction(session, action)}
          onRename={() => setEditing(true)}
          row={rowRef}
        />
      )}
      {editing ? null : <RenameProblem problem={problem} />}
    </ListboxItem>
  );
}

function Heading({ group }: { group: SessionGroup }) {
  const { t } = useI18n();
  switch (group.kind) {
    case "pinned":
      return t("sessions.group.pinned");
    case "needs-you":
      return t("sessions.group.needsYou");
    case "running":
      return t("sessions.group.running");
    case "today":
      return t("sessions.group.today");
    case "yesterday":
      return t("sessions.group.yesterday");
    case "earlier":
      return t("sessions.group.earlier");
  }
}

export function SessionListView({
  list,
  selected,
  away,
  pinned,
  onSelect,
  onShowAll,
  onAction,
}: {
  list: SessionList;
  selected: string | undefined;
  away: ReadonlyMap<string, Away>;
  pinned: ReadonlySet<string>;
  onSelect: (session: SessionSummary) => void;
  onShowAll: () => void;
  onAction: (session: SessionSummary, action: RowAction) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <Listbox
        aria-label={t("sessions.listLabel")}
        value={selected ?? null}
        onValueChange={(next) => {
          const chosen = list.order.find((s) => sessionKey(s) === next);
          if (chosen !== undefined) onSelect(chosen);
        }}
      >
        {list.groups.map((group) => (
          <ListboxGroup key={group.key} data-kind={group.kind}>
            <ListboxGroupLabel>
              <Heading group={group} />
            </ListboxGroupLabel>
            {group.sessions.map((session) => (
              <Row
                key={sessionKey(session)}
                session={session}
                away={away.get(session.locationId)}
                pinned={pinned.has(sessionKey(session))}
                open={selected === sessionKey(session)}
                onAction={onAction}
              />
            ))}
          </ListboxGroup>
        ))}
      </Listbox>
      {list.hidden > 0 ? (
        <button type="button" data-slot="show-all" onClick={onShowAll}>
          {t("sessions.showAll", { count: list.hidden })}
        </button>
      ) : null}
    </>
  );
}

const TICKET_GROUP_LABEL: Record<
  TicketGroupKind,
  | "sessions.tree.group.backlog"
  | "sessions.tree.group.todo"
  | "sessions.tree.group.inProgress"
  | "sessions.tree.group.done"
> = {
  backlog: "sessions.tree.group.backlog",
  todo: "sessions.tree.group.todo",
  "in-progress": "sessions.tree.group.inProgress",
  done: "sessions.tree.group.done",
};

function TreeCounts({ counts }: { counts: TreeGroupCounts }) {
  const { t } = useI18n();
  if (counts.needsYou === 0 && counts.running === 0) return null;
  return (
    <span data-slot="tree-counts">
      {counts.needsYou > 0 ? (
        <span
          data-slot="badge"
          data-mark="needs-you"
          title={t("sessions.tree.needsYouCount", { count: counts.needsYou })}
        >
          <StatusDot tone={MARK_STYLE["needs-you"].tone} shape={MARK_STYLE["needs-you"].shape} />
          <span aria-hidden="true">{counts.needsYou}</span>
          <span data-slot="visually-hidden">
            {t("sessions.tree.needsYouCount", { count: counts.needsYou })}
          </span>
        </span>
      ) : null}
      {counts.running > 0 ? (
        <span
          data-slot="badge"
          data-mark="running"
          title={t("sessions.tree.runningCount", { count: counts.running })}
        >
          <StatusDot tone={MARK_STYLE.running.tone} shape={MARK_STYLE.running.shape} />
          <span aria-hidden="true">{counts.running}</span>
          <span data-slot="visually-hidden">
            {t("sessions.tree.runningCount", { count: counts.running })}
          </span>
        </span>
      ) : null}
    </span>
  );
}

function TreeToggle({
  level,
  expanded,
  counts,
  title,
  onToggle,
  children,
}: {
  level: "group" | "ticket" | "exec";
  expanded: boolean;
  counts: TreeGroupCounts;
  title?: string | undefined;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-slot="tree-toggle"
      data-level={level}
      aria-expanded={expanded}
      title={title}
      onClick={onToggle}
    >
      <span data-slot="tree-chevron" data-expanded={expanded || undefined}>
        <ChevronRightIcon size={12} />
      </span>
      {children}
      {expanded ? null : <TreeCounts counts={counts} />}
    </button>
  );
}

type TreeClickTarget = EventProps<"session_tree_clicked">["target"];

export function SessionTreeView({
  tree,
  selected,
  away,
  pinned,
  canCreate = true,
  onSelect,
  onNewSession,
  onShowAll,
  onAction,
}: {
  tree: SessionTree;
  selected: string | undefined;
  away: ReadonlyMap<string, Away>;
  pinned: ReadonlySet<string>;
  canCreate?: boolean | undefined;
  onSelect: (session: SessionSummary) => void;
  onNewSession?: ((origin: SessionOrigin | undefined) => void) | undefined;
  onShowAll: () => void;
  onAction: (session: SessionSummary, action: RowAction) => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const isCollapsed = (key: string, defaultValue: boolean) => collapsed[key] ?? defaultValue;
  const toggle = (key: string, defaultValue: boolean) =>
    setCollapsed((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultValue) }));

  const byKey = useMemo(() => {
    const map = new Map<string, { session: SessionSummary; target: TreeClickTarget }>();
    const addTicket = (ticket: TicketTreeNode) => {
      for (const s of ticket.sessions)
        map.set(sessionKey(s), { session: s, target: "ticket_chat" });
      for (const s of ticket.executionRecords.sessions)
        map.set(sessionKey(s), { session: s, target: "run_records" });
    };
    for (const s of tree.projectChats.sessions)
      map.set(sessionKey(s), { session: s, target: "project_chat" });
    for (const group of tree.ticketGroups) {
      for (const ticket of group.tickets) addTicket(ticket);
    }
    for (const ticket of tree.unresolvedTickets) addTicket(ticket);
    for (const s of tree.other.list.order) map.set(sessionKey(s), { session: s, target: "other" });
    return map;
  }, [tree]);

  const selectedAncestors = useMemo(() => {
    if (selected === undefined) return [];
    for (const group of tree.ticketGroups) {
      for (const ticket of group.tickets) {
        if (ticket.sessions.some((s) => sessionKey(s) === selected))
          return [`group:${group.kind}`, `ticket:${ticket.identifier}`];
        if (ticket.executionRecords.sessions.some((s) => sessionKey(s) === selected))
          return [
            `group:${group.kind}`,
            `ticket:${ticket.identifier}`,
            `exec:${ticket.identifier}`,
          ];
      }
    }
    for (const ticket of tree.unresolvedTickets) {
      if (ticket.sessions.some((s) => sessionKey(s) === selected))
        return [`ticket:${ticket.identifier}`];
      if (ticket.executionRecords.sessions.some((s) => sessionKey(s) === selected))
        return [`ticket:${ticket.identifier}`, `exec:${ticket.identifier}`];
    }
    if (tree.other.list.order.some((s) => sessionKey(s) === selected)) return ["other"];
    return [];
  }, [selected, tree]);

  const revealedKey =
    selected !== undefined && selectedAncestors.length > 0
      ? `${selected}\0${selectedAncestors.join("\0")}`
      : undefined;
  const lastRevealed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (revealedKey === undefined || lastRevealed.current === revealedKey) return;
    lastRevealed.current = revealedKey;
    setCollapsed((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const key of selectedAncestors) {
        if (next[key] !== false) {
          next[key] = false;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [revealedKey, selectedAncestors]);

  const handleValueChange = (next: string | null) => {
    const chosen = next !== null ? byKey.get(next) : undefined;
    if (chosen !== undefined) {
      store.track("session_tree_clicked", { target: chosen.target });
      onSelect(chosen.session);
    }
  };

  const renderRow = (session: SessionSummary) => (
    <Row
      key={sessionKey(session)}
      session={session}
      away={away.get(session.locationId)}
      pinned={pinned.has(sessionKey(session))}
      open={selected === sessionKey(session)}
      onAction={onAction}
    />
  );

  const renderRowsListbox = (label: string, sessions: readonly SessionSummary[]) =>
    sessions.length > 0 ? (
      <Listbox aria-label={label} value={selected ?? null} onValueChange={handleValueChange}>
        {sessions.map(renderRow)}
      </Listbox>
    ) : null;

  const renderNewButton = (label: string, origin: SessionOrigin | undefined) =>
    onNewSession !== undefined ? (
      <Tip label={label}>
        <Button
          data-variant="ghost"
          data-kind="tree-action"
          disabled={!canCreate}
          onClick={() => onNewSession(origin)}
        >
          <PlusIcon size={12} />
        </Button>
      </Tip>
    ) : null;

  const renderTicket = (ticket: TicketTreeNode) => {
    const ticketKey = `ticket:${ticket.identifier}`;
    const ticketCollapsed = isCollapsed(ticketKey, false);
    const execKey = `exec:${ticket.identifier}`;
    const execCollapsed = isCollapsed(execKey, ticket.executionRecords.defaultCollapsed);
    const ticketFullTitle =
      ticket.title !== "" ? `${ticket.identifier} ${ticket.title}` : ticket.identifier;
    return (
      <div
        key={ticket.identifier}
        data-slot="tree-ticket"
        data-unresolved={ticket.unresolved || undefined}
      >
        <div data-slot="tree-row" data-level="ticket">
          <TreeToggle
            level="ticket"
            expanded={!ticketCollapsed}
            counts={ticket.counts}
            title={ticketFullTitle}
            onToggle={() => toggle(ticketKey, false)}
          >
            <span data-slot="tree-ticket-id">{ticket.identifier}</span>
            {ticket.title !== "" ? <span data-slot="tree-ticket-title">{ticket.title}</span> : null}
          </TreeToggle>
          {renderNewButton(t("sessions.tree.newTicketChat", { id: ticket.identifier }), {
            kind: "ticket_chat",
            project: tree.projectKey,
            ticket: ticket.identifier,
          })}
        </div>
        {ticketCollapsed ? null : (
          <div data-slot="tree-children" data-level="ticket">
            {renderRowsListbox(ticketFullTitle, ticket.sessions)}
            {ticket.executionRecords.sessions.length > 0 ? (
              <div data-slot="tree-exec">
                <TreeToggle
                  level="exec"
                  expanded={!execCollapsed}
                  counts={ticket.executionRecords.counts}
                  onToggle={() => toggle(execKey, ticket.executionRecords.defaultCollapsed)}
                >
                  <span data-slot="tree-label">{t("sessions.tree.executionRecords")}</span>
                </TreeToggle>
                {execCollapsed ? null : (
                  <div data-slot="tree-children" data-level="exec">
                    {renderRowsListbox(
                      t("sessions.tree.executionRecords"),
                      ticket.executionRecords.sessions,
                    )}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  const otherCollapsed = isCollapsed("other", false);

  return (
    <>
      <section data-kind="session-tree" aria-label={t("sessions.listLabel")}>
        <div data-slot="tree-section" data-kind="project-chat">
          <div data-slot="tree-row" data-level="section">
            <div data-slot="tree-section-label">{t("sessions.tree.projectChat")}</div>
            {renderNewButton(t("sessions.tree.newProjectChat"), {
              kind: "project_chat",
              project: tree.projectKey,
            })}
          </div>
          {renderRowsListbox(t("sessions.tree.projectChat"), tree.projectChats.sessions)}
        </div>

        {tree.ticketGroups.map((group) => {
          const groupKey = `group:${group.kind}`;
          const groupCollapsed = isCollapsed(groupKey, group.defaultCollapsed);
          return (
            <div
              key={group.kind}
              data-slot="tree-section"
              data-kind="ticket-group"
              data-group={group.kind}
            >
              <TreeToggle
                level="group"
                expanded={!groupCollapsed}
                counts={group.counts}
                onToggle={() => toggle(groupKey, group.defaultCollapsed)}
              >
                <span data-slot="tree-label">{t(TICKET_GROUP_LABEL[group.kind])}</span>
              </TreeToggle>
              {groupCollapsed ? null : (
                <div data-slot="tree-children" data-level="group">
                  {group.tickets.map(renderTicket)}
                </div>
              )}
            </div>
          );
        })}

        {!tree.boardPending && tree.unresolvedTickets.length > 0 ? (
          <div data-slot="tree-section" data-kind="unresolved-tickets">
            <div data-slot="tree-children" data-level="group">
              {tree.unresolvedTickets.map(renderTicket)}
            </div>
          </div>
        ) : null}

        <div data-slot="tree-section" data-kind="other">
          <div data-slot="tree-row" data-level="group">
            <TreeToggle
              level="group"
              expanded={!otherCollapsed}
              counts={tree.other.counts}
              onToggle={() => toggle("other", false)}
            >
              <span data-slot="tree-label">{t("sessions.tree.other")}</span>
            </TreeToggle>
            {renderNewButton(t("sessions.tree.newOtherSession"), undefined)}
          </div>
          {otherCollapsed || tree.other.list.groups.length === 0 ? null : (
            <div data-slot="tree-other-groups">
              <Listbox
                aria-label={t("sessions.tree.other")}
                value={selected ?? null}
                onValueChange={handleValueChange}
              >
                {tree.other.list.groups.map((group) => (
                  <ListboxGroup key={group.key} data-kind={group.kind}>
                    <ListboxGroupLabel>
                      <Heading group={group} />
                    </ListboxGroupLabel>
                    {group.sessions.map(renderRow)}
                  </ListboxGroup>
                ))}
              </Listbox>
            </div>
          )}
        </div>
      </section>
      {!otherCollapsed && tree.other.list.hidden > 0 ? (
        <button type="button" data-slot="show-all" onClick={onShowAll}>
          {t("sessions.showAll", { count: tree.other.list.hidden })}
        </button>
      ) : null}
    </>
  );
}
