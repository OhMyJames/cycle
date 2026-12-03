import { APP_NAME } from "../main/layout.ts";

export const RELEASE_REPO = "OhMyJames/cycle";

export const tagOf = (version: string): string => `v${version}`;

export type TreeEntry =
  | { path: string; kind: "dir" }
  | { path: string; kind: "file"; mode: number; size: number; sha256: string }
  | { path: string; kind: "link"; target: string };

export type ReleaseManifest = {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  readonly tree?: readonly TreeEntry[];
  readonly treeProblem?: string;
  readonly pack?: BlockPack;
  readonly packProblem?: string;
};

export type Block = { readonly sha256: string; readonly offset: number; readonly csize: number };

export type BlockPack = {
  readonly file: string;
  readonly size: number;
  readonly blockSize: number;
  readonly files: Readonly<Record<string, readonly Block[]>>;
};

export const BLOCK_SIZE = 1 << 20;

export const manifestName = (platform: string, arch: string): string =>
  `latest-${platform}-${arch}.json`;

export const archiveName = (version: string, platform: string, arch: string): string =>
  `${APP_NAME.replaceAll(" ", "-")}-${version}-${platform}-${arch}.zip`;

export const packName = (version: string, platform: string, arch: string): string =>
  `${APP_NAME.replaceAll(" ", "-")}-${version}-${platform}-${arch}.blocks`;

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?(?:\+([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

export type ParsedVersion = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly alpha?: number;
  readonly meta?: string;
};

export const parseVersion = (text: string): ParsedVersion | undefined => {
  const match = VERSION.exec(text);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] !== undefined ? { alpha: Number(match[4]) } : {}),
    ...(match[5] !== undefined ? { meta: match[5] } : {}),
  };
};

const compare = (a: ParsedVersion, b: ParsedVersion): number => {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (a.alpha === b.alpha) return 0;
  if (a.alpha === undefined) return 1;
  if (b.alpha === undefined) return -1;
  return a.alpha > b.alpha ? 1 : -1;
};

export const isNewer = (candidate: string, current: string): boolean => {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  return a !== undefined && b !== undefined && compare(a, b) > 0;
};

export const sameVersion = (a: string, b: string): boolean => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  return x !== undefined && y !== undefined && compare(x, y) === 0;
};

export const baseRelease = (text: string): string | undefined => {
  const v = parseVersion(text);
  return v && `${v.major}.${v.minor}.${v.patch}`;
};

export const plistVersions = (
  text: string,
): { CFBundleShortVersionString: string; CFBundleVersion: string } | undefined => {
  const v = parseVersion(text);
  const base = baseRelease(text);
  if (!v || base === undefined) return undefined;
  return {
    CFBundleShortVersionString: base,
    CFBundleVersion: v.alpha === undefined ? base : String(v.alpha),
  };
};

export const MIN_DAEMON_VERSION = "0.2.1";

export const daemonTooOld = (version: string): boolean => isNewer(MIN_DAEMON_VERSION, version);

export const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

export type DaemonStop = "ask" | "now" | "later";

const STOPS: Record<DaemonStop, string> = {
  ask: '"$HOME/.local/bin/cycle" stop',
  now: '"$HOME/.local/bin/cycle" stop --force',
  later: '{ nohup "$HOME/.local/bin/cycle" stop --wait >/dev/null 2>&1 </dev/null & }',
};

export const daemonUpgradeCommand = (version: string, stop: DaemonStop = "ask"): string => {
  const tag = tagOf(version);
  const url = `https://github.com/${RELEASE_REPO}/releases/download/${tag}/install.sh`;
  return [
    'cd "$(mktemp -d)"',
    `curl -fsSLO ${shellQuote(url)}`,
    `curl -fsSLO ${shellQuote(`${url}.sha256`)}`,
    "sha256sum -c install.sh.sha256",
    `sh install.sh ${shellQuote(tag)}`,
    STOPS[stop],
  ].join(" && ");
};

export const manifestFor = (
  build: { version: string; platform: string; arch: string },
  archive: { sha256: string; size: number },
  tree?: readonly TreeEntry[],
): ReleaseManifest => ({
  version: build.version,
  platform: build.platform,
  arch: build.arch,
  file: archiveName(build.version, build.platform, build.arch),
  sha256: archive.sha256,
  size: archive.size,
  ...(tree !== undefined ? { tree } : {}),
});

export const packToJson = (pack: BlockPack) => ({
  ...pack,
  files: Object.fromEntries(
    Object.entries(pack.files).map(([path, blocks]) => [
      path,
      blocks.map((b) => [b.sha256, b.offset, b.csize]),
    ]),
  ),
});

const HEX = /^[0-9a-f]{64}$/;

const resolveInside = (base: string, target: string): string | undefined => {
  const parts = base.split("/").slice(0, -1);
  let named = false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (named || parts.length === 0) return undefined;
      parts.pop();
    } else {
      named = true;
      parts.push(part);
    }
  }
  return parts.join("/");
};

