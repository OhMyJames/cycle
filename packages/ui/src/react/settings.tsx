import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
  type AgentInfo,
  type LanguageChoice,
  type LocationConfig,
  type LocationStatus,
  THEME_CHOICES,
  type ThemeChoice,
} from "../api.ts";
import { CODE_THEMES, type CodeThemeId, codeTheme } from "../code-theme.ts";
import { LANGUAGES, resolveLanguage } from "../languages.ts";
import { SETTINGS_SECTIONS, type SettingsSection } from "../settings-sections.ts";
import { AccountGroup } from "./account.tsx";
import { AgentLogo } from "./agent-logos.tsx";
import { ConfirmDialog } from "./dialogs.tsx";
import { EnvironmentsSection } from "./environments.tsx";
import { HarnessSection, harnessListOf } from "./harness-settings.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { PageGroup, PageLayout, PageRow, PageRows, type PageSection } from "./page-layout.tsx";
import { MoreMenu, Segments, SelectPageRow, SwitchPageRow } from "./page-primitives.tsx";
import { ApiKeysSection } from "./providers.tsx";
import { MOD } from "./sidebar.tsx";
import { LOCATION_STATE, StatusDot } from "./status.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { SubscriptionsSection } from "./subscriptions.tsx";
import { TeamSection } from "./team-models.tsx";
import { updateLine } from "./update.tsx";
import { VaultSection } from "./vault.tsx";

export { SETTINGS_SECTIONS, type SettingsSection };

export type SettingsPageProps = {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  harnessAgent?: string | undefined;
  harnessFrom?: "settings" | "blank" | "other" | undefined;
  onHarnessAgent?: ((agentId: string) => void) | undefined;
  onClose: () => void;
  backLabel: string;
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  agents: Record<string, AgentInfo[]>;
  locationId: string | undefined;
  onAddLocation: () => void;
  onEditLocation: (locationId: string) => void;
  onRemoveLocation: (locationId: string) => void;
};

const HARNESS_TAB_PREFIX = "harness:";
const CODE_SAMPLE = [
  "```ts",
  "export const waiting = (sessions: Session[]): Session[] =>",
  "  sessions",
  '    .filter((s) => s.state === "requires_action")',
  "    .sort((a, b) => b.updatedAt - a.updatedAt);",
  "```",
].join("\n");

const SHORTCUTS: readonly [string, readonly [string, string][]][] = [
  [
    "settings.shortcuts.app",
    [
      ["settings.shortcuts.newSession", "mod N"],
      ["settings.shortcuts.folder", "mod O"],
      ["settings.shortcuts.search", "mod K"],
      ["settings.shortcuts.settings", "mod ,"],
      ["settings.shortcuts.sidebar", "mod B"],
      ["settings.shortcuts.panel", "mod \\"],
      ["settings.shortcuts.previous", "mod ["],
      ["settings.shortcuts.next", "mod ]"],
    ],
  ],
  [
    "settings.shortcuts.session",
    [
      ["settings.shortcuts.focus", "mod L"],
      ["settings.shortcuts.send", "Enter"],
      ["settings.shortcuts.newline", "Shift Enter"],
      ["settings.shortcuts.queue", "mod Enter"],
      ["settings.shortcuts.allow", "mod Enter"],
      ["settings.shortcuts.stop", "mod ."],
      ["settings.shortcuts.recall", "↑"],
      ["settings.shortcuts.suggestion", "Tab"],
    ],
  ],
];

