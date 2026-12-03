import type { Translator } from "./i18n.ts";
import { relativeTime as relativeTimeIn } from "./relative-time.ts";

const MINUTE = 60_000;

export const relativeTime = (i18n: Translator, at: number, now: number): string =>
  now - at < MINUTE ? i18n.t("time.justNow") : relativeTimeIn(at, now, i18n.locale, "long");

export const fullTime = (i18n: Translator, at: number): string =>
  i18n.date(at, { dateStyle: "full", timeStyle: "short" });
