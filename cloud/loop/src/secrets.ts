export type SecretKind =
  | "private-key"
  | "anthropic-key"
  | "openai-key"
  | "github-token"
  | "slack-token"
  | "aws-key"
  | "google-key"
  | "jwt"
  | "bearer"
  | "url-password"
  | "env-assignment";
const SHAPES: [SecretKind, RegExp][] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{10,}/],
  ["openai-key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["github-token", /\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{34}(?:[0-9A-Za-z_]\b|-)/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  [
    "bearer",
    /\b(?:Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]{16,})(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]+/,
  ],
  ["url-password", /\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/:@]+:[^\s/@]+@/i],
  [
    "env-assignment",
    /\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)=(?!=)(?:"[^"\n]*"|'[^'\n]*'|[^\s"';]+)/,
  ],
];
export const findSecrets = (text: string): SecretKind[] => {
  const found = new Set<SecretKind>();
  for (const [kind, shape] of SHAPES) if (shape.test(text)) found.add(kind);
  return [...found];
};
export const redactSecrets = (text: string): { text: string; kinds: SecretKind[] } => {
  const kinds = findSecrets(text);
  if (kinds.length === 0) return { text, kinds };
  return { text: `（含凭据形状的内容，已省略：${kinds.join("、")}）`, kinds };
};
const LOOP_MARKER = /\n*<!--\s*loop:[^\s>]+\s*-->\s*$/;
export const redactPreservingMarker = (text: string): { text: string; kinds: SecretKind[] } => {
  const marker = LOOP_MARKER.exec(text)?.[0] ?? "";
  const body = marker === "" ? text : text.slice(0, text.length - marker.length);
  const redacted = redactSecrets(body);
  if (redacted.kinds.length === 0) return { text, kinds: [] };

  return {
    text: marker === "" ? redacted.text : `${redacted.text}\n\n${marker.trim()}`,
    kinds: redacted.kinds,
  };
};
