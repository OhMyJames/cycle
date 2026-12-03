import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AccountStore, SavedAccount } from "./account.ts";

const isSaved = (value: unknown): value is SavedAccount => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    ["issuer", "clientId", "sub", "name", "email"].every((k) => typeof v[k] === "string") &&
    typeof v.renewedAt === "number" &&
    (v.refreshToken === undefined || typeof v.refreshToken === "string")
  );
};

const writePrivate = (path: string, data: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
};

const parse = (text: string): SavedAccount | undefined => {
  const v: unknown = JSON.parse(text);
  return isSaved(v) ? v : undefined;
};

export const fileAccountStore = (path: string): AccountStore => ({
  load: async () => (existsSync(path) ? parse(readFileSync(path, "utf8")) : undefined),
  save: async (a) => writePrivate(path, `${JSON.stringify(a)}\n`),
  clear: async () => rmSync(path, { force: true }),
});

export type Sealer = {
  available(): boolean;
  seal(text: string): Buffer;
  open(sealed: Buffer): string;
};

export const sealedAccountStore = (path: string, sealer: Sealer): AccountStore => ({
  load: async () =>
    existsSync(path) && sealer.available() ? parse(sealer.open(readFileSync(path))) : undefined,
  save: async (a) => {
    if (!sealer.available()) throw new Error("The keychain is not available");
    writePrivate(path, sealer.seal(JSON.stringify(a)));
  },
  clear: async () => rmSync(path, { force: true }),
});

export const accountStoreFor = (o: {
  packaged: boolean;
  test: boolean;
  userData: string;
  sealer: Sealer;
}) => {
  const sealed = o.packaged && !o.test;
  const path = join(
    o.userData,
    sealed ? "account.sealed" : o.test ? "account-test.json" : "account-dev.json",
  );
  return {
    store: sealed ? sealedAccountStore(path, o.sealer) : fileAccountStore(path),
    path,
    sealed,
  };
};
