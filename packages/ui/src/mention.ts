export const mentionQuery = (before: string): string | undefined =>
  /(?:^|\s)@([^\s@]{0,80})$/.exec(before)?.[1];

export const mentionRow = (
  path: string,
  kind: "file" | "folder",
): { name: string; folder: string } => {
  const at = path.lastIndexOf("/");
  return {
    name: `${path.slice(at + 1)}${kind === "folder" ? "/" : ""}`,
    folder: at < 0 ? "" : path.slice(0, at),
  };
};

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

export const SESSION_CHIP_MAX_CHARS = 20;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const sessionChipText = (text: string): string => {
  const segments = Array.from(GRAPHEMES.segment(text), (s) => s.segment);
  if (segments.length <= SESSION_CHIP_MAX_CHARS) return text;
  return `${segments.slice(0, SESSION_CHIP_MAX_CHARS).join("").trimEnd()}...`;
};

export const SESSION_ROWS = 6;

export const sessionLabel = (title: string): string => {
  const plain = title
    .replace(/[\\`*_[\]<>#~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const short = plain.length > 60 ? plain.slice(0, 60).trimEnd() : plain;
  return short === "" ? "session" : short;
};

export type MentionableSession = {
  locationId: string;
  sessionId: string;
  archived: boolean;
  updatedAt?: string | undefined;
  lastSeq: number;
};

export const mentionableSessions = <S extends MentionableSession>(
  sessions: readonly S[],
  query: string,
  here: { locationId: string; sessionId?: string | undefined },
  titleOf: (session: S) => string,
): S[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const when = (s: S) => (s.updatedAt !== undefined ? Date.parse(s.updatedAt) || 0 : 0);
  return sessions
    .filter(
      (s) =>
        s.locationId === here.locationId &&
        s.sessionId !== here.sessionId &&
        !s.archived &&
        words.every((w) => titleOf(s).toLowerCase().includes(w)),
    )
    .sort((a, b) => when(b) - when(a) || b.lastSeq - a.lastSeq)
    .slice(0, SESSION_ROWS);
};
