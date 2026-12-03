import { createHash, createPublicKey, verify } from "node:crypto";

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

export type UiKeys = Readonly<Record<string, string>>;

export const verifySignature = (
  bytes: Uint8Array,
  signature: string,
  keyId: string,
  keys: UiKeys,
): boolean => {
  const spki = Object.hasOwn(keys, keyId) ? keys[keyId] : undefined;
  if (spki === undefined) return false;
  try {
    const sig = Buffer.from(signature.trim(), "base64");
    if (sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.from(spki, "base64"), format: "der", type: "spki" });
    return verify(null, bytes, key, sig);
  } catch {
    return false;
  }
};
