import { Button } from "@ui-sdk/react/button";
import { useState } from "react";
import type { SessionSummary, UpdateState } from "../api.ts";
import type { Translator } from "../i18n.ts";
import { AppNotice } from "./app-notice.tsx";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, DownloadIcon, ErrorCircleIcon, RefreshIcon, WarningIcon } from "./icons.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

const megabytes = (bytes: number, total: number): string =>
  (bytes / 1e6).toFixed(total < 10e6 ? 1 : 0);

export const updateLine = (update: UpdateState, t: Translator["t"]): string => {
  switch (update.kind) {
    case "checking":
      return t("update.checking");
    case "up-to-date":
      return t("update.upToDate");
    case "available":
      return t("update.available", { version: update.version });
    case "downloading":
      return t(update.how === "difference" ? "update.downloadingChanges" : "update.downloading", {
        version: update.version,
        received: megabytes(update.received, update.total),
        total: megabytes(update.total, update.total),
      });
    case "installing":
      return t("update.installing", { version: update.version });
    case "error":
      return update.message;
    case "disabled":
      return update.reason;
    case "idle":
      return "";
  }
};

export function UpdateNotice() {
  const store = useAppStore();
  const { t } = useI18n();
  const update = useAppState((s) => s.update);
  const [confirming, setConfirming] = useState(false);
  const deferred = useAppState((s) => s.updateDeferred);
  const check = useAppState((s) => s.updateCheck);
  if (check !== undefined && (update === undefined || !updateNoticed(update, deferred))) {
    return (
      <AppNotice
        tone={check === "failed" ? "error" : "info"}
        busy={check === "checking"}
        icon={
          check === "checking" ? (
            <RefreshIcon />
          ) : check === "failed" ? (
            <ErrorCircleIcon />
          ) : (
            <CheckIcon />
          )
        }
        text={
          check === "checking"
            ? t("update.checking")
            : check === "failed"
              ? update?.kind === "error"
                ? t("update.checkFailedReason", { reason: update.message })
                : t("update.checkFailed")
              : t("update.upToDateNow")
        }
      />
    );
  }
  if (update === undefined || !updateNoticed(update, deferred)) return null;
  const busy = update.kind === "downloading" || update.kind === "installing";
  const failedInstall = update.kind === "error";
  const version = versionOf(update);
  let icon = <DownloadIcon />;
  if (busy) icon = <RefreshIcon />;
  if (failedInstall) icon = <ErrorCircleIcon />;
  return (
    <>
      <AppNotice
        tone={failedInstall ? "error" : "info"}
        busy={busy}
        icon={icon}
        text={
          failedInstall
            ? t("update.failed", { version, reason: updateLine(update, t) })
            : updateLine(update, t)
        }
        {...(update.kind === "available"
          ? { onDismiss: () => store.deferUpdate(version), dismissLabel: t("update.dismiss") }
          : {})}
        actions={
          busy ? null : (
            <Button data-variant="outline" onClick={() => setConfirming(true)}>
              {t(failedInstall ? "update.tryAgain" : "update.install")}
            </Button>
          )
        }
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("update.confirmTitle", { version })}
        description={t("update.confirmDescription")}
        confirmLabel={t("update.install")}
        onConfirm={() => store.installUpdate()}
      />
    </>
  );
}

export function InterfaceNotice() {
  const store = useAppStore();
  const { t } = useI18n();
  const ready = useAppState((s) => s.interface?.ready);
  const replacing = useAppState(
    (s) => s.update?.kind === "downloading" || s.update?.kind === "installing",
  );
  if (ready === undefined || replacing) return null;
  return (
    <AppNotice
      tone="info"
      icon={<RefreshIcon />}
      text={t("interface.ready")}
      actions={
        <Button data-variant="outline" onClick={() => void store.applyInterfaceUpdate()}>
          {t("interface.reload")}
        </Button>
      }
    />
  );
}

const versionOf = (update: UpdateState): string =>
  "version" in update && typeof update.version === "string" ? update.version : "";

