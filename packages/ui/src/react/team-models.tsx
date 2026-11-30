// The company's models (docs/protocol.md §10 "团队模型"), on the Team page of Settings → Model providers: whether a
// location's daemon holds the account's cloud gateway credential, and the models it brings, by the maker that really
// serves them. The credential itself never reaches the page: only the state, and the models' names.
import { Button } from "@ui-sdk/react/button";
import { type RefObject, useEffect } from "react";
import type { LocationConfig, LocationStatus, TeamModel, TeamReason, TeamStatus } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import { LocationScope } from "./location-scope.tsx";
import { PageGroup, PageRow, PageRows } from "./page-layout.tsx";
import { type Shape, StatusDot, type Tone } from "./status.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const STATE_MARK: Record<TeamStatus["state"], { tone: Tone; shape: Shape }> = {
  connected: { tone: "success", shape: "solid" },
  connecting: { tone: "accent", shape: "ring" },
  disconnected: { tone: "muted", shape: "ring" },
  error: { tone: "danger", shape: "cross" },
};

const REASON_KEYS: Record<TeamReason, string> = {
  unauthorized: "team.reason.unauthorized",
  account_disabled: "team.reason.account_disabled",
  unreachable: "team.reason.unreachable",
  rate_limited: "team.reason.rate_limited",
  budget_exceeded: "team.reason.budget_exceeded",
  not_configured: "team.reason.not_configured",
  gateway_error: "team.reason.gateway_error",
  empty_catalog: "team.reason.empty_catalog",
  renewal_throttled: "team.reason.renewal_throttled",
  other: "team.reason.other",
};

/** `272000` as `272K`, `1000000` as `1M`. */
export const contextText = (tokens: number): string =>
  tokens >= 1_000_000
    ? `${Math.round((tokens / 1_000_000) * 10) / 10}M`
    : `${Math.round(tokens / 1000)}K`;

/** The models by maker, in the order the makers first come. */
export const byVendor = (models: readonly TeamModel[]): { name: string; models: TeamModel[] }[] => {
  const groups = new Map<string, { name: string; models: TeamModel[] }>();
  for (const model of models) {
    const group = groups.get(model.vendor) ?? { name: model.vendorName, models: [] };
    group.models.push(model);
    groups.set(model.vendor, group);
  }
  return [...groups.values()];
};

export function TeamSection(props: {
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  locationId: string | undefined;
  onLocationChange: (locationId: string) => void;
  onShowLocations: () => void;
  knownSetup: RefObject<Record<string, boolean>>;
}) {
  return (
    <LocationScope {...props}>
      {(location) => <TeamGroup key={location.id} location={location} />}
    </LocationScope>
  );
}

function TeamGroup({ location }: { location: LocationConfig }) {
  const { t, date } = useI18n();
  const store = useAppStore();
  const locationId = location.id;
  const read = useAppState((s) => s.team[locationId]);
  const status = read?.status;

  useEffect(() => {
    void store.loadTeam(locationId);
  }, [store, locationId]);

  const state = status?.state ?? "disconnected";
  const mark = STATE_MARK[state];
  const busy = read?.busy !== undefined;
  const reason =
    state === "error" && status?.reason
      ? t(REASON_KEYS[status.reason] ?? REASON_KEYS.other)
      : undefined;
  const groups = status?.state === "connected" ? byVendor(status.models) : [];

  return (
    <PageGroup title={undefined} lead={t("team.lead", { location: location.name })}>
      <PageRows>
        <PageRow
          label={t(`team.state.${state}`)}
          before={<StatusDot tone={mark.tone} shape={mark.shape} />}
          description={
            <>
              {reason ?? null}
              {reason !== undefined && status?.syncedAt ? " · " : null}
              {status?.syncedAt
                ? t("team.syncedAt", {
                    time: date(new Date(status.syncedAt), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }),
                  })
                : null}
            </>
          }
        >
          <div data-slot="team-actions">
            <Button
              data-variant="outline"
              disabled={busy || state !== "connected"}
              onClick={() => void store.refreshTeam(locationId)}
            >
              {read?.busy === "refresh" ? t("team.refreshing") : t("team.refresh")}
            </Button>
            <Button
              data-variant="outline"
              disabled={busy}
              onClick={() => void store.reconnectTeam(locationId)}
            >
              {read?.busy === "reconnect" ? t("team.reconnecting") : t("team.reconnect")}
            </Button>
          </div>
        </PageRow>
      </PageRows>
      {read?.error !== undefined ? (
        <p data-slot="team-note" data-tone="danger" role="alert">
          {t("team.unreadable", { reason: read.error })}
        </p>
      ) : null}
      {status === undefined && read?.error === undefined ? (
        <p data-slot="team-note">{t("team.loading")}</p>
      ) : null}
      {status !== undefined && state !== "connected" ? (
        <p data-slot="team-note">{t(`team.body.${state}`)}</p>
      ) : null}
      {state === "connected" && groups.length === 0 ? (
        <p data-slot="team-note">{t("team.empty")}</p>
      ) : null}
      {groups.map((group) => (
        <section key={group.name} data-slot="team-vendor" aria-label={group.name}>
          <h3 data-slot="team-vendor-name">{group.name}</h3>
          <PageRows>
            {group.models.map((model) => (
              <PageRow
                key={model.id}
                label={model.name}
                description={t("team.context", { size: contextText(model.contextWindow) })}
              />
            ))}
          </PageRows>
        </section>
      ))}
    </PageGroup>
  );
}
