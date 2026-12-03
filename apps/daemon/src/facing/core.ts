import type {
  AgentApp,
  NewSessionRequest,
  NewSessionResponse,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentDefinition } from "@cycle/harness";
import type {
  AgentAuthMode,
  AgentAuthStartResult,
  AgentRuntimePatchValue,
  AgentSetupSnapshot,
  DaemonUpdateState,
  PlanUsage,
  QueueReason,
} from "@cycle/protocol";
import type { z } from "zod";
import { type CycleHandler, onCycle } from "../acp.ts";
import type { AgentLink } from "../agent-link.ts";
import type { Clients } from "../clients.ts";
import type { ConnectorService } from "../connectors/service.ts";
import type { AgentDefaults } from "../db.ts";
import type { Docs } from "../docs.ts";
import type { GatewayCredentialStore } from "../gateway.ts";
import type { SessionEntry, SessionIndex } from "../index-file.ts";
import type { LogStore, NewRecord } from "../log/types.ts";
import type { Logger } from "../logger.ts";
import type { AgentOptionsCache } from "../options-cache.ts";
import type { PluginService } from "../plugins.ts";
import type { ModelProviders } from "../providers.ts";
import type { Attachment, ClientConn, Pending, Session } from "../session.ts";
import type { AgentHome, CacheRemovals } from "../storage.ts";
import type { Terminals } from "../terminals.ts";
import type { FolderTrust } from "../trust-file.ts";
import type { TurnScheduler } from "../turn-scheduler.ts";
import type { WorktreeExecTracker } from "../worktree-exec.ts";

export type Core = {
  readonly version: string;
  readonly dataDir: string;
  readonly agentHomes: () => AgentHome[];
  readonly cacheRemovals: CacheRemovals;
  readonly log: Logger;
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly store: LogStore;
  readonly customStore: boolean;
  readonly index: SessionIndex;
  readonly sessions: Map<string, Session>;
  readonly defaults: AgentDefaults;
  readonly optionsCache: AgentOptionsCache;
  readonly trust: FolderTrust;
  readonly docs: Docs;
  readonly providers: ModelProviders;
  readonly gateway: GatewayCredentialStore;
  readonly connectors: ConnectorService;
  readonly plugins: PluginService;
  readonly terminals: Terminals;
  readonly worktreeExec: WorktreeExecTracker;
  readonly clients: Clients;
  readonly planUsage: ReadonlyMap<string, PlanUsage>;
  updateState(): DaemonUpdateState;
  now(): number;

  definition(id: string): AgentDefinition;
  session(sessionId: string): Promise<Session>;
  isLoading(sessionId: string): boolean;
  cwdOf(sessionId: string): string;
  watch(session: Session): void;
  startAgent(
    session: Session,
    create: NewSessionRequest,
  ): Promise<{ link: AgentLink; created: NewSessionResponse | undefined; generation: number }>;
  publishSession(session: Session, generation: number): void;
  ensureAgent(session: Session): Promise<AgentLink>;
  letGoOfOldestAhead(keep: Session): void;
  restartIfStale(session: Session): void;
  applyTrust(folder: string): Promise<void>;
  write(session: Session, record: NewRecord): Promise<boolean>;
  remember(session: Session, patch: Partial<SessionEntry>, announce?: boolean): void;
  changed(): void;

  readonly turns: Pick<TurnScheduler, "submit" | "dequeue" | "docFailures">;
  returnQueue(session: Session, reason: QueueReason, force?: boolean): void;
  draining(): boolean;
  returnStale(session: Session): void;
  offerReturn(session: Session): void;
  ackReturn(session: Session, conn: ClientConn, id: string): Promise<boolean>;

  offer(session: Session, pending: Pending, attachment: Attachment): void;
  settle(session: Session, pending: Pending, outcome: unknown, by?: Attachment): void;

  readAgentSetup(params: {
    agent: string;
    refreshUsage?: boolean | undefined;
    forceRefresh?: boolean | undefined;
  }): Promise<AgentSetupSnapshot>;
  setAgentRuntime(params: {
    agent: string;
    patch: Record<string, AgentRuntimePatchValue>;
    expectedRevision: number;
  }): Promise<{
    values: Record<string, string | number | boolean>;
    overrides: string[];
    revision: number;
  }>;
  prewarmAgent(agent: string): Promise<void>;
  startAgentAuth(
    connectionId: string,
    params: { agent: string; mode?: AgentAuthMode | undefined },
  ): Promise<AgentAuthStartResult>;
  submitAgentAuth(
    connectionId: string,
    params: { flowId: string; code: string },
  ): Promise<{ ok: true }>;
  cancelAgentAuth(connectionId: string, params: { flowId: string }): Promise<Record<string, never>>;
  logoutAgent(params: { agent: string }): Promise<Record<string, never>>;
};

export type Me = () => ClientConn;

export const cycleOn =
  (app: AgentApp, log: Logger) =>
  <P extends z.ZodType, R extends z.ZodType>(
    method: { name: `_cycle/${string}`; params: P; result: R },
    handler: CycleHandler<P, R>,
  ): void =>
    onCycle(app, log, method, handler);
