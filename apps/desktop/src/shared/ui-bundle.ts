export const UI_RELEASE_TAG = "ui-latest";

export const uiManifestName = (contract: number): string => `ui-c${contract}.json`;
export const uiSignatureName = (contract: number): string => `${uiManifestName(contract)}.sig`;
export const uiArchiveName = (contract: number, uiVersion: number): string =>
  `ui-c${contract}-${uiVersion}.zip`;

const MAX_FILES = 5000;
const MAX_BYTES = 200 * 1024 * 1024;

export type UiManifest = {
  readonly v: 2;
  readonly contract: number;
  readonly uiVersion: number;
  readonly keyId: string;
  readonly file: string;
  readonly size: number;
  readonly sha256: string;
  readonly files: Readonly<Record<string, string>>;
};

const HEX64 = /^[0-9a-f]{64}$/;

export const isPlainRelativePath = (path: string): boolean =>
  path !== "" &&
  !path.startsWith("/") &&
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const isPlainName = (name: string): boolean => isPlainRelativePath(name) && !name.includes("/");

export const parseManifest = (bytes: Uint8Array | string): UiManifest | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const m = value as Record<string, unknown>;
  if (m.v !== 2) return undefined;
  if (typeof m.contract !== "number" || !Number.isSafeInteger(m.contract) || m.contract < 1)
    return undefined;
  if (typeof m.uiVersion !== "number" || !Number.isSafeInteger(m.uiVersion) || m.uiVersion < 0)
    return undefined;
  if (typeof m.keyId !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(m.keyId)) return undefined;
  if (typeof m.file !== "string" || !isPlainName(m.file)) return undefined;
  if (typeof m.size !== "number" || !Number.isSafeInteger(m.size) || m.size <= 0) return undefined;
  if (m.size > MAX_BYTES) return undefined;
  if (typeof m.sha256 !== "string" || !HEX64.test(m.sha256)) return undefined;
  if (typeof m.files !== "object" || m.files === null || Array.isArray(m.files)) return undefined;
  const entries = Object.entries(m.files as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_FILES) return undefined;
  const files: Record<string, string> = {};
  for (const [path, hash] of entries) {
    if (!isPlainRelativePath(path)) return undefined;
    if (typeof hash !== "string" || !HEX64.test(hash)) return undefined;
    files[path] = hash;
  }
  if (files["index.html"] === undefined) return undefined;
  return {
    v: 2,
    contract: m.contract,
    uiVersion: m.uiVersion,
    keyId: m.keyId,
    file: m.file,
    size: m.size,
    sha256: m.sha256,
    files,
  };
};
