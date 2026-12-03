export const isCommandsData = (data: unknown): boolean =>
  typeof data === "object" &&
  data !== null &&
  (data as { sessionUpdate?: unknown }).sessionUpdate === "available_commands_update";

export const commandsKey = (data: unknown): string => JSON.stringify(data);
