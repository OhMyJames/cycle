export const CODEX_VERSION = "0.174.0" as const;
export const CODEX_FIXED_ARGS = [
  "-c",
  'cli_auth_credentials_store="file"',
  "-c",
  'mcp_oauth_credentials_store="file"',
] as const;
export const codexAppServerArgs = (): string[] => [
  ...CODEX_FIXED_ARGS,
  "-c",
  "check_for_update_on_startup=false",
  "app-server",
];
export const CODEX_PROMPT_CAPABILITIES = { image: {}, embeddedContext: {} } as const;
export const CODEX_NOTIFICATION_METHODS =
  "turn/started turn/completed item/started item/completed item/agentMessage/delta item/reasoning/textDelta item/reasoning/summaryTextDelta item/plan/delta item/commandExecution/outputDelta turn/plan/updated thread/status/changed skills/changed thread/name/updated thread/tokenUsage/updated account/rateLimits/updated".split(
    " ",
  );
