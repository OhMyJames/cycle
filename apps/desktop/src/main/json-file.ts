import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export type JsonFile = {
  read(): Promise<Record<string, unknown> | undefined>;
  write(record: Record<string, unknown>): Promise<void>;
};

export const jsonFile = (path: string, options: { mode?: number } = {}): JsonFile => {
  let saving: Promise<void> = Promise.resolve();
  const write = async (record: Record<string, unknown>): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const [tmp, text] = [`${path}.${process.pid}.tmp`, `${JSON.stringify(record, null, 2)}\n`];
    if (options.mode === undefined) await writeFile(tmp, text);
    else {
      await writeFile(tmp, text, { mode: options.mode });
      await chmod(tmp, options.mode);
    }
    await rename(tmp, path);
  };
  return {
    async read() {
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
        return isRecord(parsed) ? parsed : {};
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        if (e instanceof SyntaxError) {
          try {
            await copyFile(path, `${path}.broken-${Date.now()}`);
            return undefined;
          } catch {}
        }
        throw new Error(`${path} cannot be read: ${e instanceof Error ? e.message : e}`);
      }
    },
    write(record) {
      saving = saving.then(
        () => write(record),
        () => write(record),
      );
      return saving;
    },
  };
};

export const entryIdOf = (e: unknown): string | undefined =>
  isRecord(e) && typeof e.id === "string" ? e.id : undefined;

export type KeptWrite = { entries: unknown[]; commit(): void };

export class KeptEntries<T> {
  readonly #parse: (entry: unknown) => T | undefined;
  readonly #idOf: (value: T) => string;
  readonly #same: (entry: Record<string, unknown>, value: T) => boolean;
  #raw = new Map<string, Record<string, unknown>>();
  #unknown: unknown[] = [];

  constructor(o: {
    parse: (entry: unknown) => T | undefined;
    idOf: (value: T) => string;
    same?: (entry: Record<string, unknown>, value: T) => boolean;
  }) {
    this.#parse = o.parse;
    this.#idOf = o.idOf;
    this.#same = o.same ?? ((e, v) => isDeepStrictEqual(this.#parse(e), v));
  }

  read(entries: readonly unknown[]): T[] {
    this.#raw = new Map();
    this.#unknown = [];
    const values: T[] = [];
    for (const e of entries) {
      const v = this.#parse(e);
      if (v === undefined || !isRecord(e) || this.#raw.has(this.#idOf(v))) this.#unknown.push(e);
      else {
        values.push(v);
        this.#raw.set(this.#idOf(v), e);
      }
    }
    return values;
  }

  write(values: readonly T[]): KeptWrite {
    const ids = new Set(values.map(this.#idOf));
    const known = values.map((v) => {
      const b = this.#raw.get(this.#idOf(v));
      return b !== undefined && this.#same(b, v) ? b : v;
    });
    const unknown = this.#unknown.filter((u) => {
      const id = entryIdOf(u);
      return id === undefined || !ids.has(id);
    });
    return {
      entries: [...known, ...unknown],
      commit: () => {
        this.#raw = new Map(
          values.map((v, i) => [this.#idOf(v), known[i] as Record<string, unknown>]),
        );
        this.#unknown = unknown;
      },
    };
  }
}
