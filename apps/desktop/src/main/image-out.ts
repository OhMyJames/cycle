import { base64Bytes, type ImageType, isImageType, MAX_SHOWN_BASE64 } from "@cycle/ui";

const EXTENSIONS: Record<ImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const startsWith = (bytes: Uint8Array, head: readonly number[], at = 0): boolean =>
  bytes.length >= at + head.length && head.every((byte, i) => bytes[at + i] === byte);

const sniff = (b: Uint8Array): ImageType | undefined =>
  startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    ? "image/png"
    : startsWith(b, [0xff, 0xd8, 0xff])
      ? "image/jpeg"
      : startsWith(b, [0x47, 0x49, 0x46, 0x38])
        ? "image/gif"
        : startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)
          ? "image/webp"
          : undefined;

export const imageBytes = (
  type: unknown,
  data: unknown,
): { type: ImageType; bytes: Uint8Array<ArrayBuffer> } | undefined => {
  if (!isImageType(type) || typeof data !== "string" || data.length > MAX_SHOWN_BASE64)
    return undefined;
  if (!base64Bytes(data)) return undefined;
  const bytes = Uint8Array.from(Buffer.from(data, "base64"));
  const actual = sniff(bytes);
  return actual === undefined ? undefined : { type: actual, bytes };
};

export const isClipboardType = (type: ImageType): boolean =>
  type === "image/png" || type === "image/jpeg";

export const extensionOf = (type: ImageType): string => EXTENSIONS[type];

export const imageFileName = (name: unknown, type: ImageType): string => {
  const ext = EXTENSIONS[type];
  const last = typeof name === "string" ? (name.split(/[/\\]/).at(-1) ?? "") : "";
  const clean = [...last]
    .filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f && !'<>:"|?*'.includes(c))
    .join("")
    .trim()
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  const stem = clean.replace(/\.(png|jpe?g|gif|webp)$/i, "");
  if (stem === "") return `image.${ext}`;
  return clean.toLowerCase().endsWith(`.${ext}`) ? clean : `${stem}.${ext}`;
};
