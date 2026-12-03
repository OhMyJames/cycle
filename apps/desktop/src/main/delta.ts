import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rm,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";
import type { Block, BlockPack, TreeEntry } from "../shared/release.ts";
import {
  END_SEARCH,
  LOCAL_HEADER,
  parseDirectory,
  parseEnd,
  parseLocal,
  type ZipEntry,
} from "../shared/zip.ts";
import { MAC_BUNDLE } from "./layout.ts";

export class DeltaDeclined extends Error {}

const WORTH_IT = 0.8;
const HEADER_ROOM = 1024;
const SMALL = 1 << 20;
const GAP = 64 << 10;
const GROUP_MAX = 16 << 20;
const PARALLEL = 4;

const hashOf = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
};

const pool = async <T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
  stop: () => void = () => {},
) => {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const lane = async () => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await work(item);
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
          stop();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failed) throw failure;
};

export const scanBundle = async (root: string): Promise<TreeEntry[]> => {
  const found: TreeEntry[] = [];
  const visit = async (relative: string): Promise<void> => {
    const names = (await readdir(join(root, relative))).sort();
    for (const name of names) {
      const path = relative === "" ? name : `${relative}/${name}`;
      const stat = await lstat(join(root, path));
      if (stat.isSymbolicLink()) {
        found.push({ path, kind: "link", target: await readlink(join(root, path)) });
      } else if (stat.isDirectory()) {
        found.push({ path, kind: "dir" });
        await visit(path);
      } else if (stat.isFile()) {
        found.push({
          path,
          kind: "file",
          mode: stat.mode & 0o777,
          size: stat.size,
          sha256: await hashOf(join(root, path)),
        });
      } else throw new Error(`${path} is neither a file, a folder nor a link`);
    }
  };
  await visit("");
  return found;
};

export const packBundle = async (
  root: string,
  tree: readonly TreeEntry[],
  out: string,
  blockSize: number,
): Promise<Omit<BlockPack, "file">> => {
  const files: Record<string, Block[]> = {};
  const pack = await open(out, "w");
  let offset = 0;
  try {
    for (const entry of tree) {
      if (entry.kind !== "file" || entry.size <= blockSize) continue;
      const blocks: Block[] = [];
      const source = await open(join(root, entry.path), "r");
      try {
        const buffer = Buffer.alloc(blockSize);
        for (let at = 0; at < entry.size; at += blockSize) {
          const length = Math.min(blockSize, entry.size - at);
          const { bytesRead } = await source.read(buffer, 0, length, at);
          if (bytesRead !== length) throw new Error(`${entry.path} changed while it was packed.`);
          const raw = buffer.subarray(0, length);
          const deflated = deflateRawSync(raw, { level: 9 });
          await pack.write(deflated, 0, deflated.length, offset);
          blocks.push({
            sha256: createHash("sha256").update(raw).digest("hex"),
            offset,
            csize: deflated.length,
          });
          offset += deflated.length;
        }
      } finally {
        await source.close();
      }
      files[entry.path] = blocks;
    }
  } finally {
    await pack.close();
  }
  return { size: offset, blockSize, files };
};

const blocksOf = async (path: string, blockSize: number): Promise<Map<string, number>> => {
  const found = new Map<string, number>();
  const stat = await lstat(path).catch(() => undefined);
  if (stat?.isFile() !== true) return found;
  const file = await open(path, "r").catch(() => undefined);
  if (file === undefined) return found;
  try {
    const buffer = Buffer.alloc(blockSize);
    for (let index = 0; ; index += 1) {
      const { bytesRead } = await file.read(buffer, 0, blockSize, index * blockSize);
      if (bytesRead === 0) break;
      const hash = createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
      if (!found.has(hash)) found.set(hash, index);
      if (bytesRead < blockSize) break;
    }
  } catch {
  } finally {
    await file.close().catch(() => {});
  }
  return found;
};

