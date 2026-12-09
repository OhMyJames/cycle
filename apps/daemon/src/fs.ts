import { randomUUID } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { FS_LIMITS, type FsEntry, type FsList, type FsRead } from "@cycle/protocol";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";
import { within } from "./trust-file.ts";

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

export const refused = (path: string, reason: string, msg: string) =>
  new RpcError(INVALID_PARAMS, msg, { path, reason });
const notFound = (path: string) =>
  new RpcError(RESOURCE_NOT_FOUND, "No such file or folder", { path });

export const segmentsOf = (path: string): string[] => {
  if (path === "") return [];
  const segs = path.split("/");
  if (path.includes("\0") || segs.some((s) => !s || s === "." || s === ".."))
    throw refused(path, "invalid_path", "The path is not valid");
  return segs;
};

const confineInRoot = async (
  root: string,
  segs: readonly string[],
  path: string,
  outside = OUTSIDE_FOLDER,
) => {
  let real: string;
  try {
    real = await fsp.realpath(join(root, ...segs));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw code === "ENOENT" || code === "ENOTDIR"
      ? notFound(path)
      : refused(path, "unreadable", "It cannot be read");
  }
  if (!within(real, root)) throw refused(path, "outside", outside);
  return { root, real };
};

const resolveRoot = async (cwd: string, path: string) => {
  const segments = segmentsOf(path);
  try {
    return { root: await fsp.realpath(cwd), segments };
  } catch {
    throw notFound(path);
  }
};

export const confine = async (cwd: string, path: string) => {
  const { root, segments } = await resolveRoot(cwd, path);
  return confineInRoot(root, segments, path);
};

