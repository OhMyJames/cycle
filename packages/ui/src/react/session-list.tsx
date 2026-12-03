import { Button } from "@ui-sdk/react/button";
import { Listbox, ListboxGroup, ListboxGroupLabel, ListboxItem } from "@ui-sdk/react/listbox";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/react/menu";
import { type RefObject, type SyntheticEvent, useRef, useState } from "react";
import type { SessionSummary } from "../api.ts";
import { markOf, type SessionGroup, type SessionList, sessionKey } from "../sessions.ts";
import { useI18n } from "./i18n.tsx";
import { DraftIcon, MoreIcon, PinIcon, UnpinIcon } from "./icons.tsx";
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

export type RowAction = "pin" | "unpin" | "archive" | "restore" | "delete";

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
