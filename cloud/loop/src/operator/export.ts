// The read-only export an operator session reads (CYC-486): the Loop API's JSON for one Project, written under
// `<stateDir>/operator-export/` at every wake. The session gets this directory as a read root and nothing else of
// the state directory, so it never sees `loop.db`, `.env` files or the lock.

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOOP_API_RUNS_LIST, LOOP_BOARD_GET, LOOP_NOTICES_LIST } from "@cycle/protocol/loop";
import type { LoopApiHandler, ProjectApi } from "../api.ts";

export const EXPORT_DIR = "operator-export";
/** A run key is a tracker key: letters, digits and dashes. Anything else would be a path. */
const SAFE_KEY = /^[A-Za-z0-9_-]+$/;

export const exportDirOf = (stateDir: string): string => join(stateDir, EXPORT_DIR);

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const compactJson = (value: unknown): string => `${JSON.stringify(value)}\n`;

const totalByteSize = (files: Record<string, string>): number => {
  let total = 0;
  for (const content of Object.values(files)) total += Buffer.byteLength(content, "utf8");
  return total;
};

type ExportInput = {
  handler: LoopApiHandler;
  project: ProjectApi;
  runKeys: string[];
  events: { run: string }[];
};

type ExportParts = {
  board: unknown;
  runs: unknown;
  notices: unknown;
  eventsByKey: [string, { run: string }[]][];
};

const readExportParts = async (o: ExportInput): Promise<ExportParts> => {
  const params = { project: o.project.projectKey };
  // A part that cannot be read says so in its file; the session still gets the others.
  const part = async (method: string): Promise<unknown> => {
    try {
      return await o.handler.call(method, params);
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? ((error as { reason?: string }).reason ?? error.message)
            : "failed",
      };
    }
  };
  const board = await part(LOOP_BOARD_GET);
  const runs = await part(LOOP_API_RUNS_LIST);
  const notices = await part(LOOP_NOTICES_LIST);
  const eventsByKey: [string, { run: string }[]][] = [];
  for (const key of new Set(o.runKeys)) {
    if (!SAFE_KEY.test(key)) continue;
    eventsByKey.push([key, o.events.filter((e) => e.run === key)]);
  }
  return { board, runs, notices, eventsByKey };
};

const renderFiles = (
  parts: ExportParts,
  serialize: (value: unknown) => string,
): Record<string, string> => {
  const files: Record<string, string> = {
    "board.json": serialize(parts.board),
    "runs.json": serialize(parts.runs),
    "notices.json": serialize(parts.notices),
  };
  for (const [key, list] of parts.eventsByKey) {
    files[`events/${key}.json`] = serialize(list);
  }
  return files;
};

/** Builds the read-only export files map (`board.json`, `runs.json`, `notices.json`, `events/<key>.json`). */
const buildExportFiles = async (o: ExportInput): Promise<Record<string, string>> =>
  renderFiles(await readExportParts(o), json);

export type BoundedExportResult = {
  files: Record<string, string>;
  trimmed: boolean;
  beforeBytes: number;
  afterBytes: number;
  omittedEventFiles: number;
  omittedEvents: number;
  omittedRuns: number;
  omittedNotices: number;
};

const halveCounts = (start: number): number[] => {
  const steps: number[] = [];
  let n = start;
  while (n > 0) {
    n = Math.floor(n / 2);
    steps.push(n);
  }
  return steps;
};

/**
 * Builds the read-only export files and trims them deterministically when needed to fit daemon context limits
 * (`maxBytes` and `maxFiles`). Priority is given to active/blocked runs and the most recent events/runs/notices.
 * Throws a clear error if the export still exceeds the budget after trimming.
 */
