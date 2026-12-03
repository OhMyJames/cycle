import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { FolderList } from "@cycle/protocol";
import { INVALID_PARAMS, RESOURCE_NOT_FOUND, RpcError } from "./errors.ts";

export const FOLDER_LIST_LIMIT = 1_000;
const EXAMINED = 20_000;
const AT_ONCE = 64;

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.toLowerCase() < b.name.toLowerCase()
    ? -1
    : a.name.toLowerCase() > b.name.toLowerCase()
      ? 1
      : a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0;

const unreadable = (path: string) =>
  new RpcError(INVALID_PARAMS, "The folder cannot be read", { path, reason: "unreadable" });
const notAFolder = (path: string) =>
  new RpcError(INVALID_PARAMS, "That is not a folder", { path, reason: "not_a_folder" });

export const listFolders = async (
  path: string | undefined,
  hidden: boolean,
  limit: number = FOLDER_LIST_LIMIT,
  home: string = homedir(),
): Promise<FolderList> => {
  const wanted = path ?? home;
  if (wanted.includes("\0")) throw new RpcError(INVALID_PARAMS, "The path is not valid", {});
  if (!isAbsolute(wanted)) {
    throw new RpcError(INVALID_PARAMS, "The path must be absolute", { path: wanted });
  }
  let real: string;
  try {
    real = await realpath(wanted);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      throw new RpcError(RESOURCE_NOT_FOUND, "No such folder", { path: wanted });
    if (code === "ENOTDIR") throw notAFolder(wanted);
    throw unreadable(wanted);
  }
  let items: import("node:fs").Dirent[];
  try {
    if (!(await stat(real)).isDirectory()) throw notAFolder(wanted);
    items = await readdir(real, { withFileTypes: true });
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw unreadable(wanted);
  }
  let cut = items.length > EXAMINED;
  const examined = (cut ? items.slice(0, EXAMINED) : items).filter(
    (item) => hidden || !item.name.startsWith("."),
  );
  const folders: { name: string }[] = [];
  const links: import("node:fs").Dirent[] = [];
  for (const item of examined) {
    if (item.isDirectory()) folders.push({ name: item.name });
    else if (item.isSymbolicLink()) links.push(item);
  }
  for (let at = 0; at < links.length; at += AT_ONCE) {
    const batch = links.slice(at, at + AT_ONCE);
    const results = await Promise.all(
      batch.map(async (item) => {
        try {
          return (await stat(join(real, item.name))).isDirectory();
        } catch {
          return false;
        }
      }),
    );
    batch.forEach((item, n) => {
      if (results[n] === true) folders.push({ name: item.name });
    });
  }
  folders.sort(byName);
  if (folders.length > limit) cut = true;
  const parent = dirname(real);
  return {
    path: real,
    parent: parent === real ? null : parent,
    home,
    folders: folders.slice(0, limit),
    truncated: cut,
  };
};