const byName = (a: FsEntry, b: FsEntry): number => {
  if ((a.kind === "folder") !== (b.kind === "folder")) return a.kind === "folder" ? -1 : 1;
  const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
  return x !== y ? (x < y ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

const entryOf = async (dir: string, root: string, item: Dirent): Promise<FsEntry> => {
  const full = join(dir, item.name);
  if (item.isDirectory()) return { name: item.name, kind: "folder" };
  if (item.isFile()) {
    const size = await fsp.stat(full).then(
      (s) => s.size,
      () => undefined,
    );
    return size === undefined
      ? { name: item.name, kind: "file" }
      : { name: item.name, kind: "file", size };
  }
  if (!item.isSymbolicLink()) return { name: item.name, kind: "other" };
  try {
    const target = await fsp.realpath(full);
    if (!within(target, root)) return { name: item.name, kind: "other", link: true };
    const s = await fsp.stat(target);
    if (s.isDirectory()) return { name: item.name, kind: "folder", link: true };
    if (s.isFile()) return { name: item.name, kind: "file", link: true, size: s.size };
  } catch {}
  return { name: item.name, kind: "other", link: true };
};

type Boundary = { contains: (real: string) => boolean; isRoot: (real: string) => boolean };
const singleRoot = (root: string): Boundary => ({
  contains: (r) => within(r, root),
  isRoot: (r) => r === root,
});

const deepestContaining = (target: string, roots: readonly string[]): string | undefined => {
  let deepest: string | undefined;
  for (const r of roots)
    if (within(target, r) && (!deepest || r.length > deepest.length)) deepest = r;
  return deepest;
};

const worktreeBoundary = (
  root: string,
  wts: readonly string[],
  ownWt: string | undefined,
): Boundary => ({
  contains: (r) => within(r, root) || (deepestContaining(r, wts) ?? ownWt) !== ownWt,
  isRoot: (r) => r === root || wts.includes(r),
});

const stillInside = async (
  b: Boundary,
  real: string,
  opened: Stats,
  path: string,
  outside = OUTSIDE_FOLDER,
) => {
  const again = await fsp.realpath(real).catch(() => undefined);
  const now = again ? await fsp.stat(again).catch(() => undefined) : undefined;
  if (!again || !now || !b.contains(again) || now.dev !== opened.dev || now.ino !== opened.ino)
    throw refused(path, "outside", outside);
};

export const listFolder = async (
  cwd: string,
  path: string,
  ignored?: (dir: string, names: readonly string[]) => Promise<Set<string>>,
): Promise<FsList> => {
  const { root, real } = await confine(cwd, path);
  let items: Dirent[];
  try {
    const before = await fsp.stat(real);
    if (!before.isDirectory()) throw refused(path, "not_a_folder", "That is not a folder");
    items = await fsp.readdir(real, { withFileTypes: true });
    await stillInside(singleRoot(root), real, before, path);
  } catch (e) {
    throw e instanceof RpcError ? e : refused(path, "unreadable", "It cannot be read");
  }
  let truncated = items.length > FS_LIMITS.examined;
  const examined = (truncated ? items.slice(0, FS_LIMITS.examined) : items).filter(
    (i) => i.name !== ".git",
  );
  const entries: FsEntry[] = [];
  for (let at = 0; at < examined.length; at += AT_ONCE)
    entries.push(
      ...(await Promise.all(examined.slice(at, at + AT_ONCE).map((i) => entryOf(real, root, i)))),
    );
  entries.sort(byName);
  if (entries.length > FS_LIMITS.entries) truncated = true;
  const given = entries.slice(0, FS_LIMITS.entries);
  if (ignored) {
    const names = await ignored(
      real,
      given.map((e) => e.name),
    );
    for (const e of given) if (names.has(e.name)) e.ignored = true;
  }
  return { root: cwd, path, entries: given, truncated };
};

export const characterBoundary = (bytes: Uint8Array): number => {
  const end = bytes.length;
  let start = end - 1;
  while (start > 0 && end - start < 4 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start--;
  const lead = bytes[start] ?? 0;
  const len = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return start + len <= end ? end : start > 0 ? start : end;
};

export const looksLikeText = (head: Uint8Array): boolean => {
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
};

export const readAt = async (h: fsp.FileHandle, pos: number, len: number): Promise<Uint8Array> => {
  const buf = new Uint8Array(len);
  const { bytesRead } = await h.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
};

const openFileInBoundary = async <T>(
  boundary: Boundary,
  real: string,
  path: string,
  use: (h: fsp.FileHandle, opened: Stats) => Promise<T>,
  outside = OUTSIDE_FOLDER,
): Promise<T> => {
  if (boundary.isRoot(real)) throw refused(path, "not_a_file", "That is not a file");
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notFound(path);
    throw refused(
      path,
      code === "ELOOP" ? "outside" : "unreadable",
      code === "ELOOP" ? outside : "It cannot be read",
    );
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw refused(path, "not_a_file", "That is not a file");
    await stillInside(boundary, real, opened, path, outside);
    return await use(handle, opened);
  } catch (e) {
    throw e instanceof RpcError ? e : refused(path, "unreadable", "It cannot be read");
  } finally {
    await handle.close();
  }
};

const withFileInRoot = async <T>(
  root: string,
  segs: readonly string[],
  path: string,
  use: (h: fsp.FileHandle, s: Stats) => Promise<T>,
  outside = OUTSIDE_FOLDER,
): Promise<T> =>
  openFileInBoundary(
    singleRoot(root),
    (await confineInRoot(root, segs, path, outside)).real,
    path,
    use,
    outside,
  );

export const withFileInside = async <T>(
  cwd: string,
  path: string,
  use: (h: fsp.FileHandle, s: Stats) => Promise<T>,
): Promise<T> => {
  const { root, segments } = await resolveRoot(cwd, path);
  return withFileInRoot(root, segments, path, use);
};

const assertNoSymlinkPrefix = async (
  root: string,
  segments: readonly string[],
  path: string,
): Promise<void> => {
  let cur = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    const info = await fsp.lstat(cur).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw refused(path, "unreadable", "It cannot be read");
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw refused(path, "outside", OUTSIDE_FOLDER);
  }
};

export const writeTextInside = async (
  cwd: string,
  path: string,
  content: string,
): Promise<void> => {
  const { root, segments } = await resolveRoot(cwd, path);
  if (segments.length === 0) throw refused(path, "not_a_file", "That is not a file");
  const dirSegs = segments.slice(0, -1);
  const fileName = segments.at(-1) as string;
  let cur = root;
  for (const seg of dirSegs) {
    cur = join(cur, seg);
    let info = await fsp.lstat(cur).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw refused(path, "unreadable", "It cannot be written");
    });
    if (!info) {
      await fsp.mkdir(cur).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw refused(path, "unreadable", "It cannot be written");
      });
      info = await fsp.lstat(cur).catch(() => {
        throw refused(path, "unreadable", "It cannot be written");
      });
    }
    if (info.isSymbolicLink() || !info.isDirectory())
      throw refused(path, "outside", OUTSIDE_FOLDER);
    const real = await fsp.realpath(cur).catch(() => undefined);
    if (!real || !within(real, root)) throw refused(path, "outside", OUTSIDE_FOLDER);
  }
  const dir = await fsp.realpath(cur).catch(() => undefined);
  if (!dir || !within(dir, root)) throw refused(path, "outside", OUTSIDE_FOLDER);
  const full = join(dir, fileName);
  const target = await fsp.lstat(full).catch(() => undefined);
  if (target && (target.isSymbolicLink() || !target.isFile()))
    throw refused(path, "outside", OUTSIDE_FOLDER);
  const temp = join(dir, `.${fileName}.${randomUUID()}.tmp`);
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    const again = await fsp.realpath(dir).catch(() => undefined);
    if (again !== dir || !within(again, root)) throw refused(path, "outside", OUTSIDE_FOLDER);
    await fsp.rename(temp, full);
  } catch (e) {
    await handle?.close().catch(() => undefined);
    await fsp.unlink(temp).catch(() => undefined);
    throw e instanceof RpcError ? e : refused(path, "unreadable", "It cannot be written");
  }
};

