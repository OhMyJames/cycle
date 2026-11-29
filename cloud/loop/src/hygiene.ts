// Deterministic pre-QA worktree hygiene and Task Graph filesHint scope audit.
// Pure functions so verify, QA and PR review share the exact same rules without adding logic to engine/.

import type { TaskGraph } from "./graph.ts";

const STRAY_ARTIFACT_PATTERNS: readonly RegExp[] = [
  // `sed -i ''` backup copies like `docs/protocol.md-e` or `src/app.ts-e`.
  /\.[a-z0-9]+-e$/i,
  // Patch, backup, and editor swap artifacts.
  /\.(orig|rej|bak|swp|swo)$/i,
  /~$/,
  // OS directory metadata files.
  /(^|\/)\.DS_Store$/,
  /(^|\/)Thumbs\.db$/i,
];

const normalizePath = (raw: string): string =>
  raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");

/** Returns committed changed files that look like stray backup, editor, or OS artifacts. */
export const findStrayArtifacts = (files: readonly string[]): string[] => {
  const found: string[] = [];
  for (const raw of files) {
    const file = normalizePath(raw);
    if (file === "") continue;
    if (STRAY_ARTIFACT_PATTERNS.some((pattern) => pattern.test(file))) {
      found.push(raw);
    }
  }
  return found;
};

/** Returns all unique, normalized `filesHint` entries declared across a Task Graph's nodes. */
export const collectGraphHints = (graph: TaskGraph | undefined): string[] => {
  if (graph === undefined) return [];
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const node of graph.nodes) {
    for (const raw of node.filesHint) {
      const hint = normalizePath(raw);
      if (hint === "" || seen.has(hint)) continue;
      seen.add(hint);
      hints.push(hint);
    }
  }
  return hints;
};

const matchesHint = (file: string, hint: string): boolean => {
  if (hint === ".") return true;
  if (hint.includes("*")) return new Bun.Glob(hint).match(file);
  return file === hint || file.startsWith(`${hint}/`);
};

/**
 * Compares the branch's changed files against the Task Graph's declared `filesHint` entries.
 * Returns an empty `unexpected` list when the graph declares no hints (e.g., unhinted fast-path runs).
 */
export const unexpectedChangedFiles = (
  changedFiles: readonly string[],
  graph: TaskGraph | undefined,
): { hints: string[]; unexpected: string[] } => {
  const hints = collectGraphHints(graph);
  if (hints.length === 0) return { hints: [], unexpected: [] };
  const unexpected: string[] = [];
  const seen = new Set<string>();
  for (const raw of changedFiles) {
    const file = normalizePath(raw);
    if (file === "" || seen.has(file)) continue;
    seen.add(file);
    if (!hints.some((hint) => matchesHint(file, hint))) {
      unexpected.push(file);
    }
  }
  return { hints, unexpected };
};

/** Formats an out-of-hint file list for QA and PR review prompts; empty when there is nothing to flag. */
export const formatUnexpectedFilesNotice = (unexpected: readonly string[]): string =>
  unexpected.length === 0
    ? ""
    : `Files changed outside the Task Graph's declared filesHint (inspect each for scope creep, unrelated refactors, or unintended edits):\n${unexpected.map((f) => `- ${f}`).join("\n")}\n\n`;