export const buildBoundedExportFiles = async (
  o: ExportInput & { maxBytes: number; maxFiles: number },
): Promise<BoundedExportResult> => {
  const raw = await readExportParts(o);
  const full = renderFiles(raw, json);
  const beforeBytes = totalByteSize(full);
  if (Object.keys(full).length <= o.maxFiles && beforeBytes <= o.maxBytes) {
    return {
      files: full,
      trimmed: false,
      beforeBytes,
      afterBytes: beforeBytes,
      omittedEventFiles: 0,
      omittedEvents: 0,
      omittedRuns: 0,
      omittedNotices: 0,
    };
  }

  let omittedEventFiles = 0;
  let omittedEvents = 0;
  let omittedRuns = 0;
  let omittedNotices = 0;

  const maxEventFiles = Math.max(0, o.maxFiles - 3);
  let eventsByKey = raw.eventsByKey;
  if (eventsByKey.length > maxEventFiles) {
    omittedEventFiles = eventsByKey.length - maxEventFiles;
    eventsByKey = eventsByKey.slice(0, maxEventFiles);
  }

  let board: unknown = raw.board;
  let runs: unknown = raw.runs;
  let notices: unknown = raw.notices;

  const currentFiles = () => renderFiles({ board, runs, notices, eventsByKey }, compactJson);
  let files = currentFiles();
  let afterBytes = totalByteSize(files);

  // 1. Cap events per file (keep most recent events) while over byte budget.
  if (afterBytes > o.maxBytes && eventsByKey.length > 0) {
    const maxLen = Math.max(...eventsByKey.map(([, list]) => list.length));
    for (const cap of halveCounts(maxLen)) {
      let dropped = 0;
      const next: [string, { run: string }[]][] = eventsByKey.map(([key, list]) => {
        if (list.length <= cap) return [key, list];
        dropped += list.length - cap;
        return [key, list.slice(list.length - cap)];
      });
      const candidate = renderFiles({ board, runs, notices, eventsByKey: next }, compactJson);
      const bytes = totalByteSize(candidate);
      if (bytes <= o.maxBytes || cap === 0) {
        eventsByKey = next;
        omittedEvents = dropped;
        files = candidate;
        afterBytes = bytes;
        break;
      }
    }
  }

  // 2. Trim runs.json: keep active/blocked and wake-target runs first, then most recently updated done runs.
  if (
    afterBytes > o.maxBytes &&
    typeof runs === "object" &&
    runs !== null &&
    Array.isArray((runs as { runs?: unknown }).runs)
  ) {
    const runsObj = runs as { runs: { key?: string; state?: string; updatedAt?: string }[] };
    const allRuns = runsObj.runs;
    const targetKeys = new Set(o.runKeys);
    const byRecent = (a: { updatedAt?: string }, b: { updatedAt?: string }) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    const priority = allRuns
      .filter((r) => r.state !== "done" || (r.key !== undefined && targetKeys.has(r.key)))
      .sort(byRecent);
    const historical = allRuns
      .filter((r) => r.state === "done" && (r.key === undefined || !targetKeys.has(r.key)))
      .sort(byRecent);
    const ordered = [...priority, ...historical];

    // First try dropping historical done runs progressively, then priority runs if still over budget.
    const candidates: number[] = [
      ...halveCounts(historical.length).map((k) => priority.length + k),
      ...halveCounts(priority.length),
    ];
    for (const keepCount of candidates) {
      const kept = ordered.slice(0, keepCount);
      const nextRuns = {
        ...runsObj,
        runs: kept,
        trimmed: true,
        totalRuns: allRuns.length,
        keptRuns: kept.length,
      };
      const candidate = renderFiles({ board, runs: nextRuns, notices, eventsByKey }, compactJson);
      const bytes = totalByteSize(candidate);
      if (bytes <= o.maxBytes || keepCount === 0) {
        runs = nextRuns;
        omittedRuns = allRuns.length - kept.length;
        files = candidate;
        afterBytes = bytes;
        break;
      }
    }
  }

  // 3. Trim notices.json (already sorted newest first).
  if (
    afterBytes > o.maxBytes &&
    typeof notices === "object" &&
    notices !== null &&
    Array.isArray((notices as { notices?: unknown }).notices)
  ) {
    const noticesObj = notices as { notices: unknown[] };
    const allNotices = noticesObj.notices;
    for (const keepCount of halveCounts(allNotices.length)) {
      const kept = allNotices.slice(0, keepCount);
      const nextNotices = {
        ...noticesObj,
        notices: kept,
        trimmed: true,
        totalNotices: allNotices.length,
        keptNotices: kept.length,
      };
      const candidate = renderFiles(
        { board, runs, notices: nextNotices, eventsByKey },
        compactJson,
      );
      const bytes = totalByteSize(candidate);
      if (bytes <= o.maxBytes || keepCount === 0) {
        notices = nextNotices;
        omittedNotices = allNotices.length - kept.length;
        files = candidate;
        afterBytes = bytes;
        break;
      }
    }
  }

  // 4. Trim board.json cards (closed columns first, then per-column cap) if board alone overflows.
  if (
    afterBytes > o.maxBytes &&
    typeof board === "object" &&
    board !== null &&
    Array.isArray((board as { columns?: unknown }).columns)
  ) {
    const boardObj = board as { columns: { stateType?: string; cards?: unknown[] }[] };
    const maxCards = Math.max(
      0,
      ...boardObj.columns.map((c) => (Array.isArray(c.cards) ? c.cards.length : 0)),
    );
    for (const cap of [maxCards, ...halveCounts(maxCards)]) {
      const nextBoard = {
        ...boardObj,
        trimmed: true,
        columns: boardObj.columns.map((col) => {
          const cards = Array.isArray(col.cards) ? col.cards : [];
          if (col.stateType === "completed" || col.stateType === "canceled") {
            return { ...col, cards: [] };
          }
          return { ...col, cards: cards.slice(0, cap) };
        }),
      };
      const candidate = renderFiles({ board: nextBoard, runs, notices, eventsByKey }, compactJson);
      const bytes = totalByteSize(candidate);
      if (bytes <= o.maxBytes || cap === 0) {
        board = nextBoard;
        files = candidate;
        afterBytes = bytes;
        break;
      }
    }
  }

  const fileCount = Object.keys(files).length;
  if (afterBytes > o.maxBytes || fileCount > o.maxFiles) {
    throw new Error(
      `operator export overflow: ${afterBytes} bytes (${fileCount} files) exceeds daemon context limit (${o.maxBytes} bytes, ${o.maxFiles} files)`,
    );
  }

  return {
    files,
    trimmed: true,
    beforeBytes,
    afterBytes,
    omittedEventFiles,
    omittedEvents,
    omittedRuns,
    omittedNotices,
  };
};

/** Writes board, runs, notices and the events of `runKeys`; returns the directory. Each wake starts from an empty one. */
export const writeExport = async (o: {
  handler: LoopApiHandler;
  project: ProjectApi;
  stateDir: string;
  runKeys: string[];
  events: { run: string }[];
}): Promise<string> => {
  const files = await buildExportFiles(o);
  const dir = exportDirOf(o.stateDir);
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, "events"), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }
  return dir;
};
