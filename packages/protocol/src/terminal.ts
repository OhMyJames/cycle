import { z } from "zod";
import { cycleMethod } from "./method.ts";

export const TERMINAL_LIMITS = {
  input: 64 * 1024,
  cols: { min: 2, max: 1000 },
  rows: { min: 1, max: 500 },
} as const;

const TerminalId = z.string().min(1).max(200);
const Cols = z.number().int().min(TERMINAL_LIMITS.cols.min).max(TERMINAL_LIMITS.cols.max);
const Rows = z.number().int().min(TERMINAL_LIMITS.rows.min).max(TERMINAL_LIMITS.rows.max);

export const TerminalInfoSchema = z.object({
  terminalId: z.string(),
  sessionId: z.string(),
  title: z.string(),
  cols: z.number().int(),
  rows: z.number().int(),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().int().nullable().optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>;

export const TerminalAttachedSchema = z.object({
  terminal: TerminalInfoSchema,
  screen: z.string(),
  seq: z.number().int().nonnegative(),
});
export type TerminalAttached = z.infer<typeof TerminalAttachedSchema>;

const Done = z.object({});

export const terminalCreate = cycleMethod(
  "_cycle/terminal/create",
  z.object({
    sessionId: z.string(),
    cols: Cols,
    rows: Rows,
    actionId: z.string().optional(),
  }),
  TerminalAttachedSchema,
);

export const terminalList = cycleMethod(
  "_cycle/terminal/list",
  z.object({ sessionId: z.string() }),
  z.object({ terminals: z.array(TerminalInfoSchema) }),
);

export const terminalAttach = cycleMethod(
  "_cycle/terminal/attach",
  z.object({ terminalId: TerminalId }),
  TerminalAttachedSchema,
);

export const terminalDetach = cycleMethod(
  "_cycle/terminal/detach",
  z.object({ terminalId: TerminalId }),
  Done,
);

export const terminalInput = cycleMethod(
  "_cycle/terminal/input",
  z.object({ terminalId: TerminalId, data: z.string().max(TERMINAL_LIMITS.input) }),
  Done,
);

export const terminalResize = cycleMethod(
  "_cycle/terminal/resize",
  z.object({ terminalId: TerminalId, cols: Cols, rows: Rows }),
  Done,
);

export const terminalClose = cycleMethod(
  "_cycle/terminal/close",
  z.object({ terminalId: TerminalId }),
  Done,
);

export const TERMINAL_NOTIFICATIONS = {
  output: "_cycle/terminal/output",
  reset: "_cycle/terminal/reset",
  changed: "_cycle/terminal/changed",
} as const;

export const TerminalOutputSchema = z.object({
  terminalId: z.string(),
  seq: z.number().int().positive(),
  data: z.string(),
});
export type TerminalOutput = z.infer<typeof TerminalOutputSchema>;

export const TerminalResetSchema = z.object({
  terminalId: z.string(),
  seq: z.number().int().nonnegative(),
  screen: z.string(),
  cols: z.number().int(),
  rows: z.number().int(),
});
export type TerminalReset = z.infer<typeof TerminalResetSchema>;

export const TerminalChangedSchema = z.object({
  sessionId: z.string(),
  terminals: z.array(TerminalInfoSchema),
});
export type TerminalChanged = z.infer<typeof TerminalChangedSchema>;
