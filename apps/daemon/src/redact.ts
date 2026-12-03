import { CHILD_UPDATE, SCHEDULE_UPDATE, TASK_UPDATE } from "@cycle/protocol";
export const REDACTED = "[redacted]";

const MAX_DEPTH = 32;

const SECRET_KEY =
  /(password|passwd|passphrase|secret|apikey|accesskey|privatekey|credential|authorization|cookie)s?$|token$/;
const SECRET_KEY_EXACT = new Set(["auth", "bearer", "pwd", "pin"]);

const normalize = (key: string): string => key.toLowerCase().replace(/[_\-. ]/g, "");

export const isSecretKey = (key: string): boolean => {
  const name = normalize(key);
  return SECRET_KEY_EXACT.has(name) || SECRET_KEY.test(name);
};

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const TOKEN_SHAPES = [
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{34}(?:[0-9A-Za-z_]\b|-)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const BEARER =
  /\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]{16,})(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]+/g;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/:@]+:)([^\s/@]+)(@)/gi;
const BARE_ASSIGNMENT =
  /(\b[A-Za-z0-9]*[_-]?(?:password|passwd|token|secret|api[_-]?key|access[_-]?key)=)([^\s&"';]+)/gi;
const ENV_ASSIGNMENT =
  /(\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)=(?!=))("[^"\n]*"|'[^'\n]*'|[^\s"';]+)/g;
const FLAG_NAME = /(?:token|password|passwd|secret|api-?key)(?:=|[ \t]+)/gi;
const FLAG_VALUE = /^(?:"[^"\n]*"|'[^'\n]*'|[^\s"'-][^\s"']*)/;
const FLAG_HEAD = /(?:^|[^\w-])--[a-z0-9-]*$/i;
const redactFlags = (text: string): string => {
  let out = "";
  let from = 0;
  for (const found of text.matchAll(FLAG_NAME)) {
    const nameAt = found.index ?? 0;
    const valueAt = nameAt + found[0].length;
    if (nameAt < from) continue;
    if (!FLAG_HEAD.test(text.slice(Math.max(0, nameAt - 40), nameAt))) continue;
    const value = FLAG_VALUE.exec(text.slice(valueAt, valueAt + 4096))?.[0];
    if (value === undefined || keep(value)) continue;
    out += text.slice(from, valueAt) + REDACTED;
    from = valueAt + value.length;
  }
  return from === 0 ? text : out + text.slice(from);
};
const JSON_PAIR = /("([^"\n]{1,64})"[ \t]*:[ \t]*)("(?:[^"\\\n]|\\.)*")/g;

const keep = (value: string): boolean => value === REDACTED || value === `"${REDACTED}"`;

export const redactText = (text: string): string => {
  if (text.length < 8) return text;
  let out = text.replace(PRIVATE_KEY_BLOCK, REDACTED);
  for (const shape of TOKEN_SHAPES) out = out.replace(shape, REDACTED);
  out = out.replace(BEARER, (_, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(
    URL_PASSWORD,
    (_, head: string, _password: string, at: string) => `${head}${REDACTED}${at}`,
  );
  out = out.replace(BARE_ASSIGNMENT, (whole, name: string, value: string) =>
    keep(value) ? whole : `${name}${REDACTED}`,
  );
  out = out.replace(ENV_ASSIGNMENT, (whole, name: string, value: string) =>
    keep(value) ? whole : `${name}${REDACTED}`,
  );
  out = redactFlags(out);
  out = out.replace(JSON_PAIR, (whole, head: string, key: string, value: string) =>
    isSecretKey(key) && value !== '""' && !keep(value) ? `${head}"${REDACTED}"` : whole,
  );
  return out;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const redactTool = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return redactText(value);
  if (depth > MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactTool(item, depth + 1));
  if (!isObject(value)) return value;
  const named = typeof value.name === "string" && isSecretKey(value.name);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const secret = isSecretKey(key) || (named && key === "value");
    out[key] = secret && item != null && item !== "" ? REDACTED : redactTool(item, depth + 1);
  }
  return out;
};

const TOOL_UPDATES = new Set(["tool_call", "tool_call_update", TASK_UPDATE, SCHEDULE_UPDATE]);

export const redactRecord = (kind: string, data: unknown): unknown => {
  if (!isObject(data)) return data;
  if (kind === "update" && typeof data.sessionUpdate === "string") {
    if (data.sessionUpdate === CHILD_UPDATE && isObject(data.update)) {
      const update = redactRecord(kind, data.update);
      return update === data.update ? data : { ...data, update };
    }
    return TOOL_UPDATES.has(data.sessionUpdate) ? redactTool(data) : data;
  }
  if (kind === "request" && isObject(data.params))
    return { ...data, params: redactParams(data.params) };
  return data;
};

export const redactParams = (params: Record<string, unknown>): Record<string, unknown> => {
  const out = { ...params };
  if (isObject(out.toolCall)) out.toolCall = redactTool(out.toolCall);
  if (isObject(out.subject) && isObject(out.subject.toolCall))
    out.subject = { ...out.subject, toolCall: redactTool(out.subject.toolCall) };
  return out;
};
