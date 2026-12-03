import { createPublicKey, verify } from "node:crypto";

export type ReleaseKeys = Readonly<Record<string, string>>;

export const RELEASE_KEYS: ReleaseKeys = {
  k1: "MCowBQYDK2VwAyEApj2hKxVjPpg+vPl1qT9VTliz3DpRLzb5sEEt90rWKqQ=",
};

export const verifySignature = (
  bytes: Uint8Array,
  signature: string,
  keyId: string,
  keys: ReleaseKeys,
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
