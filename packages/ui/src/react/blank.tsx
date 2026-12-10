import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentWord } from "../agent-word.ts";
import type { LocationConfig } from "../api.ts";
import type { ContextState } from "../model/conversation.ts";
import { applyUpdate, emptyConversation } from "../model/index.ts";
import { BLANK_KEY, type BlankConversation } from "../store/index.ts";
import { AgentLogo } from "./agent-logos.tsx";
import { installCommandOf } from "./agent-unavailable.tsx";
import { Composer, composerInput } from "./composer.tsx";
import { propertiesOf, withEffortFor } from "./config-form.tsx";
import { ConversationView } from "./conversation.tsx";
import { EnvironmentPicker } from "./environments.tsx";
import { FolderBrowser } from "./folder-browser.tsx";
import { useI18n } from "./i18n.tsx";
import { CheckIcon } from "./icons.tsx";
import { ShellTitle } from "./shell.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";
import { WorktreePicker } from "./worktrees.tsx";

export type RecentFolder = { cwd: string; name: string };

const STARTING_CONTEXT: ContextState = { usage: undefined, compactions: 0, compacting: false };

const composerBottomOf = (stage: HTMLElement | null): number | undefined =>
  stage?.querySelector<HTMLElement>('[data-slot="composer-box"]')?.getBoundingClientRect().bottom;

const baseName = (path: string): string => {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? path : trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
};

type Settings = Record<string, string>;
const defaultsOf = (schema: Record<string, unknown>): Settings =>
  Object.fromEntries(
    propertiesOf(schema).flatMap(([key, property]) =>
      typeof property.default === "string" ? [[key, property.default]] : [],
    ),
  );

