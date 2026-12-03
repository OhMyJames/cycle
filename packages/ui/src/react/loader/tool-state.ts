import type { LoaderState } from "./scenes.ts";

const OF_KIND: Readonly<Record<string, LoaderState>> = {
  read: "searching",
  search: "searching",
  list: "searching",
  fetch: "searching",
  think: "thinking",
};

export const loaderStateOfKind = (kind: string | undefined): LoaderState =>
  (kind === undefined ? undefined : OF_KIND[kind]) ?? "executing";