export const updateNoticed = (update: UpdateState, deferred: string | undefined): boolean =>
  (update.kind === "available" && update.version !== deferred) ||
  update.kind === "downloading" ||
  update.kind === "installing" ||
  (update.kind === "error" && update.version !== undefined);

export const workingSessions = (
  sessions: readonly SessionSummary[] | undefined,
): SessionSummary[] =>
  (sessions ?? []).filter(
    (s) => s.state === "running" || s.state === "requires_action" || (s.background ?? 0) > 0,
  );

export function DaemonNotice({ locationId }: { locationId: string }) {
  const store = useAppStore();
  const { t } = useI18n();
  const daemon = useAppState((s) => s.status[locationId]?.daemon);
  const name = useAppState((s) => s.locations.find((e) => e.id === locationId)?.name);
  const incompatible = useAppState((s) => s.status[locationId]?.incompatible);
  const sessions = useAppState((s) => s.sessions[locationId]);
  const [confirming, setConfirming] = useState(false);
  const upgrade = daemon?.upgrade;
  const location = name ?? locationId;
  if (incompatible !== undefined) {
    const said = {
      location,
      supported: incompatible.supported.join(", "),
      requested: incompatible.requested,
    };
    return (
      <AppNotice
        tone="error"
        icon={<ErrorCircleIcon />}
        text={t(
          incompatible.with === "daemon"
            ? "daemon.protocolOlder"
            : incompatible.with === "app"
              ? "daemon.protocolNewer"
              : "daemon.protocolOther",
          said,
        )}
        command={incompatible.command}
        commandLabel={t("daemon.byHand", { location })}
      />
    );
  }
  if (daemon === undefined || upgrade === undefined) return null;
  const failed = upgrade.error !== undefined;
  const waiting = upgrade.waiting === true && !failed;
  const working = workingSessions(sessions);
  const named = working.map((s) => s.title || t("daemon.untitled")).join(", ");
  return (
    <>
      <AppNotice
        tone={failed ? "error" : "warning"}
        busy={upgrade.running === true}
        icon={
          failed ? (
            <ErrorCircleIcon />
          ) : upgrade.running === true ? (
            <RefreshIcon />
          ) : (
            <WarningIcon />
          )
        }
        text={
          failed
            ? t("daemon.failed", { location, error: upgrade.error ?? "" })
            : waiting
              ? t("daemon.waiting", { location, to: upgrade.to })
              : t("daemon.tooOld", { location, version: daemon.version })
        }
        command={failed ? upgrade.command : undefined}
        commandLabel={t("daemon.byHand", { location })}
        actions={
          <Button
            data-variant="outline"
            disabled={upgrade.running === true}
            onClick={() => setConfirming(true)}
          >
            {upgrade.running === true
              ? t("daemon.updating")
              : failed
                ? t("daemon.tryAgain")
                : waiting
                  ? t("daemon.updateNow")
                  : t("daemon.update", { to: upgrade.to })}
          </Button>
        }
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("daemon.confirmTitle", { location, to: upgrade.to })}
        description={
          working.length > 0
            ? t("daemon.confirmBusy", { sessions: named })
            : t("daemon.confirmBody", { location })
        }
        {...(working.length > 0
          ? waiting
            ? {
                confirmLabel: t("daemon.confirmNow"),
                destructive: true,
                onConfirm: () => store.upgradeDaemon(locationId, "now"),
              }
            : {
                confirmLabel: t("daemon.confirmLater"),
                onConfirm: () => store.upgradeDaemon(locationId, "later"),
                alternative: {
                  label: t("daemon.confirmNow"),
                  destructive: true,
                  onConfirm: () => store.upgradeDaemon(locationId, "now"),
                },
              }
          : {
              confirmLabel: t("daemon.confirm"),
              onConfirm: () => store.upgradeDaemon(locationId, waiting ? "now" : undefined),
            })}
      />
    </>
  );
}
