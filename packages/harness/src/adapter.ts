import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { META, PLAN_USAGE_UPDATE, type PlanWindow } from "@cycle/protocol";
import type { AgentTarget } from "./index.ts";
export const readAdapterConfig = <T extends { env: Record<string, string> }>(
  raw: string | undefined = process.env.CYCLE_ADAPTER_CONFIG,
): T => {
  if (raw === undefined) throw new Error("CYCLE_ADAPTER_CONFIG is not set");
  const parsed = JSON.parse(raw) as T | null;
  if (!parsed || typeof parsed !== "object" || typeof parsed.env !== "object" || !parsed.env)
    throw new Error("CYCLE_ADAPTER_CONFIG must contain an explicit environment");
  return parsed;
};
export const serveAcpStdio = async (
  app: { connect(stream: acp.Stream): { readonly closed: Promise<void> } },
  options: { close?: () => void } = {},
): Promise<void> => {
  const stream = acp.ndJsonStream(
    new WritableStream({ write: (c) => void process.stdout.write(c) }),
    new ReadableStream({
      start(ctrl) {
        process.stdin.on("data", (c) =>
          ctrl.enqueue(typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c)),
        );
        process.stdin.on("end", () => ctrl.close());
      },
    }),
  );
  try {
    await app.connect(stream).closed;
  } finally {
    options.close?.();
  }
};
export const exitAfterFlush = (code = 1, delayMs = 200): void =>
  void setTimeout(() => process.exit(code), delayMs);
export type InProcessAdapterInstance = { app: acp.AgentApp; close?: () => void };
export const connectInProcessAdapter = async (
  create: (onFatalExit: () => void) => InProcessAdapterInstance | Promise<InProcessAdapterInstance>,
  flushMs = 200,
): Promise<AgentTarget> => {
  const conns = new Set<acp.AgentConnection>();
  let [closed, exitTimer, adapter] = [
    false,
    undefined as ReturnType<typeof setTimeout> | undefined,
    undefined as InProcessAdapterInstance | undefined,
  ];
  const shutdown = () => {
    if (closed) return;
    closed = true;
    clearTimeout(exitTimer);
    try {
      adapter?.close?.();
    } finally {
      for (const c of conns) c.close();
      conns.clear();
    }
  };
  adapter = await create(() => {
    if (!closed && exitTimer === undefined)
      exitTimer = setTimeout(shutdown, flushMs).unref?.() ?? exitTimer;
  });
  adapter.app.onConnect((c) => {
    if (closed) return c.close();
    conns.add(c);
    void c.closed.finally(() => conns.delete(c));
  });
  return { target: adapter.app, kill: shutdown };
};
export const assertNoReplayFrom = (replayFrom: unknown): void => {
  if (replayFrom !== undefined && replayFrom !== null)
    throw new acp.RequestError(-32602, "This agent does not replay history", { replayFrom });
};
export type FormSpec = { message: string; requestedSchema: unknown };
export type FormAnswer =
  | {
      action: "accept" | "decline" | "cancel";
      content?: Record<string, unknown> | null | undefined;
    }
  | "unavailable"
  | "aborted";
