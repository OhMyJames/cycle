export const UI_RELEASE_TAG = "ui-latest";
export const uiManifestName = (contract: number): string => `ui-c${contract}.json`;
export const uiSignatureName = (contract: number): string => `${uiManifestName(contract)}.sig`;
export const uiArchiveName = (contract: number, uiVersion: number): string =>
  `ui-c${contract}-${uiVersion}.zip`;

const [MAX_FILES, MAX_BYTES, HEX64] = [5000, 200 * 1024 * 1024, /^[0-9a-f]{64}$/];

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

export const isPlainRelativePath = (p: string): boolean =>
  p !== "" &&
  !p.startsWith("/") &&
  !p.includes("\\") &&
  !p.includes("\0") &&
  p.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const safeInt = (v: unknown, min: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min;

export const parseManifest = (bytes: Uint8Array | string): UiManifest | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const m = value as Record<string, unknown>;
  if (
    m.v !== 2 ||
    !safeInt(m.contract, 1) ||
    !safeInt(m.uiVersion, 0) ||
    typeof m.keyId !== "string" ||
    !/^[A-Za-z0-9_-]{1,32}$/.test(m.keyId) ||
    typeof m.file !== "string" ||
    !isPlainRelativePath(m.file) ||
    m.file.includes("/") ||
    !safeInt(m.size, 1) ||
    m.size > MAX_BYTES ||
    typeof m.sha256 !== "string" ||
    !HEX64.test(m.sha256) ||
    typeof m.files !== "object" ||
    m.files === null ||
    Array.isArray(m.files)
  )
    return undefined;
  const entries = Object.entries(m.files as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_FILES) return undefined;
  const files: Record<string, string> = {};
  for (const [path, hash] of entries) {
    if (!isPlainRelativePath(path) || typeof hash !== "string" || !HEX64.test(hash))
      return undefined;
    files[path] = hash;
  }
  return files["index.html"] === undefined
    ? undefined
    : {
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
