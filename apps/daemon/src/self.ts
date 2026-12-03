import { compiled, shippedExecutable } from "@cycle/harness";

const MAIN = new URL("./main.ts", import.meta.url).pathname;

export { compiled, shippedExecutable };

export const selfCommand = (): string[] => [process.execPath, ...(compiled() ? [] : [MAIN])];
