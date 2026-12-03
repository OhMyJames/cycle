export const SESSION_URI_PREFIX = "cycle://session/";

export const sessionUri = (sessionId: string): string =>
  `${SESSION_URI_PREFIX}${encodeURIComponent(sessionId)}`;

export const sessionIdOfUri = (uri: unknown): string | undefined => {
  if (typeof uri !== "string" || !uri.startsWith(SESSION_URI_PREFIX)) return undefined;
  try {
    const id = decodeURIComponent(uri.slice(SESSION_URI_PREFIX.length));
    return id === "" ? undefined : id;
  } catch {
    return undefined;
  }
};

export const SESSION_MENTION_LIMITS = {
  messageChars: 4_000,
  chars: 40_000,
} as const;
