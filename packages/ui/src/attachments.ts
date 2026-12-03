export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

export const ATTACHMENT_LIMITS = {
  blockBytes: 5 * 1024 * 1024,
  promptBytes: 12 * 1024 * 1024,
  blocks: 32,
} as const;

export const MAX_SHOWN_BASE64 = 20 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export const isImageType = (type: unknown): type is ImageType =>
  typeof type === "string" && (IMAGE_TYPES as readonly string[]).includes(type);

export const base64Bytes = (data: string): number | undefined => {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return undefined;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
};

export type ImageView =
  | { ok: true; src: string; type: ImageType; bytes: number; name: string }
  | { ok: false; reason: "unsupported" | "too-large"; type: string; bytes?: number };

export const viewOfImage = (block: { [key: string]: unknown }): ImageView => {
  const type = typeof block.mimeType === "string" ? block.mimeType : "unknown";
  const data = typeof block.data === "string" ? block.data : "";
  if (!isImageType(type)) return { ok: false, reason: "unsupported", type };
  if (data.length > MAX_SHOWN_BASE64) return { ok: false, reason: "too-large", type };
  const bytes = base64Bytes(data);
  if (bytes === undefined || bytes === 0) return { ok: false, reason: "unsupported", type };
  const uri = typeof block.uri === "string" ? block.uri : "";
  const name = uri.split("/").filter(Boolean).at(-1) ?? "";
  return { ok: true, src: `data:${type};base64,${data}`, type, bytes, name };
};

export type AttachmentKind = "image" | "text" | "pdf";

export type Accepts = { readonly images: boolean; readonly files: boolean };

export type Attachment = {
  id: string;
  name: string;
  kind: AttachmentKind;
  type: string;
  data: string;
  bytes: number;
};

export const kindOf = (file: { type: string; name: string }): AttachmentKind =>
  isImageType(file.type)
    ? "image"
    : file.type === "application/pdf" || /\.pdf$/i.test(file.name)
      ? "pdf"
      : "text";

export const isPdfBytes = (head: Uint8Array): boolean =>
  head.length >= 5 &&
  head[0] === 0x25 &&
  head[1] === 0x50 &&
  head[2] === 0x44 &&
  head[3] === 0x46 &&
  head[4] === 0x2d;

export const textOfBytes = (bytes: Uint8Array): string | undefined => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\u0000") ? undefined : text;
  } catch {
    return undefined;
  }
};

const TEXT_APPLICATION =
  /^application\/(json|xml|javascript|ecmascript|x-sh|x-shellscript|x-yaml|yaml|toml|sql|.+\+json|.+\+xml)$/;

export const textType = (type: string): string =>
  type.startsWith("text/") || TEXT_APPLICATION.test(type) ? type : "text/plain";

export const attachmentUri = (name: string): string => `attachment:///${encodeURIComponent(name)}`;

export const resourceName = (block: { [key: string]: unknown }): string | undefined => {
  const resource = block.resource as { uri?: unknown } | undefined;
  if (typeof resource?.uri !== "string") return undefined;
  const last = resource.uri.split("/").filter(Boolean).at(-1);
  if (last === undefined) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};

export type AttachmentProblem =
  | { reason: "type"; name: string }
  | { reason: "block-too-large"; name: string }
  | { reason: "prompt-too-large" }
  | { reason: "too-many" };

export const canAdd = (
  have: readonly Pick<Attachment, "bytes">[],
  next: { name: string; type: string; bytes: number },
  accepts: Accepts = { images: true, files: false },
): AttachmentProblem | undefined => {
  const kind = kindOf(next);
  if (kind === "image" ? !accepts.images : !accepts.files)
    return { reason: "type", name: next.name };
  if (next.bytes > ATTACHMENT_LIMITS.blockBytes)
    return { reason: "block-too-large", name: next.name };
  if (have.length + 1 > ATTACHMENT_LIMITS.blocks - 1) return { reason: "too-many" };
  const total = have.reduce((sum, a) => sum + a.bytes, 0) + next.bytes;
  if (total > ATTACHMENT_LIMITS.promptBytes) return { reason: "prompt-too-large" };
  return undefined;
};
