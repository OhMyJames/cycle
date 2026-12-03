import {
  type AgentApp,
  type AgentConnection,
  type AgentContext,
  methods,
  ndJsonStream,
  RequestError,
  type SessionUpdate,
  type Stream,
} from "@agentclientprotocol/sdk/experimental/v2";
import { META, PLAN_USAGE_UPDATE, type PlanWindow } from "@cycle/protocol";
import type { AgentTarget } from "./agents.ts";

/**
 * Parses `process.env.CYCLE_ADAPTER_CONFIG` and verifies it carries an explicit `env` map.
 * Every Cycle adapter receives all configuration here rather than inheriting host environment variables.
 */
export const readAdapterConfig = <T extends { env: Record<string, string> }>(
  raw: string | undefined = process.env.CYCLE_ADAPTER_CONFIG,
): T => {
  if (raw === undefined) {
    throw new Error("CYCLE_ADAPTER_CONFIG is not set");
  }
  const parsed = JSON.parse(raw) as T | null;
  if (!parsed || typeof parsed !== "object" || typeof parsed.env !== "object" || !parsed.env) {
    throw new Error("CYCLE_ADAPTER_CONFIG must contain an explicit environment");
  }
  return parsed;
};

/**
 * Connects an ACP v2 `AgentApp` (or router) to this process's `stdin`/`stdout` NDJSON streams and waits until
 * the connection closes, invoking `options.close` on teardown. Uses Node `process.stdin`/`stdout` so it runs
 * identically under Bun and Node.
 */
export const serveAcpStdio = async (
  app: { connect(stream: Stream): { readonly closed: Promise<void> } },
  options: { close?: () => void } = {},
): Promise<void> => {
  const stream = ndJsonStream(
    new WritableStream({
      write: (chunk) => {
        process.stdout.write(chunk);
      },
    }),
    new ReadableStream({
      start(controller) {
        process.stdin.on("data", (chunk) =>
          controller.enqueue(
            typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk),
          ),
        );
        process.stdin.on("end", () => controller.close());
      },
    }),
  );
  try {
    await app.connect(stream).closed;
  } finally {
    options.close?.();
  }
};

/** Schedules process exit after a short flush window so a final `state_update: idle` error notification reaches stdout. */
export const exitAfterFlush = (code = 1, delayMs = 200): void => {
  setTimeout(() => process.exit(code), delayMs);
};

export type InProcessAdapterInstance = {
  app: AgentApp;
  close?: () => void;
};

/**
 * Connects an ACP v2 `AgentApp` directly inside the daemon process (zero middleman process, zero JSON serialization).
 * When the backend agent process exits unexpectedly (`onFatalExit`), active ACP connections close after `flushMs` so
 * any final `state_update: idle` notification reaches the daemon without terminating it.
 */
export const connectInProcessAdapter = async (
  create: (onFatalExit: () => void) => InProcessAdapterInstance | Promise<InProcessAdapterInstance>,
  flushMs = 200,
): Promise<AgentTarget> => {
  const connections = new Set<AgentConnection>();
  let closed = false;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let adapter: InProcessAdapterInstance | undefined;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    clearTimeout(exitTimer);
    try {
      adapter?.close?.();
    } finally {
      for (const conn of connections) conn.close();
      connections.clear();
    }
  };
  const onFatalExit = () => {
    if (closed || exitTimer !== undefined) return;
    exitTimer = setTimeout(shutdown, flushMs);
    exitTimer.unref?.();
  };
  adapter = await create(onFatalExit);
  adapter.app.onConnect((conn) => {
    if (closed) {
      conn.close();
      return;
    }
    connections.add(conn);
    void conn.closed.finally(() => connections.delete(conn));
  });
  return {
    target: adapter.app,
    kill: shutdown,
  };
};

/** Rejects `session/resume` requests carrying a non-null `replayFrom` cursor (Cycle's daemon owns JSONL history). */
export const assertNoReplayFrom = (replayFrom: unknown): void => {
  if (replayFrom !== undefined && replayFrom !== null) {
    throw new RequestError(-32602, "This agent does not replay history", { replayFrom });
  }
};

