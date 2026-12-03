import { INVALID_PARAMS, RpcError } from "../errors.ts";
import { compactChunks } from "./compact.ts";
import type { LogRecord, SessionLog } from "./types.ts";

/**
 * Sends a client the records after `after`, then every later one, in seq order, none twice and none
 * missed, though records are being appended while it runs (docs/protocol.md §7).
 *
 * The order of the steps is what makes that so: subscribe first, so that nothing appended from here
 * on is lost; note the last seq written; read up to it from the file; then send what was held back,
 * but only what is past that point. `send` is awaited, so a slow client slows only itself.
 *
 * Resolves when the replay is done and the client is live. The returned function ends the live part.
 */
export const attach = async (
  log: SessionLog,
  after: number,
  send: (record: LogRecord) => void | Promise<void>,
  /**
   * Runs once the history has been sent and before the client is live, with the last seq sent.
   * What it sends comes after the replay and before any live record.
   */
  beforeLive?: (replayedTo: number) => void | Promise<void>,
): Promise<{ replayedTo: number; detach: () => void; flush: () => Promise<void> }> => {
  if (!Number.isInteger(after) || after < 0 || after > log.lastSeq()) {
    throw new RpcError(INVALID_PARAMS, "Nothing at that point in the session's history", {
      sessionId: log.sessionId,
      after,
      lastSeq: log.lastSeq(),
    });
  }
  let live = false;
  let held: LogRecord[] = [];
  let sent = after;
  let failure: unknown;
  let inflight: Promise<void> = Promise.resolve();

  const unsubscribe = log.subscribe((record) => {
    if (!live) held.push(record);
    else if (record.seq > sent) {
      const sentNow = Promise.resolve(send(record)).catch((error) => {
        failure = error;
      });
      inflight = inflight.then(() => sentNow);
    }
  });

  try {
    const upTo = log.lastSeq();
    const rawHistory = after < upTo ? await log.read({ after, upTo }) : [];
    const history = rawHistory.length >= 4 ? compactChunks(rawHistory) : rawHistory;
    for (const record of history) {
      await send(record);
      sent = record.seq;
    }
    let snapshot = beforeLive;
    while (held.length || snapshot) {
      if (held.length) {
        const batch = held;
        held = [];
        for (const record of batch) {
          if (record.seq <= sent) continue;
          await send(record);
          sent = record.seq;
        }
      } else if (snapshot) {
        await snapshot(sent);
        snapshot = undefined;
      }
    }
    live = true;
  } catch (error) {
    unsubscribe();
    throw error;
  }
  if (failure !== undefined) {
    unsubscribe();
    throw failure;
  }
  return { replayedTo: sent, detach: unsubscribe, flush: () => inflight };
};
