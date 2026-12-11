import { z } from "zod";

const count = z.number().int().min(0);
export const KNOWN_AGENTS = ["claude", "codex", "agy", "pi"] as const;
const agent = z.enum([...KNOWN_AGENTS, "other"]);
export type AgentWord = z.infer<typeof agent>;
const location = z.enum(["local", "remote"]);
const size = z.enum(["short", "medium", "long"]);
const panel = z.enum([
  "search",
  "new_session",
  "add_location",
  "edit_location",
  "remove_location",
  "settings",
  "session_settings",
  "delete",
  "trust",
  "connectors",
  "loop",
  "project_chat",
]);
const settingsSection = z.enum([
  "general",
  "appearance",
  "locations",
  "environments",
  "vault",
  "shortcuts",
  "subscriptions",
  "api_keys",
  "team",
  "harness",
]);
const connectorsSection = z.enum(["plugins", "mcp"]);
const panelTab = z.enum(["overview", "files", "diff", "terminal", "browser"]);
const terminalCount = z.enum(["none", "one", "few", "many"]);
const connectorTransport = z.enum(["http", "stdio"]);
const connectorAuth = z.enum(["none", "oauth"]);
const pluginResult = z.enum([
  "ok",
  "not_found",
  "needs_command",
  "unavailable",
  "timeout",
  "unsupported",
  "failed",
]);
const pluginSourceKind = z.enum(["builtin", "git", "directory", "url", "other"]);

const o = z.strictObject;

const via = z.enum(["enter", "shortcut", "button", "other"]);

const renameWhere = z.enum(["header", "sidebar", "other"]);