export type FormSpec = {
  message: string;
  requestedSchema: unknown;
};

export type FormAnswer =
  | {
      action: "accept" | "decline" | "cancel";
      content?: Record<string, unknown> | null | undefined;
    }
  | "unavailable"
  | "aborted";

/**
 * Sends an ACP v2 `elicitation/create` (`mode: "form"`) request with bounded abort-signal race cleanup (never leaking
 * listeners on long-lived signals) and maps `META.noClient` or transport errors to `"unavailable"`.
 */
export const askForm = async (
  client: AgentContext | undefined,
  sessionId: string | undefined,
  canElicit: boolean | (() => boolean),
  form: FormSpec,
  signal: AbortSignal | undefined,
): Promise<FormAnswer> => {
  const allowed = typeof canElicit === "function" ? canElicit() : canElicit;
  if (!allowed || !client || !sessionId || !signal) return "unavailable";
  if (signal.aborted) return "aborted";
  let forget = () => {};
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    const onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    forget = () => signal.removeEventListener("abort", onAbort);
  });
  type WireFormResponse = {
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown> | null | undefined;
    _meta?: Record<string, unknown> | null | undefined;
  };
  const answer = client
    .request(methods.client.elicitation.create, { sessionId, mode: "form", ...form } as never, {
      cancellationSignal: signal,
      stopWaitingOnCancel: true,
    })
    .then(
      (r) => r as unknown as WireFormResponse | null,
      () => "failed" as const,
    );
  const response = await Promise.race([answer, aborted]).finally(forget);
  if (response === "aborted") return "aborted";
  if (response === "failed") return signal.aborted ? "aborted" : "unavailable";
  if (typeof response !== "object" || response === null) return "unavailable";
  if (response._meta?.[META.noClient] === true) return "unavailable";
  return { action: response.action, content: response.content };
};

