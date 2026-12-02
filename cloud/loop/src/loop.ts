export const WATCH_TICK_MS = 5000;
export type LoopSpec = {
  name: string;
  step: () => Promise<{ status: string }>;
  once?: boolean;
  intervalMs: number | (() => number);
  log: (line: string) => void;
  stopped: () => boolean;
  sleep?: (ms: number) => Promise<void>;
};

export const runLoop = async (spec: LoopSpec): Promise<void> => {
  const sleep = spec.sleep ?? ((ms: number) => Bun.sleep(ms));
  do {
    let pause = false;
    try {
      const result = await spec.step();
      spec.log(`[${spec.name}] ${JSON.stringify(result)}`);
      pause = result.status === "idle" || result.status === "network_wait";
    } catch (error) {
      if (spec.once) throw error;
      spec.log(
        `[${spec.name}] step failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      pause = true;
    }
    if (spec.once) break;
    if (pause && !spec.stopped())
      await sleep(typeof spec.intervalMs === "function" ? spec.intervalMs() : spec.intervalMs);
  } while (!spec.stopped());
};

export const runLoops = async (specs: LoopSpec[]): Promise<void> => {
  const failed = (await Promise.allSettled(specs.map(runLoop))).find(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (failed) throw failed.reason;
};

export const effectiveWorkers = (o: {
  once?: boolean;
  flag: number | undefined;
  file: number | undefined;
}): number => (o.once ? 1 : (o.flag ?? o.file ?? 1));

export const workerSpecs = (base: Omit<LoopSpec, "name">, name: string, n: number): LoopSpec[] =>
  Array.from({ length: n }, (_, i) => ({ ...base, name: n === 1 ? name : `${name}#${i + 1}` }));

export const idleIntervalMs = (flagSeconds?: number, tuningSeconds?: number) =>
  (flagSeconds ?? tuningSeconds ?? 60) * 1000;

export type Gate = {
  readonly max: number;
  active: () => number;
  waiting: () => number;
  acquire: (onQueued?: () => void) => Promise<boolean>;
  release: () => void;
  close: () => void;
};

export const createGate = (max: number): Gate => {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new Error("A gate takes a whole number of 1 or more.");
  let [active, closed] = [0, false];
  const queue: Array<(ok: boolean) => void> = [];
  return {
    max,
    active: () => active,
    waiting: () => queue.length,
    acquire: (onQueued) => {
      if (closed) return Promise.resolve(false);
      if (active < max && queue.length === 0) {
        active += 1;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        queue.push(resolve);
        onQueued?.();
      });
    },
    release: () => {
      const next = queue.shift();
      if (next) next(true);
      else active = Math.max(0, active - 1);
    },
    close: () => {
      closed = true;
      for (const resolve of queue.splice(0)) resolve(false);
    },
  };
};

export const gateStep =
  (
    step: () => Promise<{ status: string }>,
    gate: Gate,
    name: string,
    log: (line: string) => void,
    warnAfterMs = 30_000,
  ) =>
  async (): Promise<{ status: string }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = await gate.acquire(() => {
      log(
        `[${name}] waiting for a slot (running ${gate.active()}/${gate.max}, queued ${gate.waiting()})`,
      );
      timer = setTimeout(
        () =>
          log(
            `[${name}] still waiting for a slot after ${warnAfterMs}ms (running ${gate.active()}/${gate.max}, queued ${gate.waiting()})`,
          ),
        warnAfterMs,
      );
    });
    if (timer !== undefined) clearTimeout(timer);
    if (!ok) return { status: "idle" };
    try {
      return await step();
    } finally {
      gate.release();
    }
  };
