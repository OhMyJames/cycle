import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import {
  ANSI_COLORS,
  type AnsiColor,
  type AnsiRun,
  type AnsiStyle,
  ansiTail,
  plainText,
} from "../ansi.ts";
import { skippedLines } from "../diff-gaps.ts";
import { targetInFiles } from "../file-reference.ts";
import { shownPath } from "../files-view.ts";
import type { Translator } from "../i18n.ts";
import {
  activityOf,
  commandLabelOf,
  commandOf,
  type DiffLine,
  editPathOf,
  isLive,
  streamsOf,
  type ToolFacts,
  type ToolItem,
  toolFacts,
} from "../model/index.ts";
import { reveal } from "../reveal.ts";
import { startedAt } from "../started.ts";
import { AgentLink } from "./agent-link.tsx";
import { CommandText } from "./command-text.tsx";
import { useI18n } from "./i18n.tsx";
import { ImageBlockView } from "./image.tsx";
import { Elapsed } from "./inline-ai-status.tsx";
import { isSafeLink, Markdown } from "./markdown.tsx";
import { useScopedArtifactDir, useScopedFilesRoot, useSessionScope } from "./session-scope.tsx";
import { useStartScope } from "./start-scope.ts";
import { useAppState, useAppStore } from "./store-context.tsx";

export function useRevealOpen(ids: readonly string[], setOpen: (open: boolean) => void) {
  const key = ids.join("\n");
  useEffect(() => {
    const held = new Set(key.split("\n"));
    const check = () => {
      const asked = reveal.get();
      if (asked && held.has(asked.itemId)) setOpen(true);
    };
    check();
    return reveal.subscribe(check);
  }, [key, setOpen]);
}