export const EVENTS = {
  app_launched: o({ remote_locations: count, first_run: z.boolean() }),
  analytics_toggled: o({ enabled: z.boolean() }),
  loop_board_read: o({ result: z.enum(["ok", "no_server", "unreachable"]) }),
  loop_runs_read: o({ result: z.enum(["ok", "disconnected"]) }),
  loop_ticket_opened: o({}),
  loop_ticket_chat: o({
    result: z.enum([
      "started",
      "needs_model",
      "not_allowed",
      "no_server",
      "offline",
      "refused",
      "failed",
      "no_folder",
      "auth_required",
    ]),
    mode: z.enum(["created", "resumed"]),
    agent,
    picked: z.boolean(),
    surface: z.enum(["card", "drawer"]),
  }),
  loop_ticket_acted: o({
    action: z.enum(["approve", "return", "to_backlog", "to_todo"]),
    surface: z.enum(["card", "drawer", "console"]),
    result: z.enum([
      "ok",
      "unconfirmed",
      "no_server",
      "forbidden",
      "conflict",
      "not_allowed",
      "not_found",
      "missing_priority",
      "missing_criteria",
      "pin_failed",
      "offline",
      "refused",
    ]),
  }),
  loop_tickets_acted: o({
    action: z.enum(["approve_many", "return_many"]),
    total: z.number(),
    ok: z.number(),
    skipped: z.number(),
    failed: z.number(),
  }),
  loop_ticket_written: o({
    action: z.enum(["create", "update"]),
    result: z.enum(["success", "failure"]),
  }),
  loop_ticket_conflict_resolved: o({
    choice: z.enum(["overwrite", "discard"]),
  }),
  loop_ticket_document_acted: o({
    action: z.enum(["attach", "detach", "create", "view"]),
  }),
  loop_project_chat_opened: o({
    result: z.enum([
      "created",
      "reused",
      "no_agent",
      "needs_model",
      "no_server",
      "offline",
      "agents_unavailable",
      "refused",
      "failed",
      "no_folder",
      "auth_required",
    ]),
    agent,
    picked: z.boolean(),
  }),
  loop_agent_ticket_written: o({
    action: z.enum(["create", "update"]),
    result: z.enum(["ok", "failed"]),
    count,
  }),
  loop_ticket_agent_set: o({
    agent: z.enum(["project_default", ...KNOWN_AGENTS, "other"]),
    result: z.enum(["success", "failure"]),
  }),
  loop_notices_read: o({
    permission: z.number(),
    blocked: z.number(),
    review: z.number(),
    stuck: z.number(),
    intent_stuck: z.number(),
  }),
  loop_notices_dismissed: o({
    kind: z.enum(["single", "batch", "all_operator"]),
    result: z.enum([
      "ok",
      "no_server",
      "forbidden",
      "conflict",
      "unsupported",
      "not_found",
      "offline",
      "refused",
    ]),
    count,
  }),
  loop_board_expanded: o({ target: z.enum(["column", "group"]), expanded: z.boolean() }),
  loop_board_view_changed: o({ view: z.enum(["board", "backlog", "epics"]) }),
  loop_notice_notified: o({
    kind: z.enum(["blocked", "review", "stuck", "intent_stuck", "supervisor"]),
  }),
  loop_notice_opened: o({
    kind: z.enum([
      "permission",
      "blocked",
      "review",
      "stuck",
      "intent_stuck",
      "supervisor",
      "operator",
    ]),
    from: z.enum(["console", "board"]),
  }),
  loop_session_joined: o({}),
  loop_session_read: o({
    result: z.enum([
      "ok",
      "executor_offline",
      "session_not_found",
      "forbidden",
      "no_server",
      "unsupported",
      "unreachable",
    ]),
    pending_count: count,
    truncated: z.boolean(),
  }),
  loop_permission_answered: o({
    decision: z.enum(["approve", "deny"]),
    result: z.enum([
      "ok",
      "already_answered",
      "session_ended",
      "executor_offline",
      "not_found",
      "forbidden",
      "no_server",
      "unsupported",
      "refused",
    ]),
  }),
  loop_run_viewed: o({
    kind: z.enum(["dev", "research"]),
    state: z.enum(["active", "blocked", "done"]),
    sessions: count,
  }),
  loop_run_cancelled: o({
    result: z.enum([
      "ok",
      "not_running",
      "no_server",
      "forbidden",
      "conflict",
      "busy",
      "unsupported",
      "not_allowed",
      "not_found",
      "offline",
      "refused",
    ]),
    from: z.enum(["drawer", "console"]),
    was_blocked: z.boolean(),
  }),
  loop_intents_retried: o({
    result: z.enum([
      "ok",
      "no_server",
      "forbidden",
      "conflict",
      "not_allowed",
      "not_found",
      "offline",
      "refused",
    ]),
    retried: count,
  }),
  loop_operator_action_undone: o({
    verb: z.enum([
      "cancel_turn",
      "restart_run",
      "note_dev",
      "edit_criteria",
      "resolve_conflict",
      "unknown",
    ]),
    result: z.enum(["ok", "failed"]),
  }),
  loop_graph_viewed: o({
    node_count: count,
    source: z.enum(["plan_doc", "auto_planner", "single"]),
  }),
  loop_graph_node_opened: o({
    status: z.enum(["pending", "running", "passed", "failed", "blocked", "skipped"]),
    origin: z.enum(["plan", "auto", "fix"]),
    role: z.enum(["dev", "qa", "research", "design"]).optional(),
  }),
  loop_graph_acted: o({
    action: z.enum(["retry_node", "skip_node", "edit_node"]),
    result: z.enum([
      "ok",
      "no_server",
      "forbidden",
      "conflict",
      "not_allowed",
      "not_found",
      "invalid_verify",
      "offline",
      "refused",
    ]),
  }),
  loop_steps_edited: o({
    action: z.enum(["add", "remove", "reorder"]),
  }),
  loop_steps_saved: o({
    result: z.enum([
      "ok",
      "invalid_graph",
      "no_server",
      "offline",
      "forbidden",
      "conflict",
      "not_allowed",
      "not_found",
      "refused",
      "unsupported",
    ]),
    cleared: z.boolean(),
  }),
  loop_project_view_opened: o({
    view: z.enum(["console", "kanban", "timeline", "documents"]),
    from: z.enum(["sidebar", "overview", "timeline", "notification", "board"]),
  }),
  loop_console_shown: o({
    needs_you: z.number(),
    pending: z.number(),
    operator: z.number(),
    running: z.number(),
  }),
  loop_console_filtered: o({ filter: z.enum(["all", "needs", "running", "next", "done"]) }),
  loop_timeline_read: o({ result: z.enum(["ok", "no_server", "unreachable"]) }),
  loop_stats_read: o({ result: z.enum(["ok", "unsupported", "no_server", "unreachable"]) }),
  loop_timeline_filtered: o({
    status: z.enum(["all", "active", "attention"]),
    kind: z.enum(["all", "dev", "plan", "research"]),
  }),
  loop_timeline_session_opened: o({
    entry_kind: z.enum(["run", "plan"]),
    role: z.enum([
      "dev",
      "qa",
      "review",
      "research",
      "research_qa",
      "triage",
      "shape",
      "shape_qa",
      "graph_planner",
      "operator",
    ]),
  }),
  update_checked: o({ result: z.enum(["available", "up_to_date", "error", "disabled"]) }),
  update_install_started: o({}),
  local_daemon_seeded: o({ result: z.enum(["installed", "staged", "current", "failed"]) }),
  interface_update_applied: o({}),
  theme_changed: o({ theme: z.enum(["system", "light", "dark"]) }),
  language_changed: o({ language: z.enum(["system", "en-US", "zh-CN"]) }),
  prompt_suggestions_toggled: o({ enabled: z.boolean() }),
  notifications_toggled: o({ category: z.enum(["session", "loop"]), enabled: z.boolean() }),
  worktree_default_toggled: o({ agent, enabled: z.boolean() }),
  worktree_discarded: o({}),

  sign_in_shown: o({ reason: z.enum(["new", "signed_out", "expired", "revoked"]) }),
  signed_in: o({ result: z.enum(["ok", "failed", "cancelled"]) }),
  sign_in_required: o({ reason: z.enum(["revoked", "changed_account"]) }),
  offline_grace: o({}),
  signed_out: o({ revoked: z.boolean() }),
  account_switched: o({ switched: z.boolean() }),
  gateway_credential_synced: o({
    location,
    trigger: z.enum(["connect", "sign_in", "manual", "auto_heal"]),
    result: z.enum(["ok", "already_synced", "offline", "unauthorized", "unsupported", "failed"]),
  }),
  gateway_credential_cleared: o({
    location,
    reason: z.enum(["sign_out", "account_switch"]),
    daemon_cleared: z.boolean(),
    server_revoked: z.boolean(),
  }),

  location_saved: o({ transport: z.enum(["ssh"]) }),
  location_removed: o({ kind: location }),
  environment_config_saved: o({
    has_setup: z.boolean(),
    has_cleanup: z.boolean(),
    variables: count,
    actions: count,
  }),
  environment_config_removed: o({}),
  environment_chosen: o({ none: z.boolean() }),
  environment_action_run: o({}),
  vault_item_saved: o({}),
  vault_item_removed: o({}),
  daemon_upgraded: o({ ok: z.boolean(), when: z.enum(["idle", "now", "later"]) }),
  location_connection: o({
    kind: location,
    state: z.enum(["connected", "reconnecting", "closed"]),
  }),

  team_models_synced: o({
    result: z.enum(["ok", "error"]),
    reason: z.enum([
      "none",
      "unauthorized",
      "account_disabled",
      "unreachable",
      "rate_limited",
      "budget_exceeded",
      "not_configured",
      "gateway_error",
      "empty_catalog",
      "renewal_throttled",
      "other",
    ]),
    trigger: z.enum(["reconnect", "refresh"]),
    location,
    model_count: count,
  }),
  team_models_healed: o({
    result: z.enum(["ok", "throttled", "account_disabled", "failed"]),
    trigger: z.enum(["refresh", "inference"]),
    location,
  }),

  session_list_loaded: o({ pages: z.number().int().positive() }),
  session_created: o({
    agent,
    location: location,
    configured: z.boolean(),
    worktree: z.boolean(),
  }),
  agent_auth_required: o({ agent, location: location }),
  agent_setup_command_copied: o({ agent, kind: z.enum(["install", "login"]) }),
  session_opened: o({ agent, location: location }),
  session_tree_clicked: o({
    target: z.enum(["project_chat", "ticket_chat", "run_records", "other"]),
  }),
  session_renamed: o({ where: renameWhere }),
  queue_return_restored: o({}),
  background_dismissed: o({ count: z.number().int().positive() }),
  subagent_stopped: o({ background: z.boolean() }),
  session_archived: o({ archived: z.boolean() }),
  session_pinned: o({ pinned: z.boolean(), where: z.enum(["sidebar", "header"]) }),
  session_turned_into_ticket: o({
    source: z.enum(["header", "sidebar"]),
    result: z.enum(["success", "failure"]),
  }),
  session_deleted: o({}),
  session_config_changed: o({ setting: z.enum(["mode", "model", "effort", "advisor", "other"]) }),
  agent_defaults_saved: o({ agent }),
  agent_runtime_settings_saved: o({
    agent,
    location: location,
    skip_permissions: z.boolean(),
  }),
  agent_auth_started: o({
    agent,
    location: location,
    mode: z.enum(["browser", "code", "device_code"]),
  }),
  agent_auth_completed: o({
    agent,
    location: location,
    result: z.enum(["ok", "failed", "cancelled", "disconnected"]),
  }),
  agent_signed_out: o({ agent, location: location, ok: z.boolean() }),
  session_attention: o({ kind: z.enum(["finished", "needs-you", "stopped"]) }),
  code_mode_used: o({ location }),

  connector_added: o({ transport: connectorTransport, auth: connectorAuth, secrets: count }),
  connector_changed: o({ change: z.enum(["enabled", "disabled", "edited"]) }),
  connector_removed: o({ transport: connectorTransport }),
  connector_authorized: o({ result: z.enum(["ok", "failed", "cancelled"]) }),
  connector_signed_out: o({}),

  plugin_installed: o({ agent, result: pluginResult, servers: count }),
  plugin_removed: o({ agent, result: pluginResult }),
  storage_cleaned: o({
    agent,
    result: z.enum(["ok", "busy", "unmanaged", "unknown_agent", "failed"]),
  }),
  plugin_toggled: o({ agent, enabled: z.boolean(), result: pluginResult }),
  plugin_updated: o({ agent, result: pluginResult, updated: z.boolean() }),
  plugin_source_added: o({ agent, result: pluginResult, kind: pluginSourceKind }),
  plugin_source_removed: o({ agent, result: pluginResult }),
  plugin_sources_refreshed: o({ agent, result: pluginResult }),

  prompt_sent: o({
    agent,
    location: location,
    size,
    images: count,
    files: count,
    mentions: count,
    steered: z.boolean(),
    via,
  }),
  prompt_cancelled: o({ agent }),
  permission_answered: o({
    outcome: z.enum(["allowed", "rejected", "cancelled"]),
    remembered: z.boolean(),
    queued: count,
  }),
  form_answered: o({ outcome: z.enum(["answered", "declined", "dismissed"]) }),

  panel_opened: o({ panel, via: z.enum(["click", "shortcut"]) }),
  sidebar_toggled: o({ open: z.boolean(), via: z.enum(["click", "shortcut"]) }),
  settings_section_shown: o({ section: settingsSection }),
  harness_settings_shown: o({
    agent,
    location: location,
    from: z.enum(["settings", "blank", "other"]),
  }),
  connectors_section_shown: o({ section: connectorsSection }),
  side_panel_toggled: o({
    open: z.boolean(),
    via: z.enum(["click", "shortcut", "handle", "tab_button"]),
    tab: panelTab,
  }),
  side_panel_tab_shown: o({ tab: panelTab }),
  side_panel_tab_closed: o({ tab: panelTab }),
  browser_used: o({ action: z.enum(["navigate", "refused", "back", "forward"]) }),
  overview_item_revealed: o({ section: z.enum(["todo", "background", "scheduled"]) }),
  background_shown_from_conversation: o({}),
  file_previewed: o({ kind: z.enum(["text", "markdown", "image", "binary", "too_large"]) }),
  diff_view_changed: o({ view: z.enum(["session", "workspace"]) }),
  diff_file_opened: o({ view: z.enum(["session", "workspace"]) }),
  diff_all_toggled: o({ open: z.boolean(), view: z.enum(["session", "workspace"]) }),
  diff_wrap_toggled: o({ wrap: z.boolean() }),
  files_found: o({}),
  files_folder_revealed: o({ from: z.enum(["crumb", "found"]) }),
  doc_opened: o({ from: z.enum(["files", "card", "documents"]) }),
  doc_comment_sent: o({ intent: z.enum(["ask", "edit"]) }),
  doc_comment_done: o({
    intent: z.enum(["ask", "edit"]),
    outcome: z.enum(["answered", "edited", "failed", "cancelled"]),
  }),
  diff_shown_from_conversation: o({}),
  diff_edit_revealed: o({}),
  terminal_opened: o({ via: z.enum(["header", "tab_strip", "action"]), count: terminalCount }),
  terminal_closed: o({
    state: z.enum(["running", "exited", "ended"]),
    count: terminalCount,
  }),
  terminal_open_failed: o({
    reason: z.enum(["limit", "archived", "cwd_missing", "other"]),
  }),
  file_shown_from_conversation: o({
    target: z.enum(["file", "folder"]),
    from: z.enum(["tool", "mention", "message", "review"]),
    line: z.boolean(),
    scope: z.enum(["cwd", "artifact"]).optional(),
  }),
  tool_copied: o({ part: z.enum(["command", "output"]) }),
  tool_output_expanded: o({}),
  subagent_opened: o({ work: z.boolean(), running: z.boolean() }),
  subagent_task_expanded: o({}),
  plan_opened: o({}),
  context_details_opened: o({
    state: z.enum(["measured", "empty", "before_compaction"]),
    parts: z.boolean(),
    plan: z.boolean(),
  }),
  continue_hint_shown: o({
    reason: z.enum(["context", "idle", "high_ratio", "repeated_compaction"]),
  }),
  continue_hint_used: o({
    reason: z.enum(["context", "idle", "high_ratio", "repeated_compaction"]),
  }),
  tool_link_opened: o({}),
  message_link_opened: o({}),
  message_copied: o({ kind: z.enum(["agent", "user"]) }),
  back_to_bottom_used: o({ fresh: z.boolean() }),
  turn_work_opened: o({}),
  code_block_expanded: o({}),
  diagram_opened: o({}),
  image_copied: o({ from: z.enum(["agent", "user"]) }),
  image_downloaded: o({ from: z.enum(["agent", "user"]) }),
  diagram_source_shown: o({}),
  display_mode_changed: o({ mode: z.enum(["normal", "detailed"]) }),
  code_theme_changed: o({}),
  slash_command_used: o({}),
  prompt_suggestion_accepted: o({ key: z.enum(["arrow", "tab"]) }),
  mention_picked: o({ kind: z.enum(["file", "folder", "session"]) }),
  session_opened_from_mention: o({}),
  attachment_added: o({
    kind: z.enum(["image", "text", "pdf"]),
    via: z.enum(["button", "paste", "drop"]),
  }),
  attachment_refused: o({ reason: z.enum(["type", "too_large", "too_many"]) }),
  turn_resend_opened: o({
    failure: z.enum(["agent_exited", "daemon_stopped", "history", "resume", "agent_error"]),
    changed: z.boolean(),
  }),
  turn_resent: o({ edited: z.boolean() }),
  turn_retried: o({
    failure: z.enum(["agent_exited", "daemon_stopped", "history", "resume", "agent_error"]),
    changed: z.boolean(),
  }),
  blank_folder_chosen: o({ via: z.enum(["recent", "browse", "typed"]) }),
  blank_connect_pressed: o({}),
  session_connect_pressed: o({}),
  blank_sent: o({ waited: z.enum(["under_10s", "under_1m", "under_5m", "longer"]) }),
  notification_clicked: o({ outcome: z.enum(["focused", "missing"]) }),
} as const;