export function SettingsPage(props: SettingsPageProps) {
  const { t } = useI18n();
  const harnesses = harnessListOf(props.agents);
  const [chosenEnv, setChosenEnv] = useState<string | undefined>(props.locationId);
  useEffect(() => {
    if (props.locationId !== undefined) setChosenEnv(props.locationId);
  }, [props.locationId]);
  const [localHarness, setLocalHarness] = useState<string>(
    props.harnessAgent ?? harnesses[0]?.id ?? "claude",
  );
  const activeHarness = props.harnessAgent ?? localHarness;
  const knownSetup = useRef<Record<string, boolean>>({});
  const providersGroup = t("settings.providers.group");
  const harnessGroup = t("settings.harness.group");
  const location = {
    locations: props.locations,
    status: props.status,
    locationId: chosenEnv,
    onLocationChange: setChosenEnv,
    onShowLocations: () => props.onSection("locations"),
    knownSetup,
  };

  const sections: PageSection[] = [
    { id: "general", label: t("settings.section.general"), content: <GeneralSection /> },
    { id: "appearance", label: t("settings.section.appearance"), content: <AppearanceSection /> },
    {
      id: "locations",
      label: t("settings.section.locations"),
      content: <LocationsSection {...props} />,
    },
    {
      id: "environments",
      label: t("settings.section.environments"),
      content: <EnvironmentsSection />,
    },
    { id: "vault", label: t("settings.section.vault"), content: <VaultSection {...location} /> },
    { id: "shortcuts", label: t("settings.section.shortcuts"), content: <ShortcutsSection /> },
    {
      id: "subscriptions",
      label: t("settings.section.subscriptions"),
      group: providersGroup,
      content: <SubscriptionsSection {...location} agents={props.agents} harnesses={harnesses} />,
    },
    {
      id: "api_keys",
      label: t("settings.section.apiKeys"),
      group: providersGroup,
      content: <ApiKeysSection {...location} />,
    },
    {
      id: "team",
      label: t("settings.section.team"),
      group: providersGroup,
      content: <TeamSection {...location} />,
    },
    ...harnesses.map(
      (h): PageSection => ({
        id: `${HARNESS_TAB_PREFIX}${h.id}`,
        label: h.name,
        group: harnessGroup,
        icon: <AgentLogo agentId={h.id} name={h.name} decorative />,
        heading: (
          <span data-slot="harness-heading">
            <AgentLogo agentId={h.id} name={h.name} decorative />
            <span>{h.name}</span>
          </span>
        ),
        content: (
          <HarnessSection
            agentId={h.id}
            agentName={h.name}
            locations={props.locations}
            status={props.status}
            agents={props.agents}
            locationId={chosenEnv}
            onLocationChange={setChosenEnv}
            from={props.harnessFrom ?? "settings"}
            onShowLocations={() => props.onSection("locations")}
          />
        ),
      }),
    ),
  ];

  return (
    <PageLayout
      title={t("settings.title")}
      sectionsLabel={t("settings.sections")}
      backLabel={props.backLabel}
      onBack={props.onClose}
      value={props.section === "harness" ? `${HARNESS_TAB_PREFIX}${activeHarness}` : props.section}
      onValueChange={(id) => {
        if (id.startsWith(HARNESS_TAB_PREFIX)) {
          const agentId = id.slice(HARNESS_TAB_PREFIX.length);
          setLocalHarness(agentId);
          props.onHarnessAgent?.(agentId);
          if (props.section !== "harness") props.onSection("harness");
        } else if ((SETTINGS_SECTIONS as readonly string[]).includes(id)) {
          props.onSection(id as SettingsSection);
        }
      }}
      sections={sections}
    />
  );
}

