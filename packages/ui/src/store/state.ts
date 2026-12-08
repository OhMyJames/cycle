import type {
  AccountStatus,
  AgentInfo,
  AnalyticsStatus,
  BrowserState,
  ConnectorInfo,
  DaemonDraining,
  DocOutcome,
  EnvironmentsState,
  GitBranches,
  InterfaceState,
  LocationConfig,
  LocationStatus,
  PermissionRequest,
  PlanUsage,
  PluginInfo,
  PluginSourceInfo,
  PreferencesState,
  PromptBlock,
  ProvidersRead,
  SessionSummary,
  TeamStatus,
  UpdateState,
} from "../api.ts";
import type { Params } from "../i18n.ts";
import type { MessageKey } from "../messages/en-US.ts";
import type { Conversation } from "../model/index.ts";
import type { TerminalTab } from "../terminals.ts";
import type { LoopState } from "./loop.ts";

export const viewKey = (locationId: string, sessionId: string): string =>
  `${locationId}:${sessionId}`;
export const docKey = (locationId: string, sessionId: string, path: string): string =>
  `${locationId}:${sessionId}:${path}`;
export const storedDocKey = (locationId: string, documentId: string): string =>
  `${locationId}:doc:${documentId}`;
export const pluginsKey = (locationId: string, agentId: string): string =>
  `${locationId}\n${agentId}`;
export const BLANK_KEY = "blank";

export const filesRootOf = (state: AppState): string | undefined => {
  const { selectedLocation: loc, selectedSession: sid } = state;
  if (loc === undefined || sid === undefined || state.status[loc]?.capabilities?.fs !== true)
    return undefined;
  return state.sessions[loc]?.find((s) => s.sessionId === sid)?.cwd;
};

export type BlankConversation = {
  locationId: string;
  cwd: string;
  agent: string | undefined;
  config: Record<string, string> | undefined;
  chosen?: Record<string, string>;
  unreadable?: true;
  starting?: PromptBlock[];
  asking?: { path: string; failed?: string };
  trust?: "trusted" | "untrusted" | "undecided";
  environment?: string | null;
  worktreeChoice?: { on?: boolean; base?: string };
  branches?: { locationId: string; cwd: string; value: GitBranches | null };
  authRequired?: { agentId: string; agentName: string };
};

export type DocRequest =
  | { n: number; source?: "file"; locationId: string; sessionId: string; path: string }
  | { n: number; source: "stored"; locationId: string; documentId: string; version?: number };

export type SessionView = {
  locationId: string;
  sessionId: string;
  conversation: Conversation;
  permissions: PermissionRequest[];
  version: number;
  loading: boolean;
};

export type AppState = {
  ready: boolean;
  account: AccountStatus | undefined;
  switchNoticeSeen: boolean;
  updateDeferred?: string | undefined;
  updateCheck?: "checking" | "up-to-date" | "failed" | undefined;
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  sessions: Record<string, SessionSummary[]>;
  agents: Record<string, AgentInfo[]>;
  defaultsRevision: Record<string, number>;
  agentSetupRevision: Record<string, number>;
  agentAuthCompletions: Record<string, { ok: boolean; reason?: string | undefined }>;
  connectors: Record<string, { list?: ConnectorInfo[]; error?: string }>;
  loop: LoopState;
  providers: Record<string, { read?: ProvidersRead; error?: string }>;
  team: Record<string, { status?: TeamStatus; error?: string; busy?: "refresh" | "reconnect" }>;
  vault: Record<string, { keys?: string[]; error?: string }>;
  plugins: Record<string, { sources?: PluginSourceInfo[]; list?: PluginInfo[]; error?: string }>;
  docChanges: Record<
    string,
    { version: string; at: number; comment?: { commentId: string; outcome: DocOutcome } }
  >;
  planUsage: Record<string, Record<string, PlanUsage>>;
  daemonDraining: Record<string, DaemonDraining>;
  environments: EnvironmentsState | undefined;
  selectedLocation: string | undefined;
  selectedSession: string | undefined;
  blank: BlankConversation | undefined;
  views: Record<string, SessionView>;
  error: string | { key: MessageKey; params?: Params } | undefined;
  update: UpdateState | undefined;
  interface: InterfaceState | undefined;
  browser: BrowserState | undefined;
  analytics: AnalyticsStatus | undefined;
  preferences: PreferencesState | undefined;
  terminals: Record<string, TerminalTab[]>;
  focusRequests: number;
  docRequest?: DocRequest;
  locatePermission: { locationId: string; sessionId: string } | undefined;
  composerFocus: number;
};

export const initialState = (): AppState => ({
  ready: false,
  account: undefined,
  switchNoticeSeen: false,
  locations: [],
  status: {},
  sessions: {},
  agents: {},
  defaultsRevision: {},
  agentSetupRevision: {},
  agentAuthCompletions: {},
  connectors: {},
  loop: {
    projects: [],
    workspaceRepos: {},
    boards: {},
    timelines: {},
    stats: {},
    knownSessions: {},
    notices: {},
    operatorActions: {},
    activity: {},
  },
  providers: {},
  team: {},
  vault: {},
  plugins: {},
  planUsage: {},
  docChanges: {},
  daemonDraining: {},
  environments: undefined,
  selectedLocation: undefined,
  selectedSession: undefined,
  blank: undefined,
  views: {},
  terminals: {},
  error: undefined,
  update: undefined,
  interface: undefined,
  browser: undefined,
  analytics: undefined,
  preferences: undefined,
  focusRequests: 0,
  locatePermission: undefined,
  composerFocus: 0,
});