const STATUS_WORDS = new Set([
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export const statusWord = (t: (key: string) => string, status: string): string =>
  STATUS_WORDS.has(status) ? t(`tool.status.${status}`) : status.replace("_", " ");

const MAX_SHOWN = 20_000,
  LONG_COMMAND_MS = 10_000,
  HINT_CHARS = 200,
  SHORT_TEXT = 120;
const MAX_DIFF_LINES = 400,
  TAIL_LINES = 40,
  PAGE_LINES = 200;

export const clip = (text: string): string =>
  text.length > MAX_SHOWN
    ? `${text.slice(0, MAX_SHOWN)}\n… (${text.length - MAX_SHOWN} more characters not shown)`
    : text;

function PagedText({
  text,
  render = (s) => s,
}: {
  text: string;
  render?: (shown: string) => ReactNode;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [pages, setPages] = useState(1);
  const end = MAX_SHOWN * pages;
  const left = text.length - end;
  return (
    <>
      {render(left > 0 ? text.slice(0, end) : text)}
      {left > 0 ? (
        <button
          type="button"
          data-slot="tool-more"
          onClick={() => {
            setPages(pages + 1);
            store.track("tool_output_expanded", {});
          }}
        >
          {t("tool.moreCharacters", { count: left })}
        </button>
      ) : null}
    </>
  );
}

const SUMMARY_KEYS = [
  "command",
  "CommandLine",
  "file_path",
  "notebook_path",
  "path",
  "Path",
  "pattern",
  "url",
  "query",
];
const COMMAND_SAID = new Set([
  "command",
  "CommandLine",
  "description",
  "cwd",
  "run_in_background",
  "timeout",
]);
const PURPOSE_TOOLS = new Set(["Bash", "Monitor", "Agent", "Task"]);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const summaryKey = (tool: ToolItem): string | undefined => {
  const input = isRecord(tool.rawInput) ? tool.rawInput : {};
  return SUMMARY_KEYS.find((k) => typeof input[k] === "string" && input[k] !== "");
};

const locationsSummary = (tool: ToolItem): string | undefined => {
  const unique = [
    ...new Set(
      (tool.locations ?? [])
        .map((l) => l.path)
        .filter((p): p is string => typeof p === "string" && p !== ""),
    ),
  ];
  return unique.length === 0
    ? undefined
    : unique.length > 1
      ? `${unique[0]} +${unique.length - 1}`
      : unique[0];
};

const questionsOf = (tool: ToolItem): string[] => {
  const qs = isRecord(tool.rawInput) ? tool.rawInput.questions : undefined;
  return Array.isArray(qs)
    ? qs.flatMap((q) =>
        typeof (q as { question?: unknown })?.question === "string" ? [String(q.question)] : [],
      )
    : [];
};

const planOf = (tool: ToolItem): string | undefined => {
  const plan = isRecord(tool.rawInput) ? tool.rawInput.plan : undefined;
  return typeof plan === "string" && plan.trim() !== "" ? plan : undefined;
};

export const toolDescription = (tool: ToolItem): string | undefined => {
  if (
    !PURPOSE_TOOLS.has(tool.name ?? "") ||
    !isRecord(tool.rawInput) ||
    typeof tool.rawInput.description !== "string"
  )
    return undefined;
  const line = tool.rawInput.description.trim();
  return line !== "" && !line.includes("\n") && line.length <= 160 ? line : undefined;
};

const firstShortText = (tool: ToolItem): string | undefined => {
  if (!isRecord(tool.rawInput)) return undefined;
  const said = toolDescription(tool);
  for (const v of Object.values(tool.rawInput)) {
    if (typeof v !== "string") continue;
    const line = v.trim();
    if (line !== "" && line !== said && line.length <= SHORT_TEXT && !line.includes("\n"))
      return line;
  }
  return undefined;
};

export const toolSummary = (tool: ToolItem): string => {
  const label = commandLabelOf(tool);
  if (label) return label.detail;
  const key = summaryKey(tool);
  if (key) return String((tool.rawInput as Record<string, unknown>)[key]);
  const fallback =
    commandOf(tool) ?? locationsSummary(tool) ?? questionsOf(tool)[0] ?? firstShortText(tool);
  if (fallback !== undefined) return fallback;
  return activityOf(tool) !== "other" &&
    typeof tool.title === "string" &&
    tool.title.trim() !== "" &&
    tool.title !== tool.name &&
    tool.title !== "Tool"
    ? tool.title
    : "";
};

const hint = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > HINT_CHARS || text.trim().includes("\n")
    ? `${line.slice(0, HINT_CHARS).trimEnd()}…`
    : line;
};

export const toolName = (t: (key: string) => string, tool: ToolItem): string =>
  tool.title ?? tool.name ?? t("tool.unnamed");

const stringify = (v: unknown): string => {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
};

export const toolVerb = (
  t: (key: string) => string,
  tool: ToolItem,
  going: boolean,
  facts?: ToolFacts,
): string => {
  const activity = activityOf(tool);
  const tail = going ? "live" : "done";
  if (!going && (facts ?? toolFacts(tool)).edit?.created === true)
    return t("tool.verb.create.done");
  if (activity === "other" && questionsOf(tool).length > 0) return t(`tool.verb.ask.${tail}`);
  if (activity === "other" && planOf(tool) !== undefined) return t(`tool.verb.plan.${tail}`);
  return activity === "other" ? toolName(t, tool) : t(`tool.verb.${activity}.${tail}`);
};

export type OpenState = readonly [boolean, (open: boolean) => void];
const useRowOpen = (held?: OpenState): OpenState => {
  const own = useState(false);
  return held ?? own;
};

export function ToolCard({
  tool,
  openState,
}: {
  tool: ToolItem;
  openState?: OpenState | undefined;
}) {
  return tool.name === "advisor" ? (
    <AdvisorCard tool={tool} openState={openState} />
  ) : (
    <CallCard tool={tool} openState={openState} />
  );
}

function AdvisorCard({ tool, openState }: { tool: ToolItem; openState?: OpenState | undefined }) {
  const { t } = useI18n();
  const scope = useStartScope();
  const [open, setOpen] = useRowOpen(openState);
  const status = tool.status ?? "pending";
  const going = isLive(tool);
  const failed = status === "failed" || status === "cancelled";
  const code =
    isRecord(tool.rawOutput) && typeof tool.rawOutput.error_code === "string"
      ? tool.rawOutput.error_code
      : undefined;
  const advice = streamsOf(tool).out;
  return (
    <Collapsible
      data-kind="tool"
      data-status={status}
      data-item-id={tool.id}
      data-advisor=""
      open={open}
      onOpenChange={setOpen}
    >
      <CollapsibleTrigger>
        <span data-slot="tool-verb">
          {status === "failed"
            ? t("tool.advisor.failed")
            : toolVerb(t, tool, going, toolFacts(tool))}
        </span>{" "}
        {going && status === "in_progress" ? (
          <Elapsed since={startedAt(`${scope}:tool:${tool.id}`)} slot="tool-elapsed" />
        ) : null}{" "}
        <span data-slot={failed ? "tool-status" : "visually-hidden"}>{statusWord(t, status)}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {advice !== "" ? (
          <div data-slot="tool-plan">
            <Markdown text={advice} />
          </div>
        ) : going ? null : (
          <p data-slot="tool-note">
            {code
              ? t("tool.advisor.error", { code })
              : status === "completed"
                ? t("tool.advisor.encrypted")
                : statusWord(t, status)}
          </p>
        )}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function CallCard({ tool, openState }: { tool: ToolItem; openState?: OpenState | undefined }) {
  const { t } = useI18n();
  const store = useAppStore();
  const activity = activityOf(tool);
  const where = tool.locations?.[0]?.path;
  const sessionScope = useSessionScope();
  const filesRoot = useScopedFilesRoot();
  const artifactDir = useScopedArtifactDir();
  const inFiles =
    tool.status === "completed" &&
    (activity === "read" || activity === "edit") &&
    tool.toolKind !== "delete" &&
    tool.toolKind !== "move" &&
    typeof where === "string" &&
    filesRoot !== undefined
      ? targetInFiles(where, filesRoot, artifactDir)
      : undefined;
  const scope = useStartScope();
  const status = tool.status ?? "pending";
  const failed = status === "failed" || status === "cancelled";
  const going = isLive(tool);
  const [open, setOpen] = useRowOpen(openState);
  const streams = streamsOf(tool);
  const output = tool.content.length > 0 ? streams.out : stringify(tool.rawOutput);
  const command = commandOf(tool);
  const plan = planOf(tool);
  const questions = questionsOf(tool);
  const desc = toolDescription(tool);
  const stateShown = failed || (going && (desc !== undefined || status !== "in_progress"));
  const acted = toolSummary(tool);
  const summary = desc === undefined ? acted : "";
  const actedLine = hint(acted);
  const facts = toolFacts(tool);
  const editPath = facts.edit ? editPathOf(tool) : undefined;
  const cwd = useAppState((s) =>
    sessionScope.locationId
      ? s.sessions[sessionScope.locationId]?.find((x) => x.sessionId === sessionScope.sessionId)
          ?.cwd
      : undefined,
  );
  const diff = facts.edit?.lines;
  const rawObj = isRecord(tool.rawInput) ? tool.rawInput : undefined;
  const saidByLine =
    rawObj !== undefined && Object.keys(rawObj).every((k) => k === summaryKey(tool));
  const saidByCmd = rawObj !== undefined && Object.keys(rawObj).every((k) => COMMAND_SAID.has(k));
  const extraCmd = rawObj
    ? Object.fromEntries(Object.entries(rawObj).filter(([k]) => !COMMAND_SAID.has(k)))
    : {};
  const input =
    !facts.edit &&
    tool.rawInput !== undefined &&
    !saidByLine &&
    !(command !== undefined && saidByCmd) &&
    !plan &&
    questions.length === 0
      ? command !== undefined
        ? Object.keys(extraCmd).length > 0
          ? extraCmd
          : undefined
        : tool.rawInput
      : undefined;
  const name = toolName(t, tool);
  const tip =
    desc !== undefined ? [`${name}: ${desc}`, actedLine].filter(Boolean).join("\n") : name;
  return (
    <Collapsible
      data-kind="tool"
      data-status={status}
      data-item-id={tool.id}
      open={open}
      onOpenChange={setOpen}
    >
      <CollapsibleTrigger>
        <span data-slot="visually-hidden">{name}</span>{" "}
        <span data-slot="tool-verb" data-prose={desc !== undefined || undefined} title={tip}>
          {desc ?? toolVerb(t, tool, going, facts)}
        </span>{" "}
        {desc !== undefined && actedLine !== "" ? (
          <span data-slot="visually-hidden">{actedLine}</span>
        ) : null}{" "}
        <span
          data-slot="tool-summary"
          data-prose={questions.length > 0 || undefined}
          title={summary || undefined}
        >
          {summary}
        </span>{" "}
        {tool.subagent ? (
          <SubagentFacts subagent={tool.subagent} />
        ) : (
          <Facts facts={facts} command={command !== undefined} />
        )}{" "}
        {going && status === "in_progress" ? (
          <Elapsed since={startedAt(`${scope}:tool:${tool.id}`)} slot="tool-elapsed" />
        ) : null}{" "}
        <span data-slot={stateShown ? "tool-status" : "visually-hidden"}>
          {statusWord(t, status)}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        {command !== undefined ? (
          <Copyable
            kind="command"
            text={command}
            ended={going ? undefined : endOf(status, facts)}
          />
        ) : null}
        {plan !== undefined ? (
          <div data-slot="tool-plan">
            <Markdown text={plan} />
          </div>
        ) : null}
        {questions.length > 1 ? (
          <ol data-slot="tool-questions">
            {questions
              .map((q, i) => ({ q, key: `${i}:${q}` }))
              .map(({ q, key }) => (
                <li key={key}>{q}</li>
              ))}
          </ol>
        ) : null}
        {input !== undefined ? (
          <PagedText
            text={stringify(input)}
            render={(s) => <pre data-slot="tool-input">{s}</pre>}
          />
        ) : null}
        {facts.edit && editPath && status === "completed" ? (
          <DiffHead
            path={shownPath(editPath, cwd)}
            additions={facts.edit.additions}
            deletions={facts.edit.deletions}
            status={
              facts.edit.staged
                ? t("tool.facts.staged")
                : facts.edit.created
                  ? t("diff.status.created")
                  : undefined
            }
            joined={diff !== undefined || facts.edit.additions + facts.edit.deletions > 0}
            onOpen={
              sessionScope.hasSidePanel
                ? () => {
                    if (store.showInDiff(tool.id)) store.track("diff_shown_from_conversation", {});
                  }
                : undefined
            }
          />
        ) : null}
        {diff ? <DiffView lines={diff} /> : null}
        {facts.edit && !diff && facts.edit.additions + facts.edit.deletions > 0 ? (
          <p data-slot="tool-note">{t("tool.diff.tooLarge")}</p>
        ) : null}
        {inFiles ? (
          <button
            type="button"
            data-slot="tool-files-link"
            onClick={() => {
              store.showInFiles(inFiles.path, { scope: inFiles.scope });
              store.track("file_shown_from_conversation", {
                target: "file",
                from: "tool",
                line: false,
                ...(inFiles.scope === "artifact" ? { scope: "artifact" } : {}),
              });
            }}
          >
            {t("files.showInFiles")}
          </button>
        ) : null}
        {output !== "" ? <Copyable kind="output" text={output} /> : null}
        {streams.err !== "" ? <Copyable kind="stderr" text={streams.err} failed={failed} /> : null}
        {facts.links.length > 0 ? <LinkList links={facts.links} /> : null}
        {facts.images.map((img) => (
          <ImageBlockView
            key={img.key}
            block={img.block}
            from="agent"
            set={facts.images.map((x) => x.block)}
          />
        ))}
      </CollapsiblePanel>
    </Collapsible>
  );
}

function Facts({ facts, command }: { facts: ToolFacts; command: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const { edit, read, search, run, fetch } = facts;
  if (edit) {
    const label = t("tool.facts.diff", { added: edit.additions, removed: edit.deletions });
    const counted = edit.additions + edit.deletions > 0;
    const empty = edit.created && edit.additions === 0;
    return (
      <span data-slot="tool-facts" title={counted ? label : undefined}>
        {empty ? t("tool.facts.empty") : null}
        {counted ? (
          <>
            {edit.additions > 0 ? (
              <span data-tone="add">{t("tool.facts.added", { count: edit.additions })}</span>
            ) : null}
            {edit.additions > 0 && edit.deletions > 0 ? " " : null}
            {edit.deletions > 0 ? (
              <span data-tone="del">{t("tool.facts.removed", { count: edit.deletions })}</span>
            ) : null}
            <span data-slot="visually-hidden">{label}</span>
          </>
        ) : null}
        {edit.staged ? (
          <>
            {empty || counted ? " " : null}
            <span>{t("tool.facts.staged")}</span>
          </>
        ) : null}
      </span>
    );
  }
  if (run) {
    const text = run.interrupted
      ? t("tool.facts.interrupted")
      : run.exitCode !== undefined && run.exitCode !== 0
        ? t("tool.facts.exitCode", { code: run.exitCode })
        : run.timedOutMs !== undefined
          ? t("tool.facts.timedOut", { duration: durationOf(i18n, run.timedOutMs) })
          : run.background
            ? t("tool.facts.background")
            : undefined;
    const took =
      command && run.durationMs !== undefined && run.durationMs >= LONG_COMMAND_MS
        ? t("tool.facts.took", { duration: durationOf(i18n, run.durationMs) })
        : undefined;
    const shown = [text, took].filter(Boolean).join(" · ");
    return shown === "" ? null : <span data-slot="tool-facts">{shown}</span>;
  }
  if (read) {
    const end = read.start + Math.max(0, read.count - 1);
    const text =
      read.count === 0 || (read.start === 1 && read.total !== undefined && read.count >= read.total)
        ? t("tool.facts.lines", { count: read.count })
        : read.total !== undefined
          ? t("tool.facts.rangeOf", { start: read.start, end, total: read.total })
          : t("tool.facts.range", { start: read.start, end });
    return <span data-slot="tool-facts">{text}</span>;
  }
  if (fetch) {
    const text =
      fetch.bytes !== undefined
        ? t("tool.facts.fetched", { status: String(fetch.status), size: sizeOf(i18n, fetch.bytes) })
        : t("tool.facts.status", { status: String(fetch.status) });
    return (
      <span data-slot="tool-facts" data-tone={fetch.status >= 400 ? "danger" : undefined}>
        {text}
      </span>
    );
  }
  if (search) {
    const files = t(search.more ? "tool.facts.filesMore" : "tool.facts.files", {
      count: search.files,
    });
    const text =
      search.matches !== undefined
        ? t("tool.facts.matchesIn", { count: search.matches, files })
        : search.lines !== undefined
          ? t("tool.facts.lines", { count: search.lines })
          : files;
    return <span data-slot="tool-facts">{text}</span>;
  }
  return null;
}

export function Counts({
  additions,
  deletions,
}: {
  additions: number | undefined;
  deletions: number | undefined;
}) {
  const { t } = useI18n();
  if (additions === undefined || deletions === undefined) return null;
  const label = t("tool.facts.diff", { added: additions, removed: deletions });
  return (
    <span data-slot="diff-counts" title={label}>
      <span data-slot="diff-added" aria-hidden="true">
        +{additions}
      </span>
      <span data-slot="diff-removed" aria-hidden="true">
        −{deletions}
      </span>
      <span data-slot="visually-hidden">{label}</span>
    </span>
  );
}

function DiffHead(props: {
  path: string;
  additions: number;
  deletions: number;
  status: string | undefined;
  joined: boolean;
  onOpen?: (() => void) | undefined;
}) {
  const { path, additions, deletions, status, joined, onOpen } = props;
  const { t } = useI18n();
  const body = (
    <>
      {onOpen ? <span data-slot="visually-hidden">{t("diff.showInDiff")}: </span> : null}
      <span data-slot="tool-diff-path">
        <bdi>{path}</bdi>
      </span>
      {status ? <span data-slot="diff-status">{status}</span> : null}
      <Counts additions={additions} deletions={deletions} />
    </>
  );
  return onOpen ? (
    <button
      type="button"
      data-slot="tool-diff-head"
      data-joined={joined || undefined}
      title={`${t("diff.showInDiff")}: ${path}`}
      onClick={onOpen}
    >
      {body}
    </button>
  ) : (
    <div data-slot="tool-diff-head" data-joined={joined || undefined} title={path}>
      {body}
    </div>
  );
}

const SIGNS: Record<DiffLine["kind"], string> = { add: "+", del: "−", context: "", hunk: "⋯" };

export function DiffView({ lines }: { lines: DiffLine[] }) {
  const { t } = useI18n();
  const store = useAppStore();
  const [limit, setLimit] = useState(MAX_DIFF_LINES);
  const skipped = useMemo(() => skippedLines(lines), [lines]);
  const shown = (lines[0]?.kind === "hunk" ? lines.slice(1) : lines).slice(0, limit);
  const rest =
    lines.filter((l) => l.kind !== "hunk").length - shown.filter((l) => l.kind !== "hunk").length;
  return (
    <div data-slot="tool-diff">
      {shown.map((line) => (
        <div key={line.id} data-line={line.kind}>
          <span data-slot="diff-number" aria-hidden="true">
            {line.line ?? ""}
          </span>
          <span data-slot="diff-sign" aria-hidden="true">
            {SIGNS[line.kind]}
          </span>
          {line.kind !== "hunk" ? (
            <span data-slot="visually-hidden">{t(`tool.diff.${line.kind}`)}</span>
          ) : null}
          <span data-slot="diff-text">
            {line.kind !== "hunk"
              ? line.text
              : skipped.has(line.id)
                ? t("tool.diff.skipped", { count: skipped.get(line.id) ?? 0 })
                : ""}
          </span>
        </div>
      ))}
      {rest > 0 ? (
        <button
          type="button"
          data-slot="tool-more"
          onClick={() => {
            setLimit(limit + MAX_DIFF_LINES);
            store.track("tool_output_expanded", {});
          }}
        >
          {t("tool.diff.more", { count: rest })}
        </button>
      ) : null}
    </div>
  );
}

export const durationOf = (
  { number, locale }: Pick<Translator, "number" | "locale">,
  ms: number,
): string => {
  const seconds = Math.round(ms / 1000);
  const unit = (v: number, u: "minute" | "second") =>
    number(v, { style: "unit", unit: u, unitDisplay: "short" });
  const min = Math.floor(seconds / 60),
    rest = seconds % 60;
  if (min === 0) return unit(seconds, "second");
  return new Intl.ListFormat(locale, { style: "narrow", type: "unit" }).format(
    rest === 0 ? [unit(min, "minute")] : [unit(min, "minute"), unit(rest, "second")],
  );
};

export type CommandEnd = { ok: true } | { ok: false; code?: number };

export const endOf = (status: string, facts: ToolFacts): CommandEnd | undefined => {
  const run = facts.run;
  if (run?.interrupted || run?.background || run?.timedOutMs !== undefined) return undefined;
  if (run?.exitCode !== undefined && run.exitCode !== 0) return { ok: false, code: run.exitCode };
  if (status === "failed") return { ok: false };
  return status === "completed" && run !== undefined ? { ok: true } : undefined;
};

const clipLines = (lines: AnsiRun[][], max: number): { lines: AnsiRun[][]; dropped: number } => {
  const lengths = lines.map((line) => line.reduce((n, r) => n + r.text.length, 0));
  const total = lengths.reduce((sum, n) => sum + n + 1, -1);
  if (total <= max) return { lines, dropped: 0 };
  const dropped = total - max;
  let left = dropped,
    line = 0,
    run = 0;
  while (line < lines.length && left > (lengths[line] as number))
    left -= (lengths[line++] as number) + 1;
  const first = lines[line] ?? [];
  while (run < first.length && left >= (first[run] as AnsiRun).text.length)
    left -= (first[run++] as AnsiRun).text.length;
  const partial = first[run];
  const head = partial
    ? [{ text: partial.text.slice(left), style: partial.style }, ...first.slice(run + 1)]
    : first.slice(run);
  return { lines: [head, ...lines.slice(line + 1)], dropped };
};

const colorOf = (c: AnsiColor): string =>
  "named" in c ? (ANSI_COLORS[c.named] ?? "inherit") : c.rgb;

const styleOf = (s: AnsiStyle): CSSProperties | undefined =>
  Object.keys(s).length === 0
    ? undefined
    : {
        ...(s.fg ? { color: colorOf(s.fg) } : {}),
        ...(s.bg ? { backgroundColor: colorOf(s.bg) } : {}),
        ...(s.bold ? { fontWeight: 600 } : {}),
        ...(s.dim ? { opacity: 0.65 } : {}),
        ...(s.italic ? { fontStyle: "italic" } : {}),
        ...(s.underline ? { textDecoration: "underline" } : {}),
      };

function AnsiText({ lines }: { lines: AnsiRun[][] }) {
  const nodes: ReactNode[] = [];
  let offset = 0;
  lines.forEach((line, i) => {
    if (i > 0) {
      nodes.push("\n");
      offset += 1;
    }
    for (const run of line) {
      const style = styleOf(run.style);
      nodes.push(
        style ? (
          <span key={offset} style={style}>
            {run.text}
          </span>
        ) : (
          run.text
        ),
      );
      offset += run.text.length;
    }
  });
  return nodes;
}

export function Copyable(props: {
  kind: "command" | "output" | "stderr";
  text: string;
  ended?: CommandEnd | undefined;
  failed?: boolean;
}) {
  const { kind, text, ended, failed = false } = props;
  const { t } = useI18n();
  const store = useAppStore();
  const [pages, setPages] = useState(0);
  const [copied, setCopied] = useState<"done" | "failed" | undefined>(undefined);
  const read = useMemo(
    () =>
      kind === "command"
        ? { lines: [], total: 0 }
        : ansiTail(text, TAIL_LINES + pages * PAGE_LINES),
    [kind, text, pages],
  );
  const hidden = read.total - read.lines.length;
  const shown = useMemo(() => clipLines(read.lines, MAX_SHOWN * (pages + 1)), [read, pages]);
  const label = t(`tool.copy.${kind}`);
  return (
    <div data-slot="tool-block" data-kind={kind} data-failed={failed || undefined}>
      <div data-slot="tool-block-head">
        <span data-slot="tool-block-label">{t(`tool.block.${kind}`)}</span>
        {ended ? (
          <span data-slot="tool-end" data-tone={ended.ok ? "ok" : "danger"}>
            {ended.ok
              ? t("tool.end.ok")
              : ended.code !== undefined
                ? t("tool.facts.exitCode", { code: ended.code })
                : t("tool.end.failed")}
          </span>
        ) : null}
        <button
          type="button"
          data-slot="tool-copy"
          aria-label={label}
          title={label}
          onClick={() =>
            void store.copyText(kind === "command" ? text : plainText(text)).then((done) => {
              setCopied(done ? "done" : "failed");
              if (done)
                store.track("tool_copied", { part: kind === "command" ? "command" : "output" });
            })
          }
          onBlur={() => setCopied(undefined)}
        >
          {copied === "done"
            ? t("tool.copied")
            : copied === "failed"
              ? t("tool.copyFailed")
              : t("tool.copy")}
        </button>
      </div>
      {hidden > 0 || shown.dropped > 0 ? (
        <button
          type="button"
          data-slot="tool-more"
          onClick={() => {
            setPages(pages + 1);
            store.track("tool_output_expanded", {});
          }}
        >
          {hidden > 0
            ? t("tool.more", { count: Math.min(hidden, PAGE_LINES) })
            : t("tool.moreCharacters", { count: shown.dropped })}
        </button>
      ) : null}
      {kind === "command" ? (
        <pre data-slot="tool-command">
          <PagedText text={text} render={(s) => <CommandText text={s} />} />
        </pre>
      ) : (
        <pre data-slot="tool-output">
          {shown.dropped > 0 ? `${t("tool.earlierCharacters", { count: shown.dropped })}\n` : null}
          <AnsiText lines={shown.lines} />
        </pre>
      )}
    </div>
  );
}

export function SubagentFacts({ subagent }: { subagent: NonNullable<ToolItem["subagent"]> }) {
  const i18n = useI18n();
  const { t } = i18n;
  const parts: string[] = [];
  if (subagent.state === "running") {
    if (subagent.background) parts.push(t("tool.facts.background"));
    if (subagent.summary !== undefined) parts.push(subagent.summary);
    else if (subagent.lastTool !== undefined)
      parts.push(t("subagent.using", { tool: subagent.lastTool }));
  } else {
    parts.push(t(`subagent.${subagent.state}`));
    if ((subagent.usage?.toolUses ?? 0) > 0)
      parts.push(t("subagent.steps", { count: subagent.usage?.toolUses ?? 0 }));
    if ((subagent.usage?.durationMs ?? 0) > 0)
      parts.push(durationOf(i18n, subagent.usage?.durationMs ?? 0));
  }
  const text = parts.join(" · ");
  return text === "" ? null : (
    <span data-slot="tool-facts" data-tone={subagent.state === "failed" ? "danger" : undefined}>
      {text}
    </span>
  );
}

const sizeOf = ({ number }: Pick<Translator, "number">, bytes: number): string => {
  const u = (v: number, unit: string, maximumFractionDigits?: number) =>
    number(v, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits });
  if (bytes < 1000) return u(bytes, "byte");
  return bytes < 999_500
    ? u(bytes / 1000, "kilobyte", bytes < 10_000 ? 1 : 0)
    : u(bytes / 1_000_000, "megabyte", 1);
};

function LinkList({ links }: { links: ToolFacts["links"] }) {
  const store = useAppStore();
  return (
    <ul data-slot="tool-links">
      {links.map((link) => {
        let site: string | undefined;
        try {
          const h = new URL(link.uri).hostname;
          site = h === "" ? undefined : h.replace(/^www\./, "");
        } catch {}
        return (
          <li key={link.key}>
            {isSafeLink(link.uri) ? (
              <AgentLink
                href={link.uri}
                title={link.uri}
                onOpened={() => store.track("tool_link_opened", {})}
              >
                {link.name}
              </AgentLink>
            ) : (
              <span data-slot="unsafe-link">{link.name}</span>
            )}
            {site ? <span data-slot="tool-link-site">{site}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}
