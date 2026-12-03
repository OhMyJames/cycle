const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAYS = 7;

export type TimeStyle = "narrow" | "long";

const formats = new Map<string, Intl.RelativeTimeFormat>();
const relativeFormat = (locale: string, style: TimeStyle): Intl.RelativeTimeFormat => {
  const key = `${locale} ${style}`;
  let format = formats.get(key);
  if (format === undefined) {
    format = new Intl.RelativeTimeFormat(locale, { style, numeric: "auto" });
    formats.set(key, format);
  }
  return format;
};

const units = new Map<string, Intl.NumberFormat>();
const narrowUnit = (locale: string, unit: "minute" | "hour" | "day"): Intl.NumberFormat => {
  const key = `${locale} ${unit}`;
  let format = units.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" });
    units.set(key, format);
  }
  return format;
};

const daysBetween = (then: Date, now: Date): number => {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(now) - start(then)) / (24 * HOUR));
};

export const relativeTime = (
  at: number,
  now: number,
  locale: string,
  style: TimeStyle = "narrow",
): string => {
  const ago = Math.max(0, now - at);
  const relative = relativeFormat(locale, style);
  if (ago < MINUTE) return relative.format(0, "second");
  const count = (n: number, unit: "minute" | "hour" | "day"): string =>
    style === "narrow" ? narrowUnit(locale, unit).format(n) : relative.format(-n, unit);
  if (ago < HOUR) return count(Math.floor(ago / MINUTE), "minute");
  const then = new Date(at);
  const today = new Date(now);
  if (ago < 24 * HOUR) return count(Math.floor(ago / HOUR), "hour");
  const days = daysBetween(then, today);
  if (days < DAYS) return count(Math.max(1, days), "day");
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(then.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  }).format(then);
};

export const fullTime = (at: number, locale: string): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
