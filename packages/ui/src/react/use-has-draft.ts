import { useSyncExternalStore } from "react";
import type { Draft } from "../draft.ts";
import { useAppStore } from "./store-context.tsx";

export const draftHasText = (draft: Pick<Draft, "text">): boolean => draft.text.trim() !== "";

export function useHasDraft(key: string): boolean {
  const { drafts } = useAppStore();
  return useSyncExternalStore(drafts.subscribe, () => draftHasText(drafts.get(key)));
}
