const UNREMEMBERABLE_PROGRAMS = new Set([
  "sudo",
  "su",
  "doas",
  "env",
  "sh",
  "bash",
  "zsh",
  "fish",
  "eval",
  "exec",
  "xargs",
  "nohup",
  "time",
  "command",
  "builtin",
  "watch",
  "timeout",
  "rm",
  "dd",
  "ssh",
  "source",
  ".",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "bunx",
  "npx",
  "perl",
  "ruby",
  "php",
  "awk",
  "find",
  "curl",
  "wget",
  "mv",
  "chmod",
  "chown",
  "kill",
  "docker",
  "osascript",
  "open",
  "tee",
]);

export const commandPrefixes = (command: string): string[] | undefined => {
  if (/[`\n\r<>(){}!\\]|\$[({]/.test(command) || /(^|[^&])&([^&]|$)/.test(command))
    return undefined;
  const prefixes: string[] = [];
  for (const segment of command.split(/&&|\|\||[|;]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    const program = words[0];
    if (program === undefined || /^\w+=/.test(program)) return undefined;
    if (UNREMEMBERABLE_PROGRAMS.has(program.split("/").pop() ?? program)) return undefined;
    let end = 1;
    while (words[end]?.startsWith("-")) end += 1;
    if (/^[a-z][\w-]*$/i.test(words[end] ?? "")) end += 1;
    prefixes.push(words.slice(0, end).join(" "));
  }
  return prefixes.length > 0 ? prefixes : undefined;
};
