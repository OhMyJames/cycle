import type { Command } from "./model/index.ts";

export const slashQuery = (before: string, first: boolean): string | undefined => {
  if (!first || !before.startsWith("/")) return undefined;
  const typed = before.slice(1);
  return /\s/.test(typed) ? undefined : typed;
};

export const filterCommands = (commands: readonly Command[], query: string): Command[] => {
  const lower = query.toLowerCase();
  const name = (command: Command) => command.name.toLowerCase();
  return [
    ...commands.filter((command) => name(command).startsWith(lower)),
    ...commands.filter(
      (command) => !name(command).startsWith(lower) && name(command).includes(lower),
    ),
  ];
};

export const commandText = (command: Command): string => `/${command.name} `;