export function BlankConversationView({
  blank,
  locations,
  recent,
  connected,
  follow,
  onSent,
  onOpenHarnessSettings,
}: {
  blank: BlankConversation;
  locations: LocationConfig[];
  recent: readonly RecentFolder[];
  connected: boolean;
  follow: number;
  onSent: () => void;
  onOpenHarnessSettings?: (
    locationId: string,
    agentId: string,
    section?: "harness" | "subscriptions",
  ) => void;
}) {
  const { t, list } = useI18n();
  const store = useAppStore();
  const status = useAppState((s) => s.status[blank.locationId]);
  const agents = useAppState((s) => s.agents[blank.locationId]);
  const allAgents = useMemo(() => agents ?? [], [agents]);
  const agent = store.blankAgent(blank);
  const agentChoice = (a: { name: string; available: boolean }) =>
    a.available ? a.name : t("blank.agent.unavailable", { name: a.name });
  const agentChipName = t("composer.setting", {
    setting: t("blank.agent"),
    value: agent === undefined ? t("config.notSet") : agentChoice(agent),
  });
  const [copiedCommand, setCopiedCommand] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const location =
    useAppState((s) => s.locations.find((h) => h.id === blank.locationId)) ??
    locations.find((h) => h.id === blank.locationId);
  const locationName = location?.name ?? blank.locationId;
  const choices =
    location === undefined || locations.some((h) => h.id === location.id)
      ? locations
      : [location, ...locations];
  const [browsing, setBrowsing] = useState(false);
  const [typing, setTyping] = useState(false);
  const [answering, setAnswering] = useState(false);
  const folderTrigger = useRef<HTMLButtonElement>(null);
  const trustId = useId();
  const agentsHeadingId = useId();
  const agentTrigger = useRef<HTMLButtonElement>(null);
  const [agentMenu, setAgentMenu] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const composerBottomRef = useRef<number | undefined>(undefined);
  const answer = async (trusted: boolean | undefined) => {
    if (trusted !== undefined) composerBottomRef.current = composerBottomOf(stageRef.current);
    setAnswering(true);
    try {
      await store.answerTrust(trusted);
    } finally {
      setAnswering(false);
    }
  };
  const starting = blank.starting !== undefined;
  const wasStartingRef = useRef(starting);
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const entered = starting && !wasStartingRef.current;
    wasStartingRef.current = starting;
    if (stage === null) return;
    const clearShift = () => {
      stage.removeAttribute("data-settling");
      stage.style.removeProperty("--blank-composer-shift");
    };
    if (!starting) {
      clearShift();
      composerBottomRef.current = composerBottomOf(stage);
      return;
    }
    if (!entered) return;
    const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const beforeBottom = composerBottomRef.current;
    const afterBottom = composerBottomOf(stage);
    if (reduced || beforeBottom === undefined || afterBottom === undefined) {
      clearShift();
      return;
    }
    const delta = beforeBottom - afterBottom;
    if (Math.abs(delta) < 1) {
      clearShift();
      return;
    }
    stage.style.setProperty("--blank-composer-shift", `${delta}px`);
    stage.setAttribute("data-settling", "");
  }, [starting]);
  const noAgent =
    connected && agents !== undefined && agent === undefined && status?.state === "connected";
  const agentUnavailable =
    connected && agent !== undefined && !agent.available && status?.state === "connected";
  const shown = useMemo(
    () =>
      blank.starting === undefined
        ? undefined
        : applyUpdate(emptyConversation(), {
            sessionUpdate: "user_message",
            messageId: "starting",
            content: blank.starting,
          } as never),
    [blank.starting],
  );
  const local = location?.kind === "local";
  const canBrowse = connected && (local || status?.capabilities?.folders === true);
  const cwd = blank.cwd.trim();
  const chosen = useRef(false);
  const afterChoosing = () => {
    const box = chosen.current ? composerInput() : null;
    chosen.current = false;
    return box ?? folderTrigger.current;
  };
  const choose = (path: string, via: "recent" | "browse" | "typed") => {
    store.changeBlank({ cwd: path });
    store.track("blank_folder_chosen", { via });
    chosen.current = true;
  };
  const browse = async () => {
    if (!local) return setBrowsing(true);
    const path = await store.chooseDirectory();
    if (path === undefined) return;
    choose(path, "browse");
    chosen.current = false;
    composerInput()?.focus();
  };

  const opened = useRef(blank);
  useEffect(() => {
    if (opened.current.starting !== undefined) return;
    if (opened.current.cwd.trim() === "") folderTrigger.current?.focus();
    else composerInput()?.focus();
  }, []);

  const blocked = starting
    ? t("blank.starting")
    : noAgent || agentUnavailable
      ? ""
      : cwd === ""
        ? t("blank.chooseFolder")
        : agent === undefined || blank.config === undefined
          ? ""
          : undefined;
  const placeholder = t("composer.placeholder.idle");
  const folderName = cwd === "" ? t("blank.folder.choose") : baseName(cwd);
  const folderLabel =
    cwd === "" ? t("blank.folder.choose") : t("blank.folder.named", { path: cwd });
  const hero = t("blank.hero");
  const showLocation = choices.length > 1 || !local;
  const chipLabel = showLocation ? `${folderLabel} · ${locationName}` : folderLabel;

  const where = (
    <fieldset data-slot="blank-where" disabled={starting} aria-label={t("blank.where")}>
      {}
      {allAgents.length > 1 ? (
        <Menu
          modal={false}
          open={agentMenu && !starting}
          onOpenChange={(next) => setAgentMenu(next && !starting)}
        >
          <MenuTrigger
            ref={agentTrigger}
            data-variant="ghost"
            data-kind="blank-agent"
            disabled={starting}
            aria-label={agentChipName}
            title={agentChipName}
          >
            {agent !== undefined ? (
              <>
                <span data-slot="blank-agent-logo" aria-hidden="true">
                  <AgentLogo agentId={agent.id} name={agent.name} quiet />
                </span>
                <span data-slot="blank-agent-name">{agentChoice(agent)}</span>
              </>
            ) : (
              <span data-slot="blank-agent-name">{t("blank.agent")}</span>
            )}
          </MenuTrigger>
          <MenuContent
            align="start"
            sideOffset={6}
            collisionPadding={12}
            finalFocus={() => agentTrigger.current}
            aria-labelledby={agentsHeadingId}
            data-kind="setting"
          >
            <MenuRadioGroup
              value={agent?.id ?? null}
              onValueChange={(next) => {
                if (typeof next === "string") store.changeBlank({ agent: next });
              }}
            >
              <MenuGroupLabel id={agentsHeadingId}>{t("blank.agent")}</MenuGroupLabel>
              {allAgents.map((a) => (
                <MenuRadioItem
                  key={a.id}
                  value={a.id}
                  label={a.name}
                  closeOnSelect
                  data-kind="blank-agent"
                >
                  <span data-slot="blank-agent-logo" aria-hidden="true">
                    <AgentLogo agentId={a.id} name={a.name} quiet />
                  </span>
                  <span data-slot="option-name">{agentChoice(a)}</span>
                  <MenuItemIndicator>
                    <CheckIcon size={13} />
                  </MenuItemIndicator>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
      ) : null}
      <Menu
        modal={false}
        onAction={(value) => {
          if (value === "browse") void browse();
          else if (value === "type") setTyping(true);
          else if (typeof value === "string" && value.startsWith("location:"))
            store.changeBlank({ locationId: value.slice("location:".length) });
          else if (typeof value === "string" && value.startsWith("recent:"))
            choose(value.slice("recent:".length), "recent");
        }}
      >
        {}
        <Tip label={chipLabel} shortcut="mod+o">
          <MenuTrigger
            ref={folderTrigger}
            data-variant="ghost"
            data-kind="blank-folder"
            data-unset={cwd === "" || undefined}
            disabled={starting}
            aria-describedby={blank.trust === "undecided" ? trustId : undefined}
          >
            {showLocation ? (
              <>
                <span data-slot="blank-location-name">{locationName}</span>
                <span data-slot="blank-where-dot" aria-hidden="true">
                  /
                </span>
              </>
            ) : null}
            <span data-slot="blank-folder-name">{folderName}</span>
          </MenuTrigger>
        </Tip>
        <MenuContent
          align="start"
          sideOffset={6}
          collisionPadding={12}
          finalFocus={afterChoosing}
          data-kind="blank-folders"
        >
          {choices.length > 1 ? (
            <>
              <MenuGroup>
                <MenuGroupLabel>{t("newSession.location")}</MenuGroupLabel>
                {choices.map((h) => (
                  <MenuItem
                    key={h.id}
                    value={`location:${h.id}`}
                    label={h.name}
                    data-current={h.id === blank.locationId || undefined}
                  >
                    <span data-slot="blank-recent-name">{h.name}</span>
                    {h.id === blank.locationId ? <CheckIcon size={13} aria-hidden="true" /> : null}
                  </MenuItem>
                ))}
              </MenuGroup>
              <MenuSeparator />
            </>
          ) : null}
          {recent.length > 0 ? (
            <MenuGroup>
              <MenuGroupLabel>{t("blank.folder.recent")}</MenuGroupLabel>
              {recent.map((folder) => (
                <MenuItem
                  key={folder.cwd}
                  value={`recent:${folder.cwd}`}
                  label={folder.name}
                  title={folder.cwd}
                  data-kind="blank-recent"
                  data-current={folder.cwd === cwd || undefined}
                >
                  <span data-slot="blank-recent-name">{folder.name}</span>
                  <span data-slot="blank-recent-path">
                    {}
                    <span dir="ltr">{folder.cwd}</span>
                  </span>
                  {folder.cwd === cwd ? <CheckIcon size={13} aria-hidden="true" /> : null}
                </MenuItem>
              ))}
            </MenuGroup>
          ) : null}
          {recent.length > 0 ? <MenuSeparator /> : null}
          {canBrowse ? <MenuItem value="browse">{t("newSession.browse")}</MenuItem> : null}
          <MenuItem value="type">{t("blank.folder.type")}</MenuItem>
        </MenuContent>
      </Menu>
      {}
      {blank.trust === "undecided" ? (
        <span data-slot="blank-trust" id={trustId} title={t("blank.untrusted.hint")}>
          {t("blank.untrusted")}
        </span>
      ) : null}
      <WorktreePicker blank={blank} agentId={agent?.id} disabled={starting || !connected} />
      <EnvironmentPicker
        blank={blank}
        locationName={locationName}
        disabled={starting || !connected}
      />
    </fieldset>
  );
  const box = (
    <Composer
      key={`composer:${BLANK_KEY}`}
      locationId={blank.locationId}
      sessionKey={BLANK_KEY}
      blank
      canAttach={agent?.promptCapabilities?.image != null}
      canAttachFiles={agent?.promptCapabilities?.embeddedContext != null}
      settings={
        agent !== undefined && blank.config !== undefined
          ? {
              schema: agent.configSchema,
              value: { ...defaultsOf(agent.configSchema), ...blank.config },
            }
          : undefined
      }
      onSetting={(key, value) =>
        agent !== undefined && blank.config !== undefined
          ? store.changeBlank({
              config: withEffortFor(
                agent.configSchema,
                { ...blank.config, [key]: value },
                defaultsOf(agent.configSchema),
              ),
            })
          : store.changeBlank({ setting: { key, value } })
      }
      enabled={!starting && !noAgent && !agentUnavailable}
      connected={connected}
      activity="idle"
      blocked={blocked}
      context={shown !== undefined ? STARTING_CONTEXT : undefined}
      placeholder={placeholder}
      onSent={() => {
        composerBottomRef.current = composerBottomOf(stageRef.current);
        onSent();
      }}
    />
  );
  const canSetup = status?.capabilities?.agentSetup === true && onOpenHarnessSettings !== undefined;
  const block = (props: Parameters<typeof StateBlock>[0]) => (
    <StateBlock align="start" size="inline" {...props} />
  );
  const state = (() => {
    if (status?.state === "reconnecting") return null;
    if (status?.state === "connecting")
      return block({
        tone: "loading",
        title: t("blank.connecting", { location: locationName }),
        body: starting ? undefined : t("blank.draftKept"),
      });
    if (!connected)
      return block({
        tone: "away",
        title: t("blank.notConnected", { location: locationName }),
        body: starting ? undefined : t("blank.draftKept"),
        reason: status?.error,
        action: {
          label: t("location.connectAgain"),
          onAction: () => {
            store.track("blank_connect_pressed", {});
            void store.connectLocation(blank.locationId);
          },
        },
      });
    if (noAgent) {
      const listed = (agents ?? []).map((a) => a.name);
      const firstAgent = (agents ?? [])[0];
      const hintKey =
        listed.length === 0
          ? "blank.noAgentHint"
          : listed.length === 1
            ? "blank.noAgentHint.one"
            : "blank.noAgentHint.several";
      return block({
        tone: "away",
        title: t("blank.noAgent", { location: locationName }),
        body: t(hintKey, { location: locationName, agents: list(listed) }),
        action: {
          label: t("blank.retryAgents"),
          onAction: () => void store.reloadAgents(blank.locationId),
        },
        secondaryAction:
          canSetup && firstAgent
            ? {
                label: t("settings.harness.open", { agent: firstAgent.name }),
                onAction: () => onOpenHarnessSettings(blank.locationId, firstAgent.id),
              }
            : undefined,
      });
    }
    if (agentUnavailable && agent !== undefined)
      return block({
        tone: "away",
        title: t("blank.agentUnavailable", { agent: agent.name, location: locationName }),
        body:
          agent.id === "agy"
            ? t("blank.agentUnavailable.agy", { location: locationName })
            : t("blank.agentUnavailable.body", { agent: agent.name, location: locationName }),
        reason: installCommandOf(agent.id),
        action: {
          label: t("blank.retryAgents"),
          onAction: () => void store.reloadAgents(blank.locationId),
        },
        secondaryAction: canSetup
          ? {
              label: t("settings.harness.open", { agent: agent.name }),
              onAction: () => onOpenHarnessSettings(blank.locationId, agent.id),
            }
          : undefined,
      });
    if (blank.authRequired !== undefined) {
      const { agentId, agentName } = blank.authRequired;
      const command = `cycle login ${agentId}`;
      return block({
        tone: "away",
        title: t("blank.authRequired", { agent: agentName, location: locationName }),
        body: t("blank.authRequired.body", { location: locationName }),
        reason: command,
        action: {
          label: copiedCommand ? t("blank.copied") : t("blank.copyCommand"),
          onAction: () => {
            void store.copyText(command).then((done) => {
              if (!done) return;
              store.track("agent_setup_command_copied", {
                agent: agentWord(agentId),
                kind: "login",
              });
              setCopiedCommand(true);
              clearTimeout(copiedTimer.current);
              copiedTimer.current = setTimeout(() => setCopiedCommand(false), 1500);
            });
          },
        },
        secondaryAction: canSetup
          ? {
              label: t("settings.subscriptions.open"),
              onAction: () => onOpenHarnessSettings(blank.locationId, agentId, "subscriptions"),
            }
          : undefined,
      });
    }
    if (blank.unreadable === true)
      return block({
        tone: "error",
        title: t("blank.unreadable"),
        action: { label: t("blank.retry"), onAction: store.retryBlank },
      });
    return null;
  })();
  const blankTitle =
    blank.origin?.kind === "project_chat"
      ? t("sessions.tree.newProjectChat")
      : blank.origin?.kind === "ticket_chat"
        ? t("sessions.tree.newTicketChat", { id: blank.origin.ticket })
        : t("blank.title");
  return (
    <>
      <ShellTitle>
        <div data-slot="session-heading">
          <h1>{blankTitle}</h1>
        </div>
      </ShellTitle>
      {}
      <div ref={stageRef} data-slot="blank-stage" data-starting={shown !== undefined || undefined}>
        {shown !== undefined ? (
          <ConversationView
            sessionKey={BLANK_KEY}
            follow={follow}
            conversation={shown}
            loading={false}
            awaitingApproval={false}
          />
        ) : state !== null ? (
          <div data-slot="blank-lead">{state}</div>
        ) : null}
        {shown === undefined ? <h2 data-slot="blank-hero">{hero}</h2> : null}
        {where}
        {box}
      </div>
      {}
      <Dialog
        open={blank.asking !== undefined}
        onOpenChange={(open) => {
          if (!open && !answering) void answer(undefined);
        }}
      >
        <DialogBackdrop />
        <DialogContent>
          <DialogTitle>{t("trust.title")}</DialogTitle>
          <DialogDescription>
            {t("trust.description", { location: location?.name ?? "" })}
          </DialogDescription>
          {blank.asking !== undefined ? (
            <code data-slot="decision-path">{blank.asking.path}</code>
          ) : null}
          {blank.asking?.failed !== undefined ? (
            <p data-slot="hint" role="alert">
              {t("trust.failed", { reason: blank.asking.failed })}
            </p>
          ) : null}
          <div data-slot="row" data-dialog-footer="">
            <Button
              data-variant="ghost"
              disabled={answering}
              onClick={() => void answer(undefined)}
            >
              {t("trust.back")}
            </Button>
            <Button data-variant="outline" disabled={answering} onClick={() => void answer(false)}>
              {t("trust.startUntrusted")}
            </Button>
            <Button data-variant="solid" disabled={answering} onClick={() => void answer(true)}>
              {t("trust.startTrusted")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={typing} onOpenChange={setTyping}>
        <DialogBackdrop />
        <DialogContent finalFocus={afterChoosing}>
          <DialogTitle>{t("blank.folder.typeTitle")}</DialogTitle>
          <DialogDescription>
            {t("blank.folder.typeLead", { location: locationName })}
          </DialogDescription>
          {typing ? (
            <PathForm
              start={cwd}
              onCancel={() => setTyping(false)}
              onChoose={(path) => {
                setTyping(false);
                choose(path, "typed");
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog open={browsing} onOpenChange={setBrowsing}>
        <DialogBackdrop />
        <DialogContent finalFocus={afterChoosing}>
          <DialogTitle>{t("folders.title")}</DialogTitle>
          {browsing ? (
            <FolderBrowser
              start={cwd.startsWith("/") ? cwd : undefined}
              list={(path, hidden) => store.listFolders(blank.locationId, path, hidden)}
              onChoose={(path) => {
                setBrowsing(false);
                choose(path, "browse");
              }}
              onBack={() => setBrowsing(false)}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function PathForm({
  start,
  onChoose,
  onCancel,
}: {
  start: string;
  onChoose: (path: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [path, setPath] = useState(start);
  const typed = path.trim();
  return (
    <form
      data-slot="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (typed !== "") onChoose(typed);
      }}
    >
      <Field name="cwd">
        <FieldLabel>{t("blank.folder")}</FieldLabel>
        <Input
          autoFocus
          value={path}
          placeholder={t("blank.folder.placeholder")}
          spellCheck={false}
          onChange={(event) => setPath(event.currentTarget.value)}
        />
      </Field>
      <div data-slot="row" data-dialog-footer="">
        <Button type="button" data-variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" data-variant="solid" disabled={typed === ""}>
          {t("blank.folder.use")}
        </Button>
      </div>
    </form>
  );
}
