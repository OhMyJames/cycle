import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";

/**
 * What is in a small JSON file the daemon keeps, read by `schema`: undefined when there is none. One that is there and
 * cannot be read throws what `unreadable` makes of it; without `unreadable`, it counts as none (a cache).
 */
export const readJsonFile = async <S extends z.ZodType>(
  path: string,
  schema: S,
  unreadable?: (detail: string) => Error,
): Promise<z.infer<S> | undefined> => {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  try {
    return schema.parse(JSON.parse(await file.text()));
  } catch (error) {
    if (unreadable === undefined) return undefined;
    throw unreadable(error instanceof Error ? error.message : String(error));
  }
};

/** What a change makes of the value, and what its caller is answered. Without `value`, the value is left as it is. */
export type Change<T, R> = { value?: T; answer: R };

/**
 * A value kept in a JSON file, written whole: each change to a temporary file that is then renamed over the old one,
 * so a crash leaves the old file or the new one and never half of one. Changes are made one at a time, each on the
 * value as the ones before it left it. A change that cannot be written is undone: the value is what is on disk.
 *
 * The file is 0600, and a folder made for it 0700: the session index holds what an MCP server signs in with.
 * `ownFolder`: the folder is this file's alone (the connectors'), and is made 0700 though it was there. One JsonFile
 * for a path in a process: its temporary file is named by the process.
 */
type PendingChange<T> = {
  apply: (value: T) => Change<T, unknown>;
  resolve: (answer: unknown) => void;
  reject: (error: unknown) => void;
};

export class JsonFile<T> {
  readonly #path: string;
  readonly #body: (value: T) => unknown;
  readonly #ownFolder: boolean;
  #value: T;
  #pending: PendingChange<T>[] = [];
  #draining: Promise<void> | undefined;
  #folderReady = false;

  /** `body`: what is written for a value (its version and shape on disk). */
  constructor(
    path: string,
    value: T,
    body: (value: T) => unknown,
    options: { ownFolder?: boolean } = {},
  ) {
    this.#path = path;
    this.#value = value;
    this.#body = body;
    this.#ownFolder = options.ownFolder ?? false;
  }

  /** The value as changed so far, a change being written included. Replaced by each change, never changed in place. */
  get value(): T {
    return this.#value;
  }

  /**
   * Changes the value when the changes before it are done. `apply` is given the value then, and returns the next one
   * (a new object: the old is what an undo goes back to) and what the caller is answered. Changes queued while a write
   * is in flight are applied in order and written together; undone if the write fails.
   */
  change<R = undefined>(apply: (value: T) => Change<T, R>): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this.#pending.push({
        apply: apply as (value: T) => Change<T, unknown>,
        resolve: resolve as (answer: unknown) => void,
        reject,
      });
      this.#draining ??= Promise.resolve().then(() => this.#drain());
    });
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending.length > 0) {
        const batch = this.#pending.splice(0);
        const before = this.#value;
        let current = before;
        let dirty = false;
        const waitingWrite: { item: PendingChange<T>; answer: unknown }[] = [];
        for (const item of batch) {
          let next: Change<T, unknown>;
          try {
            next = item.apply(current);
          } catch (error) {
            item.reject(error);
            continue;
          }
          if (!("value" in next) || next.value === undefined) {
            if (dirty) waitingWrite.push({ item, answer: next.answer });
            else item.resolve(next.answer);
            continue;
          }
          current = next.value;
          dirty = true;
          waitingWrite.push({ item, answer: next.answer });
        }
        if (!dirty) continue;
        this.#value = current;
        try {
          await this.#write();
          for (const { item, answer } of waitingWrite) item.resolve(answer);
        } catch (error) {
          this.#value = before;
          for (const { item } of waitingWrite) item.reject(error);
        }
      }
    } finally {
      this.#draining = undefined;
    }
  }

  /** Resolves when every change made so far is on disk, or has failed. */
  async flush(): Promise<void> {
    while (this.#draining !== undefined) await this.#draining;
  }

  async #write(): Promise<void> {
    if (!this.#folderReady) {
      const folder = dirname(this.#path);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (this.#ownFolder) await chmod(folder, 0o700);
      this.#folderReady = true;
    }
    const temporary = `${this.#path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.#body(this.#value))}\n`, {
      mode: 0o600,
    });
    // The mode above is only for a file that is made new: one left by a crash keeps the one it had.
    await chmod(temporary, 0o600);
    await rename(temporary, this.#path);
  }
}