/** Formats an automatic API retry event as an ACP `notice` carrying `_meta["cycle/retry"]` (docs/protocol.md §8). */
export const retryNotice = (fields: {
  attempt?: unknown;
  maxRetries?: unknown;
  delayMs?: unknown;
  status?: unknown;
}): SessionUpdate => {
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const attempt = num(fields.attempt);
  const maxRetries = num(fields.maxRetries);
  const delayMs = num(fields.delayMs);
  const status = num(fields.status);
  return {
    sessionUpdate: "notice",
    severity: "info",
    title:
      attempt !== undefined && maxRetries !== undefined
        ? `Retrying the request (attempt ${attempt} of ${maxRetries})`
        : "Retrying the request",
    _meta: {
      [META.retry]: {
        ...(attempt !== undefined ? { attempt } : {}),
        ...(maxRetries !== undefined ? { maxRetries } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(status !== undefined ? { status } : {}),
      },
    },
  } as SessionUpdate;
};

/** Deduplicated emitter for `_cycle/plan_usage` windows, rolling back the cached key if notification delivery fails. */
export class PlanUsageNotifier {
  #key: string | undefined;

  async emit(
    windows: readonly PlanWindow[],
    send: (update: SessionUpdate) => Promise<void> | void,
  ): Promise<void> {
    if (windows.length === 0) return;
    const key = JSON.stringify(windows);
    if (key === this.#key) return;
    this.#key = key;
    try {
      await send({
        sessionUpdate: PLAN_USAGE_UPDATE,
        windows,
        at: Date.now(),
      } as unknown as SessionUpdate);
    } catch {
      if (this.#key === key) this.#key = undefined;
    }
  }
}

/** Maximum size (in UTF-16 code units / bytes for ASCII) kept in a single tool output or diff patch update. */
export const MAX_PATCH = 100_000;

const codePointCount = (text: string): number => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/** Truncates long tool output keeping the tail (without splitting a UTF-16 surrogate pair). */
export const outputTail = (text: string, limit = MAX_PATCH): string => {
  if (text.length <= limit) return text;
  let cut = text.length - limit;
  const code = text.charCodeAt(cut);
  if (code >= 0xdc00 && code <= 0xdfff) cut++;
  return `… ${codePointCount(text.slice(0, cut))} earlier characters not shown\n${text.slice(cut)}`;
};

/** Truncates long tool output or title keeping the head (without splitting a UTF-16 surrogate pair). */
export const outputHead = (text: string, limit = MAX_PATCH): string => {
  if (text.length <= limit) return text;
  let end = limit;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${text.slice(0, end)}\n… ${codePointCount(text.slice(end))} more characters not shown`;
};

const splitLines = (text: string): string[] => {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines;
};

export type UnifiedDiffResult = {
  block: {
    type: "diff";
    changes: Array<{ operation: "add" | "modify" | "delete"; path: string }>;
    patch: { format: "git_patch"; text: string } | null;
  };
  additions: number;
  deletions: number;
  created: boolean;
};

/** Builds a 3-line-context unified `git_patch` diff block and line statistics from before/after texts. */
export const gitPatchFromTexts = (
  path: string,
  oldText: string | null | undefined,
  newText: string,
  maxPatchBytes = MAX_PATCH,
): UnifiedDiffResult => {
  const created = oldText === null || oldText === undefined;
  const at = path.startsWith("/") ? path : `/${path}`;
  const header = [
    `diff --git a${at} b${at}`,
    created ? "--- /dev/null" : `--- a${at}`,
    `+++ b${at}`,
  ].join("\n");

  const newLines = splitLines(newText);
  if (created) {
    const additions = newLines.length;
    const body =
      additions > 0
        ? `${header}\n@@ -0,0 +1,${additions} @@\n${newLines.map((l) => `+${l}`).join("\n")}\n`
        : `${header}\n`;
    return {
      block: {
        type: "diff",
        changes: [{ operation: "add", path }],
        patch: body.length <= maxPatchBytes ? { format: "git_patch", text: body } : null,
      },
      additions,
      deletions: 0,
      created: true,
    };
  }

  const oldLines = splitLines(oldText);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const deletions = oldMid.length;
  const additions = newMid.length;

  if (deletions === 0 && additions === 0) {
    return {
      block: {
        type: "diff",
        changes: [{ operation: "modify", path }],
        patch: null,
      },
      additions: 0,
      deletions: 0,
      created: false,
    };
  }

  const ctxBefore = Math.min(3, prefix);
  const ctxAfter = Math.min(3, suffix);
  const oldStart = prefix - ctxBefore + 1;
  const newStart = prefix - ctxBefore + 1;
  const oldCount = ctxBefore + deletions + ctxAfter;
  const newCount = ctxBefore + additions + ctxAfter;
  const hunkLines = [
    ...oldLines.slice(prefix - ctxBefore, prefix).map((l) => ` ${l}`),
    ...oldMid.map((l) => `-${l}`),
    ...newMid.map((l) => `+${l}`),
    ...oldLines
      .slice(oldLines.length - suffix, oldLines.length - suffix + ctxAfter)
      .map((l) => ` ${l}`),
  ];
  const body = `${header}\n@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${hunkLines.join("\n")}\n`;
  return {
    block: {
      type: "diff",
      changes: [{ operation: "modify", path }],
      patch: body.length <= maxPatchBytes ? { format: "git_patch", text: body } : null,
    },
    additions,
    deletions,
    created: false,
  };
};

/** Formats `mcp__<server>__<tool>` into `"server · tool"`, matching configured server names (slugified) longest-first. */
export const mcpToolTitle = (
  toolName: string,
  servers: readonly string[] = [],
): string | undefined => {
  if (!toolName.startsWith("mcp__")) return undefined;
  const known = servers
    .map((server) => ({ server, as: server.replace(/[^a-zA-Z0-9_-]/g, "_") }))
    .sort((a, b) => b.as.length - a.as.length)
    .find(
      ({ as }) => toolName.startsWith(`mcp__${as}__`) && toolName.length > `mcp__${as}__`.length,
    );
  if (known !== undefined) {
    return `${known.server} · ${toolName.slice(`mcp__${known.as}__`.length)}`;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return mcp !== null ? `${mcp[1]} · ${mcp[2]}` : undefined;
};
