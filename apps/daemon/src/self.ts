import { compiled, shippedExecutable } from "@cycle/harness";

const MAIN = new URL("./main.ts", import.meta.url).pathname;

export { compiled, shippedExecutable };

/** The command that runs this program again: the executable itself, or this same Bun running main.ts from source (by path, not by name: an ssh session has no PATH to find `bun` on). */
export const selfCommand = (): string[] => [process.execPath, ...(compiled() ? [] : [MAIN])];
