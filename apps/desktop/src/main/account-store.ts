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
    typeof v.issuer === "string" &&
    typeof v.clientId === "string" &&
    typeof v.sub === "string" &&
    typeof v.name === "string" &&
    typeof v.email === "string" &&
    typeof v.renewedAt === "number" &&
    (v.refreshToken === undefined || typeof v.refreshToken === "string")
  );
};

const writePrivate = (path: string, data: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
};

const parse = (text: string): SavedAccount | undefined => {
  const value: unknown = JSON.parse(text);
  return isSaved(value) ? value : undefined;
};

export const fileAccountStore = (path: string): AccountStore => ({
  load: async () => (existsSync(path) ? parse(readFileSync(path, "utf8")) : undefined),
  save: async (account) => writePrivate(path, `${JSON.stringify(account)}\n`),
  clear: async () => rmSync(path, { force: true }),
});

export type Sealer = {
  available(): boolean;
  seal(text: string): Buffer;
  open(sealed: Buffer): string;
};

export const sealedAccountStore = (path: string, sealer: Sealer): AccountStore => ({
  load: async () => {
    if (!existsSync(path) || !sealer.available()) return undefined;
    return parse(sealer.open(readFileSync(path)));
  },
  save: async (account) => {
    if (!sealer.available()) throw new Error("The keychain is not available");
    writePrivate(path, sealer.seal(JSON.stringify(account)));
  },
  clear: async () => rmSync(path, { force: true }),
});

export const accountStoreFor = (options: {
  packaged: boolean;
  test: boolean;
  userData: string;
  sealer: Sealer;
}): { store: AccountStore; path: string; sealed: boolean } => {
  const sealed = options.packaged && !options.test;
  const path = join(
    options.userData,
    sealed ? "account.sealed" : options.test ? "account-test.json" : "account-dev.json",
  );
  return {
    store: sealed ? sealedAccountStore(path, options.sealer) : fileAccountStore(path),
    path,
    sealed,
  };
};
