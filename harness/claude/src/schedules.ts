import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

export const SCHEDULE_UPDATE = "_cycle/schedule_update";

export type SessionCron = { id: string; schedule: string; recurring: boolean; prompt: string };

export type ScheduledJob = {
  id: string;
  kind: "cron" | "wakeup";
  schedule: string;
  humanSchedule?: string;
  recurring: boolean;
  durable: boolean;
  prompt: string;
  nextFireAt?: number;
  toolCallId?: string;
};

export const KEEP_FOR_MS = 60 * 60_000;

export const RECURRING_LATE_MS = 30 * 60_000;

export const FIRING_MS = 2 * 60_000;

export const cronsOf = (input: unknown): SessionCron[] | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const crons = (input as { session_crons?: unknown }).session_crons;
  if (!Array.isArray(crons)) return undefined;
  const out: SessionCron[] = [];
  for (const [at, c] of crons.entries()) {
    if (typeof c !== "object" || c === null) continue;
    const { id, schedule, recurring, prompt } = c as Record<string, unknown>;
    if (typeof schedule !== "string") continue;
    out.push({
      id: typeof id === "string" ? id : `cron:${at}`,
      schedule,
      recurring: recurring === true,
      prompt: typeof prompt === "string" ? prompt : "",
    });
  }
  return out;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const field = (
  text: string,
  min: number,
  max: number,
  names?: readonly string[],
): Set<number> | undefined => {
  const value = (s: string): number | undefined => {
    const named = names?.indexOf(s.toLowerCase()) ?? -1;
    if (named >= 0) return named + min;
    return /^\d+$/.test(s) ? Number(s) : undefined;
  };
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText, extra] = part.split("/");
    if (range === undefined || extra !== undefined) return undefined;
    const step = stepText === undefined ? 1 : /^\d+$/.test(stepText) ? Number(stepText) : 0;
    if (step < 1) return undefined;
    let from: number | undefined;
    let to: number | undefined;
    if (range === "*") {
      from = min;
      to = max;
    } else {
      const [a, b, more] = range.split("-");
      if (a === undefined || more !== undefined) return undefined;
      from = value(a);
      to = b !== undefined ? value(b) : stepText !== undefined ? max : from;
    }
    if (from === undefined || to === undefined || from < min || to > max || from > to) {
      return undefined;
    }
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
};

type Cron = {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  eitherDay: boolean;
};

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

export const parseCron = (expression: string): Cron | undefined => {
  const text = expression.trim();
  const parts = (MACROS[text.toLowerCase()] ?? text).split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [m, h, dom, mon, dow] = parts as [string, string, string, string, string];
  const minute = field(m, 0, 59);
  const hour = field(h, 0, 23);
  const days = field(dom === "?" ? "*" : dom, 1, 31);
  const month = field(mon, 1, 12, MONTHS);
  const weekdays = field(dow === "?" ? "*" : dow, 0, 7, DAYS);
  if (!minute || !hour || !days || !month || !weekdays) return undefined;
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    minute,
    hour,
    dom: days,
    month,
    dow: weekdays,
    eitherDay: !/^[*?]/.test(dom) && !/^[*?]/.test(dow),
  };
};

const matches = (cron: Cron, at: Date): boolean => {
  if (!cron.minute.has(at.getMinutes()) || !cron.hour.has(at.getHours())) return false;
  if (!cron.month.has(at.getMonth() + 1)) return false;
  const dom = cron.dom.has(at.getDate());
  const dow = cron.dow.has(at.getDay());
  return cron.eitherDay ? dom || dow : dom && dow;
};

export const nextFire = (
  expression: string,
  from: number,
  withinMs: number,
): number | "unreadable" | undefined => {
  const cron = parseCron(expression);
  if (cron === undefined) return "unreadable";
  const first = Math.ceil(from / 60_000) * 60_000;
  for (let t = first; t <= from + withinMs; t += 60_000) {
    if (matches(cron, new Date(t))) return t;
  }
  return undefined;
};

export const fireTimeOf = (result: unknown): number | undefined => {
  if (typeof result !== "object" || result === null) return undefined;
  const r = result as Record<string, unknown>;
  if (typeof r.scheduledFor === "number" && typeof r.clampedDelaySeconds === "number") {
    return r.stopped === true ? undefined : r.scheduledFor;
  }
  if (typeof r.id === "string" && typeof r.humanSchedule === "string") {
    return typeof r.nextFireAt === "number" && r.durable !== true ? r.nextFireAt : undefined;
  }
  return undefined;
};

