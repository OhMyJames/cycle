import { Button } from "@ui-sdk/react/button";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LoopPendingPermission,
  LoopPermissionDecision,
  LoopProjectChatFailure,
  LoopSessionEntry,
} from "../api.ts";
import { contextOf } from "../model/conversation.ts";
import { viewKey } from "../store/index.ts";
import { PendingRequest } from "./app-main.tsx";
import { useMarkRead } from "./app-navigation.ts";
import { Composer } from "./composer.tsx";
import { mergeConfigSchema } from "./config-form.tsx";
import { ContinueNotice } from "./continue-hint.tsx";
import { ConversationView } from "./conversation.tsx";
import { DocMarkdown } from "./doc-markdown.tsx";
import { useI18n } from "./i18n.tsx";
import { CloseIcon, ExpandIcon, RefreshIcon, WarningIcon } from "./icons.tsx";
import {
  applyLoopSessionAnswer,
  applyPermissionAnswerResult,
  beginPermissionAnswer,
  initialLoopSessionState,
  type LoopGatewaySessionState,
  loopSessionMode,
  permissionActionsFor,
  permissionStatusOf,
} from "./loop-session-state.ts";
import { SessionNotices } from "./notice-line.tsx";
import { ESCAPE_SHORTCUT, Segments } from "./page-primitives.tsx";
import { currentPlan } from "./plan.tsx";
import { SessionScopeProvider } from "./session-scope.tsx";
import { sessionTitle } from "./sidebar.tsx";
import { StateBlock } from "./state-block.tsx";
import { MARK_STYLE, MARK_WORD, StatusDot } from "./status.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

function GatewaySessionEntryRow({ entry }: { entry: LoopSessionEntry }) {
  const { t } = useI18n();
  if (entry.kind === "user") {
    return (
      <li data-slot="loop-session-entry" data-kind="user">
        <span data-slot="loop-session-entry-label">{t("loop.session.entry.user")}</span>
        <div data-slot="loop-session-user-bubble">{entry.text}</div>
      </li>
    );
  }
  if (entry.kind === "assistant") {
    return (
      <li data-slot="loop-session-entry" data-kind="assistant">
        <DocMarkdown source={entry.text} />
      </li>
    );
  }
  if (entry.kind === "thought") {
    return (
      <li data-slot="loop-session-entry" data-kind="thought">
        <span data-slot="loop-session-entry-label">{t("loop.session.entry.thought")}</span>
        <p data-slot="loop-session-thought">{entry.text}</p>
      </li>
    );
  }
  if (entry.kind === "tool") {
    const heading = entry.title ?? entry.toolKind ?? t("loop.session.entry.tool");
    return (
      <li data-slot="loop-session-entry" data-kind="tool">
        <div data-slot="loop-session-tool-head">
          <span data-slot="loop-session-tool-title">{heading}</span>
          {entry.status !== undefined && entry.status !== "" ? (
            <span data-slot="loop-session-tool-status">{entry.status}</span>
          ) : null}
        </div>
        {entry.text !== "" ? <pre data-slot="loop-session-tool-text">{entry.text}</pre> : null}
      </li>
    );
  }
  return (
    <li data-slot="loop-session-entry" data-kind="notice">
      <p data-slot="loop-session-notice">{entry.text}</p>
    </li>
  );
}