class ByteReader {
  readonly #chunks: AsyncIterator<Uint8Array>;
  #chunk: Uint8Array = new Uint8Array(0);
  position = 0;
  readonly #onRead: (bytes: number) => void;

  constructor(source: AsyncIterable<Uint8Array>, onRead: (bytes: number) => void) {
    this.#chunks = source[Symbol.asyncIterator]();
    this.#onRead = onRead;
  }

  async #more(): Promise<void> {
    while (this.#chunk.length === 0) {
      const next = await this.#chunks.next();
      if (next.done) throw new Error("The download ended before the file did.");
      this.#chunk = next.value;
      this.#onRead(next.value.length);
    }
  }

  async skip(count: number): Promise<void> {
    let left = count;
    while (left > 0) {
      await this.#more();
      const take = Math.min(left, this.#chunk.length);
      this.#chunk = this.#chunk.subarray(take);
      left -= take;
      this.position += take;
    }
  }

  async read(count: number): Promise<Uint8Array> {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      await this.#more();
      const take = Math.min(count - filled, this.#chunk.length);
      out.set(this.#chunk.subarray(0, take), filled);
      this.#chunk = this.#chunk.subarray(take);
      filled += take;
      this.position += take;
    }
    return out;
  }

  async *take(count: number): AsyncGenerator<Uint8Array> {
    let left = count;
    while (left > 0) {
      await this.#more();
      const take = Math.min(left, this.#chunk.length);
      const piece = this.#chunk.subarray(0, take);
      this.#chunk = this.#chunk.subarray(take);
      left -= take;
      this.position += take;
      yield piece;
    }
  }

  async close(): Promise<void> {
    await this.#chunks.return?.();
  }
}

export type DeltaOptions = {
  installed: string;
  into: string;
  archiveUrl: string;
  archiveSize: number;
  tree: readonly TreeEntry[];
  pack?: (BlockPack & { url: string }) | undefined;
  get: (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;
  onPlan: (total: number) => void;
  onProgress: (received: number, total: number) => void;
  log?: ((message: string) => void) | undefined;
};

export type DeltaResult = {
  app: string;
  fetched: number;
  reused: number;
  changed: number;
  byBlocks: number;
  blocksReused: number;
};

type BlockPlan = {
  entry: TreeEntry & { kind: "file" };
  from: (number | undefined)[];
  blocks: readonly Block[];
};
type Fetch = { plan: BlockPlan; index: number; block: Block };
type BlockGroup = { start: number; end: number; items: Fetch[] };

type Wanted = { entry: TreeEntry & { kind: "file" }; zip: ZipEntry };
type Group = { start: number; end: number; items: Wanted[] };

const entryName = (path: string): string => `${MAC_BUNDLE}/${path}`;

type Source = { url: string; size: number };

const rangeOf = async (
  options: DeltaOptions,
  start: number,
  end: number,
  signal: AbortSignal,
  source: Source = { url: options.archiveUrl, size: options.archiveSize },
): Promise<Response> => {
  const response = await options.get(source.url, { range: `bytes=${start}-${end}` }, signal);
  if (response.status !== 206 || response.body === null) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`The server did not answer a range request with a range (${response.status}).`);
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (
    match === null ||
    Number(match[1]) !== start ||
    Number(match[2]) !== end ||
    Number(match[3]) !== source.size
  ) {
    await response.body.cancel().catch(() => {});
    throw new Error("The server's range is not the one asked for.");
  }
  return response;
};

const bodyOf = async (
  options: DeltaOptions,
  start: number,
  end: number,
  signal: AbortSignal,
  source?: Source,
): Promise<Uint8Array> => {
  const response = await rangeOf(options, start, end, signal, source);
  const bytes = new Uint8Array(end - start + 1);
  let filled = 0;
  for await (const chunk of Readable.fromWeb(response.body as never) as AsyncIterable<Uint8Array>) {
    if (filled + chunk.length > bytes.length)
      throw new Error("The server sent more than asked for.");
    bytes.set(chunk, filled);
    filled += chunk.length;
  }
  if (filled !== bytes.length) throw new Error("The server sent less than asked for.");
  return bytes;
};

const readDirectory = async (
  options: DeltaOptions,
  signal: AbortSignal,
): Promise<Map<string, ZipEntry>> => {
  const size = options.archiveSize;
  const tailStart = Math.max(0, size - END_SEARCH - 512 * 1024);
  const tail = await bodyOf(options, tailStart, size - 1, signal);
  const end = parseEnd(tail);
  let directory: Uint8Array;
  if (end.directoryOffset >= tailStart) {
    directory = tail.subarray(
      end.directoryOffset - tailStart,
      end.directoryOffset - tailStart + end.directorySize,
    );
  } else {
    directory = await bodyOf(
      options,
      end.directoryOffset,
      end.directoryOffset + end.directorySize - 1,
      signal,
    );
  }
  if (directory.length !== end.directorySize)
    throw new Error("The archive's directory is damaged.");
  return parseDirectory(directory, end.entries);
};

const grouped = (wanted: Wanted[], archiveSize: number): Group[] => {
  const sorted = [...wanted].sort((a, b) => a.zip.offset - b.zip.offset);
  const groups: Group[] = [];
  for (const item of sorted) {
    const end = Math.min(
      archiveSize - 1,
      item.zip.offset + LOCAL_HEADER + item.zip.nameLength + HEADER_ROOM + item.zip.csize - 1,
    );
    const last = groups.at(-1);
    const small = item.zip.csize <= SMALL && last?.items.every((i) => i.zip.csize <= SMALL);
    if (
      last !== undefined &&
      small &&
      item.zip.offset - last.end <= GAP &&
      end - last.start < GROUP_MAX
    ) {
      last.items.push(item);
      last.end = Math.max(last.end, end);
    } else groups.push({ start: item.zip.offset, end, items: [item] });
  }
  return groups;
};

export const assembleDelta = async (options: DeltaOptions): Promise<DeltaResult> => {
  const { installed, tree } = options;
  const app = join(options.into, MAC_BUNDLE);
  const abort = new AbortController();
  const { signal } = abort;
  await rm(app, { recursive: true, force: true });
  await mkdir(app, { recursive: true });

  const files = tree.filter(
    (entry): entry is TreeEntry & { kind: "file" } => entry.kind === "file",
  );
  for (const entry of tree) {
    if (entry.kind === "dir") await mkdir(join(app, entry.path), { mode: 0o755 });
    else if (entry.kind === "link") await symlink(entry.target, join(app, entry.path));
  }
  const missing: (TreeEntry & { kind: "file" })[] = [];
  let reused = 0;
  await pool(files, PARALLEL, async (entry) => {
    const from = join(installed, entry.path);
    const to = join(app, entry.path);
    const stat = await lstat(from).catch(() => undefined);
    if (stat?.isFile() === true && stat.size === entry.size) {
      const taken = await copyFile(from, to, constants.COPYFILE_FICLONE)
        .then(() => hashOf(to))
        .then((hash) => hash === entry.sha256)
        .catch(() => false);
      if (taken) {
        await chmod(to, entry.mode);
        reused += 1;
        return;
      }
      await rm(to, { force: true });
    }
    missing.push(entry);
  });

  const { pack } = options;
  const plans: BlockPlan[] = [];
  const whole: (TreeEntry & { kind: "file" })[] = [];
  if (pack === undefined) whole.push(...missing);
  else
    await pool(missing, PARALLEL, async (entry) => {
      const blocks = pack.files[entry.path];
      const have =
        blocks === undefined
          ? new Map<string, number>()
          : await blocksOf(join(installed, entry.path), pack.blockSize);
      const from = (blocks ?? []).map((block) => have.get(block.sha256));
      if (blocks === undefined || from.every((index) => index === undefined)) whole.push(entry);
      else plans.push({ entry, from, blocks });
    });

  const directory =
    whole.length > 0 ? await readDirectory(options, signal) : new Map<string, ZipEntry>();
  const wanted: Wanted[] = whole.map((entry) => {
    const zip = directory.get(entryName(entry.path));
    if (zip === undefined) throw new Error(`The archive has no ${entry.path}.`);
    if (zip.method !== 0 && zip.method !== 8)
      throw new Error(`The archive stores ${entry.path} in a way the updater does not read.`);
    if (zip.size !== entry.size)
      throw new Error(`The archive's ${entry.path} is not the size the file table says.`);
    return { entry, zip };
  });
  const groups = grouped(wanted, options.archiveSize);
  const blockGroups = groupedBlocks(plans);
  const total =
    groups.reduce((sum, group) => sum + (group.end - group.start + 1), 0) +
    blockGroups.reduce((sum, group) => sum + (group.end - group.start + 1), 0);
  if (total > options.archiveSize * WORTH_IT)
    throw new DeltaDeclined(`fetching the difference (${total} bytes) is not worth it`);
  options.onPlan(total);

  let blocksReused = 0;
  await pool(plans, PARALLEL, async (plan) => {
    blocksReused += await copyBlocks(plan, installed, app, pack as BlockPack);
  });

  let received = 0;
  const count = (bytes: number) => {
    received += bytes;
    options.onProgress(Math.min(received, total), total);
  };
  const jobs: (() => Promise<void>)[] = [
    ...groups.map((group) => async () => {
      const response = await rangeOf(options, group.start, group.end, signal);
      const reader = new ByteReader(
        Readable.fromWeb(response.body as never) as AsyncIterable<Uint8Array>,
        count,
      );
      try {
        for (const { entry, zip } of group.items) {
          await reader.skip(zip.offset - group.start - reader.position);
          const local = parseLocal(await reader.read(LOCAL_HEADER));
          if (local.nameLength !== zip.nameLength || local.extraLength > HEADER_ROOM)
            throw new Error(`The archive's header for ${entry.path} is not as its directory says.`);
          await reader.skip(local.nameLength + local.extraLength);
          await writeEntry(join(app, entry.path), entry, zip, reader);
        }
      } finally {
        await reader.close().catch(() => {});
      }
    }),
    ...blockGroups.map((group) => async () => {
      const packed = pack as BlockPack & { url: string };
      const body = await bodyOf(options, group.start, group.end, signal, packed);
      count(body.length);
      await writeBlocks(group, body, app, packed.blockSize);
    }),
  ];
  await pool(
    jobs,
    PARALLEL,
    (job) => job(),
    () => abort.abort(),
  );
  options.onProgress(total, total);

  await pool(plans, PARALLEL, async ({ entry }) => {
    const to = join(app, entry.path);
    const stat = await lstat(to);
    if (stat.size !== entry.size || (await hashOf(to)) !== entry.sha256)
      throw new Error(`${entry.path} does not match the file table.`);
    await chmod(to, entry.mode);
  });

  await checkShape(app, tree);
  return {
    app,
    fetched: total,
    reused,
    changed: missing.length,
    byBlocks: plans.length,
    blocksReused,
  };
};

const groupedBlocks = (plans: readonly BlockPlan[]): BlockGroup[] => {
  const fetches: Fetch[] = plans.flatMap((plan) =>
    plan.blocks.flatMap((block, index) =>
      plan.from[index] === undefined ? [{ plan, index, block }] : [],
    ),
  );
  fetches.sort((a, b) => a.block.offset - b.block.offset);
  const groups: BlockGroup[] = [];
  for (const item of fetches) {
    const end = item.block.offset + item.block.csize - 1;
    const last = groups.at(-1);
    if (last !== undefined && item.block.offset - last.end <= GAP && end - last.start < GROUP_MAX) {
      last.items.push(item);
      last.end = Math.max(last.end, end);
    } else groups.push({ start: item.block.offset, end, items: [item] });
  }
  return groups;
};

const copyBlocks = async (
  plan: BlockPlan,
  installed: string,
  app: string,
  pack: BlockPack,
): Promise<number> => {
  const { entry, from } = plan;
  const out = await open(join(app, entry.path), "wx");
  let copied = 0;
  let source: FileHandle | undefined;
  try {
    await out.truncate(entry.size);
    const buffer = Buffer.alloc(pack.blockSize);
    for (const [index, at] of from.entries()) {
      if (at === undefined) continue;
      source ??= await open(join(installed, entry.path), "r");
      const length = Math.min(pack.blockSize, entry.size - index * pack.blockSize);
      const { bytesRead } = await source.read(buffer, 0, length, at * pack.blockSize);
      await out.write(buffer, 0, bytesRead, index * pack.blockSize);
      copied += 1;
    }
  } finally {
    await source?.close().catch(() => {});
    await out.close();
  }
  return copied;
};

const writeBlocks = async (
  group: BlockGroup,
  body: Uint8Array,
  app: string,
  blockSize: number,
): Promise<void> => {
  for (const { plan, index, block } of group.items) {
    const start = block.offset - group.start;
    const length = Math.min(blockSize, plan.entry.size - index * blockSize);
    let raw: Buffer;
    try {
      raw = inflateRawSync(body.subarray(start, start + block.csize), {
        maxOutputLength: blockSize,
      });
    } catch {
      throw new Error(`A block of ${plan.entry.path} could not be unpacked.`);
    }
    if (raw.length !== length || createHash("sha256").update(raw).digest("hex") !== block.sha256)
      throw new Error(`A block of ${plan.entry.path} does not match the block pack.`);
    const out = await open(join(app, plan.entry.path), "r+");
    try {
      await out.write(raw, 0, raw.length, index * blockSize);
    } finally {
      await out.close();
    }
  }
};

const writeEntry = async (
  to: string,
  entry: TreeEntry & { kind: "file" },
  zip: ZipEntry,
  reader: ByteReader,
): Promise<void> => {
  const hash = createHash("sha256");
  let written = 0;
  const check = async function* (source: AsyncIterable<Uint8Array>) {
    for await (const chunk of source) {
      written += chunk.length;
      if (written > entry.size)
        throw new Error(`${entry.path} is larger than the file table says.`);
      hash.update(chunk);
      yield chunk;
    }
  };
  const data = reader.take(zip.csize);
  const out = createWriteStream(to, { flags: "wx" });
  if (zip.method === 8) await pipeline(data, createInflateRaw(), check, out);
  else await pipeline(data, check, out);
  if (written !== entry.size || hash.digest("hex") !== entry.sha256)
    throw new Error(`${entry.path} does not match the file table.`);
  await chmod(to, entry.mode);
};

const checkShape = async (root: string, tree: readonly TreeEntry[]): Promise<void> => {
  const expected = new Map(tree.map((entry) => [entry.path, entry]));
  const seen = new Set<string>();
  const visit = async (relative: string): Promise<void> => {
    for (const name of await readdir(join(root, relative))) {
      const path = relative === "" ? name : `${relative}/${name}`;
      const entry = expected.get(path);
      if (entry === undefined)
        throw new Error(`The assembled bundle has ${path}, which is not listed.`);
      const stat = await lstat(join(root, path));
      seen.add(path);
      if (entry.kind === "dir") {
        if (!stat.isDirectory()) throw new Error(`${path} should be a folder.`);
        await visit(path);
      } else if (entry.kind === "link") {
        if (!stat.isSymbolicLink() || (await readlink(join(root, path))) !== entry.target)
          throw new Error(`${path} should be a link to ${entry.target}.`);
      } else if (!stat.isFile() || stat.size !== entry.size || (stat.mode & 0o777) !== entry.mode) {
        throw new Error(`${path} is not as the file table says.`);
      }
    }
  };
  await visit("");
  if (seen.size !== expected.size)
    throw new Error("The assembled bundle lacks files the table lists.");
};