export const parseTree = (value: unknown): TreeEntry[] => {
  if (!Array.isArray(value) || value.length === 0) throw new Error("the file table is empty");
  const seen = new Map<string, TreeEntry["kind"]>();
  const tree: TreeEntry[] = [];
  for (const raw of value as Record<string, unknown>[]) {
    if (typeof raw !== "object" || raw === null)
      throw new Error("a file table entry is not an object");
    const { path, kind } = raw;
    if (typeof path !== "string" || path === "" || path.includes("\0") || path.startsWith("/"))
      throw new Error("a file table path is not a relative path");
    if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
      throw new Error(`the file table path ${path} is not plain`);
    if (seen.has(path)) throw new Error(`the file table lists ${path} twice`);
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined;
    if (parent !== undefined && seen.get(parent) !== "dir")
      throw new Error(`the file table has ${path} before its folder`);
    if (kind === "dir") {
      tree.push({ path, kind });
    } else if (kind === "file") {
      const { mode, size, sha256 } = raw;
      if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)
        throw new Error(`the file table gives ${path} a mode that is not plain permission bits`);
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
        throw new Error(`the file table gives ${path} no size`);
      if (typeof sha256 !== "string" || !HEX.test(sha256))
        throw new Error(`the file table gives ${path} no SHA-256`);
      tree.push({ path, kind, mode, size, sha256 });
    } else if (kind === "link") {
      const { target } = raw;
      if (
        typeof target !== "string" ||
        target === "" ||
        target.includes("\0") ||
        target.startsWith("/")
      )
        throw new Error(`the file table links ${path} to something that is not relative`);
      if (resolveInside(path, target) === undefined)
        throw new Error(`the file table links ${path} to something outside the bundle`);
      tree.push({ path, kind, target });
    } else throw new Error(`the file table has a ${String(kind)} at ${path}`);
    seen.set(path, kind);
  }
  return tree;
};

export const parseManifest = (text: string): ReleaseManifest => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The release's manifest is not JSON.");
  }
  if (typeof value !== "object" || value === null) {
    throw new Error("The release's manifest is not an object.");
  }
  const { version, platform, arch, file, sha256, size } = value as Record<string, unknown>;
  if (typeof version !== "string" || !parseVersion(version))
    throw new Error("The release's manifest has no version.");
  if (typeof platform !== "string" || typeof arch !== "string")
    throw new Error("The release's manifest names no platform.");
  if (file !== archiveName(version, platform, arch))
    throw new Error("The release's manifest names an unexpected archive.");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
    throw new Error("The release's manifest has no SHA-256.");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
    throw new Error("The release's manifest has no size.");
  const manifest = { version, platform, arch, file, sha256, size };
  const table = (value as Record<string, unknown>).tree;
  if (table === undefined) return manifest;
  let tree: TreeEntry[];
  try {
    tree = parseTree(table);
  } catch (error) {
    return { ...manifest, treeProblem: error instanceof Error ? error.message : String(error) };
  }
  const packed = (value as Record<string, unknown>).pack;
  if (packed === undefined) return { ...manifest, tree };
  try {
    return { ...manifest, tree, pack: parsePack(packed, manifest, tree) };
  } catch (error) {
    return {
      ...manifest,
      tree,
      packProblem: error instanceof Error ? error.message : String(error),
    };
  }
};

export const parsePack = (
  value: unknown,
  release: { version: string; platform: string; arch: string },
  tree: readonly TreeEntry[],
): BlockPack => {
  if (typeof value !== "object" || value === null)
    throw new Error("the block pack is not an object");
  const { file, size, blockSize, files } = value as Record<string, unknown>;
  if (file !== packName(release.version, release.platform, release.arch))
    throw new Error("the block pack names an unexpected file");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
    throw new Error("the block pack has no size");
  if (
    typeof blockSize !== "number" ||
    !Number.isSafeInteger(blockSize) ||
    blockSize < 1 << 16 ||
    blockSize > 1 << 24
  )
    throw new Error("the block pack's block size is not plain");
  if (typeof files !== "object" || files === null) throw new Error("the block pack lists no files");
  const sizes = new Map(
    tree.flatMap((entry) => (entry.kind === "file" ? [[entry.path, entry.size] as const] : [])),
  );
  const most = blockSize + (blockSize >> 4) + 1024;
  const out: Record<string, Block[]> = {};
  for (const [path, raw] of Object.entries(files as Record<string, unknown>)) {
    const fileSize = sizes.get(path);
    if (fileSize === undefined)
      throw new Error(`the block pack lists ${path}, which is not a file of the table`);
    if (!Array.isArray(raw) || raw.length !== Math.ceil(fileSize / blockSize) || raw.length < 2)
      throw new Error(`the block pack gives ${path} another number of blocks than its size needs`);
    out[path] = raw.map((block: unknown) => {
      if (!Array.isArray(block) || block.length !== 3)
        throw new Error(`a block of ${path} is not plain`);
      const [sha256, offset, csize] = block as unknown[];
      if (typeof sha256 !== "string" || !HEX.test(sha256))
        throw new Error(`a block of ${path} has no SHA-256`);
      if (
        typeof offset !== "number" ||
        typeof csize !== "number" ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(csize) ||
        offset < 0 ||
        csize <= 0 ||
        csize > most ||
        offset + csize > size
      )
        throw new Error(`a block of ${path} is not within the pack`);
      return { sha256, offset, csize };
    });
  }
  return { file, size, blockSize, files: out };
};
