import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type JsonFile = {
  read(): Promise<Record<string, unknown> | undefined>;
  write(record: Record<string, unknown>): Promise<void>;
};

export const jsonFile = (path: string, options: { mode?: number } = {}): JsonFile => {
  let saving: Promise<void> = Promise.resolve();
  const write = async (record: Record<string, unknown>): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    const text = `${JSON.stringify(record, null, 2)}\n`;
    if (options.mode === undefined) await writeFile(temporary, text);
    else {
      await writeFile(temporary, text, { mode: options.mode });
      await chmod(temporary, options.mode);
    }
    await rename(temporary, path);
  };
  return {
    async read() {
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
        return isRecord(parsed) ? parsed : {};
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        if (error instanceof SyntaxError) {
          try {
            await copyFile(path, `${path}.broken-${Date.now()}`);
            return undefined;
          } catch {}
        }
        throw new Error(
          `${path} cannot be read: ${error instanceof Error ? error.message : error}`,
        );
      }
    },
    write(record) {
      const done = saving.then(
        () => write(record),
        () => write(record),
      );
      saving = done;
      return done;
    },
  };
};

export const entryIdOf = (entry: unknown): string | undefined =>
  isRecord(entry) && typeof entry.id === "string" ? entry.id : undefined;

export type KeptWrite = {
  entries: unknown[];
  commit(): void;
};

export class KeptEntries<T> {
  readonly #parse: (entry: unknown) => T | undefined;
  readonly #idOf: (value: T) => string;
  readonly #same: (entry: Record<string, unknown>, value: T) => boolean;
  #raw = new Map<string, Record<string, unknown>>();
  #unknown: unknown[] = [];

  constructor(options: {
    parse: (entry: unknown) => T | undefined;
    idOf: (value: T) => string;
    same?: (entry: Record<string, unknown>, value: T) => boolean;
  }) {
    this.#parse = options.parse;
    this.#idOf = options.idOf;
    this.#same = options.same ?? ((entry, value) => isDeepStrictEqual(this.#parse(entry), value));
  }

  read(entries: readonly unknown[]): T[] {
    this.#raw = new Map();
    this.#unknown = [];
    const values: T[] = [];
    for (const entry of entries) {
      const value = this.#parse(entry);
      if (value === undefined || !isRecord(entry) || this.#raw.has(this.#idOf(value)))
        this.#unknown.push(entry);
      else {
        values.push(value);
        this.#raw.set(this.#idOf(value), entry);
      }
    }
    return values;
  }

  write(values: readonly T[]): KeptWrite {
    const ids = new Set(values.map(this.#idOf));
    const known = values.map((value) => {
      const before = this.#raw.get(this.#idOf(value));
      return before !== undefined && this.#same(before, value) ? before : value;
    });
    const unknown = this.#unknown.filter((u) => {
      const id = entryIdOf(u);
      return id === undefined || !ids.has(id);
    });
    return {
      entries: [...known, ...unknown],
      commit: () => {
        this.#raw = new Map(
          values.map((value, at) => [this.#idOf(value), known[at] as Record<string, unknown>]),
        );
        this.#unknown = unknown;
      },
    };
  }
}
