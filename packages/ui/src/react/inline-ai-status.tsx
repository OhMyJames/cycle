import type { Translator } from "../i18n.ts";
import { useI18n } from "./i18n.tsx";
import { type LoaderState, MorphLoader } from "./loader/index.ts";
import { useNowSeconds } from "./now.ts";

export type InlineAiStatusKind = "thinking" | "working" | "replying" | "approval";

export type InlineAiStatusProps = {
  kind: InlineAiStatusKind;
  label: string;
  since: number;
  quiet?: boolean;
};

export const formatElapsed = (seconds: number, t: Translator["t"]): string => {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return t("step.elapsedSeconds", { seconds: safe });
  const minutes = Math.floor(safe / 60);
  const remainder = safe % 60;
  return remainder === 0
    ? t("step.elapsedMinutes", { minutes })
    : t("step.elapsedMinutesSeconds", { minutes, seconds: remainder });
};

export function Elapsed({ since, slot = "step-elapsed" }: { since: number; slot?: string }) {
  const { t } = useI18n();
  const now = Math.max(useNowSeconds(), Date.now());
  const elapsed = Math.max(0, Math.floor((now - since) / 1000));
  if (elapsed < 1) return null;
  return (
    <span data-slot={slot} aria-hidden="true">
      {formatElapsed(elapsed, t)}
    </span>
  );
}

const LOOK: Record<InlineAiStatusKind, LoaderState> = {
  thinking: "thinking",
  working: "thinking",
  replying: "responding",
  approval: "waiting",
};

export function InlineAiStatus({ kind, label, since, quiet = false }: InlineAiStatusProps) {
  return (
    <div data-slot="step" data-step={kind} data-quiet={quiet || undefined}>
      {}
      <div role="status" aria-live="polite" data-slot="step-live">
        {}
        <span data-slot="step-icon">
          <MorphLoader state={LOOK[kind]} />
        </span>
        {quiet ? (
          <span data-slot="visually-hidden">{label}</span>
        ) : (
          <span key={label} data-slot="step-label">
            {label}
          </span>
        )}
      </div>
      {!quiet && kind !== "approval" ? <Elapsed since={since} /> : null}
    </div>
  );
}
