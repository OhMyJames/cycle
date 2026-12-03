import { isDeepStrictEqual } from "node:util";
import type { LocationConfig } from "@cycle/ui";
import { entryIdOf, isRecord, jsonFile, KeptEntries } from "./json-file.ts";

export const LOCAL_LOCATION: LocationConfig = {
  id: "local",
  name: "Local",
  kind: "local",
};

export type Settings = {
  load(): Promise<LocationConfig[]>;
  save(locations: LocationConfig[]): Promise<void>;
};

export const isSshHost = (host: string): boolean =>
  host.trim() !== "" && !host.trim().startsWith("-") && !/[\s\p{Cc}]/u.test(host);

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;

export const locationOf = (entry: unknown): LocationConfig | undefined => {
  if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string")
    return undefined;
  const { id, name } = entry;
  if (entry.kind === "local") return id === LOCAL_LOCATION.id ? { ...LOCAL_LOCATION } : undefined;
  if (entry.kind === "remote" && isRecord(entry.transport) && entry.transport.type === "ssh") {
    const { host } = entry.transport;
    const command = strings(entry.transport.command);
    if (
      typeof host !== "string" ||
      !isSshHost(host) ||
      (entry.transport.command !== undefined && command === undefined)
    )
      return undefined;
    return {
      id,
      name,
      kind: "remote",
      transport: { type: "ssh", host, ...(command !== undefined ? { command } : {}) },
    };
  }
  if (entry.kind === "ssh" && typeof entry.host === "string" && isSshHost(entry.host)) {
    const command = strings(entry.command);
    if (entry.command !== undefined && command === undefined) return undefined;
    return {
      id,
      name,
      kind: "remote",
      transport: { type: "ssh", host: entry.host, ...(command !== undefined ? { command } : {}) },
    };
  }
  return undefined;
};

export const fileSettings = (path: string): Settings => {
  const file = jsonFile(path, { mode: 0o600 });
  const entries = new KeptEntries({
    parse: locationOf,
    idOf: (location: LocationConfig) => location.id,
    same: (entry, location) =>
      entry.kind === location.kind && isDeepStrictEqual(locationOf(entry), location),
  });
  let rest: Record<string, unknown> = {};
  return {
    async load() {
      const record = (await file.read()) ?? {};
      const lists = [record.locations, record.environments, record.hosts].map((list) =>
        Array.isArray(list) ? list : [],
      );
      const seen = new Set<string>();
      const merged: unknown[] = [];
      for (const list of lists)
        for (const entry of list) {
          const id = entryIdOf(entry);
          if (id !== undefined) {
            if (seen.has(id)) continue;
            seen.add(id);
          } else if (merged.some((m) => entryIdOf(m) === undefined && isDeepStrictEqual(m, entry)))
            continue;
          merged.push(entry);
        }
      const {
        locations: _locations,
        environments: _environments,
        hosts: _hosts,
        ...others
      } = record;
      rest = others;
      return [
        LOCAL_LOCATION,
        ...entries.read(merged).filter((location) => location.id !== LOCAL_LOCATION.id),
      ];
    },
    async save(locations) {
      const written = entries.write(locations.filter((e) => e.id !== LOCAL_LOCATION.id));
      await file.write({ ...rest, locations: written.entries });
      written.commit();
    },
  };
};