export const readTextInside = async (cwd: string, path: string, limit: number): Promise<string> => {
  const { root, segments } = await resolveRoot(cwd, path);
  await assertNoSymlinkPrefix(root, segments, path);
  return withFileInRoot(root, segments, path, async (h, opened) => {
    if (opened.size > limit) throw refused(path, "too_large", "It is too large");
    const bytes = await readAt(h, 0, opened.size);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw refused(path, "unreadable", "It is not text");
    }
  });
};

export const removeMaterializedInside = async (cwd: string, path: string): Promise<void> => {
  let root: string;
  let segments: string[];
  try {
    ({ root, segments } = await resolveRoot(cwd, path));
  } catch {
    return;
  }
  if (segments.length === 0) return;
  try {
    await assertNoSymlinkPrefix(root, segments, path);
  } catch {
    return;
  }
  const full = join(root, ...segments);
  const info = await fsp.lstat(full).catch(() => undefined);
  if (info?.isFile()) {
    await fsp.unlink(full).catch(() => undefined);
  }
  for (let depth = segments.length - 1; depth >= 1; depth--) {
    const dir = join(root, ...segments.slice(0, depth));
    const dirInfo = await fsp.lstat(dir).catch(() => undefined);
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) break;
    const removed = await fsp
      .rmdir(dir)
      .then(() => true)
      .catch(() => false);
    if (!removed) break;
  }
};

const readOpenFile = async (
  path: string,
  offset: number,
  h: fsp.FileHandle,
  opened: Stats,
): Promise<FsRead> => {
  const head = { path, size: opened.size, mtimeMs: opened.mtimeMs };
  const name = path.slice(path.lastIndexOf("/") + 1);
  const mimeType = name.includes(".")
    ? IMAGES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()]
    : undefined;
  if (mimeType) {
    if (opened.size > FS_LIMITS.image) return { ...head, kind: "image", mimeType, tooLarge: true };
    return {
      ...head,
      kind: "image",
      mimeType,
      data: Buffer.from(await readAt(h, 0, opened.size)).toString("base64"),
    };
  }
  if (!looksLikeText(await readAt(h, 0, Math.min(opened.size, FS_LIMITS.sniff))))
    return { ...head, kind: "binary" };
  if (offset > opened.size) throw refused(path, "invalid_offset", "The offset is past the end");
  const bytes = await readAt(h, offset, Math.min(FS_LIMITS.textChunk, opened.size - offset));
  if (offset > 0 && bytes.length > 0 && ((bytes[0] ?? 0) & 0xc0) === 0x80)
    throw refused(path, "invalid_offset", "The offset is inside a character");
  const end = offset + bytes.length < opened.size ? characterBoundary(bytes) : bytes.length;
  const next = offset + end < opened.size ? offset + end : null;
  return {
    ...head,
    kind: "text",
    text: new TextDecoder().decode(bytes.subarray(0, end)),
    offset,
    next,
  };
};

