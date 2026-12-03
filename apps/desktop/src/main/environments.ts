import type { EventName, EventProps } from "@cycle/analytics/events";
import * as U from "@cycle/ui";
import { isRecord, jsonFile, KeptEntries } from "./json-file.ts";

export type EnvironmentsFile = U.EnvironmentsState;
export type EnvironmentStore = {
  load(): Promise<EnvironmentsFile>;
  save(state: EnvironmentsFile): Promise<void>;
};

const scriptsOf = (v: unknown): U.EnvironmentScripts | undefined | false => {
  if (v === undefined) return undefined;
  if (!isRecord(v)) return false;
  const s: U.EnvironmentScripts = {};
  for (const sys of U.SCRIPT_SYSTEMS) {
    if (v[sys] === undefined) continue;
    if (typeof v[sys] !== "string") return false;
    s[sys] = v[sys];
  }
  return s;
};

const isSecret = (v: unknown): boolean =>
  isRecord(v) && typeof v.name === "string" && (v.from === undefined || typeof v.from === "string");

export const environmentOf = (entry: unknown): U.Environment | undefined => {
  if (
    !isRecord(entry) ||
    typeof entry.id !== "string" ||
    !entry.id ||
    typeof entry.name !== "string"
  )
    return undefined;
  if (!Array.isArray(entry.variables) || !Array.isArray(entry.actions)) return undefined;
  const variables: U.Environment["variables"] = [];
  for (const v of entry.variables) {
    if (!isRecord(v) || typeof v.name !== "string" || typeof v.value !== "string") return undefined;
    variables.push({ name: v.name, value: v.value });
  }
  if (
    entry.secrets !== undefined &&
    !(Array.isArray(entry.secrets) && entry.secrets.every(isSecret))
  )
    return undefined;
  const secrets = ((entry.secrets ?? []) as Record<string, unknown>[]).map(
    (s): U.EnvironmentSecret => ({
      name: s.name as string,
      ...(typeof s.from === "string" ? { from: s.from } : {}),
    }),
  );
  const actions: U.Environment["actions"] = [];
  for (const a of entry.actions) {
    if (!isRecord(a) || typeof a.id !== "string" || typeof a.name !== "string") return undefined;
    if (a.icon !== undefined && typeof a.icon !== "string") return undefined;
    const command = scriptsOf(a.command);
    if (!command) return undefined;
    actions.push({
      id: a.id,
      name: a.name,
      ...(typeof a.icon === "string" ? { icon: a.icon } : {}),
      command,
    });
  }
  const [setup, cleanup] = [scriptsOf(entry.setup), scriptsOf(entry.cleanup)];
  if (setup === false || cleanup === false) return undefined;
  return {
    id: entry.id,
    name: entry.name,
    variables,
    secrets,
    actions,
    ...(setup !== undefined ? { setup } : {}),
    ...(cleanup !== undefined ? { cleanup } : {}),
  };
};

export const fileEnvironments = (path: string): EnvironmentStore => {
  const file = jsonFile(path, { mode: 0o600 });
  const entries = new KeptEntries({ parse: environmentOf, idOf: (e: U.Environment) => e.id });
  let rest: Record<string, unknown> = {};
  let rawDefaults: Record<string, unknown> = {};
  return {
    async load() {
      const { environments: list, defaults: dRead, ...others } = (await file.read()) ?? {};
      rest = others;
      rawDefaults = isRecord(dRead) ? dRead : {};
      const defaults: U.EnvironmentsState["defaults"] = {};
      for (const [loc, folders] of Object.entries(rawDefaults)) {
        if (!isRecord(folders)) continue;
        const ids = Object.entries(folders).filter(
          (p): p is [string, string] => typeof p[1] === "string",
        );
        if (ids.length > 0) defaults[loc] = Object.fromEntries(ids);
      }
      return { environments: entries.read(Array.isArray(list) ? list : []), defaults };
    },
    async save(state) {
      const defaults: Record<string, unknown> = {};
      for (const [loc, folders] of Object.entries(rawDefaults)) {
        if (!isRecord(folders)) {
          if (state.defaults[loc] === undefined) defaults[loc] = folders;
        } else {
          const kept = Object.fromEntries(
            Object.entries(folders).filter(([, id]) => typeof id !== "string"),
          );
          if (Object.keys(kept).length > 0) defaults[loc] = kept;
        }
      }
      for (const [loc, folders] of Object.entries(state.defaults)) {
        const merged = { ...(isRecord(defaults[loc]) ? defaults[loc] : {}), ...folders };
        if (Object.keys(merged).length > 0) defaults[loc] = merged;
      }
      const written = entries.write(state.environments);
      await file.write({ ...rest, environments: written.entries, defaults });
      written.commit();
      rawDefaults = defaults;
    },
  };
};

export const memoryEnvironments = (initial?: EnvironmentsFile): EnvironmentStore => {
  let state: EnvironmentsFile = structuredClone(initial ?? { environments: [], defaults: {} });
  return {
    load: async () => structuredClone(state),
    save: async (next) => {
      state = structuredClone(next);
    },
  };
};

