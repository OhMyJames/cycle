import { parseArgs } from "node:util";

const OPTIONS = {
  "data-dir": { type: "string" },
  socket: { type: "string" },
  help: { type: "boolean" },
  lines: { type: "string" },
  force: { type: "boolean" },
  wait: { type: "boolean" },
  version: { type: "string" },
  now: { type: "boolean" },
} as const;
const WITH_VALUE = Object.entries(OPTIONS)
  .filter(([, option]) => option.type === "string")
  .map(([name]) => `--${name}`);

export const parseCli = (argv: string[], forwarding: readonly string[]) => {
  let own = argv;
  let forwarded: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (WITH_VALUE.includes(arg)) i++;
    else if (!arg.startsWith("-")) {
      if (forwarding.includes(arg)) {
        own = argv.slice(0, i + 1);
        forwarded = argv.slice(i + 1);
      }
      break;
    }
  }
  const { values, positionals } = parseArgs({
    args: own,
    options: OPTIONS,
    allowPositionals: true,
  });
  return { values, positionals, forwarded };
};
