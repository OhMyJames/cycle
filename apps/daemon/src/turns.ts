import type { LogRecord } from "./log/types.ts";

export type Activity = {
  sessionId: string;
  title?: string;
  turn: boolean;
  pending: number;
  background: number;
  queued: number;
};

export const opensOrEndsTurn = (update: Record<string, unknown>): boolean | undefined => {
  if (update.sessionUpdate === "user_message") return true;
  if (update.sessionUpdate !== "state_update") return undefined;
  if (update.state === "running" || update.state === "requires_action") return true;
  if (update.state === "idle") return false;
  return undefined;
};

export const turnLeftOpen = (records: readonly LogRecord[]): boolean => {
  let open = false;
  for (const record of records) {
    if (record.kind !== "update") continue;
    const said = opensOrEndsTurn(record.data as Record<string, unknown>);
    if (said !== undefined) open = said;
  }
  return open;
};

export const isUserMessage = (record: LogRecord): boolean =>
  record.kind === "update" &&
  (record.data as { sessionUpdate?: unknown } | null)?.sessionUpdate === "user_message";
