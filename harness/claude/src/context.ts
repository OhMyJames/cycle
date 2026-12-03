import type { Query } from "@anthropic-ai/claude-agent-sdk";

export const CONTEXT_META = "cycle/context";

export const CONTEXT_WAIT_MS = 2000;

const KINDS = ["used", "free", "buffer", "deferred"] as const;

export type ContextPart = {
  id?: string;
  name: string;
  tokens: number;
  kind: (typeof KINDS)[number];
};

export type ContextBreakdown = {
  window: number;
  parts: ContextPart[];
  autoCompactAt?: number;
};

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

export const contextBreakdownOf = (answer: unknown): ContextBreakdown | undefined => {
  if (typeof answer !== "object" || answer === null) return undefined;
  const a = answer as Record<string, unknown>;
  const window = count(a.rawMaxTokens);
  if (window === undefined || window === 0 || !Array.isArray(a.categories)) return undefined;
  const parts = a.categories.flatMap((c): ContextPart[] => {
    if (typeof c !== "object" || c === null) return [];
    const { id, name, tokens, kind } = c as Record<string, unknown>;
    const n = count(tokens);
    if (typeof name !== "string" || n === undefined || n === 0) return [];
    if (!KINDS.includes(kind as ContextPart["kind"])) return [];
    return [
      {
        ...(typeof id === "string" ? { id } : {}),
        name,
        tokens: n,
        kind: kind as ContextPart["kind"],
      },
    ];
  });
  const threshold = count(a.autoCompactThreshold);
  return {
    window,
    parts,
    ...(a.isAutoCompactEnabled === true && threshold !== undefined
      ? { autoCompactAt: threshold }
      : {}),
  };
};

export const askContext = async (
  query: Query | undefined,
  waitMs = CONTEXT_WAIT_MS,
): Promise<ContextBreakdown | undefined> => {
  if (query === undefined || typeof query.getContextUsage !== "function") return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      query.getContextUsage({ detail: "summary" }).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, waitMs, undefined);
      }),
    ]);
    return contextBreakdownOf(answer);
  } finally {
    clearTimeout(timer);
  }
};
