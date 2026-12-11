import { describe, expect, test } from "bun:test";
import { agentOf, settingOf, sizeOf, viaOf } from "../src/events.ts";
import { createAnalytics, EVENTS, isUiEvent, noAnalytics, type Sink } from "../src/index.ts";

const recording = () => {
  const sent: { distinctId: string; event: string; properties: Record<string, unknown> }[] = [];
  let shutdowns = 0;
  const sink: Sink = {
    capture: (m) => void sent.push(m),
    shutdown: async () => void shutdowns++,
  };
  return { sink, sent, shutdowns: () => shutdowns };
};
const context = { app_version: "1.2.3", platform: "darwin", arch: "arm64" };
const make = (enabled = true) => {
  const r = recording();
  const dropped: string[] = [];
  const analytics = createAnalytics({
    sink: r.sink,
    distinctId: "anon-1",
    enabled,
    context,
    sessionId: "launch-1",
    onDrop: (name, reason) => void dropped.push(`${name}: ${reason}`),
  });
  return { ...r, analytics, dropped };
};

describe("track", () => {
  test("sends the event with its properties, the app's context, and no person", () => {
    const { analytics, sent } = make();
    analytics.track("prompt_sent", {
      agent: "claude",
      location: "local",
      size: "short",
      images: 1,
      files: 0,
      mentions: 0,
      steered: false,
      via: "enter",
    });
    expect(sent).toEqual([
      {
        distinctId: "anon-1",
        event: "prompt_sent",
        properties: {
          agent: "claude",
          location: "local",
          size: "short",
          images: 1,
          files: 0,
          mentions: 0,
          steered: false,
          via: "enter",
          ...context,
          $session_id: "launch-1",
          $geoip_disable: true,
        },
      },
    ]);
  });

  test("held events go when released, and are thrown away when the person says no", () => {
    const r = recording();
    const make = () =>
      createAnalytics({ sink: r.sink, distinctId: "x", enabled: true, held: true, context });
    const a = make();
    a.track("update_install_started", {});
    expect(r.sent).toHaveLength(0);
    a.release(true);
    expect(r.sent).toHaveLength(1);
    a.track("update_install_started", {});
    expect(r.sent).toHaveLength(2);

    const b = make();
    b.track("update_install_started", {});
    b.release(false);
    b.track("update_install_started", {});
    expect(r.sent).toHaveLength(3);
  });

  test("what is held is bounded", () => {
    const r = recording();
    const a = createAnalytics({
      sink: r.sink,
      distinctId: "x",
      enabled: true,
      held: true,
      context,
    });
    for (let i = 0; i < 500; i++) a.track("update_install_started", {});
    a.release(true);
    expect(r.sent.length).toBe(200);
  });

  test("sends nothing while it is off, and again once it is on", () => {
    const { analytics, sent } = make(false);
    analytics.track("update_install_started", {});
    expect(sent).toHaveLength(0);
    analytics.setEnabled(true);
    analytics.track("update_install_started", {});
    expect(sent).toHaveLength(1);
    analytics.setEnabled(false);
    analytics.track("update_install_started", {});
    expect(sent).toHaveLength(1);
  });

  test("a property that is not in the schema is not sent: free text cannot ride along", () => {
    const { analytics, sent, dropped } = make();
    expect(analytics.trackUnchecked("session_renamed", { title: "the secret project" })).toBe(
      false,
    );
    expect(sent).toHaveLength(0);
    expect(dropped[0]).toContain("session_renamed");
  });

  test("a value outside its list is not sent", () => {
    const { analytics, sent } = make();
    expect(
      analytics.trackUnchecked("session_created", {
        agent: "/home/me/agent",
        location: "local",
        configured: true,
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("prompt_sent", {
        agent: "claude",
        location: "local",
        size: "short",
        images: -1,
        mentions: 0,
      }),
    ).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("an event that is not in the dictionary is not sent", () => {
    const { analytics, sent, dropped } = make();
    expect(analytics.trackUnchecked("page_view", {})).toBe(false);
    expect(analytics.trackUnchecked("toString", {})).toBe(false);
    expect(sent).toHaveLength(0);
    expect(dropped).toHaveLength(2);
  });

  test("a sink that throws does not reach the caller", () => {
    const analytics = createAnalytics({
      sink: {
        capture: () => {
          throw new Error("offline");
        },
        shutdown: async () => {},
      },
      distinctId: "x",
      enabled: true,
      context,
    });
    expect(() => analytics.track("update_install_started", {})).not.toThrow();
  });

  test("shutdown goes to the sink, and a sink that fails does not fail it", async () => {
    const { analytics, shutdowns } = make();
    await analytics.shutdown();
    expect(shutdowns()).toBe(1);
    const failing = createAnalytics({
      sink: { capture: () => {}, shutdown: () => Promise.reject(new Error("x")) },
      distinctId: "x",
      enabled: true,
      context,
    });
    await expect(failing.shutdown()).resolves.toBeUndefined();
  });

  test("no analytics does nothing", async () => {
    noAnalytics.track("update_install_started", {});
    expect(noAnalytics.trackUnchecked("update_install_started", {})).toBe(false);
    await noAnalytics.shutdown();
  });
});

describe("the dictionary", () => {
  test("the page may send only its own events", () => {
    expect(isUiEvent("panel_opened")).toBe(true);
    expect(isUiEvent("sidebar_toggled")).toBe(true);
    expect(isUiEvent("prompt_sent")).toBe(false);
    expect(isUiEvent("session_deleted")).toBe(false);
    expect(isUiEvent("mention_picked")).toBe(true);
    expect(isUiEvent("session_opened_from_mention")).toBe(true);
  });

  test("a mention picked says what kind of thing it was, and nothing of which", () => {
    expect(EVENTS.mention_picked.safeParse({ kind: "session" }).success).toBe(true);
    expect(EVENTS.mention_picked.safeParse({ kind: "src/main.ts" }).success).toBe(false);
    expect(EVENTS.mention_picked.safeParse({ kind: "session", title: "Fix" }).success).toBe(false);
    expect(EVENTS.session_opened_from_mention.safeParse({}).success).toBe(true);
    expect(EVENTS.session_opened_from_mention.safeParse({ sessionId: "s2" }).success).toBe(false);
    expect(EVENTS.session_opened_from_mention.safeParse({ title: "Fix" }).success).toBe(false);
  });

  test("the graph events take words and numbers only, and drop text that rides along", () => {
    expect(isUiEvent("loop_graph_viewed")).toBe(true);
    expect(isUiEvent("loop_graph_node_opened")).toBe(true);
    expect(isUiEvent("loop_graph_acted")).toBe(false);
    expect(EVENTS.loop_graph_viewed.safeParse({ node_count: 3, source: "single" }).success).toBe(
      true,
    );
    expect(
      EVENTS.loop_graph_viewed.safeParse({ node_count: 3, source: "single", goal: "secret" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_graph_node_opened.safeParse({ status: "blocked", origin: "fix" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_graph_node_opened.safeParse({ status: "blocked", origin: "fix", role: "design" })
        .success,
    ).toBe(true);
    expect(
      EVENTS.loop_graph_node_opened.safeParse({ status: "blocked", origin: "fix", role: "x" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_graph_node_opened.safeParse({ status: "blocked", origin: "n1" }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_graph_acted.safeParse({ action: "retry_node", result: "ok", lastError: "x" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_graph_acted.safeParse({ action: "edit_node", result: "invalid_verify" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_graph_acted.safeParse({
        action: "edit_node",
        result: "invalid_verify",
        verify: "rm -rf /",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_acted.safeParse({ action: "return", surface: "card", result: "ok" })
        .success,
    ).toBe(true);
    expect(
      EVENTS.loop_ticket_acted.safeParse({ action: "to_todo", surface: "console", result: "ok" })
        .success,
    ).toBe(true);
    expect(
      EVENTS.loop_ticket_acted.safeParse({
        action: "to_todo",
        surface: "drawer",
        result: "not_found",
      }).success,
    ).toBe(true);
    expect(EVENTS.loop_intents_retried.safeParse({ result: "not_found", retried: 0 }).success).toBe(
      true,
    );
    expect(
      EVENTS.loop_ticket_acted.safeParse({
        action: "return",
        surface: "card",
        result: "ok",
        reason: "too big",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_acted.safeParse({
        action: "to_todo",
        surface: "console",
        result: "ok",
        ticket: "CYC-590",
      }).success,
    ).toBe(false);
    expect(isUiEvent("loop_ticket_chat")).toBe(true);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "created",
        agent: "claude",
        picked: true,
        surface: "card",
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "resumed",
        agent: "codex",
        picked: false,
        surface: "drawer",
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "other",
        agent: "claude",
        picked: false,
        surface: "drawer",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        agent: "claude",
        picked: true,
        surface: "card",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "created",
        agent: "my-secret-agent",
        picked: false,
        surface: "drawer",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "created",
        agent: "claude",
        picked: true,
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_acted.safeParse({ action: "return", surface: "board", result: "ok" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_ticket_chat.safeParse({
        result: "started",
        mode: "resumed",
        agent: "claude",
        picked: true,
        surface: "card",
        ticket: "CYC-1",
      }).success,
    ).toBe(false);
  });

  test("the run workflow, cancel, intent retry and extended notice events take words and numbers only", () => {
    expect(isUiEvent("loop_board_view_changed")).toBe(true);
    expect(EVENTS.loop_board_view_changed.safeParse({ view: "board" }).success).toBe(true);
    expect(EVENTS.loop_board_view_changed.safeParse({ view: "backlog" }).success).toBe(true);
    expect(EVENTS.loop_board_view_changed.safeParse({ view: "epics" }).success).toBe(true);
    expect(EVENTS.loop_board_view_changed.safeParse({ view: "secret" }).success).toBe(false);
    expect(
      EVENTS.loop_board_view_changed.safeParse({ view: "backlog", query: "CYC-1" }).success,
    ).toBe(false);
    expect(isUiEvent("loop_run_viewed")).toBe(true);
    expect(isUiEvent("loop_run_cancelled")).toBe(false);
    expect(isUiEvent("loop_intents_retried")).toBe(false);
    expect(
      EVENTS.loop_run_viewed.safeParse({ kind: "dev", state: "active", sessions: 2 }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_run_viewed.safeParse({
        kind: "dev",
        state: "active",
        sessions: 2,
        title: "CYC-1",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "ok",
        from: "drawer",
        was_blocked: false,
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "ok",
        from: "console",
        was_blocked: true,
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "not_running",
        from: "console",
        was_blocked: true,
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "busy",
        from: "console",
        was_blocked: false,
      }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "unsupported",
        from: "console",
        was_blocked: false,
      }).success,
    ).toBe(true);
    expect(EVENTS.loop_run_cancelled.safeParse({ result: "ok" }).success).toBe(false);
    expect(
      EVENTS.loop_run_cancelled.safeParse({ result: "ok", from: "board", was_blocked: true })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_run_cancelled.safeParse({ result: "ok", from: "console", was_blocked: "yes" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "ok",
        from: "console",
        was_blocked: true,
        key: "CYC-1",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_run_cancelled.safeParse({
        result: "ok",
        from: "console",
        was_blocked: true,
        error: "/tmp/worktree failed",
      }).success,
    ).toBe(false);
    expect(EVENTS.loop_intents_retried.safeParse({ result: "ok", retried: 3 }).success).toBe(true);
    expect(
      EVENTS.loop_intents_retried.safeParse({ result: "ok", retried: 1, error: "secret" }).success,
    ).toBe(false);
    expect(EVENTS.loop_notice_notified.safeParse({ kind: "stuck" }).success).toBe(true);
    expect(EVENTS.loop_notice_notified.safeParse({ kind: "intent_stuck" }).success).toBe(true);
    expect(EVENTS.loop_notice_notified.safeParse({ kind: "supervisor" }).success).toBe(true);
    expect(
      EVENTS.loop_notice_opened.safeParse({ kind: "intent_stuck", from: "console" }).success,
    ).toBe(true);
    expect(EVENTS.loop_notice_opened.safeParse({ kind: "operator", from: "board" }).success).toBe(
      true,
    );
    expect(
      EVENTS.loop_notice_opened.safeParse({ kind: "operator", from: "overview" }).success,
    ).toBe(false);
    expect(isUiEvent("loop_board_expanded")).toBe(true);
    expect(EVENTS.loop_board_expanded.safeParse({ target: "column", expanded: true }).success).toBe(
      true,
    );
    expect(EVENTS.loop_board_expanded.safeParse({ target: "tab", expanded: true }).success).toBe(
      false,
    );
    expect(
      EVENTS.loop_board_expanded.safeParse({ target: "group", expanded: false, id: "CYC-1" })
        .success,
    ).toBe(false);
    expect(isUiEvent("loop_console_shown")).toBe(true);
    expect(
      EVENTS.loop_console_shown.safeParse({ needs_you: 2, pending: 1, operator: 0, running: 3 })
        .success,
    ).toBe(true);
    expect(
      EVENTS.loop_console_shown.safeParse({
        needs_you: 2,
        pending: 1,
        operator: 0,
        running: 3,
        key: "CYC-1",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_console_shown.safeParse({ needs_you: "2", pending: 1, operator: 0, running: 3 })
        .success,
    ).toBe(false);
    expect(isUiEvent("loop_console_filtered")).toBe(true);
    expect(EVENTS.loop_console_filtered.safeParse({ filter: "needs" }).success).toBe(true);
    expect(EVENTS.loop_console_filtered.safeParse({ filter: "CYC-1" }).success).toBe(false);
    expect(isUiEvent("loop_project_view_opened")).toBe(true);
    expect(
      EVENTS.loop_project_view_opened.safeParse({ view: "kanban", from: "sidebar" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_project_view_opened.safeParse({ view: "timeline", from: "overview" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_project_view_opened.safeParse({ view: "console", from: "board" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_project_view_opened.safeParse({ view: "documents", from: "sidebar" }).success,
    ).toBe(true);
    expect(EVENTS.doc_opened.safeParse({ from: "documents" }).success).toBe(true);
    expect(
      EVENTS.loop_project_view_opened.safeParse({
        view: "kanban",
        from: "sidebar",
        projectKey: "CYC",
      }).success,
    ).toBe(false);
  });

  test("no event takes free text: every property is a number, a boolean or one of a list", () => {
    for (const [name, schema] of Object.entries(EVENTS)) {
      for (const [key, field] of Object.entries(schema.shape)) {
        const def = (field as { def: { type: string; innerType?: { def: { type: string } } } }).def;
        // An optional property is checked by what it wraps.
        const type = def.type === "optional" ? (def.innerType?.def.type ?? "") : def.type;
        expect([name, key, ["number", "boolean", "enum"].includes(type)]).toEqual([
          name,
          key,
          true,
        ]);
      }
    }
  });

  test("agents, settings and lengths are put into words, not sent as they are", () => {
    expect(agentOf("claude")).toBe("claude");
    // Each agent of ours is told apart (CYCL-155); the word is its id, which is ours, never one a user chose.
    expect(["codex", "agy", "pi"].map(agentOf)).toEqual(["codex", "agy", "pi"]);
    expect(agentOf("Codex")).toBe("other");
    expect(agentOf("")).toBe("other");
    expect(agentOf("my-private-agent")).toBe("other");
    expect(settingOf("mode")).toBe("mode");
    expect(settingOf("model")).toBe("model");
    expect(settingOf("effort")).toBe("effort");
    expect(settingOf("advisor")).toBe("advisor");
    expect(viaOf("shortcut")).toBe("shortcut");
    expect(viaOf("enter")).toBe("enter");
    expect(viaOf("button")).toBe("button");
    expect(viaOf("voice")).toBe("other");
    expect(viaOf(undefined)).toBe("other");
    expect(settingOf("anything")).toBe("other");
    expect([sizeOf(0), sizeOf(199), sizeOf(200), sizeOf(1999), sizeOf(2000)]).toEqual([
      "short",
      "short",
      "medium",
      "medium",
      "long",
    ]);
  });

  test("CYC-567 loop_operator_action_undone carries the verb word and result only", () => {
    expect(
      EVENTS.loop_operator_action_undone.safeParse({ verb: "note_dev", result: "ok" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_operator_action_undone.safeParse({ verb: "other", result: "ok" }).success,
    ).toBe(false);
    expect(
      EVENTS.loop_operator_action_undone.safeParse({
        verb: "note_dev",
        result: "ok",
        identifier: "CYC-1",
      }).success,
    ).toBe(false);
  });

  test("CYC-391 loop_stats_read accepts the result words only", () => {
    for (const result of ["ok", "unsupported", "no_server", "unreachable"])
      expect(EVENTS.loop_stats_read.safeParse({ result }).success).toBe(true);
    expect(EVENTS.loop_stats_read.safeParse({ result: "later" }).success).toBe(false);
    expect(EVENTS.loop_stats_read.safeParse({ result: "ok", project: "CYC" }).success).toBe(false);
  });

  test("CYC-534 Loop timeline events accept fixed enums only and reject free text", () => {
    expect(EVENTS.loop_timeline_read.safeParse({ result: "ok" }).success).toBe(true);
    expect(
      EVENTS.loop_timeline_filtered.safeParse({ status: "attention", kind: "plan" }).success,
    ).toBe(true);
    expect(
      EVENTS.loop_timeline_session_opened.safeParse({ entry_kind: "run", role: "graph_planner" })
        .success,
    ).toBe(true);
    expect(
      EVENTS.loop_timeline_filtered.safeParse({ status: "all", kind: "all", query: "CYC-534" })
        .success,
    ).toBe(false);
    expect(
      EVENTS.loop_timeline_session_opened.safeParse({
        entry_kind: "plan",
        role: "shape",
        sessionId: "secret-id",
      }).success,
    ).toBe(false);
  });
});

describe("continue hint reasons", () => {
  test("accept only the fixed reason words", () => {
    for (const name of ["continue_hint_shown", "continue_hint_used"] as const) {
      for (const reason of ["context", "idle", "high_ratio", "repeated_compaction"]) {
        expect(EVENTS[name].safeParse({ reason }).success).toBe(true);
      }
      expect(EVENTS[name].safeParse({ reason: "some free text" }).success).toBe(false);
    }
  });
});

describe("CYC-586 team models and gateway self-heal events", () => {
  const TEAM_SYNC_REASONS = [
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
  ] as const;

  test("team_models_synced accepts all fixed reasons and rejects sensitive content", () => {
    expect(isUiEvent("team_models_synced")).toBe(false);
    for (const reason of TEAM_SYNC_REASONS) {
      expect(
        EVENTS.team_models_synced.safeParse({
          result: reason === "none" ? "ok" : "error",
          reason,
          trigger: "refresh",
          location: "local",
          model_count: reason === "none" ? 4 : 0,
        }).success,
      ).toBe(true);
    }
    expect(
      EVENTS.team_models_synced.safeParse({
        result: "ok",
        reason: "none",
        trigger: "auto",
        location: "local",
        model_count: 1,
      }).success,
    ).toBe(false);

    expect(
      EVENTS.team_models_synced.safeParse({
        result: "error",
        reason: "HTTP 502 bad gateway",
        trigger: "refresh",
        location: "local",
        model_count: 0,
      }).success,
    ).toBe(false);

    for (const extra of [
      { token: "cyc_gw_secret" },
      { url: "https://gateway.internal/v1" },
      { model: "team/openai/gpt-5" },
      { error: "401 token revoked" },
    ]) {
      expect(
        EVENTS.team_models_synced.safeParse({
          result: "error",
          reason: "unauthorized",
          trigger: "reconnect",
          location: "remote",
          model_count: 0,
          ...extra,
        }).success,
      ).toBe(false);
    }
  });

  test("team_models_healed emits behavior-only properties and rejects sensitive content", () => {
    expect(isUiEvent("team_models_healed")).toBe(false);
    const { analytics, sent } = make();
    for (const result of ["ok", "throttled", "account_disabled", "failed"] as const) {
      for (const trigger of ["refresh", "inference"] as const) {
        analytics.track("team_models_healed", { result, trigger, location: "local" });
      }
    }
    expect(sent).toHaveLength(8);
    expect(sent[0]?.event).toBe("team_models_healed");
    expect(sent[0]?.properties).toMatchObject({
      result: "ok",
      trigger: "refresh",
      location: "local",
    });

    expect(
      analytics.trackUnchecked("team_models_healed", {
        result: "ok",
        trigger: "inference",
        location: "remote",
        token: "cyc_gw_secret",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("team_models_healed", {
        result: "ok",
        trigger: "inference",
        location: "remote",
        error: "401 unauthorized",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(8);
  });

  test("gateway_credential_synced accepts auto_heal trigger and rejects sensitive fields", () => {
    expect(isUiEvent("gateway_credential_synced")).toBe(false);
    const { analytics, sent } = make();
    analytics.track("gateway_credential_synced", {
      location: "remote",
      trigger: "auto_heal",
      result: "ok",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.properties).toMatchObject({
      location: "remote",
      trigger: "auto_heal",
      result: "ok",
    });
    expect(
      analytics.trackUnchecked("gateway_credential_synced", {
        location: "local",
        trigger: "auto_heal",
        result: "ok",
        baseUrl: "https://gateway.internal",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(1);
  });

  test("retired team_models_cleared event is no longer in the dictionary", () => {
    const { analytics, sent } = make();
    expect("team_models_cleared" in EVENTS).toBe(false);
    expect(
      analytics.trackUnchecked("team_models_cleared", {
        trigger: "sign_out",
        revoke_result: "ok",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(0);
  });
});

describe("CYC-592 artifact link analytics", () => {
  test("file_shown_from_conversation accepts optional scope word and rejects paths or unknown scopes", () => {
    expect(isUiEvent("file_shown_from_conversation")).toBe(true);
    expect(
      EVENTS.file_shown_from_conversation.safeParse({
        target: "file",
        from: "message",
        line: false,
      }).success,
    ).toBe(true);
    expect(
      EVENTS.file_shown_from_conversation.safeParse({
        target: "file",
        from: "message",
        line: true,
        scope: "artifact",
      }).success,
    ).toBe(true);
    expect(
      EVENTS.file_shown_from_conversation.safeParse({
        target: "file",
        from: "tool",
        line: false,
        scope: "cwd",
      }).success,
    ).toBe(true);
    expect(
      EVENTS.file_shown_from_conversation.safeParse({
        target: "file",
        from: "message",
        line: false,
        scope: "/home/dev/.cycle/agy",
      }).success,
    ).toBe(false);
    expect(
      EVENTS.file_shown_from_conversation.safeParse({
        target: "file",
        from: "message",
        line: false,
        scope: "artifact",
        path: "plan.md",
      }).success,
    ).toBe(false);
  });
});

describe("CYC-638 loop_notices_dismissed analytics", () => {
  test("accepts behavior-only kind, result, and count, and rejects free-text fields", () => {
    expect(isUiEvent("loop_notices_dismissed")).toBe(false);
    const { analytics, sent } = make();
    analytics.track("loop_notices_dismissed", { kind: "single", result: "ok", count: 1 });
    analytics.track("loop_notices_dismissed", { kind: "batch", result: "ok", count: 3 });
    analytics.track("loop_notices_dismissed", {
      kind: "all_operator",
      result: "unsupported",
      count: 0,
    });
    expect(sent).toHaveLength(3);
    expect(
      analytics.trackUnchecked("loop_notices_dismissed", {
        kind: "single",
        result: "ok",
        count: 1,
        noticeId: "CYC:notice:42",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_notices_dismissed", {
        kind: "single",
        result: "ok",
        count: -1,
      }),
    ).toBe(false);
    expect(sent).toHaveLength(3);
  });
});

describe("CYC-648 loop_ticket_written analytics", () => {
  test("accepts action create|update and result success|failure only, rejecting free text", () => {
    expect(isUiEvent("loop_ticket_written")).toBe(false);
    const { analytics, sent } = make();
    for (const action of ["create", "update"] as const) {
      for (const result of ["success", "failure"] as const) {
        analytics.track("loop_ticket_written", { action, result });
      }
    }
    expect(sent).toHaveLength(4);
    expect(sent[0]?.event).toBe("loop_ticket_written");
    expect(sent[0]?.properties).toMatchObject({ action: "create", result: "success" });

    expect(
      analytics.trackUnchecked("loop_ticket_written", {
        action: "create",
        result: "success",
        title: "Secret title",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_written", {
        action: "update",
        result: "failure",
        body: "Secret body",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_written", {
        action: "delete",
        result: "success",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_written", {
        action: "create",
        result: "conflict",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(4);
  });

  test("CYC-653 loop_ticket_document_acted accepts enum actions only and rejects titles, paths, or content", () => {
    expect(isUiEvent("loop_ticket_document_acted")).toBe(true);
    const { analytics, sent } = make();
    for (const action of ["attach", "detach", "create", "view"] as const) {
      analytics.track("loop_ticket_document_acted", { action });
    }
    expect(sent).toHaveLength(4);
    expect(sent.map((e) => e.properties.action)).toEqual(["attach", "detach", "create", "view"]);

    expect(
      analytics.trackUnchecked("loop_ticket_document_acted", {
        action: "create",
        title: "Secret title",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_document_acted", {
        action: "attach",
        path: "tickets/CYC-653/spec.md",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_document_acted", {
        action: "view",
        content: "Private body",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_document_acted", {
        action: "delete",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(4);
  });

  test("CYC-661 loop_ticket_conflict_resolved accepts overwrite|discard only and rejects free text", () => {
    expect(isUiEvent("loop_ticket_conflict_resolved")).toBe(true);
    const { analytics, sent } = make();
    for (const choice of ["overwrite", "discard"] as const) {
      analytics.track("loop_ticket_conflict_resolved", { choice });
    }
    expect(sent).toHaveLength(2);
    expect(sent.map((e) => e.properties.choice)).toEqual(["overwrite", "discard"]);

    expect(
      analytics.trackUnchecked("loop_ticket_conflict_resolved", {
        choice: "overwrite",
        title: "Secret title",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_conflict_resolved", {
        choice: "merge",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(2);
  });
});

describe("CYC-656 loop_steps_edited and loop_steps_saved analytics", () => {
  test("loop_steps_edited is a UI event with enum-only action and rejects free text", () => {
    expect(isUiEvent("loop_steps_edited")).toBe(true);
    const { analytics, sent } = make();
    for (const action of ["add", "remove", "reorder"] as const) {
      analytics.track("loop_steps_edited", { action });
    }
    expect(sent).toHaveLength(3);
    expect(sent.map((m) => m.properties.action)).toEqual(["add", "remove", "reorder"]);

    expect(analytics.trackUnchecked("loop_steps_edited", { action: "add", stepId: "step-1" })).toBe(
      false,
    );
    expect(
      analytics.trackUnchecked("loop_steps_edited", { action: "add", title: "Secret step" }),
    ).toBe(false);
    expect(analytics.trackUnchecked("loop_steps_edited", { action: "rename" })).toBe(false);
    expect(sent).toHaveLength(3);
  });

  test("loop_steps_saved is a main-process event with enum-only result and boolean cleared", () => {
    expect(isUiEvent("loop_steps_saved")).toBe(false);
    const { analytics, sent } = make();
    for (const result of [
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
    ] as const) {
      analytics.track("loop_steps_saved", { result, cleared: false });
    }
    analytics.track("loop_steps_saved", { result: "ok", cleared: true });
    expect(sent).toHaveLength(11);
    expect(sent[0]?.event).toBe("loop_steps_saved");
    expect(sent[0]?.properties).toMatchObject({ result: "ok", cleared: false });

    expect(
      analytics.trackUnchecked("loop_steps_saved", {
        result: "invalid_graph",
        cleared: false,
        reasons: ["cycle detected"],
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_steps_saved", {
        result: "ok",
        cleared: false,
        identifier: "CYC-656",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_steps_saved", {
        result: "cycle",
        cleared: false,
      }),
    ).toBe(false);
    expect(sent).toHaveLength(11);
  });
});

describe("CYC-649 project chat and agent ticket analytics", () => {
  test("loop_project_chat_opened and loop_agent_ticket_written accept strict enums/count/boolean only", () => {
    expect(isUiEvent("loop_project_chat_opened")).toBe(false);
    expect(isUiEvent("loop_agent_ticket_written")).toBe(false);
    const { analytics, sent } = make();
    for (const result of [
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
    ] as const) {
      analytics.track("loop_project_chat_opened", {
        result,
        agent: "codex",
        picked: false,
      });
    }
    analytics.track("loop_agent_ticket_written", { action: "create", result: "ok", count: 1 });
    analytics.track("loop_agent_ticket_written", { action: "update", result: "failed", count: 1 });
    analytics.track("panel_opened", { panel: "project_chat", via: "click" });
    expect(sent).toHaveLength(14);
    expect(
      analytics.trackUnchecked("loop_project_chat_opened", {
        result: "created",
        agent: "codex",
        picked: false,
        project: "infra.CYC",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_agent_ticket_written", {
        action: "create",
        result: "ok",
        count: 1,
        key: "CYC-1",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(14);
  });
});

describe("CYC-655 loop_ticket_agent_set analytics", () => {
  test("accepts fixed agent kind and result enums only, rejecting free text and UI emission", () => {
    expect(isUiEvent("loop_ticket_agent_set")).toBe(false);
    const { analytics, sent } = make();
    for (const agent of ["project_default", "claude", "codex", "agy", "pi", "other"] as const) {
      for (const result of ["success", "failure"] as const) {
        analytics.track("loop_ticket_agent_set", { agent, result });
      }
    }
    expect(sent).toHaveLength(12);
    expect(sent[0]?.event).toBe("loop_ticket_agent_set");
    expect(sent[0]?.properties).toMatchObject({ agent: "project_default", result: "success" });

    expect(
      analytics.trackUnchecked("loop_ticket_agent_set", {
        agent: "custom-agent-id",
        result: "success",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_agent_set", {
        agent: "claude",
        result: "success",
        ticket: "CYC-655",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("loop_ticket_agent_set", {
        agent: "claude",
        result: "agent_unavailable",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(12);
  });
});

describe("CYC-654 confirm-and-schedule analytics", () => {
  test("loop_ticket_acted accepts schedule readiness and pin failure enums and rejects free text", () => {
    expect(isUiEvent("loop_ticket_acted")).toBe(false);
    const { analytics, sent } = make();
    for (const result of ["ok", "missing_priority", "missing_criteria", "pin_failed"] as const) {
      analytics.track("loop_ticket_acted", { action: "approve", surface: "drawer", result });
    }
    expect(sent).toHaveLength(4);
    expect(sent.map((e) => e.properties.result)).toEqual([
      "ok",
      "missing_priority",
      "missing_criteria",
      "pin_failed",
    ]);

    for (const extra of [
      { title: "Secret ticket" },
      { message: "gateway timeout" },
      { path: "tickets/CYC-654/spec.md" },
      { documentId: "doc-1" },
    ]) {
      expect(
        analytics.trackUnchecked("loop_ticket_acted", {
          action: "approve",
          surface: "card",
          result: "pin_failed",
          ...extra,
        }),
      ).toBe(false);
    }
    expect(sent).toHaveLength(4);
  });
});

describe("CYC-651 session_tree_clicked analytics", () => {
  test("accepts fixed target enum as a UI event and drops free text or extra fields", () => {
    expect(isUiEvent("session_tree_clicked")).toBe(true);
    const { analytics, sent } = make();
    for (const target of ["project_chat", "ticket_chat", "run_records", "other"] as const) {
      analytics.track("session_tree_clicked", { target });
    }
    expect(sent).toHaveLength(4);
    expect(sent.map((m) => m.properties.target)).toEqual([
      "project_chat",
      "ticket_chat",
      "run_records",
      "other",
    ]);

    expect(
      analytics.trackUnchecked("session_tree_clicked", {
        target: "project_chat",
        title: "Secret session title",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_tree_clicked", {
        target: "ticket_chat",
        ticket: "CYC-651",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_tree_clicked", {
        target: "backlog",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(4);
  });
});

describe("CYC-652 session_turned_into_ticket analytics", () => {
  test("accepts fixed source and result enums as a UI event and drops free text or extra fields", () => {
    expect(isUiEvent("session_turned_into_ticket")).toBe(true);
    const { analytics, sent } = make();
    for (const source of ["header", "sidebar"] as const) {
      for (const result of ["success", "failure"] as const) {
        analytics.track("session_turned_into_ticket", { source, result });
      }
    }
    expect(sent).toHaveLength(4);
    expect(sent.map((m) => [m.properties.source, m.properties.result])).toEqual([
      ["header", "success"],
      ["header", "failure"],
      ["sidebar", "success"],
      ["sidebar", "failure"],
    ]);

    expect(
      analytics.trackUnchecked("session_turned_into_ticket", {
        source: "header",
        result: "success",
        title: "Secret session title",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_turned_into_ticket", {
        source: "sidebar",
        result: "failure",
        error: "daemon rejected prompt",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_turned_into_ticket", {
        source: "header",
        result: "success",
        sessionId: "sess-123",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_turned_into_ticket", {
        source: "menu",
        result: "success",
      }),
    ).toBe(false);
    expect(
      analytics.trackUnchecked("session_turned_into_ticket", {
        source: "header",
        result: "cancelled",
      }),
    ).toBe(false);
    expect(sent).toHaveLength(4);
  });
});
