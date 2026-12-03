import type { FileReadScope } from "./api.ts";
import { listenerSet } from "./listeners.ts";

export type FilesState = {
  readonly expanded: ReadonlySet<string>;
  readonly file: string | undefined;
  readonly scope?: FileReadScope;
  readonly lines?: LineTarget;
  readonly revealed?: number;
};

export type LineTarget = { readonly start: number; readonly end: number; readonly serial: number };

const START: FilesState = { expanded: new Set(), file: undefined };

export const foldersOf = (path: string): string[] => {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, at) => parts.slice(0, at + 1).join("/"));
};

export const insideFolder = (where: string, cwd: string): string | undefined => {
  let path = where;
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(path).pathname);
    } catch {
      return undefined;
    }
  }
  const root = cwd.replace(/\/+$/, "");
  if (!path.startsWith(`${root}/`)) return undefined;
  const inside = path.slice(root.length + 1).replace(/\/+$/, "");
  if (inside === "" || inside.split("/").some((s) => s === "" || s === "." || s === ".."))
    return undefined;
  return inside;
};

export const agentPathInFolder = (file: string, cwd: string): string | undefined => {
  if (file.includes("\\") || /^[a-zA-Z]:/.test(file)) return undefined;
  if (file.startsWith("/") || file.startsWith("file://")) return insideFolder(file, cwd);
  return insideFolder(`${cwd.replace(/\/+$/, "")}/${file.replace(/^(\.\/)+/, "")}`, cwd);
};

export const shownPath = (path: string, cwd: string | undefined): string =>
  (cwd !== undefined ? insideFolder(path, cwd) : undefined) ?? path;

export class FilesViews {
  readonly #states = new Map<string, FilesState>();
  #serial = 0;
  readonly #listeners = listenerSet();

  subscribe = this.#listeners.subscribe;

  get = (key: string): FilesState => this.#states.get(key) ?? START;

  #put(key: string, state: FilesState): void {
    this.#states.set(key, state);
    this.#listeners.emit();
  }

  toggle(key: string, folder: string): void {
    const old = this.get(key);
    const expanded = new Set(old.expanded);
    if (!expanded.delete(folder)) expanded.add(folder);
    this.#put(key, { ...old, expanded });
  }

  show(
    key: string,
    file: string,
    lines?: { line: number; end?: number | undefined },
    scope?: FileReadScope,
  ): void {
    const old = this.get(key);
    const fileScope = scope === "artifact" ? ("artifact" as const) : undefined;
    const expanded =
      fileScope === "artifact" ? old.expanded : new Set([...old.expanded, ...foldersOf(file)]);
    if (lines === undefined) {
      this.#put(key, {
        expanded,
        file,
        ...(fileScope !== undefined ? { scope: fileScope } : {}),
      });
      return;
    }
    this.#serial += 1;
    const end = Math.max(lines.line, lines.end ?? lines.line);
    this.#put(key, {
      expanded,
      file,
      ...(fileScope !== undefined ? { scope: fileScope } : {}),
      lines: { start: lines.line, end, serial: this.#serial },
    });
  }

  landed(key: string, serial: number): void {
    const old = this.get(key);
    if (old.lines?.serial !== serial) return;
    this.#put(key, {
      expanded: old.expanded,
      file: old.file,
      ...(old.scope !== undefined ? { scope: old.scope } : {}),
    });
  }

  reveal(key: string, folder: string): void {
    const old = this.get(key);
    this.#serial += 1;
    this.#put(key, {
      expanded: new Set([...old.expanded, ...foldersOf(folder), folder]),
      file: undefined,
      revealed: this.#serial,
    });
  }

  back(key: string): void {
    const old = this.get(key);
    if (old.file !== undefined) this.#put(key, { expanded: old.expanded, file: undefined });
  }

  forget(key: string): void {
    if (this.#states.delete(key)) this.#listeners.emit();
  }
}