const resolveInWorktrees = async (
  root: string,
  segs: readonly string[],
  path: string,
  listWorktrees?: (root: string) => Promise<readonly string[]>,
): Promise<{ boundary: Boundary; real: string }> => {
  let primaryErr: NodeJS.ErrnoException | undefined;
  let primaryReal: string | undefined;
  try {
    primaryReal = await fsp.realpath(join(root, ...segs));
  } catch (e) {
    primaryErr = e as NodeJS.ErrnoException;
  }
  if (primaryReal !== undefined && within(primaryReal, root))
    return { boundary: singleRoot(root), real: primaryReal };
  if (primaryErr) {
    if (primaryErr.code === "ENOTDIR") throw notFound(path);
    if (primaryErr.code !== "ENOENT") throw refused(path, "unreadable", "It cannot be read");
  }
  if (!listWorktrees)
    throw primaryReal !== undefined ? refused(path, "outside", OUTSIDE_FOLDER) : notFound(path);
  const worktrees = await listWorktrees(root);
  const ownWt = deepestContaining(root, worktrees);
  const boundary = worktreeBoundary(root, worktrees, ownWt);
  if (primaryReal !== undefined) {
    if (!boundary.contains(primaryReal)) throw refused(path, "outside", OUTSIDE_FOLDER);
    return { boundary, real: primaryReal };
  }
  const relFromOwn = ownWt !== undefined && ownWt !== root ? relative(ownWt, root) : "";
  let best: { real: string; mtimeMs: number } | undefined;
  for (const wt of worktrees) {
    if (wt === root || wt === ownWt) continue;
    for (const cand of relFromOwn
      ? [join(wt, relFromOwn, ...segs), join(wt, ...segs)]
      : [join(wt, ...segs)]) {
      let real: string;
      let mtimeMs: number;
      try {
        real = await fsp.realpath(cand);
        mtimeMs = (await fsp.stat(real)).mtimeMs;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        throw refused(path, "unreadable", "It cannot be read");
      }
      if (!boundary.contains(real)) throw refused(path, "outside", OUTSIDE_FOLDER);
      if (!best || mtimeMs > best.mtimeMs) best = { real, mtimeMs };
      break;
    }
  }
  if (best) return { boundary, real: best.real };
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
  return openFileInBoundary(boundary, real, path, (h, s) => readOpenFile(path, offset, h, s));
};

export const readArtifactFile = async (
  artifactDir: string | undefined,
  path: string,
  offset = 0,
  hooks?: { beforeRealpath?: () => Promise<void> | void },
): Promise<FsRead> => {
  if (!artifactDir || !isAbsolute(artifactDir) || artifactDir.includes("\0"))
    throw refused(path, "no_artifact_dir", "This session has no artifact directory");
  const segments = segmentsOf(path);
  let rootInfo: Stats;
  try {
    rootInfo = await fsp.lstat(artifactDir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw code === "ENOENT" || code === "ENOTDIR"
      ? notFound(path)
      : refused(path, "unreadable", "It cannot be read");
  }
  if (rootInfo.isSymbolicLink()) throw refused(path, "outside", OUTSIDE_ARTIFACT);
  if (!rootInfo.isDirectory()) throw notFound(path);
  await hooks?.beforeRealpath?.();
  let root: string;
  let resolvedInfo: Stats;
  try {
    root = await fsp.realpath(artifactDir);
    resolvedInfo = await fsp.lstat(root);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw notFound(path);
    throw refused(
      path,
      code === "ELOOP" ? "outside" : "unreadable",
      code === "ELOOP" ? OUTSIDE_ARTIFACT : "It cannot be read",
    );
  }
  if (
    resolvedInfo.isSymbolicLink() ||
    !resolvedInfo.isDirectory() ||
    resolvedInfo.dev !== rootInfo.dev ||
    resolvedInfo.ino !== rootInfo.ino
  )
    throw refused(path, "outside", OUTSIDE_ARTIFACT);
  return withFileInRoot(
    root,
    segments,
    path,
    (h, s) => readOpenFile(path, offset, h, s),
    OUTSIDE_ARTIFACT,
  );
};
