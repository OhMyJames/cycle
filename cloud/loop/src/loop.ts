// One Project's loop, and a set of them side by side in one process (CYC-421). Each loop has its own step, its own
// failure handling and its own sleeping, so one that is stuck inside a step (or failing) never holds up another.

/** How often the checker is offered a turn; the flow decides when it really looks. */
export const WATCH_TICK_MS = 5000;

export type LoopSpec = {
  name: string;
  step: () => Promise<{ status: string }>;
  /** Stop after one step, and let an error escape. */
  once: boolean;
  /** A function is asked at every wait, so a change shows from the next one. */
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
      // A tracker or daemon hiccup must not end an unattended loop: log it, wait, try again.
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

/** Runs every loop at once. With `once`, the first error is reported after the others have finished. */
export const runLoops = async (specs: LoopSpec[]): Promise<void> => {
  const results = await Promise.allSettled(specs.map(runLoop));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed !== undefined) throw failed.reason;
};

/** `--workers`: absent means 1; anything but a positive integer is an error. */
export const parseWorkers = (raw: string | undefined): number => {
  if (raw === undefined) return 1;
  if (!/^[1-9][0-9]*$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw)))
    throw new Error("--workers takes a whole number of 1 or more.");
  return Number(raw);
};

/** How many workers a Project gets: one for `--once` and `--dry-run`, else the flag, else the file, else one. */
export const effectiveWorkers = (o: {
  once: boolean;
  dryRun: boolean;
  flag: number | undefined;
  file: number | undefined;
}): number => (o.once || o.dryRun ? 1 : (o.flag ?? o.file ?? 1));

/** N specs for one Project, sharing its step. With one worker the name is the Project's own. */
export const workerSpecs = (base: Omit<LoopSpec, "name">, name: string, n: number): LoopSpec[] =>
  Array.from({ length: n }, (_, i) => ({ ...base, name: n === 1 ? name : `${name}#${i + 1}` }));

/** The idle interval: `--interval`, else the `tuning`'s `intervalSeconds`, else 60 seconds. */
export const idleIntervalMs = (
  flagSeconds: number | undefined,
  tuningSeconds: number | undefined,
) => (flagSeconds ?? tuningSeconds ?? 60) * 1000;

/** A FIFO async semaphore for `maxConcurrent` (CYC-398). `close()` wakes every waiter without a permit. */
export type Gate = {
  readonly max: number;
  /** Steps running now. */
  active: () => number;
  /** Steps waiting for a permit. */
  waiting: () => number;
  /** Resolves true with a permit (give it back with `release`), or false once the gate is closed. */
  acquire: (onQueued?: () => void) => Promise<boolean>;
  release: () => void;
  /** Stop: every waiter resolves false now, and later `acquire`s too. */
  close: () => void;
};

export const createGate = (max: number): Gate => {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new Error("A gate takes a whole number of 1 or more.");
  let active = 0;
  let closed = false;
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
      // The permit passes straight to the head of the queue, so `active` stays the same.
      if (next !== undefined) next(true);
      else active = Math.max(0, active - 1);
    },
    close: () => {
      closed = true;
      for (const resolve of queue.splice(0)) resolve(false);
    },
  };
};

/**
 * Wraps a Project's step so all Projects together run at most `gate.max` steps. A worker over the limit waits; a closed
 * gate gives `idle` without running the step. Logs carry only the name and counts.
 */
export const gateStep = (
  step: () => Promise<{ status: string }>,
  gate: Gate,
  name: string,
  log: (line: string) => void,
  warnAfterMs = 30_000,
): (() => Promise<{ status: string }>) => {
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = await gate.acquire(() => {
      log(
        `[${name}] waiting for a slot (running ${gate.active()}/${gate.max}, queued ${gate.waiting()})`,
      );
      timer = setTimeout(() => {
        log(
          `[${name}] still waiting for a slot after ${warnAfterMs}ms (running ${gate.active()}/${gate.max}, queued ${gate.waiting()})`,
        );
      }, warnAfterMs);
    });
    if (timer !== undefined) clearTimeout(timer);
    if (!ok) return { status: "idle" };
    try {
      return await step();
    } finally {
      gate.release();
    }
  };
};