export type EventName = keyof typeof EVENTS;
export type EventProps<N extends EventName> = z.infer<(typeof EVENTS)[N]>;

export const UI_EVENTS = [
  "panel_opened",
  "sidebar_toggled",
  "settings_section_shown",
  "harness_settings_shown",
  "connectors_section_shown",
  "side_panel_toggled",
  "side_panel_tab_shown",
  "side_panel_tab_closed",
  "overview_item_revealed",
  "background_shown_from_conversation",
  "file_previewed",
  "loop_notice_opened",
  "loop_board_expanded",
  "loop_board_view_changed",
  "loop_ticket_chat",
  "loop_tickets_acted",
  "loop_ticket_conflict_resolved",
  "loop_ticket_document_acted",
  "loop_session_joined",
  "loop_run_viewed",
  "loop_graph_viewed",
  "loop_graph_node_opened",
  "loop_steps_edited",
  "loop_project_view_opened",
  "loop_console_shown",
  "loop_console_filtered",
  "loop_timeline_filtered",
  "loop_timeline_session_opened",
  "diff_view_changed",
  "diff_file_opened",
  "diff_all_toggled",
  "diff_wrap_toggled",
  "files_found",
  "files_folder_revealed",
  "doc_opened",
  "doc_comment_sent",
  "doc_comment_done",
  "diff_edit_revealed",
  "diff_shown_from_conversation",
  "terminal_opened",
  "terminal_closed",
  "terminal_open_failed",
  "file_shown_from_conversation",
  "code_theme_changed",
  "slash_command_used",
  "prompt_suggestion_accepted",
  "mention_picked",
  "session_opened_from_mention",
  "attachment_added",
  "attachment_refused",
  "tool_copied",
  "tool_output_expanded",
  "subagent_opened",
  "subagent_task_expanded",
  "plan_opened",
  "context_details_opened",
  "continue_hint_shown",
  "continue_hint_used",
  "tool_link_opened",
  "message_link_opened",
  "message_copied",
  "back_to_bottom_used",
  "turn_work_opened",
  "code_block_expanded",
  "diagram_opened",
  "diagram_source_shown",
  "image_copied",
  "image_downloaded",
  "display_mode_changed",
  "session_pinned",
  "session_turned_into_ticket",
  "session_tree_clicked",
  "turn_resend_opened",
  "turn_resent",
  "turn_retried",
  "blank_folder_chosen",
  "blank_connect_pressed",
  "session_connect_pressed",
  "blank_sent",
  "notification_clicked",
  "agent_setup_command_copied",
] as const satisfies readonly EventName[];
export type UiEventName = (typeof UI_EVENTS)[number];

export const isEventName = (name: string): name is EventName => Object.hasOwn(EVENTS, name);
export const isUiEvent = (name: string): name is UiEventName =>
  (UI_EVENTS as readonly string[]).includes(name);

export const agentOf = (id: string): AgentWord =>
  (KNOWN_AGENTS as readonly string[]).includes(id) ? (id as AgentWord) : "other";

export const settingOf = (configId: string): "mode" | "model" | "effort" | "advisor" | "other" =>
  configId === "mode" || configId === "model" || configId === "effort" || configId === "advisor"
    ? configId
    : "other";

export const viaOf = (value: unknown): z.infer<typeof via> => {
  const word = via.safeParse(value);
  return word.success ? word.data : "other";
};

export const renameWhereOf = (value: unknown): z.infer<typeof renameWhere> => {
  const word = renameWhere.safeParse(value);
  return word.success ? word.data : "other";
};

export const sizeOf = (characters: number): z.infer<typeof size> =>
  characters < 200 ? "short" : characters < 2000 ? "medium" : "long";
