import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Translator } from "../i18n.ts";
import { type Conversation, isLive, streamsOf, type ToolItem, textOf } from "../model/index.ts";
import { startedAt } from "../started.ts";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, ChevronRightIcon, ErrorCircleIcon, StopIcon, WarningIcon } from "./icons.tsx";
import { useReportInView } from "./in-view.ts";
import { Elapsed } from "./inline-ai-status.tsx";
import { type LoaderState, loaderStateOfKind, MorphLoader } from "./loader/index.ts";
import { useLoaderClaim } from "./loader-claim.ts";
import { Markdown } from "./markdown.tsx";
import { useSessionScope } from "./session-scope.tsx";
import { useStartScope } from "./start-scope.ts";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Copyable, clip, durationOf, toolDescription, toolName, useRevealOpen } from "./tool.tsx";

type Subagent = NonNullable<ToolItem["subagent"]>;
export type SubagentState = "running" | "done" | "failed" | "stopped" | "unknown";

const PREVIEW_CHARS = 1_500,
  BACKGROUND_RANK = 1e15;
const LOOKUPS = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch"]);

const inputText = (tool: ToolItem, key: string): string | undefined => {
  const v =
    typeof tool.rawInput === "object" && tool.rawInput !== null
      ? (tool.rawInput as Record<string, unknown>)[key]
      : undefined;
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

const answerOf = (tool: ToolItem, out: string): string | undefined => {
  if (tool.status !== "completed" || tool.subagent?.background === true) return undefined;
  const text = tool.content.length > 0 ? out : tool.rawOutput;
  return typeof text === "string" && text.trim() !== "" ? text.trim() : undefined;
};

export const subagentWorkOf = (tool: ToolItem): Conversation | undefined => {
  const work = tool.subagent?.conversation;
  if (!work) return undefined;
  const answer = answerOf(tool, streamsOf(tool).out);
  const last = work.items.at(-1);
  const said = last?.kind === "agent" ? textOf(last.blocks).trim() : "";
  const items =
    answer && said !== "" && answer.startsWith(said) ? work.items.slice(0, -1) : work.items;
  return items.length === 0 ? undefined : items === work.items ? work : { ...work, items };
};

export const subagentStateOf = (tool: ToolItem): SubagentState => {
  const sub = tool.subagent;
  if (tool.status === "failed" || sub?.state === "failed") return "failed";
  if (
    sub === undefined ? isLive(tool) : sub.state === "running" && (isLive(tool) || sub.background)
  )
    return "running";
  if (sub?.state === "unknown") return "unknown";
  return tool.status === "cancelled" || sub?.state === "stopped" || sub?.state === "dismissed"
    ? "stopped"
    : "done";
};

export const subagentLoaderState = (sub: Subagent | undefined): LoaderState => {
  const last = sub?.conversation?.items.at(-1);
  if (last?.kind === "tool" && isLive(last)) return loaderStateOfKind(last.toolKind);
  return !last && sub?.lastTool
    ? LOOKUPS.has(sub.lastTool)
      ? "searching"
      : "executing"
    : "thinking";
};

const firstLine = (text?: string): string | undefined =>
  text
    ?.split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "") || undefined;

const nowOf = (t: Translator["t"], sub: Subagent): string | undefined => {
  if (sub.summary !== undefined) return sub.summary;
  if (sub.lastTool !== undefined) return t("subagent.now", { tool: sub.lastTool });
  const said = sub.conversation?.items.findLast((item) => item.kind === "agent");
  return said?.kind === "agent" ? firstLine(textOf(said.blocks)) : undefined;
};

const STATE_ICONS = {
  done: CheckIcon,
  failed: ErrorCircleIcon,
  stopped: StopIcon,
  unknown: WarningIcon,
} as const;