function GeneralSection() {
  const store = useAppStore();
  const { t } = useI18n();
  const preferences = useAppState((s) => s.preferences);
  const knownAgents = useAppState((s) => s.agents);
  const update = useAppState((s) => s.update);
  const pageVersion = useAppState((s) =>
    s.interface !== undefined && s.interface.running !== s.interface.bundled
      ? s.interface.running
      : undefined,
  );
  const analytics = useAppState((s) => s.analytics);
  const [confirming, setConfirming] = useState(false);
  const [actorDraft, setActorDraft] = useState<string | undefined>();
  const actorLabel = useId();
  const writes = useRef<Promise<void>>(Promise.resolve());

  const asking =
    update?.kind === "checking" || update?.kind === "downloading" || update?.kind === "installing";
  const failedInstall = update?.kind === "error" && update.version !== undefined;
  const installable = update?.kind === "available" || failedInstall;
  const version =
    update?.kind === "available" || update?.kind === "error" ? update.version : undefined;
  const line =
    update === undefined
      ? ""
      : failedInstall
        ? t("update.failed", { version: version ?? "", reason: updateLine(update, t) })
        : updateLine(update, t);

  const agents = new Map<string, string>();
  for (const list of Object.values(knownAgents)) for (const a of list) agents.set(a.id, a.name);

  const commitActor = () => {
    if (preferences && actorDraft !== undefined && actorDraft.trim() !== preferences.loopActor)
      void store.setPreferences({ loopActor: actorDraft });
    setActorDraft(undefined);
  };

  const followed = preferences
    ? LANGUAGES.find((l) => l.id === resolveLanguage("system", preferences.systemLanguage))
    : undefined;

  return (
    <>
      <AccountGroup />
      {preferences !== undefined ? (
        <>
          <SelectPageRow
            grouped
            label={t("settings.language")}
            value={preferences.language}
            items={[
              {
                value: "system",
                label: t("settings.language.system", { language: followed?.name ?? "" }),
              },
              ...LANGUAGES.map((l) => ({ value: l.id as string, label: l.name })),
            ]}
            onChange={(next) => void store.setPreferences({ language: next as LanguageChoice })}
          />
          <PageGroup>
            <PageRows>
              <SwitchPageRow
                label={t("settings.suggestions")}
                description={t("settings.suggestions.description")}
                checked={preferences.promptSuggestions}
                onChange={(promptSuggestions) => void store.setPreferences({ promptSuggestions })}
              />
            </PageRows>
          </PageGroup>
          <PageGroup>
            <PageRows>
              <SwitchPageRow
                label={t("settings.notifications.session")}
                description={t("settings.notifications.session.description")}
                checked={preferences.sessionNotifications}
                onChange={(sessionNotifications) =>
                  void store.setPreferences({ sessionNotifications })
                }
              />
              <SwitchPageRow
                label={t("settings.notifications.loop")}
                description={t("settings.notifications.loop.description")}
                checked={preferences.loopNotifications}
                onChange={(loopNotifications) => void store.setPreferences({ loopNotifications })}
              />
            </PageRows>
          </PageGroup>
          <PageGroup>
            <PageRows>
              <PageRow
                label={t("settings.loopActor")}
                labelId={actorLabel}
                description={t("settings.loopActor.description")}
              >
                <Input
                  aria-labelledby={actorLabel}
                  maxLength={100}
                  value={actorDraft ?? preferences.loopActor}
                  onChange={(e) => setActorDraft(e.currentTarget.value)}
                  onBlur={commitActor}
                  onKeyDown={(e) => e.key === "Enter" && commitActor()}
                />
              </PageRow>
            </PageRows>
          </PageGroup>
          {agents.size > 0 ? (
            <PageGroup>
              <PageRows>
                {[...agents].map(([id, name]) => (
                  <SwitchPageRow
                    key={id}
                    label={`${t("settings.worktree")}: ${name}`}
                    description={t("settings.worktree.description")}
                    checked={preferences.worktreeAgents.includes(id)}
                    onChange={(checked) => {
                      writes.current = writes.current.then(() => {
                        const rest = (store.getState().preferences?.worktreeAgents ?? []).filter(
                          (a) => a !== id,
                        );
                        return store.setPreferences({
                          worktreeAgents: checked ? [...rest, id] : rest,
                        });
                      });
                    }}
                  />
                ))}
              </PageRows>
            </PageGroup>
          ) : null}
        </>
      ) : null}
      {update !== undefined ? (
        <PageGroup title={t("settings.updates")}>
          <PageRows>
            <PageRow
              label={[
                t("update.current", { version: update.current }),
                ...(pageVersion !== undefined
                  ? [t("interface.version", { version: pageVersion })]
                  : []),
              ].join(" · ")}
              description={
                line !== "" ? (
                  <span data-update={update.kind} role="status">
                    {line}
                  </span>
                ) : undefined
              }
            >
              {installable ? (
                <Button data-variant="outline" onClick={() => setConfirming(true)}>
                  {t(failedInstall ? "update.tryAgain" : "update.install")}
                </Button>
              ) : null}
              {update.kind !== "disabled" ? (
                <Button
                  data-variant="outline"
                  disabled={asking}
                  onClick={() => void store.checkForUpdate()}
                >
                  {t("app.checkForUpdates")}
                </Button>
              ) : null}
            </PageRow>
          </PageRows>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t("update.confirmTitle", { version: version ?? "" })}
            description={t("update.confirmDescription")}
            confirmLabel={t("update.install")}
            onConfirm={() => store.installUpdate()}
          />
        </PageGroup>
      ) : null}
      {analytics?.available ? (
        <PageGroup title={t("settings.privacy")}>
          <PageRows>
            <SwitchPageRow
              label={t("settings.analytics")}
              description={t("settings.analytics.description")}
              checked={analytics.enabled}
              onChange={(enabled) => void store.setAnalytics(enabled)}
            />
          </PageRows>
        </PageGroup>
      ) : null}
    </>
  );
}

