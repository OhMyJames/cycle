import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import type { Trust } from "@cycle/protocol";
import { type CycleDb, resolveDb, TrustUnreadableError } from "./db.ts";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";

export { TrustUnreadableError };

export const within = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

export const realFolder = async (path: string): Promise<string> => {
  if (path.includes("\0")) throw new RpcError(INVALID_PARAMS, "The path is not valid", {});
  if (!isAbsolute(path)) throw new RpcError(INVALID_PARAMS, "The path must be absolute", { path });
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new RpcError(RESOURCE_NOT_FOUND, "No such folder", { path });
    if (code === "ENOTDIR")
      throw new RpcError(INVALID_PARAMS, "That is not a folder", { path, reason: "not_a_folder" });
    throw new RpcError(INVALID_PARAMS, "The folder cannot be read", { path, reason: "unreadable" });
  }
  const isFolder = await stat(real).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isFolder)
    throw new RpcError(INVALID_PARAMS, "That is not a folder", { path, reason: "not_a_folder" });
  return real;
};

const decision = (folders: ReadonlyMap<string, boolean>, real: string): Trust => {
  for (let at = real; ; at = dirname(at)) {
    const trusted = folders.get(at);
    if (trusted !== undefined) return { path: real, trusted, from: at };
    if (dirname(at) === at) return { path: real, trusted: null, from: null };
  }
};

export class FolderTrust {
  readonly #db: CycleDb;
  readonly #folders = new Map<string, boolean>();

  constructor(db: CycleDb) {
    this.#db = db;
    for (const row of db.workspaceList("trusted")) {
      try {
        this.#folders.set(row.cwd, Boolean(JSON.parse(row.valueJson)));
      } catch {}
    }
  }

  static async load(dbOrPath: CycleDb | string): Promise<FolderTrust> {
    return new FolderTrust(resolveDb(dbOrPath).db);
  }

  of(real: string): Trust {
    return decision(this.#folders, real);
  }

  async set(real: string, trusted: boolean): Promise<Trust> {
    this.#db.workspaceSet(real, "trusted", JSON.stringify(trusted));
    this.#folders.set(real, trusted);
    return decision(this.#folders, real);
  }
}
