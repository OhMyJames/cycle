import { Button } from "@ui-sdk/react/button";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  LoopActFailure,
  LoopGraph,
  LoopGraphArtifact,
  LoopGraphNode,
  LoopGraphNodeAction,
  LoopGraphNodeEdits,
  LoopGraphSource,
  LoopGraphSummary,
} from "../api.ts";
import { AgentLink } from "./agent-link.tsx";
import { ConfirmDialog, FormDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { ChevronDownIcon, ChevronRightIcon, ProgressRingIcon } from "./icons.tsx";
import { useNow } from "./now.ts";
import { AreaField, formatLoopMinutes, keyedStrings, TextField } from "./page-primitives.tsx";
import { useAppStore } from "./store-context.tsx";

const NODE_TITLE_MAX = 200;
const NODE_GOAL_MAX = 4000;
const NODE_VERIFY_MAX = 20;
const NODE_VERIFY_LINE_MAX = 500;

const sourceWord = (source: LoopGraphSource): "plan_doc" | "auto_planner" | "single" =>
  source === "single"
    ? "single"
    : source === "auto_plan" || source === "auto_planner"
      ? "auto_planner"
      : "plan_doc";

const originWord = (node: LoopGraphNode, source: LoopGraphSource): "plan" | "auto" | "fix" =>
  node.origin === "fix" ? "fix" : sourceWord(source) === "auto_planner" ? "auto" : "plan";

const spanText = (
  startIso: string,
  endMs: number,
  t: (key: string, params?: Record<string, string | number>) => string,
) => {
  const startMs = Date.parse(startIso);
  return Number.isNaN(startMs) || Number.isNaN(endMs)
    ? undefined
    : formatLoopMinutes(endMs - startMs, t);
};

function LiveNodeDuration({ startedAt }: { startedAt: string }) {
  const { t } = useI18n();
  const label = spanText(startedAt, useNow(), t);
  return label !== undefined ? <span>{label}</span> : null;
}

function ArtifactItem({ artifact }: { artifact: LoopGraphArtifact }) {
  const { t } = useI18n();
  const { ref } = artifact;
  return (
    <span data-slot="loop-graph-artifact" data-kind={artifact.kind}>
      <span>{t(`loop.graph.artifact.${artifact.kind}`)}</span>{" "}
      {ref?.startsWith("https://") ? (
        <AgentLink href={ref}>{artifact.label}</AgentLink>
      ) : artifact.kind === "commit" ? (
        <code data-slot="loop-graph-sha" title={ref}>
          {artifact.label}
        </code>
      ) : (
        <span>{artifact.label}</span>
      )}
    </span>
  );
}

function GraphField({
  name,
  label,
  children,
}: {
  name: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div data-slot="loop-graph-field" data-field={name}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function GraphProgress({
  graph,
  compact = false,
}: {
  graph: LoopGraphSummary;
  compact?: boolean | undefined;
}) {
  const { t } = useI18n();
  const baseLabel = t("loop.graph.progressLabel", { passed: graph.passed, total: graph.total });
  const tip =
    graph.currentNodeTitle !== null
      ? `${baseLabel} · ${t("loop.graph.current", { title: graph.currentNodeTitle })}`
      : baseLabel;
  return (
    <span
      data-slot="loop-graph-progress"
      data-stuck={graph.failed + graph.blocked > 0 ? "" : undefined}
      {...(compact ? { role: "img" as const, "aria-label": tip } : {})}
      title={compact ? tip : baseLabel}
    >
      <ProgressRingIcon
        data-slot="loop-lane-ring"
        data-done={graph.total > 0 && graph.passed >= graph.total ? "" : undefined}
        done={graph.passed}
        total={graph.total}
        size={12}
      />
      <span data-slot="loop-graph-count">
        {t("loop.graph.progress", { passed: graph.passed, total: graph.total })}
      </span>
      {!compact && graph.currentNodeTitle !== null ? (
        <span data-slot="loop-graph-current" title={graph.currentNodeTitle}>
          {t("loop.graph.current", { title: graph.currentNodeTitle })}
        </span>
      ) : null}
    </span>
  );
}

function GraphNode({
  node,
  titleById,
  busy,
  sessionMissing,
  onRetry,
  onSkip,
  onEdit,
  onOpen,
}: {
  node: LoopGraphNode;
  titleById: ReadonlyMap<string, string>;
  busy: boolean;
  sessionMissing: boolean;
  onRetry: (node: LoopGraphNode) => void;
  onSkip: (node: LoopGraphNode) => void;
  onEdit: (node: LoopGraphNode) => void;
  onOpen: (node: LoopGraphNode) => void;
}) {
  const { t } = useI18n();
  const stuck = node.status === "blocked" || node.status === "failed";
  const editable = stuck || node.status === "pending";
  const [open, setOpen] = useState(() => stuck || node.status === "running");
  const prevStatus = useRef(node.status);
  useEffect(() => {
    if (prevStatus.current === node.status) return;
    prevStatus.current = node.status;
    if (node.status === "running" || node.status === "blocked" || node.status === "failed")
      setOpen(true);
  }, [node.status]);

  const liveDuration =
    node.status === "running" && node.startedAt !== null && node.finishedAt === null;
  const staticDuration =
    !liveDuration && node.startedAt !== null && node.finishedAt !== null
      ? spanText(node.startedAt, Date.parse(node.finishedAt), t)
      : undefined;
  const isQa = node.role === "qa";
  const role = node.role ?? "dev";
  const verifiedRef =
    node.verdict != null ? (node.verdictRef ?? (isQa ? node.commitSha : null)) : null;
  const artifacts = node.artifacts ?? [];
  const inputs = node.inputs ?? [];
  const readOnlyRole = node.role === "research" || node.role === "design" ? node.role : undefined;
  const shortSha = node.commitSha !== null ? node.commitSha.slice(0, 7) : undefined;
  const hasMeta =
    artifacts.length > 0 ||
    isQa ||
    readOnlyRole !== undefined ||
    node.origin === "fix" ||
    node.rounds > 0 ||
    liveDuration ||
    staticDuration !== undefined ||
    shortSha !== undefined;

  return (
    <li data-slot="loop-graph-node" data-status={node.status} data-id={node.id}>
      <div data-slot="loop-graph-node-head">
        <button
          type="button"
          data-slot="loop-graph-toggle"
          aria-expanded={open}
          aria-label={t(open ? "loop.graph.collapse" : "loop.graph.expand", { title: node.title })}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
          <span data-slot="loop-graph-node-title">{node.title}</span>
        </button>
        <span data-slot="loop-graph-status" data-status={node.status}>
          <span data-slot="loop-graph-dot" aria-hidden="true" />
          {t(`loop.graph.status.${node.status}`)}
        </span>
        <span data-slot="loop-graph-role" data-role={role}>
          {t(`loop.graph.role.${role}`)}
        </span>
        {node.verdict != null ? (
          <span data-slot="loop-graph-verdict" data-verdict={node.verdict}>
            {t(`loop.graph.verdict.${node.verdict}`)}
            {verifiedRef !== null ? (
              <code
                data-slot="loop-graph-verdict-ref"
                title={t("loop.graph.verifiedVersion", { ref: verifiedRef })}
              >
                @{verifiedRef.slice(0, 7)}
              </code>
            ) : null}
          </span>
        ) : null}
      </div>

      {hasMeta ? (
        <div data-slot="loop-graph-meta">
          {isQa ? <span data-slot="loop-graph-tag">{t("loop.graph.qaSession")}</span> : null}
          {readOnlyRole ? (
            <span data-slot="loop-graph-tag">{t(`loop.graph.${readOnlyRole}Session`)}</span>
          ) : null}
          {node.origin === "fix" && !isQa ? (
            <span data-slot="loop-graph-tag">{t("loop.graph.fix")}</span>
          ) : null}
          {node.rounds > 0 ? <span>{t("loop.run.round", { count: node.rounds })}</span> : null}
          {liveDuration && node.startedAt !== null ? (
            <LiveNodeDuration startedAt={node.startedAt} />
          ) : staticDuration !== undefined ? (
            <span>{staticDuration}</span>
          ) : null}
          {shortSha !== undefined ? (
            <code data-slot="loop-graph-sha" title={`${t("loop.graph.commit")}: ${node.commitSha}`}>
              {shortSha}
            </code>
          ) : null}
          {artifacts
            .filter((a) => !(a.kind === "commit" && a.ref === node.commitSha))
            .map((a) => (
              <span key={`${a.kind}:${a.label}:${a.ref ?? ""}`} data-slot="loop-graph-chip">
                {t(`loop.graph.artifact.${a.kind}`)}
              </span>
            ))}
        </div>
      ) : null}

      {open ? (
        <dl data-slot="loop-graph-detail">
          {(
            [
              ["goal", node.goal],
              ["summary", node.summary],
              ["report", node.report ?? null],
              ["lastError", node.lastError],
            ] as const
          ).map(([name, text]) =>
            text ? (
              <GraphField key={name} name={name} label={t(`loop.graph.${name}`)}>
                {text}
              </GraphField>
            ) : null,
          )}
          {inputs.length > 0 ? (
            <GraphField name="inputs" label={t("loop.graph.inputs")}>
              <ul data-slot="loop-graph-mono-list">
                {inputs.map((input) => (
                  <li key={`${input.fromNodeId}:${input.kind}:${input.label}`}>
                    {t("loop.graph.inputFrom", {
                      title: titleById.get(input.fromNodeId) ?? input.fromNodeId,
                      kind: t(`loop.graph.artifact.${input.kind}`),
                      label: input.label,
                    })}
                  </li>
                ))}
              </ul>
            </GraphField>
          ) : null}
          {artifacts.length > 0 ? (
            <GraphField name="artifacts" label={t("loop.graph.artifacts")}>
              <ul data-slot="loop-graph-mono-list">
                {artifacts.map((a) => (
                  <li key={`${a.kind}:${a.label}:${a.ref ?? ""}`}>
                    <ArtifactItem artifact={a} />
                  </li>
                ))}
              </ul>
            </GraphField>
          ) : null}
          {node.dependsOn.length > 0 ? (
            <GraphField name="dependsOn" label={t("loop.graph.dependsOn")}>
              {node.dependsOn.map((id) => titleById.get(id) ?? id).join(", ")}
            </GraphField>
          ) : null}
          {(["filesHint", "verify"] as const).map((field) =>
            node[field].length > 0 ? (
              <GraphField key={field} name={field} label={t(`loop.graph.${field}`)}>
                <ul data-slot="loop-graph-mono-list">
                  {keyedStrings(node[field]).map(({ key, item }) => (
                    <li key={key}>{item}</li>
                  ))}
                </ul>
              </GraphField>
            ) : null,
          )}
        </dl>
      ) : null}

      {node.sessionId !== null || stuck || editable ? (
        <div data-slot="loop-graph-node-actions">
          {node.sessionId !== null ? (
            <Button
              data-variant="ghost"
              data-kind="loop-graph-open"
              aria-label={t("loop.graph.openSessionLabel", { title: node.title })}
              onClick={() => onOpen(node)}
            >
              {t("loop.graph.openSession")}
            </Button>
          ) : null}
          {(
            [
              stuck ? (["retry_node", "retry", () => onRetry(node)] as const) : null,
              stuck ? (["skip_node", "skip", () => onSkip(node)] as const) : null,
              editable ? (["edit_node", "edit", () => onEdit(node)] as const) : null,
            ] as const
          ).map((entry) =>
            entry ? (
              <Button
                key={entry[0]}
                data-variant="outline"
                data-kind={`loop-graph-${entry[0]}`}
                disabled={busy}
                aria-label={t(`loop.graph.${entry[1]}Label`, { title: node.title })}
                onClick={() => entry[2]()}
              >
                {t(`loop.graph.${entry[1]}`)}
              </Button>
            ) : null,
          )}
        </div>
      ) : null}

      {sessionMissing && node.sessionId !== null ? (
        <p data-slot="loop-problem" role="alert">
          {t("loop.graph.sessionMissing")}
        </p>
      ) : null}
    </li>
  );
}

type EditState = {
  node: LoopGraphNode;
  title: string;
  goal: string;
  verify: string;
  problem?: string | undefined;
};

export function ExecutionGraph({
  projectKey,
  identifier,
  graph,
  onChanged,
  onJoin,
  onOpenSession,
}: {
  projectKey: string;
  identifier: string;
  graph: LoopGraph;
  onChanged: () => void;
  onJoin: () => void;
  onOpenSession?: ((sessionId: string, title?: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LoopActFailure | undefined>();
  const [missingSessionNodeId, setMissingSessionNodeId] = useState<string | undefined>();
  const [skipping, setSkipping] = useState<LoopGraphNode | undefined>();
  const [edit, setEdit] = useState<EditState | undefined>();
  const viewed = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (viewed.current === identifier) return;
    viewed.current = identifier;
    store.track("loop_graph_viewed", {
      node_count: graph.nodes.length,
      source: sourceWord(graph.source),
    });
  }, [store, identifier, graph.nodes.length, graph.source]);

  useEffect(() => {
    void identifier;
    setFailure(undefined);
    setMissingSessionNodeId(undefined);
    setSkipping(undefined);
    setEdit(undefined);
  }, [identifier]);

  const act = async (
    node: LoopGraphNode,
    action: LoopGraphNodeAction,
    edits?: LoopGraphNodeEdits,
  ): Promise<LoopActFailure | undefined> => {
    setBusy(true);
    setFailure(undefined);
    setMissingSessionNodeId(undefined);
    const result = await store.actOnLoopGraph(projectKey, identifier, node.id, action, edits);
    setBusy(false);
    if (result.kind === "ok") {
      onChanged();
      return undefined;
    }
    if (action === "retry_node") setFailure(result.reason);
    return result.reason;
  };

  const trimmedTitle = edit?.title.trim() ?? "";
  const trimmedGoal = edit?.goal.trim() ?? "";
  const parsedVerify = (edit?.verify ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const verifyOptional = edit?.node.role === "research" || edit?.node.role === "design";
  const changedEdits: LoopGraphNodeEdits = {};
  if (edit !== undefined) {
    if (trimmedTitle !== edit.node.title) changedEdits.title = trimmedTitle;
    if (trimmedGoal !== edit.node.goal) changedEdits.goal = trimmedGoal;
    if (
      parsedVerify.length !== edit.node.verify.length ||
      parsedVerify.some((l, i) => l !== edit.node.verify[i])
    )
      changedEdits.verify = parsedVerify;
  }
  const editReady =
    trimmedTitle !== "" &&
    trimmedTitle.length <= NODE_TITLE_MAX &&
    trimmedGoal !== "" &&
    trimmedGoal.length <= NODE_GOAL_MAX &&
    (parsedVerify.length > 0 || verifyOptional) &&
    parsedVerify.length <= NODE_VERIFY_MAX &&
    parsedVerify.every((l) => l.length <= NODE_VERIFY_LINE_MAX) &&
    Object.keys(changedEdits).length > 0;

  const ordered = [...graph.nodes].sort((a, b) => a.position - b.position);
  const titleById = new Map(ordered.map((n) => [n.id, n.title]));
  const passed = graph.nodes.filter((n) => n.status === "passed").length;

  return (
    <section data-slot="loop-detail-section" data-kind="loop-graph">
      <header data-slot="loop-detail-section-head">
        <h4>{t("loop.graph.title")}</h4>
        <span data-slot="loop-column-count">
          {t("loop.graph.progress", { passed, total: graph.nodes.length })}
        </span>
      </header>
      <ol data-slot="loop-graph-list">
        {ordered.map((node) => (
          <GraphNode
            key={node.id}
            node={node}
            titleById={titleById}
            busy={busy}
            sessionMissing={missingSessionNodeId === node.id}
            onRetry={(n) => void act(n, "retry_node")}
            onSkip={setSkipping}
            onEdit={(n) =>
              setEdit({ node: n, title: n.title, goal: n.goal, verify: n.verify.join("\n") })
            }
            onOpen={(n) => {
              if (n.sessionId === null) return;
              store.track("loop_graph_node_opened", {
                status: n.status,
                origin: originWord(n, graph.source),
                role: n.role ?? "dev",
              });
              if (store.joinLoopSession(n.sessionId)) {
                setMissingSessionNodeId(undefined);
                onJoin();
              } else if (onOpenSession !== undefined) {
                setMissingSessionNodeId(undefined);
                onOpenSession(n.sessionId, n.title);
              } else setMissingSessionNodeId(n.id);
            }}
          />
        ))}
      </ol>
      {failure !== undefined ? (
        <p data-slot="loop-problem" data-kind="loop-graph-failure" role="alert">
          {t(`loop.fail.${failure}`)}
        </p>
      ) : null}
      {skipping !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setSkipping(undefined)}
          title={t("loop.graph.skipTitle")}
          description={t("loop.graph.skipBody")}
          detail={skipping.title}
          confirmLabel={t("loop.graph.skipConfirm")}
          destructive
          onConfirm={async () => {
            const reason = await act(skipping, "skip_node");
            return reason !== undefined ? t(`loop.fail.${reason}`) : undefined;
          }}
        />
      ) : null}
      {edit !== undefined ? (
        <FormDialog
          open
          kind="loop-graph-edit"
          title={t("loop.graph.editTitle")}
          description={t("loop.graph.editBody")}
          ready={editReady}
          submitLabel={t("loop.graph.save")}
          problem={edit.problem}
          onSubmit={async () => {
            if (!editReady) return false;
            setEdit((s) => (s ? { ...s, problem: undefined } : s));
            const reason = await act(edit.node, "edit_node", changedEdits);
            if (reason !== undefined) {
              setEdit((s) => (s ? { ...s, problem: t(`loop.fail.${reason}`) } : s));
              return false;
            }
            return true;
          }}
          onClose={() => setEdit(undefined)}
        >
          <TextField
            name="title"
            label={t("loop.graph.nodeTitle")}
            autoFocus
            maxLength={NODE_TITLE_MAX}
            value={edit.title}
            onChange={(e) => {
              const title = e.currentTarget.value;
              setEdit((s) => (s ? { ...s, title } : s));
            }}
          />
          <AreaField
            name="goal"
            label={t("loop.graph.goal")}
            rows={3}
            maxLength={NODE_GOAL_MAX}
            value={edit.goal}
            onChange={(e) => {
              const goal = e.currentTarget.value;
              setEdit((s) => (s ? { ...s, goal } : s));
            }}
          />
          <AreaField
            name="verify"
            label={t("loop.graph.verify")}
            kind="loop-graph-verify"
            hint={t("loop.graph.verifyHint")}
            rows={3}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            value={edit.verify}
            onChange={(e) => {
              const verify = e.currentTarget.value;
              setEdit((s) => (s ? { ...s, verify } : s));
            }}
          />
        </FormDialog>
      ) : null}
    </section>
  );
}
