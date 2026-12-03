import { Button } from "@ui-sdk/react/button";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { agentWord } from "../agent-word.ts";
import type { AgentAuthProblemReason, AgentInfo, LocationConfig, LocationStatus } from "../api.ts";
import {
  AgentSignInDialog,
  accountPrimaryLabel,
  accountSubtitle,
  authErrorText,
  type SignInModalState,
} from "./agent-account-parts.tsx";
import { useAgentSetup } from "./agent-setup.ts";
import { UnavailableBinary } from "./agent-unavailable.tsx";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { LocationScope } from "./location-scope.tsx";
import { PageGroup, PageRow, PageRows } from "./page-layout.tsx";
import { AgentSetupGate, CommandCopyRow, useCopiedFlag } from "./page-primitives.tsx";
import { PlanUsageBars, planRowsOf } from "./plan-usage-bars.tsx";
import { StateBlock } from "./state-block.tsx";
import { AGENT_AUTH_DOT, StatusDot } from "./status.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

export type SubscriptionsSectionProps = {
  harnesses: readonly { id: string; name: string }[];
  knownSetup: RefObject<Record<string, boolean>>;
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  agents: Record<string, AgentInfo[]>;
  locationId: string | undefined;
  onLocationChange: (locationId: string) => void;
  onShowLocations: () => void;
};

export function SubscriptionsSection(props: SubscriptionsSectionProps) {
  return (
    <LocationScope
      locations={props.locations}
      status={props.status}
      locationId={props.locationId}
      onLocationChange={props.onLocationChange}
      onShowLocations={props.onShowLocations}
      knownSetup={props.knownSetup}
    >
      {(location, supportsSetup) =>
        props.harnesses.map((agent) => (
          <SubscriptionGroup
            key={`${location.id}:${agent.id}:${supportsSetup ? "setup" : "legacy"}`}
            agentId={agent.id}
            agentName={agent.name}
            agentInfo={(props.agents[location.id] ?? []).find((a) => a.id === agent.id)}
            location={location}
            supportsSetup={supportsSetup}
          />
        ))
      }
    </LocationScope>
  );
}