export const askForm = async (
  client: acp.AgentContext | undefined,
  sessionId: string | undefined,
  canElicit: boolean | (() => boolean),
  form: FormSpec,
  signal: AbortSignal | undefined,
): Promise<FormAnswer> => {
  if (
    !(typeof canElicit === "function" ? canElicit() : canElicit) ||
    !client ||
    !sessionId ||
    !signal
  )
    return "unavailable";
  if (signal.aborted) return "aborted";
  let forget = () => {};
  const aborted = new Promise<"aborted">((res) => {
    const fn = () => res("aborted");
    signal.addEventListener("abort", fn, { once: true });
    forget = () => signal.removeEventListener("abort", fn);
  });
  type Wire = {
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown> | null;
    _meta?: Record<string, unknown> | null;
  };
  const req = client
    .request(acp.methods.client.elicitation.create, { sessionId, mode: "form", ...form } as never, {
      cancellationSignal: signal,
      stopWaitingOnCancel: true,
    })
    .then((r) => r as unknown as Wire | null)
    .catch(() => "failed" as const);
  const res = await Promise.race([req, aborted]).finally(forget);
  if (res === "aborted") return "aborted";
  if (res === "failed") return signal.aborted ? "aborted" : "unavailable";
  return typeof res !== "object" || res === null || res._meta?.[META.noClient] === true
    ? "unavailable"
    : { action: res.action, content: res.content };
};
export const retryNotice = (fields: {
  attempt?: unknown;
  maxRetries?: unknown;
  delayMs?: unknown;
  status?: unknown;
}): acp.SessionUpdate => {
  const meta: Record<string, number> = {};
  for (const k of ["attempt", "maxRetries", "delayMs", "status"] as const)
    if (typeof fields[k] === "number" && Number.isFinite(fields[k])) meta[k] = fields[k];
  const title =
    meta.attempt !== undefined && meta.maxRetries !== undefined
      ? `Retrying the request (attempt ${meta.attempt} of ${meta.maxRetries})`
      : "Retrying the request";
  return {
    sessionUpdate: "notice",
    severity: "info",
    title,
    _meta: { [META.retry]: meta },
  } as acp.SessionUpdate;
};
export class PlanUsageNotifier {
  #key: string | undefined;
  async emit(
    windows: readonly PlanWindow[],
    send: (u: acp.SessionUpdate) => Promise<void> | void,
  ): Promise<void> {
    if (!windows.length) return;
    const key = JSON.stringify(windows);
    if (key === this.#key) return;
    this.#key = key;
    try {
      await send({
        sessionUpdate: PLAN_USAGE_UPDATE,
        windows,
        at: Date.now(),
      } as unknown as acp.SessionUpdate);
    } catch {
      if (this.#key === key) this.#key = undefined;
    }
  }
}
export const MAX_PATCH = 100_000;
const cpLen = (t: string) => [...t].length;
export const outputTail = (text: string, limit = MAX_PATCH): string => {
  if (text.length <= limit) return text;
  let cut = text.length - limit;
  if (text.charCodeAt(cut) >= 0xdc00 && text.charCodeAt(cut) <= 0xdfff) cut++;
  return `… ${cpLen(text.slice(0, cut))} earlier characters not shown\n${text.slice(cut)}`;
};
export const outputHead = (text: string, limit = MAX_PATCH): string => {
  if (text.length <= limit) return text;
  let end = limit;
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return `${text.slice(0, end)}\n… ${cpLen(text.slice(end))} more characters not shown`;
};
const splitLines = (t: string): string[] => {
  if (!t) return [];
  const norm = t.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (norm.endsWith("\n")) lines.pop();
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
export const gitPatchFromTexts = (
  path: string,
  oldText: string | null | undefined,
  newText: string,
  maxPatchBytes = MAX_PATCH,
): UnifiedDiffResult => {
  const created = oldText == null;
  const at = path.startsWith("/") ? path : `/${path}`;
  const header = `diff --git a${at} b${at}\n${created ? "--- /dev/null" : `--- a${at}`}\n+++ b${at}`;
  const out = (
    operation: "add" | "modify",
    body: string | null,
    additions: number,
    deletions: number,
  ): UnifiedDiffResult => ({
    block: {
      type: "diff",
      changes: [{ operation, path }],
      patch:
        body !== null && body.length <= maxPatchBytes ? { format: "git_patch", text: body } : null,
    },
    additions,
    deletions,
    created,
  });
  const newLines = splitLines(newText);
  if (created) {
    const n = newLines.length;
    const body =
      n > 0
        ? `${header}\n@@ -0,0 +1,${n} @@\n${newLines.map((l) => `+${l}`).join("\n")}\n`
        : `${header}\n`;
    return out("add", body, n, 0);
  }
  const oldLines = splitLines(oldText);
  let [p, s] = [0, 0];
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  while (
    s < oldLines.length - p &&
    s < newLines.length - p &&
    oldLines[oldLines.length - 1 - s] === newLines[newLines.length - 1 - s]
  )
    s++;
  const [oldMid, newMid] = [
    oldLines.slice(p, oldLines.length - s),
    newLines.slice(p, newLines.length - s),
  ];
  if (!oldMid.length && !newMid.length) return out("modify", null, 0, 0);
  const [before, after] = [Math.min(3, p), Math.min(3, s)];
  const start = p - before + 1;
  const hunk = [
    ...oldLines.slice(p - before, p).map((l) => ` ${l}`),
    ...oldMid.map((l) => `-${l}`),
    ...newMid.map((l) => `+${l}`),
    ...oldLines.slice(oldLines.length - s, oldLines.length - s + after).map((l) => ` ${l}`),
  ].join("\n");
  return out(
    "modify",
    `${header}\n@@ -${start},${before + oldMid.length + after} +${start},${before + newMid.length + after} @@\n${hunk}\n`,
    newMid.length,
    oldMid.length,
  );
};
export const mcpToolTitle = (
  toolName: string,
  servers: readonly string[] = [],
): string | undefined => {
  if (!toolName.startsWith("mcp__")) return undefined;
  const known = servers
    .map((s) => ({ server: s, as: s.replace(/[^a-zA-Z0-9_-]/g, "_") }))
    .sort((a, b) => b.as.length - a.as.length)
    .find(
      ({ as }) => toolName.startsWith(`mcp__${as}__`) && toolName.length > `mcp__${as}__`.length,
    );
  if (known) return `${known.server} · ${toolName.slice(`mcp__${known.as}__`.length)}`;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return mcp ? `${mcp[1]} · ${mcp[2]}` : undefined;
};
