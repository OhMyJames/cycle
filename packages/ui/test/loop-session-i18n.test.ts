import { expect, test } from "bun:test";
import type {
  LoopPermissionAnswerFailure,
  LoopSessionEntryKind,
  LoopSessionReadFailure,
  LoopSessionState,
} from "../src/api.ts";
import { createTranslator, type Messages, SOURCE_LOCALE } from "../src/i18n.ts";
import { enUS } from "../src/messages/en-US.ts";
import { zhCN } from "../src/messages/zh-CN.ts";

const LOOP_SESSION_KEYS = [
  "loop.session.refresh",
  "loop.session.readOnlyHint",
  "loop.session.truncated",
  "loop.session.empty.title",
  "loop.session.empty.body",
  "loop.session.state.active",
  "loop.session.state.waiting",
  "loop.session.state.idle",
  "loop.session.state.ended",
  "loop.session.entry.user",
  "loop.session.entry.assistant",
  "loop.session.entry.thought",
  "loop.session.entry.tool",
  "loop.session.entry.notice",
  "loop.session.loadFail.title",
  "loop.session.loadFail.executor_offline",
  "loop.session.loadFail.session_not_found",
  "loop.session.loadFail.forbidden",
  "loop.session.loadFail.no_server",
  "loop.session.loadFail.unsupported",
  "loop.session.loadFail.unreachable",
  "loop.session.permission.region",
  "loop.session.permission.approve",
  "loop.session.permission.deny",
  "loop.session.permission.approving",
  "loop.session.permission.denying",
  "loop.session.permission.approved",
  "loop.session.permission.denied",
  "loop.session.permission.already_answered",
  "loop.session.permission.fail.session_ended",
  "loop.session.permission.fail.executor_offline",
  "loop.session.permission.fail.not_found",
  "loop.session.permission.fail.forbidden",
  "loop.session.permission.fail.no_server",
  "loop.session.permission.fail.unsupported",
  "loop.session.permission.fail.refused",
  "loop.session.permission.tool",
  "loop.session.permission.role",
] as const;

test("en-US and zh-CN define all Loop session panel copy keys", () => {
  for (const key of LOOP_SESSION_KEYS) {
    const en = enUS[key];
    const zh = zhCN[key];
    expect(typeof en, `en-US missing ${key}`).toBe("string");
    expect(typeof zh, `zh-CN missing ${key}`).toBe("string");
    expect(String(en).trim().length, `en-US empty ${key}`).toBeGreaterThan(0);
    expect(String(zh).trim().length, `zh-CN empty ${key}`).toBeGreaterThan(0);
  }
});

test("every session state, entry kind, and failure reason has en-US and zh-CN copy", () => {
  const states: readonly LoopSessionState[] = ["active", "waiting", "idle", "ended"];
  const entryKinds: readonly LoopSessionEntryKind[] = [
    "user",
    "assistant",
    "thought",
    "tool",
    "notice",
  ];
  const loadFailures: readonly LoopSessionReadFailure[] = [
    "executor_offline",
    "session_not_found",
    "forbidden",
    "no_server",
    "unsupported",
    "unreachable",
  ];
  const answerFailures: readonly LoopPermissionAnswerFailure[] = [
    "already_answered",
    "session_ended",
    "executor_offline",
    "not_found",
    "forbidden",
    "no_server",
    "unsupported",
    "refused",
  ];

  const keys = [
    ...states.map((s) => `loop.session.state.${s}`),
    ...entryKinds.map((k) => `loop.session.entry.${k}`),
    ...loadFailures.map((r) => `loop.session.loadFail.${r}`),
    ...answerFailures.map((r) =>
      r === "already_answered"
        ? "loop.session.permission.already_answered"
        : `loop.session.permission.fail.${r}`,
    ),
  ];

  const enMessages: Messages = enUS;
  const zhMessages: Messages = zhCN;
  for (const key of keys) {
    expect(typeof enMessages[key], `en-US missing ${key}`).toBe("string");
    expect(typeof zhMessages[key], `zh-CN missing ${key}`).toBe("string");
  }
});

test("parameterized Loop session keys interpolate in both en-US and zh-CN", () => {
  const en = createTranslator(SOURCE_LOCALE, enUS);
  const zh = createTranslator("zh-CN", zhCN, enUS);

  expect(en.t("loop.session.permission.tool", { tool: "bash" })).toContain("bash");
  expect(zh.t("loop.session.permission.tool", { tool: "bash" })).toContain("bash");
  expect(en.t("loop.session.permission.role", { role: "dev" })).toContain("dev");
  expect(zh.t("loop.session.permission.role", { role: "dev" })).toContain("dev");
});
