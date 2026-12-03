import type { FileReadScope } from "./api.ts";
import { insideFolder } from "./files-view.ts";

export type FileReference = {
  path: string;
  scope?: FileReadScope;
  line?: number;
  end?: number;
  folder?: true;
};

const NAME_EXTENSIONS = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs json jsonc md mdx markdown txt css scss html vue svelte py rs go " +
    "swift java kt c h cpp rb sh zsh bash toml yaml yml lock lockb sql csv log xml plist"
  ).split(" "),
);

const LOCATION = /^(.+?)(?::(\d+)(?::\d+|-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/;

const NOT_A_PATH = /[\s<>"'`|*?(){}[\]$;,=!^\\]/;

type Located = { path: string; line?: number; end?: number };

const located = (written: string): Located => {
  const match = LOCATION.exec(written);
  if (match?.[1] === undefined) return { path: written };
  const line = Number(match[2] ?? match[4]);
  if (!(line >= 1)) return { path: match[1] };
  const end = Number(match[3] ?? match[5]);
  return end > line ? { path: match[1], line, end } : { path: match[1], line };
};

const inside = (path: string, root: string): string | undefined => {
  const full = path.startsWith("/") ? path : `${root.replace(/\/+$/, "")}/${path}`;
  const parts: string[] = [];
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return undefined;
    } else parts.push(part);
  }
  return insideFolder(`/${parts.join("/")}`, root);
};

const isArtifactRoot = (dir: string | undefined): dir is string =>
  dir?.startsWith("/") === true && dir.replace(/\/+$/, "") !== "";

export const targetInFiles = (
  where: string,
  root: string,
  artifactDir?: string,
): { path: string; scope?: FileReadScope } | undefined => {
  const inCwd = insideFolder(where, root);
  if (inCwd !== undefined) return { path: inCwd };
  if (isArtifactRoot(artifactDir)) {
    const inArtifact = insideFolder(where, artifactDir);
    if (inArtifact !== undefined) return { path: inArtifact, scope: "artifact" };
  }
  return undefined;
};

const found = (
  { path, line, end }: Located,
  root: string,
  folder = false,
  artifactDir?: string,
): FileReference | undefined => {
  const inCwd = inside(path, root);
  if (inCwd !== undefined) {
    if (folder) return { path: inCwd, folder: true };
    if (line === undefined) return { path: inCwd };
    return end === undefined ? { path: inCwd, line } : { path: inCwd, line, end };
  }
  if (folder || !path.startsWith("/") || !isArtifactRoot(artifactDir)) return undefined;
  const inArtifact = inside(path, artifactDir);
  if (inArtifact === undefined) return undefined;
  if (line === undefined) return { path: inArtifact, scope: "artifact" };
  return end === undefined
    ? { path: inArtifact, scope: "artifact", line }
    : { path: inArtifact, scope: "artifact", line, end };
};

const DOMAIN =
  /^[a-z\d-]+(?:\.[a-z\d-]+)*\.(?:com|org|net|io|dev|app|ai|co|edu|gov|sh|so|xyz|me|us|uk|cn|de)\//i;

export const codeReference = (
  text: string,
  root: string,
  artifactDir?: string,
): FileReference | undefined => {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.includes("://") || NOT_A_PATH.test(trimmed)) return undefined;
  if (/^[~@-]/.test(trimmed)) return undefined;
  const where = located(trimmed);
  const { path } = where;
  if (DOMAIN.test(path)) return undefined;
  const name = path.split("/").at(-1) ?? "";
  const extension = /\.([A-Za-z][\w-]*)$/.exec(name)?.[1];
  if (extension === undefined) return undefined;
  if (!path.includes("/") && !NAME_EXTENSIONS.has(extension.toLowerCase())) return undefined;
  return found(where, root, false, artifactDir);
};

export const FILE_LINK_SCHEME = "cycle-file:";
export const ARTIFACT_LINK_SCHEME = "cycle-artifact:";

export const isPathLink = (href: string): boolean =>
  href !== "" &&
  !href.startsWith("#") &&
  (/^file:\/\/\//i.test(href) || !/^[a-z][a-z\d+.-]*:(?!\d)/i.test(href));

export const linkReference = (
  href: string | undefined,
  root: string,
  artifactDir?: string,
): FileReference | undefined => {
  if (href === undefined) return undefined;
  const local = (
    href.startsWith(FILE_LINK_SCHEME) ? href.slice(FILE_LINK_SCHEME.length) : href
  ).replace(/^file:\/\/(?=\/)/i, "");
  if (!isPathLink(local)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURI(local);
  } catch {
    return undefined;
  }
  const [beforeQuery = ""] = decoded.split("?");
  const where = located(beforeQuery);
  const [bare = ""] = where.path.split("#");
  return bare === ""
    ? undefined
    : found({ ...where, path: bare }, root, bare.endsWith("/"), artifactDir);
};

export const pathLinkUrl = (url: string): string => {
  if (/^file:\/\/\//i.test(url)) return url.slice("file://".length);
  if (/^[^/:#?]+:\d/.test(url) && isPathLink(url)) return `./${url}`;
  return url;
};
