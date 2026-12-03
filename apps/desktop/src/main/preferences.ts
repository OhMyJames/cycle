import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { agentOf, type EventName, type EventProps } from "@cycle/analytics/events";
import {
  LANGUAGE_CHOICES,
  type LanguageChoice,
  type Preferences,
  type PreferencesState,
  THEME_CHOICES,
  type ThemeChoice,
} from "@cycle/ui/api";

export const DEFAULT_PREFERENCES: Preferences = {
  theme: "system",
  language: "system",
  promptSuggestions: true,
  sessionNotifications: true,
  loopNotifications: true,
  worktreeAgents: [],
  loopActor: "",
};

const isTheme = (v: unknown): v is ThemeChoice => (THEME_CHOICES as readonly unknown[]).includes(v);
const isLang = (v: unknown): v is LanguageChoice =>
  (LANGUAGE_CHOICES as readonly unknown[]).includes(v);
const boolOpt = <K extends string>(k: K, v: unknown) =>
  typeof v === "boolean" ? ({ [k]: v } as { [P in K]: boolean }) : ({} as Record<never, never>);

export const preferencesOf = (value: unknown): Partial<Preferences> => {
  if (typeof value !== "object" || value === null) return {};
  const v = value as Record<string, unknown>;
  const wa = Array.isArray(v.worktreeAgents)
    ? [
        ...new Set(v.worktreeAgents.filter((a): a is string => typeof a === "string" && a !== "")),
      ].sort()
    : undefined;
  return {
    ...(isTheme(v.theme) ? { theme: v.theme } : {}),
    ...(isLang(v.language) ? { language: v.language } : {}),
    ...boolOpt("promptSuggestions", v.promptSuggestions),
    ...boolOpt("sessionNotifications", v.sessionNotifications),
    ...boolOpt("loopNotifications", v.loopNotifications),
    ...(typeof v.loopActor === "string" ? { loopActor: v.loopActor.trim().slice(0, 100) } : {}),
    ...(wa ? { worktreeAgents: wa } : {}),
  };
};

export type PreferencesStore = {
  load(): Promise<Preferences>;
  save(p: Preferences): Promise<void>;
};

export const filePreferencesStore = (path: string): PreferencesStore => {
  let rest: Record<string, unknown> = {};
  let unknown: Partial<Record<keyof Preferences, unknown>> = {};
  let saving: Promise<void> = Promise.resolve();
  const write = async (p: Preferences): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    const written = {
      ...rest,
      ...p,
      ...(p.theme === "system" && "theme" in unknown ? { theme: unknown.theme } : {}),
      ...(p.language === "system" && "language" in unknown ? { language: unknown.language } : {}),
    };
    await writeFile(tmp, `${JSON.stringify(written, null, 2)}\n`);
    await rename(tmp, path);
  };
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
        const u = preferencesOf(parsed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const { theme, language, ...others } = parsed as Record<string, unknown>;
          rest = others;
          unknown = {
            ...(theme !== undefined && u.theme === undefined ? { theme } : {}),
            ...(language !== undefined && u.language === undefined ? { language } : {}),
          };
        }
        return { ...DEFAULT_PREFERENCES, ...u };
      } catch {
        return { ...DEFAULT_PREFERENCES };
      }
    },
    save(p) {
      saving = saving.then(
        () => write(p),
        () => write(p),
      );
      return saving;
    },
  };
};

export type PreferencesControl = {
  state(): PreferencesState;
  set(change: unknown): Promise<PreferencesState>;
};

export const startPreferences = async (o: {
  store: PreferencesStore;
  systemLanguage: () => string;
  applyTheme: (theme: ThemeChoice) => void;
  track?: <N extends EventName>(name: N, props: EventProps<N>) => void;
}): Promise<PreferencesControl> => {
  let cur = await o.store.load();
  o.applyTheme(cur.theme);
  const state = (): PreferencesState => ({ ...cur, systemLanguage: o.systemLanguage() });
  let q: Promise<unknown> = Promise.resolve();
  const apply = async (change: unknown): Promise<PreferencesState> => {
    const next = { ...cur, ...preferencesOf(change) };
    if (JSON.stringify(next) === JSON.stringify(cur)) return state();
    const prev = cur;
    await o.store.save(next);
    cur = next;
    if (next.theme !== prev.theme) {
      o.applyTheme(next.theme);
      o.track?.("theme_changed", { theme: next.theme });
    }
    if (next.language !== prev.language) o.track?.("language_changed", { language: next.language });
    if (next.promptSuggestions !== prev.promptSuggestions)
      o.track?.("prompt_suggestions_toggled", { enabled: next.promptSuggestions });
    if (next.sessionNotifications !== prev.sessionNotifications)
      o.track?.("notifications_toggled", {
        category: "session",
        enabled: next.sessionNotifications,
      });
    if (next.loopNotifications !== prev.loopNotifications)
      o.track?.("notifications_toggled", { category: "loop", enabled: next.loopNotifications });
    for (const a of new Set([...prev.worktreeAgents, ...next.worktreeAgents]))
      if (prev.worktreeAgents.includes(a) !== next.worktreeAgents.includes(a))
        o.track?.("worktree_default_toggled", {
          agent: agentOf(a),
          enabled: next.worktreeAgents.includes(a),
        });
    return state();
  };
  return {
    state,
    set(c) {
      const done = q.then(
        () => apply(c),
        () => apply(c),
      );
      q = done;
      return done;
    },
  };
};

export const memoryPreferencesStore = (): PreferencesStore => {
  let kept = { ...DEFAULT_PREFERENCES };
  return {
    load: async () => ({ ...kept }),
    save: async (p) => {
      kept = { ...p };
    },
  };
};
