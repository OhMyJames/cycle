import * as crypto from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type SigningKey = { kid: string; privateKey: crypto.KeyObject; publicKey: crypto.KeyObject };
type JwkEntry = { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; use: "sig"; alg: "EdDSA" };
export type Jwks = { keys: JwkEntry[] };
export type JwtClaims = Record<string, unknown>;
export const SIGNING_KEY_FILE = "signing-key.json";
const jwksCache = new WeakMap<SigningKey, Jwks>();
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const decJson = (s: string) =>
  JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as JwtClaims;
export function generateSigningKey(): SigningKey {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return { kid: crypto.randomBytes(8).toString("base64url"), privateKey, publicKey };
}
export function loadOrCreateSigningKey(dir: string): SigningKey {
  const path = join(dir, SIGNING_KEY_FILE);
  if (existsSync(path)) {
    type Stored = { kid: string; privateJwk: crypto.JsonWebKeyInput["key"] };
    const s = JSON.parse(readFileSync(path, "utf8")) as Stored;
    const privateKey = crypto.createPrivateKey({ key: s.privateJwk, format: "jwk" });
    return { kid: s.kid, privateKey, publicKey: crypto.createPublicKey(privateKey) };
  }
  const key = generateSigningKey();
  const privateJwk = key.privateKey.export({ format: "jwk" });
  writeFileSync(path, JSON.stringify({ kid: key.kid, privateJwk }), { mode: 0o600, flag: "wx" });
  return key;
}
export function jwksOf(key: SigningKey): Jwks {
  let cached = jwksCache.get(key);
  if (!cached) {
    const x = key.publicKey.export({ format: "jwk" }).x ?? "";
    cached = { keys: [{ kty: "OKP", crv: "Ed25519", x, kid: key.kid, use: "sig", alg: "EdDSA" }] };
    jwksCache.set(key, cached);
  }
  return cached;
}
export function signJwt(key: SigningKey, claims: JwtClaims): string {
  const input = `${b64({ alg: "EdDSA", typ: "JWT", kid: key.kid })}.${b64(claims)}`;
  return `${input}.${crypto.sign(null, Buffer.from(input), key.privateKey).toString("base64url")}`;
}
export type VerifyOpts = { issuer?: string; audience?: string; nowSeconds?: number };
export function verifyJwt(key: SigningKey, token: string, expect: VerifyOpts = {}) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  try {
    const hdr = decJson(h);
    if (hdr.alg !== "EdDSA" || hdr.kid !== key.kid) return null;
    if (!crypto.verify(null, Buffer.from(`${h}.${p}`), key.publicKey, Buffer.from(s, "base64url")))
      return null;
    const [c, now] = [decJson(p), expect.nowSeconds ?? Math.floor(Date.now() / 1000)];
    const ok =
      (!expect.issuer || c.iss === expect.issuer) &&
      (!expect.audience || c.aud === expect.audience);
    return typeof c.exp === "number" && c.exp > now && ok ? c : null;
  } catch {
    return null;
  }
}