function GatewayPermissionCard({
  permission,
  state,
  onAnswer,
}: {
  permission: LoopPendingPermission;
  state: LoopGatewaySessionState;
  onAnswer: (requestId: string, decision: LoopPermissionDecision) => void;
}) {
  const { t } = useI18n();
  const status = permissionStatusOf(state, permission.requestId);
  const { canAnswer, showButtons } = permissionActionsFor(status);
  const meta = [
    t("loop.session.permission.tool", { tool: permission.tool }),
    ...(permission.role !== undefined && permission.role !== ""
      ? [t("loop.session.permission.role", { role: permission.role })]
      : []),
  ].join(" · ");

  return (
    <section data-slot="permission" data-kind="loop-permission" aria-label={permission.title}>
      <div data-slot="permission-title">
        <WarningIcon size={16} aria-hidden="true" />
        <span>{permission.title}</span>
      </div>
      <p data-slot="permission-purpose">{meta}</p>
      {permission.command !== undefined && permission.command !== "" ? (
        <pre data-slot="permission-detail" data-kind="command">
          {permission.command}
        </pre>
      ) : null}
      {status.kind === "responding" ? (
        <p data-slot="loop-permission-status" role="status" aria-live="polite">
          {t(
            status.decision === "approve"
              ? "loop.session.permission.approving"
              : "loop.session.permission.denying",
          )}
        </p>
      ) : status.kind === "answered" ? (
        <p
          data-slot="loop-permission-status"
          data-tone={status.decision === "approve" ? "ok" : "neutral"}
          role="status"
        >
          {t(
            status.decision === "approve"
              ? "loop.session.permission.approved"
              : "loop.session.permission.denied",
          )}
        </p>
      ) : status.kind === "already_answered" ? (
        <div data-slot="loop-permission-status" data-tone="warning" role="status">
          <p>{t("loop.session.permission.already_answered")}</p>
          {status.message !== undefined && status.message !== "" ? (
            <pre data-slot="loop-permission-detail-note">{status.message}</pre>
          ) : null}
        </div>
      ) : status.kind === "failed" ? (
        <div data-slot="loop-permission-error" role="alert">
          <p>{t(`loop.session.permission.fail.${status.reason}`)}</p>
          {status.message !== undefined && status.message !== "" ? (
            <pre data-slot="loop-permission-detail-note">{status.message}</pre>
          ) : null}
        </div>
      ) : null}
      {showButtons ? (
        <div data-slot="permission-actions" data-kind="loop-permission-actions">
          <Button
            data-variant="solid"
            data-kind="loop-permission-approve"
            disabled={!canAnswer}
            onClick={() => onAnswer(permission.requestId, "approve")}
          >
            {t("loop.session.permission.approve")}
          </Button>
          <Button
            data-variant="outline"
            data-kind="loop-permission-deny"
            disabled={!canAnswer}
            onClick={() => onAnswer(permission.requestId, "deny")}
          >
            {t("loop.session.permission.deny")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export function LoopGatewaySessionView({
  title,
  state,
  closeLabel,
  subheader,
  refreshing = false,
  onAnswer,
  onRefresh,
  onClose,
}: {
  title: string;
  state: LoopGatewaySessionState;
  closeLabel?: string | undefined;
  subheader?: ReactNode;
  refreshing?: boolean;
  onAnswer: (requestId: string, decision: LoopPermissionDecision) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const mark =
    state.kind !== "ready"
      ? undefined
      : state.pendingPermissions.length > 0 || state.state === "waiting"
        ? "needs-you"
        : state.state === "active"
          ? "running"
          : undefined;

  return (
    <>
      <header data-slot="loop-session-panel-head">
        <div data-slot="loop-session-panel-heading">
          {mark !== undefined ? (
            <>
              <StatusDot {...MARK_STYLE[mark]} />
              <span data-slot="visually-hidden">{t(MARK_WORD[mark])}</span>
            </>
          ) : null}
          <h2 data-slot="loop-session-panel-title" title={title}>
            {title}
          </h2>
        </div>
        <div data-slot="row">
          <Tip label={t("loop.session.refresh")} side="bottom">
            <Button
              data-variant="ghost"
              data-kind="panel-toggle"
              aria-disabled={refreshing || state.kind === "loading" || undefined}
              onClick={() => {
                if (!refreshing && state.kind !== "loading") onRefresh();
              }}
            >
              <RefreshIcon />
            </Button>
          </Tip>
          <Tip
            label={closeLabel ?? t("loop.timeline.closeSession")}
            shortcut={ESCAPE_SHORTCUT}
            side="bottom"
          >
            <Button data-variant="ghost" data-kind="panel-toggle" onClick={onClose}>
              <CloseIcon />
            </Button>
          </Tip>
        </div>
      </header>
      {subheader}
      {state.kind === "loading" ? (
        <div data-slot="loop-session-panel-state">
          <StateBlock tone="loading" title={t("conversation.loading")} />
        </div>
      ) : state.kind === "error" ? (
        <div data-slot="loop-session-panel-state">
          <StateBlock
            tone={
              state.reason === "executor_offline" ||
              state.reason === "no_server" ||
              state.reason === "unreachable"
                ? "away"
                : "error"
            }
            title={t("loop.session.loadFail.title")}
            body={t(`loop.session.loadFail.${state.reason}`)}
            reason={state.message}
            action={{ label: t("loop.session.refresh"), onAction: onRefresh }}
          />
        </div>
      ) : (
        <>
          {state.refreshError !== undefined ? (
            <div data-slot="loop-session-refresh-error" role="alert">
              <div data-slot="loop-session-refresh-error-body">
                <WarningIcon size={16} aria-hidden="true" />
                <div data-slot="loop-session-refresh-error-text">
                  <p>{t(`loop.session.loadFail.${state.refreshError.reason}`)}</p>
                  {state.refreshError.message !== undefined && state.refreshError.message !== "" ? (
                    <span data-slot="loop-session-refresh-error-detail">
                      {state.refreshError.message}
                    </span>
                  ) : null}
                </div>
              </div>
              <Button
                data-variant="ghost"
                data-size="sm"
                aria-disabled={refreshing || undefined}
                onClick={() => {
                  if (!refreshing) onRefresh();
                }}
              >
                {t("loop.session.refresh")}
              </Button>
            </div>
          ) : null}
          {state.entries.length === 0 ? (
            <div data-slot="loop-session-panel-state">
              <StateBlock
                tone="empty"
                title={t("loop.session.empty.title")}
                body={t("loop.session.empty.body")}
                action={{ label: t("loop.session.refresh"), onAction: onRefresh }}
              />
            </div>
          ) : (
            <div data-slot="loop-session-transcript">
              {state.truncated ? (
                <p data-slot="loop-session-truncated" role="status">
                  {t("loop.session.truncated")}
                </p>
              ) : null}
              <ol data-slot="loop-session-entries">
                {state.entries.map((entry) => (
                  <GatewaySessionEntryRow key={entry.seq} entry={entry} />
                ))}
              </ol>
            </div>
          )}
          {state.pendingPermissions.length > 0 ? (
            <section data-slot="permissions" aria-label={t("loop.session.permission.region")}>
              {state.pendingPermissions.map((perm) => (
                <GatewayPermissionCard
                  key={perm.requestId}
                  permission={perm}
                  state={state}
                  onAnswer={onAnswer}
                />
              ))}
            </section>
          ) : null}
          <footer data-slot="loop-session-footer">
            <span data-slot="loop-session-state-tag" data-state={state.state}>
              {t(`loop.session.state.${state.state}`)}
            </span>
            <span data-slot="loop-session-readonly-hint">{t("loop.session.readOnlyHint")}</span>
          </footer>
        </>
      )}
    </>
  );
}

const LOOP_SESSION_POLL_MS = 3_000;

function GatewayLoopSessionPanel({
  projectKey,
  sessionId,
  title,
  closeLabel,
  subheader,
  onClose,
}: {
  projectKey: string;
  sessionId: string;
  title: string;
  closeLabel?: string | undefined;
  subheader?: ReactNode;
  onClose: () => void;
}) {
  const store = useAppStore();
  const [state, setState] = useState<LoopGatewaySessionState>(initialLoopSessionState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const inFlightAnswersRef = useRef(new Set<string>());
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const loadReq = useRef(0);
  const activeKey = `${projectKey}:${sessionId}`;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  const load = useCallback(
    (reset: boolean, background = false) => {
      const req = ++loadReq.current;
      if (reset) setState(initialLoopSessionState());
      refreshingRef.current = true;
      setRefreshing(true);
      void store
        .readLoopSession(projectKey, sessionId, background ? { background: true } : undefined)
        .then((answer) => {
          if (loadReq.current !== req) return;
          refreshingRef.current = false;
          setRefreshing(false);
          setState((prev) => applyLoopSessionAnswer(prev, answer));
        });
    },
    [store, projectKey, sessionId],
  );

  useEffect(() => {
    load(true);
    return () => {
      loadReq.current += 1;
      refreshingRef.current = false;
    };
  }, [load]);

  const shouldPoll =
    state.kind === "ready" && (state.state === "active" || state.state === "waiting");

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      if (!refreshingRef.current) load(false, true);
    }, LOOP_SESSION_POLL_MS);
    return () => clearInterval(timer);
  }, [shouldPoll, load]);

  const handleAnswer = useCallback(
    (requestId: string, decision: LoopPermissionDecision) => {
      const targetKey = activeKeyRef.current;
      const answerKey = `${targetKey}:${requestId}`;
      if (inFlightAnswersRef.current.has(answerKey)) return;
      if (beginPermissionAnswer(stateRef.current, requestId, decision) === stateRef.current) return;
      inFlightAnswersRef.current.add(answerKey);
      setState((prev) => beginPermissionAnswer(prev, requestId, decision));
      void store
        .answerLoopPermission(projectKey, sessionId, requestId, decision)
        .then((result) => {
          if (activeKeyRef.current !== targetKey) return;
          setState((prev) => applyPermissionAnswerResult(prev, requestId, decision, result));
          if (
            result.kind === "ok" ||
            (result.kind === "failed" && result.reason === "already_answered")
          ) {
            void store.loadLoopNotices(projectKey);
            load(false, true);
          }
        })
        .finally(() => {
          inFlightAnswersRef.current.delete(answerKey);
        });
    },
    [store, projectKey, sessionId, load],
  );

  return (
    <LoopGatewaySessionView
      title={title}
      state={state}
      closeLabel={closeLabel}
      subheader={subheader}
      refreshing={refreshing}
      onAnswer={handleAnswer}
      onRefresh={() => load(state.kind !== "ready")}
      onClose={onClose}
    />
  );
}

export function LoopSessionPanel({
  projectKey,
  locationId,
  sessionId,
  title: titleOverride,
  closeLabel,
  subheader,
  allowMissingSession = false,
  onClose,
  onOpenFull,
  onOpenTicket,
}: {
  projectKey?: string | undefined;
  locationId?: string | undefined;
  sessionId: string;
  title?: string | undefined;
  closeLabel?: string | undefined;
  subheader?: ReactNode;
  allowMissingSession?: boolean | undefined;
  onClose: () => void;
  onOpenFull?: (() => void) | undefined;
  onOpenTicket?: ((projectKey: string, ticketKey: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const status = useAppState((s) => s.status);
  const session = useAppState((s) =>
    locationId !== undefined
      ? s.sessions[locationId]?.find((x) => x.sessionId === sessionId)
      : undefined,
  );
  const agents = useAppState((s) => (locationId !== undefined ? s.agents[locationId] : undefined));
  const key = locationId !== undefined ? viewKey(locationId, sessionId) : "";
  const view = useAppState((s) => (key !== "" ? s.views[key] : undefined));
  const planUsage = useAppState((s) =>
    locationId !== undefined && session !== undefined
      ? s.planUsage[locationId]?.[session.agent]
      : undefined,
  );
  const [sent, setSent] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const connected = locationId !== undefined && status[locationId]?.state === "connected";
  const mode = loopSessionMode({
    projectKey,
    locationId,
    connected,
    hasDirectSession: session !== undefined,
    allowMissingSession,
  });
  const agent = agents?.find((a) => a.id === session?.agent);
  const canOpenDirect =
    mode === "direct" &&
    locationId !== undefined &&
    connected &&
    (session !== undefined || allowMissingSession);
  useMarkRead(mode === "direct" ? session : undefined, status, true);

  useEffect(() => {
    void retryCount;
    if (!canOpenDirect || locationId === undefined) return;
    setLoadFailed(false);
    let live = true;
    void store.openSessionView(locationId, sessionId).then((ok) => {
      if (live && !ok) setLoadFailed(true);
    });
    return () => {
      live = false;
    };
  }, [canOpenDirect, store, locationId, sessionId, retryCount]);

  const sessionSchema = useMemo(
    () =>
      agent ? mergeConfigSchema(agent.configSchema, view?.conversation.configOptions) : undefined,
    [agent, view?.conversation.configOptions],
  );
  const conversation = view?.conversation;
  const counted = conversation ? contextOf(conversation) : undefined;
  const context = useMemo(
    () =>
      conversation !== undefined
        ? {
            usage: counted?.usage,
            compactions: counted?.compactions ?? 0,
            compacting: counted?.compacting ?? false,
          }
        : undefined,
    [conversation, counted?.usage, counted?.compactions, counted?.compacting],
  );
  const activity = view?.permissions.length ? "requires_action" : (conversation?.status ?? "idle");
  const plan = view ? currentPlan(view.conversation) : undefined;
  const scope = useMemo(
    () => ({ locationId: locationId ?? "", sessionId, hasSidePanel: false }),
    [locationId, sessionId],
  );
  const target = useMemo(
    () => (locationId !== undefined ? { locationId, sessionId } : undefined),
    [locationId, sessionId],
  );
  const title =
    titleOverride ?? (session ? sessionTitle(session) : t("loop.timeline.sessionPanel"));

  if (mode === "gateway" && projectKey !== undefined) {
    return (
      <GatewayLoopSessionPanel
        projectKey={projectKey}
        sessionId={sessionId}
        title={title}
        closeLabel={closeLabel}
        subheader={subheader}
        onClose={onClose}
      />
    );
  }

  const mark =
    activity === "requires_action" ? "needs-you" : activity !== "idle" ? "running" : undefined;

  return (
    <SessionScopeProvider value={scope}>
      <header data-slot="loop-session-panel-head">
        <div data-slot="loop-session-panel-heading">
          {mark !== undefined ? (
            <>
              <StatusDot {...MARK_STYLE[mark]} />
              <span data-slot="visually-hidden">{t(MARK_WORD[mark])}</span>
            </>
          ) : null}
          <h2 data-slot="loop-session-panel-title" title={title}>
            {title}
          </h2>
        </div>
        <div data-slot="row">
          {session !== undefined && onOpenFull !== undefined ? (
            <Tip label={t("loop.timeline.openFullSession")} side="bottom">
              <Button data-variant="ghost" data-kind="panel-toggle" onClick={onOpenFull}>
                <ExpandIcon />
              </Button>
            </Tip>
          ) : null}
          <Tip
            label={closeLabel ?? t("loop.timeline.closeSession")}
            shortcut={ESCAPE_SHORTCUT}
            side="bottom"
          >
            <Button data-variant="ghost" data-kind="panel-toggle" onClick={onClose}>
              <CloseIcon />
            </Button>
          </Tip>
        </div>
      </header>
      {subheader}
      {locationId !== undefined ? (
        <SessionNotices
          locationId={locationId}
          shows={view ? "session" : "nothing"}
          errors={false}
        />
      ) : null}
      {view !== undefined && locationId !== undefined ? (
        <>
          <ContinueNotice
            key={`continue:${key}`}
            locationId={locationId}
            sessionId={sessionId}
            sessionKey={key}
            idle={activity === "idle"}
            connected={connected}
            context={context}
          />
          <ConversationView
            key={key}
            sessionKey={key}
            follow={sent}
            conversation={view.conversation}
            loading={view.loading}
            awaitingApproval={activity === "requires_action"}
            onOpenTicket={onOpenTicket}
          />
          <PendingRequest
            permissions={view.permissions}
            conversation={conversation}
            connected={connected}
          />
          <Composer
            key={`composer:${key}`}
            locationId={locationId}
            sessionId={sessionId}
            sessionKey={key}
            canAttach={agent?.promptCapabilities?.image != null}
            canAttachFiles={agent?.promptCapabilities?.embeddedContext != null}
            settings={
              sessionSchema !== undefined && session !== undefined
                ? { schema: sessionSchema, value: session.config ?? {}, live: true }
                : undefined
            }
            onSetting={(k, v) => target !== undefined && store.setSessionConfig(k, v, target)}
            canSteer={agent?.steer === true}
            enabled={!view.loading}
            connected={connected}
            activity={activity}
            plan={plan}
            context={context}
            planUsage={planUsage}
            onSent={() => setSent((n) => n + 1)}
          />
        </>
      ) : (
        <div data-slot="loop-session-panel-state">
          {session === undefined && !allowMissingSession ? (
            <StateBlock tone="empty" title={t("loop.run.sessionMissing")} />
          ) : !connected && locationId !== undefined ? (
            <StateBlock
              tone="away"
              title={t("location.notConnected")}
              action={{
                label: t("location.connectAgain"),
                onAction: () => void store.connectLocation(locationId),
              }}
            />
          ) : loadFailed ? (
            <StateBlock
              tone="error"
              title={t("loop.timeline.sessionFailed")}
              action={{ label: t("loop.reload"), onAction: () => setRetryCount((n) => n + 1) }}
            />
          ) : (
            <StateBlock tone="loading" title={t("conversation.loading")} />
          )}
        </div>
      )}
    </SessionScopeProvider>
  );
}

export type ProjectChatPanelState =
  | { kind: "loading" }
  | { kind: "ready"; locationId: string; sessionId: string }
  | {
      kind: "failed";
      reason: LoopProjectChatFailure;
      orphan?: { locationId: string; sessionId: string } | undefined;
    };

export type TicketChatPanelItem = {
  identifier: string;
  locationId: string;
  sessionId: string;
};

export function LoopBoardChatPanel({
  active,
  project,
  ticket,
  onSwitch,
  onClose,
  onRetryProject,
  onOpenProjectOrphan,
  onOpenFull,
  onOpenTicket,
}: {
  active: "project" | "ticket";
  project?: ProjectChatPanelState | undefined;
  ticket?: TicketChatPanelItem | undefined;
  onSwitch: (next: "project" | "ticket") => void;
  onClose: () => void;
  onRetryProject: () => void;
  onOpenProjectOrphan: (locationId: string, sessionId: string) => void;
  onOpenFull: (locationId: string, sessionId: string) => void;
  onOpenTicket: (projectKey: string, ticketKey: string) => void;
}) {
  const { t } = useI18n();
  const switcher =
    ticket !== undefined ? (
      <div data-slot="loop-chat-panel-tabs">
        <Segments
          kind="loop-chat-switch"
          ariaLabel={t("loop.chatPanel.switch")}
          value={active}
          onChange={onSwitch}
          items={[
            { value: "project", content: t("loop.projectChat.title") },
            { value: "ticket", content: ticket.identifier },
          ]}
        />
      </div>
    ) : null;

  if (active === "ticket" && ticket !== undefined) {
    return (
      <LoopSessionPanel
        locationId={ticket.locationId}
        sessionId={ticket.sessionId}
        title={t("loop.ticketChat.title", { id: ticket.identifier })}
        closeLabel={t("loop.ticketChat.close")}
        subheader={switcher}
        allowMissingSession
        onClose={onClose}
        onOpenFull={() => onOpenFull(ticket.locationId, ticket.sessionId)}
        onOpenTicket={onOpenTicket}
      />
    );
  }

  const state: ProjectChatPanelState = project ?? { kind: "loading" };
  if (state.kind === "ready") {
    return (
      <LoopSessionPanel
        locationId={state.locationId}
        sessionId={state.sessionId}
        title={t("loop.projectChat.title")}
        closeLabel={t("loop.projectChat.close")}
        subheader={switcher}
        allowMissingSession
        onClose={onClose}
        onOpenFull={() => onOpenFull(state.locationId, state.sessionId)}
        onOpenTicket={onOpenTicket}
      />
    );
  }
  const orphan = state.kind === "failed" ? state.orphan : undefined;
  return (
    <>
      <header data-slot="loop-session-panel-head">
        <div data-slot="loop-session-panel-heading">
          <h2 data-slot="loop-session-panel-title" title={t("loop.projectChat.title")}>
            {t("loop.projectChat.title")}
          </h2>
        </div>
        <div data-slot="row">
          <Tip label={t("loop.projectChat.close")} shortcut={ESCAPE_SHORTCUT} side="bottom">
            <Button data-variant="ghost" data-kind="panel-toggle" onClick={onClose}>
              <CloseIcon />
            </Button>
          </Tip>
        </div>
      </header>
      {switcher}
      <div data-slot="loop-session-panel-state">
        {state.kind === "loading" ? (
          <StateBlock tone="loading" title={t("loop.projectChat.opening")} />
        ) : (
          <StateBlock
            tone="error"
            title={t("loop.projectChat.failedTitle")}
            body={t(`loop.chat.fail.${state.reason}`)}
            action={
              orphan !== undefined
                ? {
                    label: t("loop.chat.openMade"),
                    onAction: () => onOpenProjectOrphan(orphan.locationId, orphan.sessionId),
                  }
                : { label: t("loop.projectChat.retry"), onAction: onRetryProject }
            }
          />
        )}
      </div>
    </>
  );
}
