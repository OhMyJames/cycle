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
  const [set, clear, log] = [
    deps.setTimeout ?? setTimeout,
    deps.clearTimeout ?? clearTimeout,
    deps.log ?? (() => {}),
  ];
  let [url, running, drawn] = [deps.bundledUrl, undefined as number | undefined, false];
  const bad = new Set<number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  };
  deps.store?.showing(() => running);

  const info = (): InterfaceState => {
    const [shown, inst] = [running ?? deps.bundledVersion, deps.installed()];
    return {
      bundled: deps.bundledVersion,
      running: shown,
      ...(inst !== undefined && inst > shown && !bad.has(inst) ? { ready: inst } : {}),
    };
  };
  const disarm = () => {
    if (timer !== undefined) clear(timer);
    timer = undefined;
  };
  const fail = async (uiVersion: number, reason: string): Promise<void> => {
    if (running !== uiVersion) return;
    log(`Interface ${uiVersion} is not used any more: ${reason}`);
    disarm();
    bad.add(uiVersion);
    await deps.store?.markBad(uiVersion);
    await show();
  };
  const failed = (v: number, r: string) => serial(() => fail(v, r));
  const show = async (): Promise<void> => {
    disarm();
    drawn = false;
    const page = deps.store ? await deps.store.selectPage() : ({ kind: "bundled" } as const);
    [url, running] =
      page.kind === "ui"
        ? [pathToFileURL(join(page.dir, "index.html")).href, page.uiVersion]
        : [deps.bundledUrl, undefined];
    deps.emit(info());
    try {
      await deps.load(url);
    } catch (e) {
      if (running === undefined) throw e;
      return fail(running, e instanceof Error ? e.message : String(e));
    }
    if (running !== undefined && !drawn) {
      const shown = running;
      timer = set(
        () =>
          void failed(shown, "it did not say it had drawn itself in time").catch((e) =>
            log(`Interface ${shown} could not be replaced: ${String(e)}`),
          ),
        deps.bootMs ?? BOOT_MS,
      );
    }
  };

  return {
    url: () => url,
    state: info,
    start: () => serial(show),
    booted: () => {
      drawn = true;
      disarm();
    },
    broke: (reason: string) =>
      !drawn && running !== undefined ? failed(running, reason) : undefined,
    apply: () =>
      serial(async () => {
        const s = await deps.store?.readState();
        if (s?.current !== undefined && s.current !== running) await show();
      }),
    refresh: () => deps.emit(info()),
  };
};
