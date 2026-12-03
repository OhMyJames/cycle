import { isDeepStrictEqual } from "node:util";
import type { LocationConfig } from "@cycle/ui";
import { entryIdOf, isRecord, jsonFile, KeptEntries } from "./json-file.ts";

export const LOCAL_LOCATION: LocationConfig = { id: "local", name: "Local", kind: "local" };
export type Settings = {
  load(): Promise<LocationConfig[]>;
  save(locations: LocationConfig[]): Promise<void>;
};

export const isSshHost = (h: string): boolean =>
  h.trim() !== "" && !h.trim().startsWith("-") && !/[\s\p{Cc}]/u.test(h);

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;

const sshLoc = (
  id: string,
  name: string,
  host: unknown,
  rawCmd: unknown,
): LocationConfig | undefined => {
  const command = strings(rawCmd);
  if (typeof host !== "string" || !isSshHost(host) || (rawCmd !== undefined && !command))
    return undefined;
  return {
    id,
    name,
    kind: "remote",
    transport: { type: "ssh", host, ...(command ? { command } : {}) },
  };
};

export const locationOf = (entry: unknown): LocationConfig | undefined => {
  if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string")
    return undefined;
  const { id, name } = entry;
  if (entry.kind === "local") return id === LOCAL_LOCATION.id ? { ...LOCAL_LOCATION } : undefined;
  if (entry.kind === "remote" && isRecord(entry.transport) && entry.transport.type === "ssh")
    return sshLoc(id, name, entry.transport.host, entry.transport.command);
  if (entry.kind === "ssh") return sshLoc(id, name, entry.host, entry.command);
  return undefined;
};

export const fileSettings = (path: string): Settings => {
  const file = jsonFile(path, { mode: 0o600 });
  const entries = new KeptEntries({
    parse: locationOf,
    idOf: (l: LocationConfig) => l.id,
    same: (e, l) => e.kind === l.kind && isDeepStrictEqual(locationOf(e), l),
  });
  let rest: Record<string, unknown> = {};
  return {
    async load() {
      const record = (await file.read()) ?? {};
      const seen = new Set<string>();
      const merged: unknown[] = [];
      for (const list of [record.locations, record.environments, record.hosts])
        if (Array.isArray(list))
          for (const entry of list) {
            const id = entryIdOf(entry);
            if (id !== undefined) {
              if (seen.has(id)) continue;
              seen.add(id);
            } else if (
              merged.some((m) => entryIdOf(m) === undefined && isDeepStrictEqual(m, entry))
            )
              continue;
            merged.push(entry);
          }
      const { locations: _l, environments: _e, hosts: _h, ...others } = record;
      rest = others;
      return [LOCAL_LOCATION, ...entries.read(merged).filter((l) => l.id !== LOCAL_LOCATION.id)];
    },
    async save(locations) {
      const written = entries.write(locations.filter((e) => e.id !== LOCAL_LOCATION.id));
      await file.write({ ...rest, locations: written.entries });
      written.commit();
    },
  };
};
