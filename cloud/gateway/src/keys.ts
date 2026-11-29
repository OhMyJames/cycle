import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type JsonWebKeyInput,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The gateway's Ed25519 signing key. The private half never leaves this object (no toJSON, no logging). */
export type SigningKey = {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
};

type JsonWebKey = JsonWebKeyInput["key"];

export type Jwks = {
  keys: { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; use: "sig"; alg: "EdDSA" }[];
};
export type JwtClaims = Record<string, unknown>;

export const SIGNING_KEY_FILE = "signing-key.json";

export function generateSigningKey(): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { kid: randomBytes(8).toString("base64url"), privateKey, publicKey };
}

/** Load `<dir>/signing-key.json`, creating it (mode 0600) on first start. */
export function loadOrCreateSigningKey(dir: string): SigningKey {
  const path = join(dir, SIGNING_KEY_FILE);
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, "utf8")) as {
      kid: string;
      privateJwk: JsonWebKey;
    };
    const privateKey = createPrivateKey({ key: stored.privateJwk, format: "jwk" });
    return { kid: stored.kid, privateKey, publicKey: createPublicKey(privateKey) };
  }
  const key = generateSigningKey();
  const privateJwk = key.privateKey.export({ format: "jwk" });
  writeFileSync(path, JSON.stringify({ kid: key.kid, privateJwk }), { mode: 0o600, flag: "wx" });
  return key;
}

export function jwksOf(key: SigningKey): Jwks {
  const { x } = key.publicKey.export({ format: "jwk" });
  return {
    keys: [{ kty: "OKP", crv: "Ed25519", x: x ?? "", kid: key.kid, use: "sig", alg: "EdDSA" }],
  };
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** JWS Compact Serialization with alg=EdDSA. */
export function signJwt(key: SigningKey, claims: JwtClaims): string {
  const input = `${b64({ alg: "EdDSA", typ: "JWT", kid: key.kid })}.${b64(claims)}`;
  return `${input}.${sign(null, Buffer.from(input), key.privateKey).toString("base64url")}`;
}

/** The claims if the signature, `alg` and `exp` are good (and `iss`/`aud` when asked); otherwise null. */
export function verifyJwt(
  key: SigningKey,
  token: string,
  expect: { issuer?: string; audience?: string; nowSeconds?: number } = {},
): JwtClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (header.alg !== "EdDSA" || header.kid !== key.kid) return null;
    if (!verify(null, Buffer.from(`${h}.${p}`), key.publicKey, Buffer.from(s, "base64url")))
      return null;
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as JwtClaims;
    const now = expect.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp <= now) return null;
    if (expect.issuer !== undefined && claims.iss !== expect.issuer) return null;
    if (expect.audience !== undefined && claims.aud !== expect.audience) return null;
    return claims;
  } catch {
    return null;
  }
}
