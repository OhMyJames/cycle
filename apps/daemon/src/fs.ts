// The Files tab's reading of a session's folder (docs/protocol.md §8 "浏览和预览文件"): one folder at a time, a file a
// piece at a time, read-only, and never outside the folder. Every request finds the real path again: the agent runs
// commands here, so a link looked at a moment ago may lead elsewhere now.

import { randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { FS_LIMITS, type FsEntry, type FsList, type FsRead } from "@cycle/protocol";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";
import { within } from "./trust-file.ts";

/** How many links are looked into at once. */
const AT_ONCE = 64;

const IMAGES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const OUTSIDE_FOLDER = "That is outside the session's folder";
const OUTSIDE_ARTIFACT = "That is outside the session's artifact directory";

export const refused = (path: string, reason: string, message: string) =>
  new RpcError(INVALID_PARAMS, message, { path, reason });
const notFound = (path: string) =>
  new RpcError(RESOURCE_NOT_FOUND, "No such file or folder", { path });

/** The segments of a path relative to the folder, or a refusal: absolute, `.`, `..`, an empty segment, a NUL. */
export const segmentsOf = (path: string): string[] => {
  if (path === "") return [];
  const segments = path.split("/");
  if (path.includes("\0") || segments.some((s) => s === "" || s === "." || s === ".."))
    throw refused(path, "invalid_path", "The path is not valid");
  return segments;
};

/** The real path of `path` inside an already-resolved `root`, or a refusal when `path` leads out of it. */
const confineInRoot = async (
  root: string,
  segments: readonly string[],
  path: string,
  outsideMessage = OUTSIDE_FOLDER,
): Promise<{ root: string; real: string }> => {
  let real: string;
  try {
    real = await realpath(join(root, ...segments));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A path through a file (a.txt/b) leads to nothing.
    if (code === "ENOENT" || code === "ENOTDIR") throw notFound(path);
    throw refused(path, "unreadable", "It cannot be read");
  }
  if (!within(real, root)) throw refused(path, "outside", outsideMessage);
  return { root, real };
};

/** Resolves `cwd` to its canonical real path, rejecting invalid `path` segments up front. */
const resolveRoot = async (
  cwd: string,
  path: string,
): Promise<{ root: string; segments: string[] }> => {
  const segments = segmentsOf(path);
  try {
    return { root: await realpath(cwd), segments };
  } catch {
    throw notFound(path);
  }
};

/** The real paths of the folder and of `path` in it, or a refusal when `path` leads out of it. */
export const confine = async (
  cwd: string,
  path: string,
): Promise<{ root: string; real: string }> => {
  const { root, segments } = await resolveRoot(cwd, path);
  return confineInRoot(root, segments, path);
};

const byName = (a: FsEntry, b: FsEntry): number => {
  if ((a.kind === "folder") !== (b.kind === "folder")) return a.kind === "folder" ? -1 : 1;
  const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
  if (x !== y) return x < y ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** What one entry is, looked at through any link: a link out of the folder, or to nothing, is `other`. */
const entryOf = async (dir: string, root: string, item: Dirent): Promise<FsEntry> => {
  const full = join(dir, item.name);
  if (item.isDirectory()) return { name: item.name, kind: "folder" };
  if (item.isFile()) {
    const size = await stat(full).then(
      (s) => s.size,
      () => undefined,
    );
    return size === undefined
      ? { name: item.name, kind: "file" }
      : { name: item.name, kind: "file", size };
  }
  if (!item.isSymbolicLink()) return { name: item.name, kind: "other" };
  try {
    const target = await realpath(full);
    if (!within(target, root)) return { name: item.name, kind: "other", link: true };
    const s = await stat(target);
    if (s.isDirectory()) return { name: item.name, kind: "folder", link: true };
    if (s.isFile()) return { name: item.name, kind: "file", link: true, size: s.size };
  } catch {
    // To nothing, or to what cannot be looked at.
  }
  return { name: item.name, kind: "other", link: true };
};

/**
 * One folder of the session's folder: its entries, folders first, by name. `.git` is left out. `ignored` names which of
 * them git ignores, when that can be known (a trusted folder): without it nothing is marked.
 */
export const listFolder = async (
  cwd: string,
  path: string,
  ignored?: (dir: string, names: readonly string[]) => Promise<Set<string>>,
): Promise<FsList> => {
  const { root, real } = await confine(cwd, path);
  let items: Dirent[];
  try {
    const before = await stat(real);
    if (!before.isDirectory()) throw refused(path, "not_a_folder", "That is not a folder");
    items = await readdir(real, { withFileTypes: true });
    await stillInside(singleRoot(root), real, before, path);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw refused(path, "unreadable", "It cannot be read");
  }
  let truncated = items.length > FS_LIMITS.examined;
  const examined = (truncated ? items.slice(0, FS_LIMITS.examined) : items).filter(
    (item) => item.name !== ".git",
  );
  const entries: FsEntry[] = [];
  for (let at = 0; at < examined.length; at += AT_ONCE) {
    entries.push(
      ...(await Promise.all(
        examined.slice(at, at + AT_ONCE).map((item) => entryOf(real, root, item)),
      )),
    );
  }
  entries.sort(byName);
  if (entries.length > FS_LIMITS.entries) truncated = true;
  const given = entries.slice(0, FS_LIMITS.entries);
  if (ignored !== undefined) {
    const names = await ignored(
      real,
      given.map((e) => e.name),
    );
    for (const entry of given) if (names.has(entry.name)) entry.ignored = true;
  }
  // The folder as the session has it, as `_cycle/files/search` says it: paths a client joins agree.
  return { root: cwd, path, entries: given, truncated };
};

/** Where a piece of UTF-8 may end: not inside a character, unless the whole piece is one unfinished character. */
export const characterBoundary = (bytes: Uint8Array): number => {
  const end = bytes.length;
  // Back over the continuation bytes (10xxxxxx) to the start of the last character: at most three of them.
  let start = end - 1;
  while (start > 0 && end - start < 4 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
  const lead = bytes[start] ?? 0;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (start + length <= end) return end;
  return start > 0 ? start : end;
};

/** Text, if the first bytes of a file are UTF-8 with no NUL; a character cut off at their end does not count. */
export const looksLikeText = (head: Uint8Array): boolean => {
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
};

type Boundary = {
  contains: (real: string) => boolean;
  isRoot: (real: string) => boolean;
};

const singleRoot = (root: string): Boundary => ({
  contains: (real) => within(real, root),
  isRoot: (real) => real === root,
});

/** The deepest (longest) root in `roots` that contains `target`, or undefined. */
const deepestContaining = (target: string, roots: readonly string[]): string | undefined => {
  let deepest: string | undefined;
  for (const root of roots) {
    if (within(target, root) && (deepest === undefined || root.length > deepest.length))
      deepest = root;
  }
  return deepest;
};

/**
 * Allows `root` and any other worktree of the same repository, without widening access to parts of `ownWorktree`
 * outside `root` (e.g. a subdirectory `cwd` inside a worktree cannot escape to its parent directory).
 */
const worktreeBoundary = (
  root: string,
  worktrees: readonly string[],
  ownWorktree: string | undefined,
): Boundary => ({
  contains: (real) => {
    if (within(real, root)) return true;
    const targetWt = deepestContaining(real, worktrees);
    return targetWt !== undefined && targetWt !== ownWorktree;
  },
  isRoot: (real) => real === root || worktrees.includes(real),
});

/**
 * What was opened or listed is what was checked: still inside an allowed root, and the same thing (`dev` and `ino`)
 * that the real path names now, not something a link swapped in meanwhile led to. The agent runs commands here.
 */
const stillInside = async (
  boundary: Boundary,
  real: string,
  opened: Stats,
  path: string,
  outsideMessage = OUTSIDE_FOLDER,
) => {
  const again = await realpath(real).catch(() => undefined);
  const now = again === undefined ? undefined : await stat(again).catch(() => undefined);
  if (
    again === undefined ||
    now === undefined ||
    !boundary.contains(again) ||
    now.dev !== opened.dev ||
    now.ino !== opened.ino
  )
    throw refused(path, "outside", outsideMessage);
};

export const readAt = async (
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Uint8Array> => {
  const buffer = new Uint8Array(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
};

/**
 * A plain file at an already-verified canonical `real` path inside `boundary`, opened without following a last link and
 * without waiting on a pipe, then checked again to be the same file inside `boundary`. `use` reads through the handle,
 * which is closed after.
 */
const openFileInBoundary = async <T>(
  boundary: Boundary,
  real: string,
  path: string,
  use: (handle: FileHandle, opened: Stats) => Promise<T>,
  outsideMessage = OUTSIDE_FOLDER,
): Promise<T> => {
  if (boundary.isRoot(real)) throw refused(path, "not_a_file", "That is not a file");
  let handle: FileHandle;
  try {
    // Not blocking: a pipe would wait for a writer before it even opened.
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notFound(path);
    // A link put where the file was after it was looked at.
    if (code === "ELOOP") throw refused(path, "outside", outsideMessage);
    throw refused(path, "unreadable", "It cannot be read");
  }
  try {
    const opened = await handle.stat();
    // A pipe or a device would never end: only plain files are read.
    if (!opened.isFile()) throw refused(path, "not_a_file", "That is not a file");
    await stillInside(boundary, real, opened, path, outsideMessage);
    return await use(handle, opened);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw refused(path, "unreadable", "It cannot be read");
  } finally {
    await handle.close();
  }
};

/**
 * A plain file inside an already-verified canonical `root`, opened without following a last link and without waiting on
 * a pipe, then checked again to be the same file inside `root`. `use` reads through the handle, which is closed after.
 */
const withFileInRoot = async <T>(
  root: string,
  segments: readonly string[],
  path: string,
  use: (handle: FileHandle, opened: Stats) => Promise<T>,
  outsideMessage = OUTSIDE_FOLDER,
): Promise<T> => {
  const { real } = await confineInRoot(root, segments, path, outsideMessage);
  return openFileInBoundary(singleRoot(root), real, path, use, outsideMessage);
};

/**
 * A plain file of the session's folder, opened to be read, and what it is: confined, opened without following a last
 * link and without waiting on a pipe, then checked again to be the file inside the folder. `use` reads through the
 * handle, which is closed after. Everything that reads a file of a session's folder comes through here.
 */
export const withFileInside = async <T>(
  cwd: string,
  path: string,
  use: (handle: FileHandle, opened: Stats) => Promise<T>,
): Promise<T> => {
  const { root, segments } = await resolveRoot(cwd, path);
  return withFileInRoot(root, segments, path, use);
};

/** What is written beside a document (docs/protocol.md §8 "文档批注"). */
export const SIDECAR_SUFFIX = ".review.yaml";

/**
 * The real paths of a Markdown document inside the session's folder and of the file its comments live in, beside it.
 * Refused when `path` is not a `.md`, leads out of the folder, or is not a plain file.
 */
export const confineDoc = async (
  cwd: string,
  path: string,
): Promise<{ root: string; real: string; sidecar: string }> => {
  const segments = segmentsOf(path);
  if (!path.toLowerCase().endsWith(".md"))
    throw refused(path, "not_markdown", "That is not Markdown");
  const { root } = await resolveRoot(cwd, path);
  const { real } = await confineInRoot(root, segments, path);
  const info = await lstat(real).catch(() => undefined);
  if (info === undefined) throw notFound(path);
  if (!info.isFile()) throw refused(path, "not_a_file", "That is not a file");
  return { root, real, sidecar: real + SIDECAR_SUFFIX };
};

/**
 * Reads a whole plain file of the folder as text: at most `limit` bytes, UTF-8 only. A file that is larger, or not text,
 * is refused with `reason`. Everything is read through one handle (`withFileInside`).
 */
export const readTextInside = (
  cwd: string,
  path: string,
  limit: number,
  tooLarge: string,
): Promise<{ text: string; bytes: Uint8Array }> =>
  withFileInside(cwd, path, async (handle, opened) => {
    if (opened.size > limit) throw refused(path, tooLarge, "It is too large");
    const bytes = await readAt(handle, 0, opened.size);
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), bytes };
    } catch {
      throw refused(path, "not_markdown", "It is not text");
    }
  });

/**
 * Writes the file of comments beside a document, and nothing else. This is the only write the daemon makes on a
 * session's folder for a client, so it is narrow: the document must be a plain file inside the folder, the target is
 * `<document>.review.yaml` in the document's real directory, a target that is a link or not a plain file is refused (it
 * is never followed), the bytes go to a new file made there that no link can stand in for (`wx`, no follow), and are
 * moved over the target by a rename, which replaces a link instead of following it. The directory is looked at again
 * before the rename: an agent runs commands here, and may have swapped a part of its path for a link.
 */
export const writeSidecarInside = async (
  cwd: string,
  path: string,
  content: string,
): Promise<void> => {
  const { root, real, sidecar } = await confineDoc(cwd, path);
  const dir = dirname(real);
  const target = await lstat(sidecar).catch(() => undefined);
  if (target !== undefined && !target.isFile()) throw refused(path, "outside", OUTSIDE_FOLDER);
  const temp = join(dir, `.${basename(sidecar)}.${randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    const again = await realpath(dir).catch(() => undefined);
    if (again !== dir || !within(again, root)) throw refused(path, "outside", OUTSIDE_FOLDER);
    await rename(temp, sidecar);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    if (error instanceof RpcError) throw error;
    throw refused(path, "unreadable", "It cannot be written");
  }
};

/**
 * Reads an already-opened plain file as the Files tab shows it: text a piece at a time from `offset`, an image whole
 * (when it is not too large), anything else only by its size.
 */
const readOpenFile = async (
  path: string,
  offset: number,
  handle: FileHandle,
  opened: Stats,
): Promise<FsRead> => {
  const { size, mtimeMs } = opened;
  const head = { path, size, mtimeMs };
  const name = path.slice(path.lastIndexOf("/") + 1);
  const mimeType = name.includes(".")
    ? IMAGES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()]
    : undefined;
  if (mimeType !== undefined) {
    if (size > FS_LIMITS.image) return { ...head, kind: "image", mimeType, tooLarge: true };
    const bytes = await readAt(handle, 0, size);
    return { ...head, kind: "image", mimeType, data: Buffer.from(bytes).toString("base64") };
  }
  if (!looksLikeText(await readAt(handle, 0, Math.min(size, FS_LIMITS.sniff))))
    return { ...head, kind: "binary" };
  if (offset > size) throw refused(path, "invalid_offset", "The offset is past the end");
  const bytes = await readAt(handle, offset, Math.min(FS_LIMITS.textChunk, size - offset));
  // A piece starts where a character does: the offsets given out are such places.
  if (offset > 0 && bytes.length > 0 && ((bytes[0] ?? 0) & 0xc0) === 0x80)
    throw refused(path, "invalid_offset", "The offset is inside a character");
  const end = offset + bytes.length < size ? characterBoundary(bytes) : bytes.length;
  // Past the first bytes a file may stop being UTF-8: what is not becomes U+FFFD, it is not refused.
  const text = new TextDecoder().decode(bytes.subarray(0, end));
  const next = offset + end < size ? offset + end : null;
  return { ...head, kind: "text", text, offset, next };
};

/**
 * Resolves `path` in `root`, falling back on ENOENT to other worktrees of the same trusted git repository
 * (`git worktree list`), or allowing a symlink in `root` that lands in another worktree of the same repository.
 * Refuses anything outside `root` and those other worktree roots (including parent directories of a subdirectory `cwd`).
 */
const resolveInWorktrees = async (
  root: string,
  segments: readonly string[],
  path: string,
  listWorktrees?: (root: string) => Promise<readonly string[]>,
): Promise<{ boundary: Boundary; real: string }> => {
  let primaryError: NodeJS.ErrnoException | undefined;
  let primaryReal: string | undefined;
  try {
    primaryReal = await realpath(join(root, ...segments));
  } catch (error) {
    primaryError = error as NodeJS.ErrnoException;
  }
  if (primaryReal !== undefined && within(primaryReal, root)) {
    return { boundary: singleRoot(root), real: primaryReal };
  }
  if (primaryError !== undefined) {
    if (primaryError.code === "ENOTDIR") throw notFound(path);
    if (primaryError.code !== "ENOENT") throw refused(path, "unreadable", "It cannot be read");
  }
  if (listWorktrees === undefined) {
    if (primaryReal !== undefined) throw refused(path, "outside", OUTSIDE_FOLDER);
    throw notFound(path);
  }
  const worktrees = await listWorktrees(root);
  const ownWorktree = deepestContaining(root, worktrees);
  const boundary = worktreeBoundary(root, worktrees, ownWorktree);
  if (primaryReal !== undefined) {
    if (!boundary.contains(primaryReal)) throw refused(path, "outside", OUTSIDE_FOLDER);
    return { boundary, real: primaryReal };
  }
  const relFromOwn =
    ownWorktree !== undefined && ownWorktree !== root ? relative(ownWorktree, root) : "";
  // Several worktrees may hold the path: the most recently written wins, the file an agent has just produced.
  let best: { real: string; mtimeMs: number } | undefined;
  for (const wt of worktrees) {
    if (wt === root || wt === ownWorktree) continue;
    const candidates =
      relFromOwn !== ""
        ? [join(wt, relFromOwn, ...segments), join(wt, ...segments)]
        : [join(wt, ...segments)];
    for (const candidate of candidates) {
      let real: string;
      let mtimeMs: number;
      try {
        real = await realpath(candidate);
        mtimeMs = (await stat(real)).mtimeMs;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        throw refused(path, "unreadable", "It cannot be read");
      }
      if (!boundary.contains(real)) throw refused(path, "outside", OUTSIDE_FOLDER);
      if (best === undefined || mtimeMs > best.mtimeMs) best = { real, mtimeMs };
      break;
    }
  }
  if (best !== undefined) return { boundary, real: best.real };
  throw notFound(path);
};

export const readFile = async (
  cwd: string,
  path: string,
  offset = 0,
  listWorktrees?: (root: string) => Promise<readonly string[]>,
): Promise<FsRead> => {
  const { root, segments } = await resolveRoot(cwd, path);
  const { boundary, real } = await resolveInWorktrees(root, segments, path, listWorktrees);
  return openFileInBoundary(boundary, real, path, (handle, opened) =>
    readOpenFile(path, offset, handle, opened),
  );
};

/**
 * A file inside a session's read-only artifact directory (docs/protocol.md §8 "浏览和预览文件"): the same confinement,
 * no-follow open, and post-open identity checks as `readFile`, while refusing sessions with no artifact directory or a
 * symlinked/swapped artifact root. Resolves the canonical root once and verifies its `(dev, ino)` against the initial
 * `lstat` before passing that checked root into confinement.
 */
export const readArtifactFile = async (
  artifactDir: string | undefined,
  path: string,
  offset = 0,
  hooks?: { beforeRealpath?: () => Promise<void> | void },
): Promise<FsRead> => {
  if (artifactDir === undefined || !isAbsolute(artifactDir) || artifactDir.includes("\0"))
    throw refused(path, "no_artifact_dir", "This session has no artifact directory");
  // Check path shape before touching the filesystem so `..` or absolute paths never report `-32002`.
  const segments = segmentsOf(path);
  let rootInfo: Stats;
  try {
    rootInfo = await lstat(artifactDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw notFound(path);
    throw refused(path, "unreadable", "It cannot be read");
  }
  if (rootInfo.isSymbolicLink()) throw refused(path, "outside", OUTSIDE_ARTIFACT);
  if (!rootInfo.isDirectory()) throw notFound(path);
  await hooks?.beforeRealpath?.();
  let root: string;
  let resolvedInfo: Stats;
  try {
    root = await realpath(artifactDir);
    resolvedInfo = await lstat(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw notFound(path);
    if (code === "ELOOP") throw refused(path, "outside", OUTSIDE_ARTIFACT);
    throw refused(path, "unreadable", "It cannot be read");
  }
  if (
    resolvedInfo.isSymbolicLink() ||
    !resolvedInfo.isDirectory() ||
    resolvedInfo.dev !== rootInfo.dev ||
    resolvedInfo.ino !== rootInfo.ino
  ) {
    throw refused(path, "outside", OUTSIDE_ARTIFACT);
  }
  return withFileInRoot(
    root,
    segments,
    path,
    (handle, opened) => readOpenFile(path, offset, handle, opened),
    OUTSIDE_ARTIFACT,
  );
};
