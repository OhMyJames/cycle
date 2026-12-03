import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { InterfaceState } from "@cycle/ui";
import type { UiStore } from "./ui-store.ts";

export const BOOT_MS = 15_000;

export type PageSwitchDeps = {
  store?: UiStore;
  bundledUrl: string;
  bundledVersion: number;
  load: (url: string) => Promise<void>;
  installed: () => number | undefined;
  emit: (state: InterfaceState) => void;
  bootMs?: number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  log?: (message: string) => void;
};

export const createPageSwitch = (deps: PageSwitchDeps) => {
  const set = deps.setTimeout ?? setTimeout;
  const clear = deps.clearTimeout ?? clearTimeout;
  const log = deps.log ?? (() => {});
  let url = deps.bundledUrl;
  let running: number | undefined;
  const bad = new Set<number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };

  let drawn = false;
  deps.store?.showing(() => running);

  const info = (): InterfaceState => {
    const shown = running ?? deps.bundledVersion;
    const installed = deps.installed();
    return {
      bundled: deps.bundledVersion,
      running: shown,
      ...(installed !== undefined && installed > shown && !bad.has(installed)
        ? { ready: installed }
        : {}),
    };
  };

  const disarm = () => {
    if (timer !== undefined) clear(timer);
    timer = undefined;
  };

  const show = async (): Promise<void> => {
    disarm();
    drawn = false;
    const page =
      deps.store !== undefined ? await deps.store.selectPage() : ({ kind: "bundled" } as const);
    if (page.kind === "ui") {
      url = pathToFileURL(join(page.dir, "index.html")).href;
      running = page.uiVersion;
    } else {
      url = deps.bundledUrl;
      running = undefined;
    }
    deps.emit(info());
    try {
      await deps.load(url);
    } catch (error) {
      if (running === undefined) throw error;
      await fail(running, error instanceof Error ? error.message : String(error));
      return;
    }
    if (running !== undefined && !drawn) {
      const shown = running;
      timer = set(
        () =>
          void failed(shown, "it did not say it had drawn itself in time").catch((error) =>
            log(`Interface ${shown} could not be replaced: ${String(error)}`),
          ),
        deps.bootMs ?? BOOT_MS,
      );
    }
  };

  const fail = async (uiVersion: number, reason: string): Promise<void> => {
    if (running !== uiVersion) return;
    log(`Interface ${uiVersion} is not used any more: ${reason}`);
    disarm();
    bad.add(uiVersion);
    await deps.store?.markBad(uiVersion);
    await show();
  };
  const failed = (uiVersion: number, reason: string) => serial(() => fail(uiVersion, reason));

  return {
    url: () => url,
    state: info,
    start: () => serial(show),
    booted: (): void => {
      drawn = true;
      disarm();
    },
    broke: (reason: string): Promise<void> | undefined => {
      if (drawn || running === undefined) return undefined;
      return failed(running, reason);
    },
    apply: () =>
      serial(async () => {
        const state = deps.store !== undefined ? await deps.store.readState() : undefined;
        if (state?.current === undefined || state.current === running) return;
        await show();
      }),
    refresh: (): void => deps.emit(info()),
  };
};
