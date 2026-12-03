import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";
import type { Block, BlockPack, TreeEntry } from "../shared/release.ts";
import * as Z from "../shared/zip.ts";
import { MAC_BUNDLE } from "./layout.ts";

export class DeltaDeclined extends Error {}

const [HEADER_ROOM, SMALL, GAP, GROUP_MAX, PARALLEL] = [1024, 1 << 20, 64 << 10, 16 << 20, 4];
const sha256Buf = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const hashOf = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
};

const pool = async <T>(
  items: readonly T[],
  limit: number,
  work: (x: T) => Promise<void>,
  stop = () => {},
) => {
  let [next, failed] = [0, false];
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        try {
          await work(items[next++] as T);
        } catch (e) {
          if (!failed) {
            [failure, failed] = [e, true];
            stop();
          }
        }
      }
    }),
  );
  if (failed) throw failure;
};

export const scanBundle = async (root: string): Promise<TreeEntry[]> => {
  const found: TreeEntry[] = [];
  const visit = async (rel: string): Promise<void> => {
    for (const name of (await fsp.readdir(join(root, rel))).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const full = join(root, path);
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) found.push({ path, kind: "link", target: await fsp.readlink(full) });
      else if (st.isDirectory()) {
        found.push({ path, kind: "dir" });
        await visit(path);
      } else if (st.isFile())
        found.push({
          path,
          kind: "file",
          mode: st.mode & 0o777,
          size: st.size,
          sha256: await hashOf(full),
        });
      else throw new Error(`${path} is neither a file, a folder nor a link`);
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
  const pack = await fsp.open(out, "w");
  let offset = 0;
  try {
    for (const e of tree) {
      if (e.kind !== "file" || e.size <= blockSize) continue;
      const blocks: Block[] = [];
      const src = await fsp.open(join(root, e.path), "r");
      try {
        const buf = Buffer.alloc(blockSize);
        for (let at = 0; at < e.size; at += blockSize) {
          const len = Math.min(blockSize, e.size - at);
          const { bytesRead } = await src.read(buf, 0, len, at);
          if (bytesRead !== len) throw new Error(`${e.path} changed while it was packed.`);
          const raw = buf.subarray(0, len);
          const def = deflateRawSync(raw, { level: 9 });
          await pack.write(def, 0, def.length, offset);
          blocks.push({ sha256: sha256Buf(raw), offset, csize: def.length });
          offset += def.length;
        }
      } finally {
        await src.close();
      }
      files[e.path] = blocks;
    }
  } finally {
    await pack.close();
  }
  return { size: offset, blockSize, files };
};

const blocksOf = async (path: string, blockSize: number): Promise<Map<string, number>> => {
  const found = new Map<string, number>();
  const st = await fsp.lstat(path).catch(() => undefined);
  if (!st?.isFile()) return found;
  const f = await fsp.open(path, "r").catch(() => undefined);
  if (!f) return found;
  try {
    const buf = Buffer.alloc(blockSize);
    for (let i = 0; ; i++) {
      const { bytesRead } = await f.read(buf, 0, blockSize, i * blockSize);
      if (bytesRead === 0) break;
      const h = sha256Buf(buf.subarray(0, bytesRead));
      if (!found.has(h)) found.set(h, i);
      if (bytesRead < blockSize) break;
    }
  } catch {
  } finally {
    await f.close().catch(() => {});
  }
  return found;
};

class ByteReader {
  readonly #chunks: AsyncIterator<Uint8Array>;
  #chunk = new Uint8Array(0);
  position = 0;
  readonly #onRead: (bytes: number) => void;
  constructor(src: AsyncIterable<Uint8Array>, onRead: (bytes: number) => void) {
    this.#chunks = src[Symbol.asyncIterator]();
    this.#onRead = onRead;
  }
  async *take(count: number): AsyncGenerator<Uint8Array> {
    let left = count;
    while (left > 0) {
      while (this.#chunk.length === 0) {
        const n = await this.#chunks.next();
        if (n.done) throw new Error("The download ended before the file did.");
        this.#chunk = new Uint8Array(
          n.value.buffer,
          n.value.byteOffset,
          n.value.byteLength,
        ) as Uint8Array<ArrayBuffer>;
        this.#onRead(n.value.length);
      }
      const k = Math.min(left, this.#chunk.length);
      const piece = this.#chunk.subarray(0, k);
      this.#chunk = this.#chunk.subarray(k);
      left -= k;
      this.position += k;
      yield piece;
    }
  }
  async skip(count: number) {
    for await (const _ of this.take(count)) void _;
  }
  async read(count: number): Promise<Uint8Array> {
    const out = new Uint8Array(count);
    let filled = 0;
    for await (const p of this.take(count)) {
      out.set(p, filled);
      filled += p.length;
    }
    return out;
  }
  close = () => this.#chunks.return?.();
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

type FileEntry = TreeEntry & { kind: "file" };
type BlockPlan = { entry: FileEntry; from: (number | undefined)[]; blocks: readonly Block[] };
type Fetch = { plan: BlockPlan; index: number; block: Block };
type BlockGroup = { start: number; end: number; items: Fetch[] };
type Wanted = { entry: FileEntry; zip: Z.ZipEntry };
type Group = { start: number; end: number; items: Wanted[] };
type Source = { url: string; size: number };

const rangeOf = async (
  o: DeltaOptions,
  start: number,
  end: number,
  signal: AbortSignal,
  src: Source = { url: o.archiveUrl, size: o.archiveSize },
) => {
  const res = await o.get(src.url, { range: `bytes=${start}-${end}` }, signal);
  if (res.status !== 206 || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`The server did not answer a range request with a range (${res.status}).`);
  }
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
  if (!m || Number(m[1]) !== start || Number(m[2]) !== end || Number(m[3]) !== src.size) {
    await res.body.cancel().catch(() => {});
    throw new Error("The server's range is not the one asked for.");
  }
  return res;
};

const bodyOf = async (
  o: DeltaOptions,
  start: number,
  end: number,
  signal: AbortSignal,
  src?: Source,
): Promise<Uint8Array> => {
  const res = await rangeOf(o, start, end, signal, src);
  const bytes = new Uint8Array(end - start + 1);
  let filled = 0;
  for await (const c of Readable.fromWeb(res.body as never) as AsyncIterable<Uint8Array>) {
    if (filled + c.length > bytes.length) throw new Error("The server sent more than asked for.");
    bytes.set(c, filled);
    filled += c.length;
  }
  if (filled !== bytes.length) throw new Error("The server sent less than asked for.");
  return bytes;
};

const readDirectory = async (
  o: DeltaOptions,
  signal: AbortSignal,
): Promise<Map<string, Z.ZipEntry>> => {
  const [size, tailStart] = [o.archiveSize, Math.max(0, o.archiveSize - Z.END_SEARCH - 512 * 1024)];
  const tail = await bodyOf(o, tailStart, size - 1, signal);
  const end = Z.parseEnd(tail);
  const dir =
    end.directoryOffset >= tailStart
      ? tail.subarray(
          end.directoryOffset - tailStart,
          end.directoryOffset - tailStart + end.directorySize,
        )
      : await bodyOf(o, end.directoryOffset, end.directoryOffset + end.directorySize - 1, signal);
  if (dir.length !== end.directorySize) throw new Error("The archive's directory is damaged.");
  return Z.parseDirectory(dir, end.entries);
};

const grouped = (wanted: Wanted[], archiveSize: number): Group[] => {
  const groups: Group[] = [];
  for (const item of [...wanted].sort((a, b) => a.zip.offset - b.zip.offset)) {
    const end = Math.min(
      archiveSize - 1,
      item.zip.offset + Z.LOCAL_HEADER + item.zip.nameLength + HEADER_ROOM + item.zip.csize - 1,
    );
    const last = groups.at(-1);
    if (
      last &&
      item.zip.csize <= SMALL &&
      last.items.every((i) => i.zip.csize <= SMALL) &&
      item.zip.offset - last.end <= GAP &&
      end - last.start < GROUP_MAX
    ) {
      last.items.push(item);
      last.end = Math.max(last.end, end);
    } else groups.push({ start: item.zip.offset, end, items: [item] });
  }
  return groups;
};

export const assembleDelta = async (o: DeltaOptions): Promise<DeltaResult> => {
  const { installed, tree, pack } = o;
  const [app, abort] = [join(o.into, MAC_BUNDLE), new AbortController()];
  const { signal } = abort;
  await fsp.rm(app, { recursive: true, force: true });
  await fsp.mkdir(app, { recursive: true });

  const files = tree.filter((e): e is FileEntry => e.kind === "file");
  for (const e of tree) {
    if (e.kind === "dir") await fsp.mkdir(join(app, e.path), { mode: 0o755 });
    else if (e.kind === "link") await fsp.symlink(e.target, join(app, e.path));
  }
  const missing: FileEntry[] = [];
  let reused = 0;
  await pool(files, PARALLEL, async (e) => {
    const [from, to] = [join(installed, e.path), join(app, e.path)];
    const st = await fsp.lstat(from).catch(() => undefined);
    if (st?.isFile() && st.size === e.size) {
      const ok = await fsp
        .copyFile(from, to, constants.COPYFILE_FICLONE)
        .then(() => hashOf(to))
        .then(
          (h) => h === e.sha256,
          () => false,
        );
      if (ok) {
        await fsp.chmod(to, e.mode);
        reused++;
        return;
      }
      await fsp.rm(to, { force: true });
    }
    missing.push(e);
  });

  const [plans, whole] = [[] as BlockPlan[], [] as FileEntry[]];
  if (!pack) whole.push(...missing);
  else {
    await pool(missing, PARALLEL, async (e) => {
      const blocks = pack.files[e.path];
      const have = blocks
        ? await blocksOf(join(installed, e.path), pack.blockSize)
        : new Map<string, number>();
      const from = (blocks ?? []).map((b) => have.get(b.sha256));
      if (!blocks || from.every((i) => i === undefined)) whole.push(e);
      else plans.push({ entry: e, from, blocks });
    });
  }

  const dir = whole.length > 0 ? await readDirectory(o, signal) : new Map<string, Z.ZipEntry>();
  const wanted: Wanted[] = whole.map((entry) => {
    const zip = dir.get(`${MAC_BUNDLE}/${entry.path}`);
    if (!zip) throw new Error(`The archive has no ${entry.path}.`);
    if (zip.method !== 0 && zip.method !== 8)
      throw new Error(`The archive stores ${entry.path} in a way the updater does not read.`);
    if (zip.size !== entry.size)
      throw new Error(`The archive's ${entry.path} is not the size the file table says.`);
    return { entry, zip };
  });
  const [groups, blockGroups] = [grouped(wanted, o.archiveSize), groupedBlocks(plans)];
  const sumRanges = (gs: { start: number; end: number }[]) =>
    gs.reduce((s, g) => s + (g.end - g.start + 1), 0);
  const total = sumRanges(groups) + sumRanges(blockGroups);
  if (total > o.archiveSize * 0.8)
    throw new DeltaDeclined(`fetching the difference (${total} bytes) is not worth it`);
  o.onPlan(total);

  let [blocksReused, received] = [0, 0];
  await pool(plans, PARALLEL, async (p) => {
    blocksReused += await copyBlocks(p, installed, app, pack as BlockPack);
  });
  const count = (n: number) => {
    received += n;
    o.onProgress(Math.min(received, total), total);
  };
  const jobs: (() => Promise<void>)[] = [
    ...groups.map((g) => async () => {
      const res = await rangeOf(o, g.start, g.end, signal);
      const rdr = new ByteReader(
        Readable.fromWeb(res.body as never) as AsyncIterable<Uint8Array>,
        count,
      );
      try {
        for (const { entry, zip } of g.items) {
          await rdr.skip(zip.offset - g.start - rdr.position);
          const loc = Z.parseLocal(await rdr.read(Z.LOCAL_HEADER));
          if (loc.nameLength !== zip.nameLength || loc.extraLength > HEADER_ROOM)
            throw new Error(`The archive's header for ${entry.path} is not as its directory says.`);
          await rdr.skip(loc.nameLength + loc.extraLength);
          await writeEntry(join(app, entry.path), entry, zip, rdr);
        }
      } finally {
        await rdr.close()?.catch(() => {});
      }
    }),
    ...blockGroups.map((g) => async () => {
      const packed = pack as BlockPack & { url: string };
      const body = await bodyOf(o, g.start, g.end, signal, packed);
      count(body.length);
      await writeBlocks(g, body, app, packed.blockSize);
    }),
  ];
  await pool(
    jobs,
    PARALLEL,
    (j) => j(),
    () => abort.abort(),
  );
  o.onProgress(total, total);

  await pool(plans, PARALLEL, async ({ entry }) => {
    const to = join(app, entry.path);
    const st = await fsp.lstat(to);
    if (st.size !== entry.size || (await hashOf(to)) !== entry.sha256)
      throw new Error(`${entry.path} does not match the file table.`);
    await fsp.chmod(to, entry.mode);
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
  const fetches = plans
    .flatMap((plan) =>
      plan.blocks.flatMap((block, index) =>
        plan.from[index] === undefined ? [{ plan, index, block }] : [],
      ),
    )
    .sort((a, b) => a.block.offset - b.block.offset);
  const groups: BlockGroup[] = [];
  for (const item of fetches) {
    const end = item.block.offset + item.block.csize - 1;
    const last = groups.at(-1);
    if (last && item.block.offset - last.end <= GAP && end - last.start < GROUP_MAX) {
      last.items.push(item);
      last.end = Math.max(last.end, end);
    } else groups.push({ start: item.block.offset, end, items: [item] });
  }
  return groups;
};

const copyBlocks = async (
  { entry, from }: BlockPlan,
  installed: string,
  app: string,
  pack: BlockPack,
): Promise<number> => {
  const out = await fsp.open(join(app, entry.path), "wx");
  let copied = 0;
  let src: fsp.FileHandle | undefined;
  try {
    await out.truncate(entry.size);
    const buf = Buffer.alloc(pack.blockSize);
    for (const [i, at] of from.entries()) {
      if (at === undefined) continue;
      src ??= await fsp.open(join(installed, entry.path), "r");
      const len = Math.min(pack.blockSize, entry.size - i * pack.blockSize);
      const { bytesRead } = await src.read(buf, 0, len, at * pack.blockSize);
      await out.write(buf, 0, bytesRead, i * pack.blockSize);
      copied++;
    }
  } finally {
    await src?.close().catch(() => {});
    await out.close();
  }
  return copied;
};

const writeBlocks = async (
  g: BlockGroup,
  body: Uint8Array,
  app: string,
  blockSize: number,
): Promise<void> => {
  for (const { plan, index, block } of g.items) {
    const start = block.offset - g.start;
    const len = Math.min(blockSize, plan.entry.size - index * blockSize);
    let raw: Buffer;
    try {
      raw = inflateRawSync(body.subarray(start, start + block.csize), {
        maxOutputLength: blockSize,
      });
    } catch {
      throw new Error(`A block of ${plan.entry.path} could not be unpacked.`);
    }
    if (raw.length !== len || sha256Buf(raw) !== block.sha256)
      throw new Error(`A block of ${plan.entry.path} does not match the block pack.`);
    const out = await fsp.open(join(app, plan.entry.path), "r+");
    try {
      await out.write(raw, 0, raw.length, index * blockSize);
    } finally {
      await out.close();
    }
  }
};

const writeEntry = async (
  to: string,
  entry: FileEntry,
  zip: Z.ZipEntry,
  rdr: ByteReader,
): Promise<void> => {
  const hash = createHash("sha256");
  let written = 0;
  const check = async function* (src: AsyncIterable<Uint8Array>) {
    for await (const c of src) {
      written += c.length;
      if (written > entry.size)
        throw new Error(`${entry.path} is larger than the file table says.`);
      hash.update(c);
      yield c;
    }
  };
  const [data, out] = [rdr.take(zip.csize), createWriteStream(to, { flags: "wx" })];
  if (zip.method === 8) await pipeline(data, createInflateRaw(), check, out);
  else await pipeline(data, check, out);
  if (written !== entry.size || hash.digest("hex") !== entry.sha256)
    throw new Error(`${entry.path} does not match the file table.`);
  await fsp.chmod(to, entry.mode);
};

const checkShape = async (root: string, tree: readonly TreeEntry[]): Promise<void> => {
  const [expected, seen] = [new Map(tree.map((e) => [e.path, e])), new Set<string>()];
  const visit = async (rel: string): Promise<void> => {
    for (const name of await fsp.readdir(join(root, rel))) {
      const path = rel ? `${rel}/${name}` : name;
      const e = expected.get(path);
      if (!e) throw new Error(`The assembled bundle has ${path}, which is not listed.`);
      const full = join(root, path);
      const st = await fsp.lstat(full);
      seen.add(path);
      if (e.kind === "dir") {
        if (!st.isDirectory()) throw new Error(`${path} should be a folder.`);
        await visit(path);
      } else if (e.kind === "link") {
        if (!st.isSymbolicLink() || (await fsp.readlink(full)) !== e.target)
          throw new Error(`${path} should be a link to ${e.target}.`);
      } else if (!st.isFile() || st.size !== e.size || (st.mode & 0o777) !== e.mode) {
        throw new Error(`${path} is not as the file table says.`);
      }
    }
  };
  await visit("");
  if (seen.size !== expected.size)
    throw new Error("The assembled bundle lacks files the table lists.");
};
