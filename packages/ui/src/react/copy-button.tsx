import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, CopyIcon } from "./icons.tsx";
import { useOptionalAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

const COPIED_MS = 1500;

export function CopyButton({
  label,
  text,
  onCopied,
  slot,
}: {
  label: string;
  text: () => string;
  onCopied?: () => void;
  slot: string;
}) {
  const { t } = useI18n();
  const store = useOptionalAppStore();
  const [copied, setCopied] = useState<"done" | "failed" | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (store === undefined) return null;
  const said =
    copied === "done" ? t("tool.copied") : copied === "failed" ? t("tool.copyFailed") : undefined;
  const copy = () => {
    void store.copyText(text()).then((done) => {
      setCopied(done ? "done" : "failed");
      if (done) onCopied?.();
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(undefined), COPIED_MS);
    });
  };
  return (
    <>
      <Tip label={said ?? label}>
        <button type="button" data-slot={slot} data-copied={copied} onClick={copy}>
          {copied === "done" ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
        </button>
      </Tip>
      <span data-slot="visually-hidden" role="status">
        {said ?? ""}
      </span>
    </>
  );
}