function AppearanceSection() {
  const store = useAppStore();
  const { t } = useI18n();
  const current = useSyncExternalStore(codeTheme.subscribe, codeTheme.get, codeTheme.get);
  const preferences = useAppState((s) => s.preferences);
  const themeLabel = useId();
  return (
    <PageGroup>
      <PageRows>
        {preferences !== undefined ? (
          <PageRow label={t("settings.theme")} labelId={themeLabel}>
            <Segments
              ariaLabelledBy={themeLabel}
              value={preferences.theme}
              onChange={(theme) => void store.setPreferences({ theme: theme as ThemeChoice })}
              items={THEME_CHOICES.map((theme) => ({
                value: theme,
                content: t(`settings.theme.${theme}`),
              }))}
            />
          </PageRow>
        ) : null}
        <SelectPageRow
          label={t("codeTheme.label")}
          value={current}
          items={CODE_THEMES.map((theme) => ({ value: theme.id, label: theme.label }))}
          onChange={(next) => {
            codeTheme.set(next as CodeThemeId);
            store.track("code_theme_changed", {});
          }}
        />
      </PageRows>
      <figure data-slot="code-preview" aria-label={t("settings.codeTheme.preview")}>
        <div data-slot="message" data-role="agent">
          <Markdown text={CODE_SAMPLE} />
        </div>
      </figure>
    </PageGroup>
  );
}

function LocationsSection(props: SettingsPageProps) {
  const store = useAppStore();
  const { t } = useI18n();
  return (
    <PageGroup
      action={
        <Button data-variant="outline" onClick={props.onAddLocation}>
          {t("location.add")}
        </Button>
      }
    >
      <PageRows>
        {props.locations.map((location) => {
          const state = props.status[location.id];
          const connection = state?.state ?? "closed";
          const how = LOCATION_STATE[connection];
          const closed = connection === "closed";
          return (
            <PageRow
              key={location.id}
              label={location.name}
              before={<StatusDot tone={how.tone} shape={how.shape} />}
              description={
                <>
                  <span data-slot="location-word">{t(how.word)}</span>
                  {location.kind === "remote" ? (
                    <code data-slot="location-where" title={location.transport.host}>
                      {location.transport.host}
                    </code>
                  ) : null}
                </>
              }
              below={
                closed && state?.error !== undefined ? (
                  <code data-slot="reason">{state.error}</code>
                ) : undefined
              }
            >
              {closed ? (
                <Button
                  data-variant="outline"
                  onClick={() => void store.connectLocation(location.id)}
                >
                  {t("location.connectAgain")}
                </Button>
              ) : null}
              {location.kind === "remote" ? (
                <MoreMenu
                  label={t("settings.locations.actions", { name: location.name })}
                  onAction={(v) =>
                    v === "edit"
                      ? props.onEditLocation(location.id)
                      : v === "remove" && props.onRemoveLocation(location.id)
                  }
                  items={[
                    { value: "edit", label: t("settings.locations.edit") },
                    { value: "remove", label: t("settings.locations.remove"), destructive: true },
                  ]}
                />
              ) : null}
            </PageRow>
          );
        })}
      </PageRows>
    </PageGroup>
  );
}

function ShortcutsSection() {
  const { t } = useI18n();
  const mod = MOD === "⌘" ? "⌘" : "Ctrl";
  return (
    <>
      {SHORTCUTS.map(([group, rows]) => (
        <PageGroup key={group} title={t(group)}>
          <PageRows>
            {rows.map(([action, keys]) => (
              <PageRow key={action} label={t(action)}>
                <span data-slot="keys">
                  {keys.split(" ").map((k) => {
                    const key = k === "mod" ? mod : k;
                    return <kbd key={key}>{key}</kbd>;
                  })}
                </span>
              </PageRow>
            ))}
          </PageRows>
        </PageGroup>
      ))}
    </>
  );
}
