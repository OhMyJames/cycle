import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LoopPendingPermission, LoopSessionEntry } from "../src/api.ts";
import { createTranslator, SOURCE_LOCALE } from "../src/i18n.ts";
import { enUS } from "../src/messages/en-US.ts";
import { I18nProvider } from "../src/react/i18n.tsx";
import { LoopGatewaySessionView } from "../src/react/loop-session-panel.tsx";
import type { LoopGatewaySessionState } from "../src/react/loop-session-state.ts";

const translator = createTranslator(SOURCE_LOCALE, enUS);

const renderView = (state: LoopGatewaySessionState, title = "[CYC-669] Dev") =>
  renderToStaticMarkup(
    createElement(
      I18nProvider,
      { translator },
      createElement(LoopGatewaySessionView, {
        title,
        state,
        onAnswer: () => undefined,
        onRefresh: () => undefined,
        onClose: () => undefined,
      }),
    ),
  );

const sampleEntries: LoopSessionEntry[] = [
  { seq: 1, kind: "user", text: "Implement the gateway session viewer." },
  { seq: 2, kind: "thought", text: "Checking existing panel structure." },
  {
    seq: 3,
    kind: "tool",
    title: "Read packages/ui/src/react/loop-session-panel.tsx",
    toolKind: "read",
    status: "completed",
    text: "344 lines read",
  },
  {
    seq: 4,
    kind: "assistant",
    text: [
      "Ready to run the test suite.",
      "",
      '<script>alert("xss")</script>',
      "[Bad JS](javascript:alert(1))",
    ].join("\n"),
  },
  { seq: 5, kind: "notice", text: "Waiting for permission approval." },
];

const samplePermission: LoopPendingPermission = {
  requestId: "req-42",
  title: "Run shell command",
  tool: "bash",
  command: "bun test ./packages/ui/test/loop-session-render.test.ts",
  role: "dev",
};

describe("LoopGatewaySessionView static markup render", () => {
  test("renders session content safely and shows Approve and Deny when a permission is pending", () => {
    const html = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "waiting",
      entries: sampleEntries,
      truncated: true,
      pendingPermissions: [samplePermission],
      permissionStates: { "req-42": { kind: "pending" } },
    });

    expect(html).toContain("[CYC-669] Dev");
    expect(html).toContain("Implement the gateway session viewer.");
    expect(html).toContain("Checking existing panel structure.");
    expect(html).toContain("Read packages/ui/src/react/loop-session-panel.tsx");
    expect(html).toContain("Ready to run the test suite.");
    expect(html).toContain("Waiting for permission approval.");
    expect(html).toContain(enUS["loop.session.truncated"]);

    expect(html).not.toContain("<script");
    expect(html).not.toContain("javascript:alert");

    expect(html).toContain('data-slot="permissions"');
    expect(html).toContain("Run shell command");
    expect(html).toContain("bun test ./packages/ui/test/loop-session-render.test.ts");
    expect(html).toContain('data-kind="loop-permission-approve"');
    expect(html).toContain('data-kind="loop-permission-deny"');
    expect(html).toContain(`>${enUS["loop.session.permission.approve"]}<`);
    expect(html).toContain(`>${enUS["loop.session.permission.deny"]}<`);
  });

  test("renders session content without Approve or Deny when no permission is pending", () => {
    const html = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "active",
      entries: sampleEntries,
      truncated: false,
      pendingPermissions: [],
      permissionStates: {},
    });

    expect(html).toContain("Implement the gateway session viewer.");
    expect(html).toContain("Ready to run the test suite.");
    expect(html).not.toContain('data-slot="permissions"');
    expect(html).not.toContain('data-kind="loop-permission-approve"');
    expect(html).not.toContain('data-kind="loop-permission-deny"');
  });

  test("renders responding, already_answered, and failed permission states explicitly", () => {
    const respondingHtml = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "waiting",
      entries: sampleEntries,
      truncated: false,
      pendingPermissions: [samplePermission],
      permissionStates: { "req-42": { kind: "responding", decision: "approve" } },
    });
    expect(respondingHtml).toContain(enUS["loop.session.permission.approving"]);
    expect(respondingHtml).toContain("disabled");

    const alreadyHtml = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "waiting",
      entries: sampleEntries,
      truncated: false,
      pendingPermissions: [samplePermission],
      permissionStates: { "req-42": { kind: "already_answered" } },
    });
    expect(alreadyHtml).toContain(enUS["loop.session.permission.already_answered"]);
    expect(alreadyHtml).not.toContain(enUS["loop.session.permission.approved"]);
    expect(alreadyHtml).not.toContain('data-kind="loop-permission-approve"');
    expect(alreadyHtml).not.toContain('data-kind="loop-permission-deny"');

    const failedHtml = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "waiting",
      entries: sampleEntries,
      truncated: false,
      pendingPermissions: [samplePermission],
      permissionStates: {
        "req-42": {
          kind: "failed",
          decision: "approve",
          reason: "session_ended",
          message: "Session already closed",
        },
      },
    });
    expect(failedHtml).toContain('role="alert"');
    expect(failedHtml).toContain(enUS["loop.session.permission.fail.session_ended"]);
    expect(failedHtml).toContain("Session already closed");
    expect(failedHtml).not.toContain(enUS["loop.session.permission.approved"]);
    expect(failedHtml).not.toContain('data-kind="loop-permission-approve"');
  });

  test("renders loading, error, and empty states", () => {
    const loadingHtml = renderView({ kind: "loading" });
    expect(loadingHtml).toContain(enUS["conversation.loading"]);

    const errorHtml = renderView({
      kind: "error",
      reason: "executor_offline",
      message: "executor-01 disconnected",
    });
    expect(errorHtml).toContain(enUS["loop.session.loadFail.title"]);
    expect(errorHtml).toContain(enUS["loop.session.loadFail.executor_offline"]);
    expect(errorHtml).toContain("executor-01 disconnected");

    const emptyHtml = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "idle",
      entries: [],
      truncated: false,
      pendingPermissions: [],
      permissionStates: {},
    });
    expect(emptyHtml).toContain(enUS["loop.session.empty.title"]);
    expect(emptyHtml).not.toContain('data-kind="loop-permission-approve"');
  });

  test("renders non-destructive refreshError banner alongside existing transcript and pending permissions", () => {
    const html = renderView({
      kind: "ready",
      sessionId: "sess-1",
      state: "waiting",
      entries: sampleEntries,
      truncated: false,
      pendingPermissions: [samplePermission],
      permissionStates: { "req-42": { kind: "responding", decision: "approve" } },
      refreshError: {
        reason: "executor_offline",
        message: "executor reconnecting",
      },
    });

    expect(html).toContain('data-slot="loop-session-refresh-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain(enUS["loop.session.loadFail.executor_offline"]);
    expect(html).toContain("executor reconnecting");
    expect(html).toContain("Implement the gateway session viewer.");
    expect(html).toContain("Run shell command");
    expect(html).toContain(enUS["loop.session.permission.approving"]);
  });
});