const SCHEDULE_TOOLS = new Set(["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]);

const PROMPT_CHARS = 300;
const clipped = (text: string): string => {
  const t = text.trim();
  return t.length > PROMPT_CHARS ? `${t.slice(0, PROMPT_CHARS)}…` : t;
};
const samePrompt = (a: string, b: string): boolean => {
  const n = Math.min(a.trim().length, b.trim().length, 200);
  return n > 0 && a.trim().slice(0, n) === b.trim().slice(0, n);
};
const AHEAD_MS = 8 * 24 * 60 * 60_000;

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const pinned = (at: number): string => {
  const d = new Date(at);
  return `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`;
};

const sameMinute = (schedule: string, at: number): boolean => {
  const [m, h] = schedule.trim().split(/\s+/);
  const d = new Date(at);
  return Number(m) === d.getMinutes() && Number(h) === d.getHours();
};

export class Schedules {
  private crons: SessionCron[] = [];
  private toldAt = 0;
  private since: number[] = [];
  private session: ScheduledJob[] = [];
  private durable = new Map<string, ScheduledJob>();
  private calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  private made = new Map<string, ScheduledJob>();
  private wakeups: { prompt: string; toolCallId: string; at: number }[] = [];
  private dormant = false;
  private toldKey: string | undefined;

  asked(toolCallId: string, name: string, input: unknown): void {
    if (!SCHEDULE_TOOLS.has(name)) return;
    const args = typeof input === "object" && input !== null ? input : {};
    this.calls.set(toolCallId, { name, input: args as Record<string, unknown> });
  }

  told(crons: SessionCron[], at: number): void {
    this.crons = crons;
    this.toldAt = at;
    this.since = [];
    const claimed = new Set<string>();
    this.session = crons.map((c) => this.named(c, claimed));
    const ids = new Set(crons.map((c) => c.id));
    for (const id of this.made.keys())
      if (!ids.has(id) && !this.durable.has(id)) this.made.delete(id);
    this.wakeups = this.wakeups.filter((w) => claimed.has(w.toolCallId));
  }

  private named(
    c: { id: string; schedule: string; recurring: boolean; prompt: string },
    claimed: Set<string>,
  ): ScheduledJob {
    const base = {
      id: c.id,
      schedule: c.schedule,
      recurring: c.recurring,
      durable: false,
      prompt: clipped(c.prompt),
    };
    const made = this.made.get(c.id);
    if (made !== undefined) return { ...made, ...base };
    const free = (w: { toolCallId: string; prompt: string }) =>
      !claimed.has(w.toolCallId) && samePrompt(w.prompt, c.prompt);
    const wakeup = c.recurring
      ? undefined
      : (this.wakeups.findLast((w) => free(w) && sameMinute(c.schedule, w.at)) ??
        this.wakeups.findLast(free));
    if (wakeup === undefined) return { ...base, kind: "cron" };
    claimed.add(wakeup.toolCallId);
    return { ...base, kind: "wakeup", nextFireAt: wakeup.at, toolCallId: wakeup.toolCallId };
  }

  called(toolCallId: string | undefined, result: unknown): boolean {
    const at = fireTimeOf(result);
    if (at !== undefined) this.since.push(at);
    const call = toolCallId !== undefined ? this.calls.get(toolCallId) : undefined;
    if (toolCallId === undefined || call === undefined) return false;
    this.calls.delete(toolCallId);
    if (typeof result !== "object" || result === null) return true;
    const r = result as Record<string, unknown>;
    const input = call.input;
    if (call.name === "ScheduleWakeup") {
      if (r.stopped === true) {
        this.session = this.session.filter((j) => j.kind !== "wakeup");
        return true;
      }
      if (typeof r.scheduledFor !== "number") return true;
      const prompt = text(input.prompt) ?? "";
      this.wakeups.push({ prompt, toolCallId, at: r.scheduledFor });
      this.session.push({
        id: `wakeup:${toolCallId}`,
        kind: "wakeup",
        schedule: pinned(r.scheduledFor),
        recurring: false,
        durable: false,
        prompt: clipped(prompt),
        nextFireAt: r.scheduledFor,
        toolCallId,
      });
    } else if (call.name === "CronCreate") {
      const id = text(r.id);
      const schedule = text(input.cron);
      if (id === undefined || schedule === undefined) return true;
      const human = text(r.humanSchedule);
      const job: ScheduledJob = {
        id,
        kind: "cron",
        schedule,
        ...(human !== undefined ? { humanSchedule: human } : {}),
        recurring: typeof r.recurring === "boolean" ? r.recurring : input.recurring !== false,
        durable: r.durable === true,
        prompt: clipped(text(input.prompt) ?? ""),
        ...(typeof r.nextFireAt === "number" ? { nextFireAt: r.nextFireAt } : {}),
        toolCallId,
      };
      this.made.set(id, job);
      if (job.durable) this.durable.set(id, job);
      else this.session = [...this.session.filter((j) => j.id !== id), job];
    } else if (call.name === "CronDelete") {
      const id = text(r.id) ?? text(input.id);
      if (id === undefined) return true;
      this.session = this.session.filter((j) => j.id !== id);
      this.durable.delete(id);
    } else if (call.name === "CronList" && Array.isArray(r.jobs)) {
      const jobs: ScheduledJob[] = [];
      const claimed = new Set<string>();
      for (const raw of r.jobs) {
        if (typeof raw !== "object" || raw === null) continue;
        const j = raw as Record<string, unknown>;
        const id = text(j.id);
        const schedule = text(j.cron);
        if (id === undefined || schedule === undefined) continue;
        const human = text(j.humanSchedule);
        const recurring = j.recurring === true;
        const prompt = text(j.prompt) ?? "";
        jobs.push({
          ...this.named({ id, schedule, recurring, prompt }, claimed),
          ...(human !== undefined ? { humanSchedule: human } : {}),
          durable: j.durable === true,
          ...(typeof j.nextFireAt === "number" ? { nextFireAt: j.nextFireAt } : {}),
        });
      }
      this.session = jobs.filter((j) => !j.durable);
      this.durable = new Map(jobs.filter((j) => j.durable).map((j) => [j.id, j]));
    }
    return true;
  }

  sleeping(dormant: boolean, now: number = Date.now()): boolean {
    const was = this.dormant;
    this.dormant = dormant;
    if (dormant) this.calls.clear();
    else if (was)
      this.session = this.session.filter(
        (j) => j.recurring || j.nextFireAt === undefined || j.nextFireAt >= now - FIRING_MS,
      );
    return was !== dormant;
  }

  list(now: number): ScheduledJob[] {
    return [...this.session, ...this.durable.values()].map((job) => {
      const { nextFireAt: told, ...rest } = job;
      const fresh = told !== undefined && told >= now - FIRING_MS;
      const next = fresh
        ? told
        : told !== undefined && !job.recurring
          ? undefined
          : nextFire(job.schedule, now, AHEAD_MS);
      return typeof next === "number" ? { ...rest, nextFireAt: next } : rest;
    });
  }

  update(now: number): Record<string, unknown> | undefined {
    const jobs = this.list(now);
    const dormant = this.dormant && jobs.some((j) => !j.durable);
    const update = {
      sessionUpdate: SCHEDULE_UPDATE,
      jobs,
      ...(dormant ? { dormant: true } : {}),
    };
    const key = JSON.stringify(update);
    if (key === this.toldKey) return undefined;
    this.toldKey = key;
    return update;
  }

  dueWithin(now: number, withinMs: number = KEEP_FOR_MS): boolean {
    if (this.since.some((at) => at >= now - FIRING_MS && at <= now + withinMs)) return true;
    return this.crons.some((c) => {
      const late = c.recurring ? RECURRING_LATE_MS : FIRING_MS;
      const next = nextFire(c.schedule, now - late, withinMs + late);
      return next === "unreadable" ? now - this.toldAt < withinMs : next !== undefined;
    });
  }
}

export const scheduledBy = (schedules: Schedules, message: SDKMessage): boolean => {
  if (message.type === "assistant") {
    for (const block of message.message.content as { type: string }[]) {
      if (block.type !== "tool_use") continue;
      const use = block as unknown as { id: string; name: string; input: unknown };
      schedules.asked(use.id, use.name, use.input);
    }
    return false;
  }
  if (message.type !== "user") return false;
  const blocks = (message.message as { content?: unknown }).content;
  const answered = Array.isArray(blocks)
    ? (blocks as { type?: string; tool_use_id?: string }[])
        .filter((b) => b.type === "tool_result")
        .map((b) => b.tool_use_id)
    : [];
  const result =
    answered.length === 1 ? (message as { tool_use_result?: unknown }).tool_use_result : undefined;
  let scheduling = false;
  for (const id of answered.length > 0 ? answered : [undefined]) {
    if (schedules.called(id, result)) scheduling = true;
  }
  return scheduling;
};

export const scheduleHooks = (
  schedules: Schedules,
  changed: () => void,
): NonNullable<Options["hooks"]> => ({
  Stop: [
    {
      hooks: [
        async (input) => {
          const crons = cronsOf(input);
          if (crons !== undefined) {
            schedules.told(crons, Date.now());
            changed();
          }
          return {};
        },
      ],
    },
  ],
});
