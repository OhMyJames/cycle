import { isComposing } from "@ui-sdk/core";
import { Input } from "@ui-sdk/react/input";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { SessionSummary } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import { SessionAgent } from "./session-agent.tsx";
import { useAppStore } from "./store-context.tsx";

const PROBLEM_MS = 8000;

export function RenameField({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (text: string | null, byKey: boolean) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const settled = useRef(false);
  const finish = (text: string | null, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(text, byKey);
  };
  useLayoutEffect(() => {
    const take = () => {
      input.current?.focus();
      input.current?.select();
    };
    take();
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== input.current) take();
      settled.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <Input
      ref={input}
      data-kind="rename-field"
      aria-label={t("rename.label")}
      value={value}
      spellCheck={false}
      autoComplete="off"
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isComposing(event.nativeEvent)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(value, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(null, true);
        }
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onBlur={() => settled.current && finish(value, false)}
    />
  );
}

export function useRename(current: string, rename: (title: string) => Promise<string | undefined>) {
  const [pending, setPending] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setPending(undefined);
  }
  useEffect(() => {
    if (problem === undefined) return;
    const timer = setTimeout(() => setProblem(undefined), PROBLEM_MS);
    return () => clearTimeout(timer);
  }, [problem]);
  const finish = (text: string | null) => {
    setProblem(undefined);
    const next = text?.trim() ?? "";
    if (next === "" || next === current) return;
    setPending(next);
    void rename(next).then((error) => {
      if (error === undefined) return;
      setPending(undefined);
      setProblem(error);
    });
  };
  return { shown: pending ?? current, problem, finish };
}

export function RenameProblem({ problem }: { problem: string | undefined }) {
  const { t } = useI18n();
  if (problem === undefined) return null;
  return (
    <span data-slot="rename-problem" role="alert">
      {t("rename.failed", { reason: problem })}
    </span>
  );
}

export function SessionHeading({
  session,
  title,
  editing,
  onEditingChange,
}: {
  session: SessionSummary;
  title: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const store = useAppStore();
  const { t } = useI18n();
  const hint = useId();
  const { shown, problem, finish } = useRename(title, (next) =>
    store.renameSession(session.sessionId, next, "header", session.locationId),
  );
  const worktree = session.worktree?.path.replace(/\/+$/, "").split("/").at(-1) || undefined;
  const titleButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    titleButton.current?.focus();
  }, [editing]);
  return (
    <div data-slot="session-heading">
      <SessionAgent session={session} />
      {editing ? (
        <RenameField
          initial={title}
          onDone={(text, byKey) => {
            refocus.current = byKey;
            onEditingChange(false);
            finish(text);
          }}
        />
      ) : (
        <h1>
          <button
            ref={titleButton}
            type="button"
            data-kind="session-title"
            aria-describedby={hint}
            onClick={() => onEditingChange(true)}
          >
            {shown}
          </button>
          <span id={hint} hidden>
            {t("session.rename")}
          </span>
        </h1>
      )}
      {editing ? null : <RenameProblem problem={problem} />}
      {}
      {worktree !== undefined ? (
        <span data-slot="session-where" title={session.cwd}>
          {worktree}
        </span>
      ) : null}
    </div>
  );
}