function Task({ prompt }: { prompt: string }) {
  const { t } = useI18n();
  const store = useAppStore();
  const text = useRef<HTMLParagraphElement>(null);
  const [whole, setWhole] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const shown = text.current;
    if (!shown || whole) return;
    const measure = () => setLong(shown.scrollHeight > shown.clientHeight + 1);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(shown);
    return () => observer.disconnect();
  }, [whole]);
  return (
    <section data-slot="subagent-part" aria-label={t("subagent.prompt")}>
      <h4 data-slot="subagent-label">{t("subagent.prompt")}</h4>
      <p data-slot="subagent-prompt" data-whole={whole || undefined} ref={text}>
        {clip(prompt)}
      </p>
      {long || whole ? (
        <button
          type="button"
          data-slot="subagent-more"
          aria-expanded={whole}
          onClick={() => {
            if (!whole) store.track("subagent_task_expanded", {});
            setWhole(!whole);
          }}
        >
          {whole ? t("subagent.lessTask") : t("subagent.showTask")}
        </button>
      ) : null}
    </section>
  );
}

export function SubagentCard({ tool, work }: { tool: ToolItem; work?: ReactNode }) {
  const i18n = useI18n();
  const { t } = i18n;
  const state = subagentStateOf(tool);
  const running = state === "running";
  const [open, setOpen] = useState(false);
  useRevealOpen([tool.id], setOpen);
  const title = toolDescription(tool) ?? toolName(t, tool);
  const kind = inputText(tool, "subagent_type");
  const prompt = inputText(tool, "prompt");
  const streams = useMemo(() => streamsOf(tool), [tool]);
  const answer = answerOf(tool, streams.out);
  const sub = tool.subagent;
  const background = sub?.background === true;
  const scope = useStartScope();
  const since = running ? startedAt(`${scope}:tool:${tool.id}`) : 0;
  const loader = useLoaderClaim(
    `subagent:${tool.id}`,
    running,
    background ? since + BACKGROUND_RANK : since,
  );
  const steps = useMemo(
    () =>
      (sub?.usage?.toolUses ?? 0) > 0
        ? (sub?.usage?.toolUses ?? 0)
        : (sub?.conversation?.items.filter((i) => i.kind === "tool").length ?? 0),
    [sub],
  );
  const now = useMemo(() => (running && sub ? nowOf(t, sub) : undefined), [running, sub, t]);
  const look = useMemo(() => subagentLoaderState(sub), [sub]);
  const reason =
    state === "failed"
      ? firstLine(streams.err || (tool.status === "failed" ? streams.out : ""))
      : undefined;
  const store = useAppStore();
  const { locationId, sessionId } = useSessionScope();
  const locationCan = useAppState((s) =>
    locationId ? s.status[locationId]?.capabilities?.stopSubagent === true : false,
  );
  const [asked, setAsked] = useState<"no" | "stopping" | "nothing">("no");
  const stopping = asked === "stopping" && running;
  const canStop =
    locationCan &&
    asked !== "nothing" &&
    sub?.stoppable === true &&
    running &&
    sub.state === "running" &&
    sub.id !== undefined;
  const card = useRef<HTMLDivElement>(null);
  useReportInView(tool.id, card, running && background);
  const stopFocused = useRef(false);
  const stop = () => {
    if (!sub?.id || stopping) return;
    setAsked("stopping");
    const target = locationId && sessionId ? { locationId, sessionId } : undefined;
    void store
      .stopSubagent(sub.id, sub.background, target)
      .then((taken) => setAsked(taken === true ? "stopping" : taken === false ? "nothing" : "no"));
  };
  useLayoutEffect(() => {
    if (canStop || !stopFocused.current) return;
    stopFocused.current = false;
    if (!document.activeElement || document.activeElement === document.body)
      card.current?.querySelector<HTMLElement>(":scope > button")?.focus();
  }, [canStop]);
  const opened = (next: boolean) => {
    if (next && !open) store.track("subagent_opened", { work: work !== undefined, running });
    setOpen(next);
  };
  const word = stopping
    ? t("subagent.stopping")
    : sub?.state === "dismissed"
      ? t("subagent.dismissed")
      : state === "unknown"
        ? t("subagent.unknown")
        : t(`subagent.state.${state}`);
  const took = !running && (sub?.usage?.durationMs ?? 0) > 0;
  const EndIcon = state === "running" ? undefined : STATE_ICONS[state];
  return (
    <Collapsible
      data-kind="subagent"
      data-status={state}
      data-background={background || undefined}
      data-item-id={tool.id}
      ref={card}
      open={open}
      onOpenChange={opened}
    >
      <CollapsibleTrigger>
        <span data-slot="subagent-mark" data-state={state}>
          {EndIcon ? (
            <EndIcon size={14} aria-hidden="true" />
          ) : loader ? (
            <MorphLoader state={look} />
          ) : (
            <span data-slot="subagent-still" aria-hidden="true" />
          )}
        </span>
        <span data-slot="visually-hidden">{t("subagent.label")}</span>{" "}
        <span data-slot="subagent-title" title={title}>
          {title}
        </span>{" "}
        {kind ? (
          <span data-slot="subagent-tag" title={kind}>
            {kind}
          </span>
        ) : null}{" "}
        {background ? (
          <span data-slot="subagent-tag" data-background>
            {t("subagent.background")}
          </span>
        ) : null}{" "}
        <span data-slot="subagent-meta">
          <span data-slot="subagent-status">{word}</span>{" "}
          {running && !background ? (
            <Elapsed since={since} slot="subagent-elapsed" />
          ) : took ? (
            <span>{durationOf(i18n, sub?.usage?.durationMs ?? 0)}</span>
          ) : null}{" "}
          {steps > 0 ? <span>{t("subagent.steps", { count: steps })}</span> : null}
        </span>
        <ChevronRightIcon size={12} data-slot="tool-chevron" aria-hidden="true" />
      </CollapsibleTrigger>
      {canStop ? (
        <div data-slot="subagent-actions">
          <Button
            type="button"
            data-variant="outline"
            data-size="sm"
            aria-label={t(stopping ? "subagent.stoppingNamed" : "subagent.stopNamed", {
              name: title,
            })}
            aria-disabled={stopping || undefined}
            onClick={stop}
            onFocus={() => {
              stopFocused.current = true;
            }}
            onBlur={() => {
              stopFocused.current = false;
            }}
          >
            <StopIcon size={12} aria-hidden="true" />
            <span>{stopping ? t("subagent.stopping") : t("subagent.stop")}</span>
          </Button>
        </div>
      ) : null}
      {!open && (now ?? reason) ? (
        <p data-slot="subagent-glimpse" data-tone={reason ? "danger" : undefined}>
          {now ?? reason}
        </p>
      ) : null}
      {!open && answer ? (
        <div data-slot="subagent-answer">
          <div data-slot="message" data-role="agent" inert aria-hidden="true">
            <Markdown text={answer.slice(0, PREVIEW_CHARS)} />
          </div>
          <button type="button" data-slot="subagent-more" onClick={() => opened(true)}>
            {t("subagent.showAnswer")}
          </button>
        </div>
      ) : null}
      <CollapsiblePanel>
        {prompt ? <Task key={prompt} prompt={prompt} /> : null}
        {open && work ? (
          <section data-slot="subagent-part" data-part="work" aria-label={t("subagent.work")}>
            <h4 data-slot="subagent-label">{t("subagent.work")}</h4>
            <div data-slot="subagent-work">{work}</div>
          </section>
        ) : null}
        {answer ? (
          <section data-slot="subagent-part" data-part="answer" aria-label={t("subagent.answer")}>
            <h4 data-slot="subagent-label">{t("subagent.answer")}</h4>
            <div data-slot="message" data-role="agent">
              <Markdown text={clip(answer)} />
            </div>
          </section>
        ) : null}
        {streams.err !== "" ? (
          <Copyable kind="stderr" text={streams.err} failed={state === "failed"} />
        ) : null}
        {state === "failed" && sub?.state !== "failed" && streams.out.trim() !== "" ? (
          <Copyable kind="output" text={streams.out} />
        ) : null}
      </CollapsiblePanel>
    </Collapsible>
  );
}
