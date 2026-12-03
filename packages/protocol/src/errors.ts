export const CycleErrorCode = {
  SessionBusy: -32010,
  AgentUnavailable: -32011,
  AgentExited: -32012,
  ResumeFailed: -32013,
  InvalidConfig: -32014,
  LogUnavailable: -32015,
  NotQueued: -32016,
  ConnectorFailed: -32017,
  DaemonStopped: -32018,
  TerminalLimit: -32019,
  PluginFailed: -32020,
  AgentAuthFailed: -32021,
} as const;
export type CycleErrorCode = (typeof CycleErrorCode)[keyof typeof CycleErrorCode];

export const ACP_ERROR_CODES = [
  -32700, -32600, -32601, -32602, -32603, -32800, -32000, -32002, -32022,
] as const;
