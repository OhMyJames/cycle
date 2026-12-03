import { dirname, join } from "node:path";

export const compiled = (): boolean => Bun.main.startsWith("/$bunfs");

export const shippedExecutable = (name: string): string | undefined =>
  compiled() ? join(dirname(process.execPath), name) : undefined;
