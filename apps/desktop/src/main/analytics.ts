import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Analytics, createAnalytics, noAnalytics, type Sink } from "@cycle/analytics";

export type AnalyticsRecord = {
  id: string;
  enabled: boolean;
  noticed: boolean;
};

export type AnalyticsStore = {
  load(): Promise<{ record: AnalyticsRecord; first: boolean }>;
  save(record: AnalyticsRecord): Promise<void>;
};

export const fileAnalyticsStore = (path: string): AnalyticsStore => {
  let saving: Promise<void> = Promise.resolve();
  const write = async (record: AnalyticsRecord): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`);
    await rename(temporary, path);
  };
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<AnalyticsRecord>;
        if (typeof parsed.id === "string" && parsed.id !== "") {
          return {
            first: false,
            record: {
              id: parsed.id,
              enabled: parsed.enabled !== false,
              noticed: parsed.noticed === true,
            },
          };
        }
      } catch {}
      return { first: true, record: { id: randomUUID(), enabled: true, noticed: false } };
    },
    save(record) {
      const done = saving.then(
        () => write(record),
        () => write(record),
      );
      saving = done;
      return done;
    },
  };
};

export const optedOutByEnvironment = (env: Record<string, string | undefined>): boolean => {
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt !== undefined && dnt !== "" && dnt !== "0" && dnt !== "false") return true;
  const own = env.CYCLE_ANALYTICS?.trim().toLowerCase();
  return own === "off" || own === "0" || own === "false";
};

export type PosthogProject = { key: string; host?: string | undefined };

export const projectOf = (
  build: { posthogKey?: unknown; posthogHost?: unknown } | undefined,
  env: Record<string, string | undefined>,
): PosthogProject | undefined => {
  const key =
    env.CYCLE_POSTHOG_KEY || (typeof build?.posthogKey === "string" ? build.posthogKey : "");
  if (key === "") return undefined;
  const host =
    env.CYCLE_POSTHOG_HOST || (typeof build?.posthogHost === "string" ? build.posthogHost : "");
  return { key, ...(host !== "" ? { host } : {}) };
};

export type AnalyticsStatus = {
  available: boolean;
  enabled: boolean;
  noticed: boolean;
};

export type AnalyticsControl = {
  analytics: Analytics;
  first: boolean;
  status(): AnalyticsStatus;
  set(enabled: boolean): Promise<AnalyticsStatus>;
};

export const startAnalytics = async (options: {
  store: AnalyticsStore;
  sink: (() => Sink) | undefined;
  context: { app_version: string; platform: string; arch: string };
  onDrop?: (name: string, reason: string) => void;
}): Promise<AnalyticsControl> => {
  const { record: loaded, first } = await options.store.load();
  let record = loaded;
  if (first) await options.store.save(record).catch(() => undefined);
  const make = options.sink;
  const analytics =
    make === undefined
      ? noAnalytics
      : createAnalytics({
          sink: make(),
          distinctId: record.id,
          enabled: record.enabled,
          held: !record.noticed,
          context: options.context,
          sessionId: randomUUID(),
          ...(options.onDrop !== undefined ? { onDrop: options.onDrop } : {}),
        });
  const available = make !== undefined;
  const status = (): AnalyticsStatus => ({
    available,
    enabled: available && record.enabled,
    noticed: record.noticed,
  });
  return {
    analytics,
    first,
    status,
    async set(enabled) {
      const next = { ...record, enabled, noticed: true };
      await options.store.save(next);
      const wasHeld = !record.noticed;
      record = next;
      if (available) {
        if (enabled) {
          analytics.setEnabled(true);
          analytics.release(true);
          analytics.track("analytics_toggled", { enabled: true });
        } else {
          if (wasHeld) analytics.release(false);
          else analytics.track("analytics_toggled", { enabled: false });
          analytics.setEnabled(false);
        }
      }
      return status();
    },
  };
};

export const offAnalytics: AnalyticsControl = {
  analytics: noAnalytics,
  first: false,
  status: () => ({ available: false, enabled: false, noticed: true }),
  set: async () => ({ available: false, enabled: false, noticed: true }),
};
