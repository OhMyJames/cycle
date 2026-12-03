export const PLAN_USAGE_UPDATE = "_cycle/plan_usage";
export type PlanWindow = {
  kind: string;
  utilization: number;
  resetsAt: number;
  status: "allowed" | "rejected";
};

export const planWindowsOf = (output: string): PlanWindow[] => {
  let res: { status?: unknown; command?: { data?: { groups?: unknown } } } | null;
  try {
    res = JSON.parse(output);
  } catch {
    return [];
  }
  const groups = res?.status === "SUCCESS" ? res.command?.data?.groups : undefined;
  if (!Array.isArray(groups)) return [];
  const windows: PlanWindow[] = [];
  for (const g of groups as Array<{ name?: unknown; buckets?: unknown }>) {
    const suffix = typeof g?.name === "string" && /gemini/i.test(g.name) ? "" : "_other";
    for (const b of Array.isArray(g?.buckets)
      ? (g.buckets as Array<Record<string, unknown>>)
      : []) {
      const base = b.window === "5h" ? "five_hour" : b.window === "weekly" ? "seven_day" : "";
      const [rem, resetsAt] = [
        b.remaining_fraction,
        typeof b.reset_time === "string" ? Date.parse(b.reset_time) : Number.NaN,
      ];
      if (
        !base ||
        typeof rem !== "number" ||
        !Number.isFinite(rem) ||
        !Number.isFinite(resetsAt) ||
        resetsAt <= 0
      )
        continue;
      const utilization = Math.round(Math.min(1, Math.max(0, 1 - rem)) * 10_000) / 10_000;
      const kind = `${base}${suffix}`;
      if (!windows.some((w) => w.kind === kind))
        windows.push({
          kind,
          utilization,
          resetsAt,
          status: utilization >= 1 ? "rejected" : "allowed",
        });
    }
  }
  return windows;
};

export const usesApiKey = (env: Record<string, string>): boolean =>
  Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);

const runUsage = (exe: string, env: Record<string, string>): Promise<string> => {
  const child = Bun.spawn([exe, "-p", "/usage", "--output-format", "json"], {
    env,
    ...(env.HOME !== undefined ? { cwd: env.HOME } : {}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    new Response(child.stdout).text(),
    new Promise<string>((r) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        r("");
      }, 20_000);
    }),
  ]).finally(() => clearTimeout(timer));
};

export class PlanUsageReader<S = undefined> {
  #last = 0;
  #running = false;
  constructor(
    private readonly opts: {
      executable: string;
      env: Record<string, string>;
      tell: (windows: PlanWindow[], session: S) => void;
      run?: (executable: string, env: Record<string, string>) => Promise<string>;
      now?: () => number;
    },
  ) {}

  async poll(session: S): Promise<void> {
    const now = (this.opts.now ?? Date.now)();
    if (this.#running || now - this.#last < 300_000 || usesApiKey(this.opts.env)) return;
    this.#running = true;
    try {
      const ws = planWindowsOf(
        await (this.opts.run ?? runUsage)(this.opts.executable, this.opts.env),
      );
      if (ws.length > 0) {
        this.#last = now;
        this.opts.tell(ws, session);
      }
    } catch {
    } finally {
      this.#running = false;
    }
  }
}