function SubscriptionGroup({
  agentId,
  agentName,
  agentInfo,
  location,
  supportsSetup,
}: {
  agentId: string;
  agentName: string;
  agentInfo: AgentInfo | undefined;
  location: LocationConfig;
  supportsSetup: boolean;
}) {
  const { t, date } = useI18n();
  const store = useAppStore();
  const livePlanUsage = useAppState((s) => s.planUsage[location.id]?.[agentId]);
  const hasAgent = agentInfo !== undefined;
  const {
    snapshot,
    loading,
    refreshing,
    loadError,
    read: fetchSetup,
    mounted: mountedRef,
  } = useAgentSetup(location.id, agentId, supportsSetup && hasAgent);
  const [copiedLogin, flashCopied] = useCopiedFlag();
  const [signInDialog, setSignInDialog] = useState<SignInModalState | undefined>();
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const signInSessionRef = useRef(0);
  const activeFlowIdRef = useRef<string | undefined>(undefined);

  const cancelActiveFlow = useCallback(() => {
    signInSessionRef.current += 1;
    const pendingFlow = activeFlowIdRef.current;
    activeFlowIdRef.current = undefined;
    if (pendingFlow !== undefined) void store.cancelAgentAuth(location.id, pendingFlow);
  }, [store, location.id]);

  useEffect(() => () => cancelActiveFlow(), [cancelActiveFlow]);

  const copyLoginCommand = (command: string) => {
    void store.copyText(command).then((ok) => {
      if (!ok) return;
      store.track("agent_setup_command_copied", { agent: agentWord(agentId), kind: "login" });
      flashCopied();
    });
  };

  const beginSignIn = useCallback(async () => {
    const session = ++signInSessionRef.current;
    activeFlowIdRef.current = undefined;
    setSignInDialog({ kind: "starting" });
    const answer = await store.startAgentAuth(location.id, agentId);
    if (!mountedRef.current || signInSessionRef.current !== session) {
      if (answer.started) void store.cancelAgentAuth(location.id, answer.flowId);
      return;
    }
    if (!answer.started) return setSignInDialog({ kind: "error", reason: answer.reason });
    activeFlowIdRef.current = answer.flowId;
    setSignInDialog({
      kind: "active",
      flowId: answer.flowId,
      mode: answer.mode,
      hasUrl: answer.hasUrl,
      ...(answer.host !== undefined ? { host: answer.host } : {}),
      ...(answer.userCode !== undefined ? { userCode: answer.userCode } : {}),
    });
  }, [store, location.id, agentId, mountedRef]);

  const activeFlowId = signInDialog?.kind === "active" ? signInDialog.flowId : undefined;
  const flowCompletion = useAppState((s) =>
    activeFlowId !== undefined
      ? s.agentAuthCompletions[`${location.id}:${activeFlowId}`]
      : undefined,
  );
  useEffect(() => {
    if (flowCompletion === undefined || activeFlowId === undefined) return;
    if (activeFlowIdRef.current === activeFlowId) activeFlowIdRef.current = undefined;
    if (flowCompletion.ok) {
      setSignInDialog(undefined);
      void fetchSetup({ forceRefresh: true, refreshUsage: agentId === "codex" });
    } else if (flowCompletion.reason === "cancelled") {
      setSignInDialog(undefined);
    } else {
      setSignInDialog({
        kind: "error",
        reason: (flowCompletion.reason as AgentAuthProblemReason | undefined) ?? "failed",
      });
    }
  }, [flowCompletion, activeFlowId, fetchSetup, agentId]);

  const binaryReady = snapshot !== undefined && snapshot.binary.problem === undefined;
  const canInAppSignIn =
    binaryReady &&
    (snapshot.auth.state === "signed_out" || snapshot.auth.state === "auth_unknown") &&
    (location.kind === "local"
      ? snapshot.auth.signInModes.length > 0
      : snapshot.auth.signInModes.some((m) => !m.requiresLocalLoopback));
  const canSignOut = binaryReady && snapshot.auth.state === "signed_in" && snapshot.auth.canSignOut;
  const effectivePlanUsage = snapshot?.planUsage ?? livePlanUsage;
  const now = Date.now();
  const retry = () => void fetchSetup({ forceRefresh: true, refreshUsage: true });

  return (
    <PageGroup
      title={agentName}
      action={
        snapshot !== undefined ? (
          <Button data-variant="outline" disabled={refreshing} onClick={retry}>
            {t(
              refreshing
                ? "settings.harness.account.refreshing"
                : "settings.harness.account.refresh",
            )}
          </Button>
        ) : undefined
      }
    >
      {snapshot === undefined ? (
        <AgentSetupGate
          supportsSetup={supportsSetup}
          hasAgent={hasAgent}
          agentName={agentName}
          locationName={location.name}
          loading={loading}
          loadError={loadError}
          onRetry={retry}
        />
      ) : (
        <>
          <UnavailableBinary
            binary={snapshot.binary}
            agentId={agentId}
            agentName={agentName}
            locationName={location.name}
            action={{ label: t("settings.harness.account.refresh"), onAction: retry }}
          />
          {loadError !== undefined ? (
            <StateBlock
              size="inline"
              align="start"
              tone="error"
              title={t("settings.harness.loadFailed", { agent: agentName })}
              reason={loadError}
              action={{ label: t("blank.retry"), onAction: retry }}
            />
          ) : null}
          <PageRows>
            <PageRow
              label={accountPrimaryLabel(snapshot, t)}
              before={<StatusDot {...AGENT_AUTH_DOT[snapshot.auth.state]} />}
              description={accountSubtitle(snapshot, t, date)}
              below={
                snapshot.auth.state === "signed_out" || snapshot.auth.state === "auth_unknown" ? (
                  <CommandCopyRow
                    code={snapshot.auth.loginCommand}
                    copied={copiedLogin}
                    copyLabel={t("settings.harness.account.copyLogin")}
                    onCopy={() => copyLoginCommand(snapshot.auth.loginCommand)}
                  />
                ) : undefined
              }
            >
              {canInAppSignIn ? (
                <Button
                  type="button"
                  data-variant="solid"
                  disabled={signInDialog?.kind === "starting"}
                  onClick={() => void beginSignIn()}
                >
                  {t("settings.harness.account.signIn")}
                </Button>
              ) : null}
              {canSignOut ? (
                <Button
                  type="button"
                  data-variant="outline"
                  onClick={() => setConfirmSignOut(true)}
                >
                  {t("settings.harness.account.signOut")}
                </Button>
              ) : null}
            </PageRow>
          </PageRows>

          <AgentSignInDialog
            state={signInDialog}
            agentName={agentName}
            locationName={location.name}
            loginCommand={snapshot.auth.loginCommand}
            copiedLogin={copiedLogin}
            onCopyLogin={() => copyLoginCommand(snapshot.auth.loginCommand)}
            onOpenBrowser={(flowId) => store.openAgentAuthUrl(location.id, flowId)}
            onSubmitCode={(flowId, code) => store.submitAgentAuth(location.id, flowId, code)}
            onRetry={() => void beginSignIn()}
            onClose={() => {
              cancelActiveFlow();
              setSignInDialog(undefined);
            }}
          />

          <ConfirmDialog
            open={confirmSignOut}
            onOpenChange={setConfirmSignOut}
            title={t("settings.harness.auth.signOutTitle", { agent: agentName })}
            description={t("settings.harness.auth.signOutDescription", {
              agent: agentName,
              location: location.name,
            })}
            confirmLabel={t("settings.harness.account.signOut")}
            destructive
            onConfirm={async () => {
              const answer = await store.logoutAgent(location.id, agentId);
              if (!answer.ok) return authErrorText(answer.reason, t);
              void fetchSetup({ forceRefresh: true });
              return undefined;
            }}
          />

          {planRowsOf(effectivePlanUsage, now).length > 0 ? (
            <div data-slot="harness-usage">
              <PlanUsageBars plan={effectivePlanUsage} showHeading={false} now={now} />
            </div>
          ) : snapshot.auth.state === "signed_in" && agentId === "claude" ? (
            <p data-slot="hint">{t("settings.harness.account.usagePassiveHint")}</p>
          ) : null}
        </>
      )}
    </PageGroup>
  );
}