type Track = <N extends EventName>(name: N, props: EventProps<N>) => void;
const withoutEmpty = (d: U.EnvironmentsState["defaults"]): U.EnvironmentsState["defaults"] =>
  Object.fromEntries(Object.entries(d).filter(([, f]) => Object.keys(f).length > 0));

const shown = (state: EnvironmentsFile): U.EnvironmentsState => {
  const ids = new Set(state.environments.map((e) => e.id));
  const defaults: U.EnvironmentsState["defaults"] = {};
  for (const [loc, folders] of Object.entries(state.defaults)) {
    const kept = Object.entries(folders).filter(([, id]) => ids.has(id));
    if (kept.length > 0) defaults[loc] = Object.fromEntries(kept);
  }
  return { environments: structuredClone(state.environments), defaults };
};

export class Environments {
  readonly #store: EnvironmentStore;
  readonly #track: Track;
  #state: Promise<EnvironmentsFile> | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(store: EnvironmentStore, track: Track = () => {}) {
    this.#store = store;
    this.#track = track;
  }

  #read(): Promise<EnvironmentsFile> {
    this.#state ??= this.#store.load().then(
      (state) => {
        const defaults: U.EnvironmentsState["defaults"] = {};
        for (const [loc, folders] of Object.entries(state.defaults)) {
          const keyed: Record<string, string> = {};
          for (const [cwd, id] of Object.entries(folders)) {
            const k = U.workspaceKey(cwd);
            if (keyed[k] === undefined || k === cwd) keyed[k] = id;
          }
          defaults[loc] = keyed;
        }
        return { ...state, defaults };
      },
      (e: unknown) => {
        this.#state = undefined;
        throw e;
      },
    );
    return this.#state;
  }

  #change<T>(fn: (state: EnvironmentsFile) => Promise<T>): Promise<T> {
    const run = this.#queue.then(
      async () => fn(await this.#read()),
      async () => fn(await this.#read()),
    );
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #commit(next: EnvironmentsFile): Promise<U.EnvironmentsState> {
    await this.#store.save(next);
    this.#state = Promise.resolve(next);
    return shown(next);
  }

  list = async (): Promise<U.EnvironmentsState> => shown(await this.#read());

  async snapshot(id: string): Promise<U.Environment | { problem: U.EnvironmentRefusal }> {
    const found = (await this.#read()).environments.find((e) => e.id === id);
    if (!found) return { problem: { reason: "missing" } };
    return U.environmentProblem(found)
      ? { problem: { reason: "needs_fix", name: found.name } }
      : U.environmentSnapshot(found);
  }

  save(value: unknown): Promise<{ state: U.EnvironmentsState } | U.EnvironmentProblem> {
    return this.#change(async (state) => {
      const env = environmentOf(value);
      if (!env)
        return { problem: "invalid", message: "This is not an environment Cycle can keep." };
      const named = { ...env, name: env.name.trim() };
      const prob = U.environmentProblem(named);
      if (prob) return prob;
      const at = state.environments.findIndex((e) => e.id === named.id);
      const environments =
        at === -1
          ? [...state.environments, named]
          : state.environments.map((e, i) => (i === at ? named : e));
      const out = await this.#commit({ ...state, environments });
      const sent = U.environmentSnapshot(named);
      this.#track("environment_config_saved", {
        has_setup: sent.setup !== undefined,
        has_cleanup: sent.cleanup !== undefined,
        variables: named.variables.length + named.secrets.length,
        actions: named.actions.length,
      });
      return { state: out };
    });
  }

  remove(id: unknown): Promise<U.EnvironmentsState> {
    return this.#change(async (state) => {
      if (typeof id !== "string" || !state.environments.some((e) => e.id === id))
        return shown(state);
      const defaults = withoutEmpty(
        Object.fromEntries(
          Object.entries(state.defaults).map(([loc, f]) => [
            loc,
            Object.fromEntries(Object.entries(f).filter(([, x]) => x !== id)),
          ]),
        ),
      );
      const out = await this.#commit({
        environments: state.environments.filter((e) => e.id !== id),
        defaults,
      });
      this.#track("environment_config_removed", {});
      return out;
    });
  }

  setDefault(locationId: unknown, cwd: unknown, envId: unknown): Promise<U.EnvironmentsState> {
    return this.#change(async (state) => {
      if (typeof locationId !== "string" || typeof cwd !== "string" || !cwd)
        throw new Error("A workspace is a location and a folder");
      if (envId !== null && typeof envId !== "string") throw new Error("Not an environment");
      if (envId !== null && !state.environments.some((e) => e.id === envId))
        throw new Error("That environment was removed");
      const [folders, key] = [{ ...state.defaults[locationId] }, U.workspaceKey(cwd)];
      if (envId === null) delete folders[key];
      else folders[key] = envId;
      const out = await this.#commit({
        ...state,
        defaults: withoutEmpty({ ...state.defaults, [locationId]: folders }),
      });
      this.#track("environment_chosen", { none: envId === null });
      return out;
    });
  }
}
