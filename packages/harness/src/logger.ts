export const LEVELS = ["error", "warn", "info", "debug"] as const;
export type Level = (typeof LEVELS)[number];

/** What an event carries: ids, counts, codes, reasons. A string is filtered and cut short before it is written. */
export type Fields = Record<string, string | number | boolean | undefined | null>;

export type Logger = {
  error(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  info(event: string, fields?: Fields): void;
  debug(event: string, fields?: Fields): void;
};

/** Says nothing: for tests, and for a daemon run with no log. */
export const silentLogger: Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
};
