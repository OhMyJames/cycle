import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { useContext, useMemo } from "react";
import { targetInFiles } from "../file-reference.ts";
import { agentPathInFolder } from "../files-view.ts";
import { type Finding, type Review, reviewTally, type ToolItem } from "../model/index.ts";
import { useI18n } from "./i18n.tsx";
import { type FileLinks, FileLinksContext, Markdown } from "./markdown.tsx";
import { useScopedArtifactDir, useScopedFilesRoot } from "./session-scope.tsx";
import { useAppStore } from "./store-context.tsx";

export function ReviewCard({ tool, review }: { tool: ToolItem; review: Review }) {
  const { t } = useI18n();
  const tally = reviewTally(review);
  const parts =
    tally.total === 0
      ? [t("review.none")]
      : [
          t("review.count", { count: tally.total }),
          ...(tally.confirmed > 0 ? [t("review.confirmed", { count: tally.confirmed })] : []),
          ...(tally.plausible > 0 ? [t("review.plausible", { count: tally.plausible })] : []),
          ...(tally.fixed > 0 ? [t("review.fixed", { count: tally.fixed })] : []),
        ];
  return (
    <section data-kind="review" data-item-id={tool.id} aria-label={t("review.title")}>
      <header data-slot="review-head">
        <h3 data-slot="review-title">{t("review.title")}</h3>
        <span data-slot="review-tally">{parts.join(" · ")}</span>
      </header>
      {review.prose !== undefined ? <ReviewProse text={review.prose} /> : null}
      {review.findings.length > 0 ? (
        <ol data-slot="review-findings" aria-label={t("review.findings")}>
          {review.findings
            .map((finding, at) => ({ finding, key: `${at}:${finding.file}` }))
            .map(({ finding, key }) => (
              <FindingRow key={key} finding={finding} />
            ))}
        </ol>
      ) : null}
    </section>
  );
}

function ReviewProse({ text }: { text: string }) {
  const store = useAppStore();
  const links = useContext(FileLinksContext);
  const reviewLinks = useMemo<FileLinks | undefined>(
    () =>
      links === undefined
        ? undefined
        : {
            root: links.root,
            artifactDir: links.artifactDir,
            open: (file) => {
              const folder = file.folder === true;
              store.showInFiles(file.path, {
                folder,
                line: file.line,
                end: file.end,
                scope: file.scope,
              });
              store.track("file_shown_from_conversation", {
                target: folder ? "folder" : "file",
                from: "review",
                line: file.line !== undefined,
                ...(file.scope === "artifact" ? { scope: "artifact" } : {}),
              });
            },
          },
    [links, store],
  );
  return (
    <div data-slot="review-prose">
      <div data-slot="message" data-role="agent">
        <FileLinksContext.Provider value={reviewLinks}>
          <Markdown text={text} />
        </FileLinksContext.Provider>
      </div>
    </div>
  );
}

const placeOf = (finding: Finding): string =>
  finding.line !== undefined ? `${finding.file}:${finding.line}` : finding.file;

const findingInFiles = (
  file: string,
  root: string | undefined,
  artifactDir: string | undefined,
) => {
  if (root === undefined) return undefined;
  const inCwd = agentPathInFolder(file, root);
  if (inCwd !== undefined) return { path: inCwd, scope: undefined };
  if (file.includes("\\") || /^[a-zA-Z]:/.test(file)) return undefined;
  return targetInFiles(file, root, artifactDir);
};

function FindingRow({ finding }: { finding: Finding }) {
  const { t } = useI18n();
  const store = useAppStore();
  const filesRoot = useScopedFilesRoot();
  const artifactDir = useScopedArtifactDir();
  const inFiles = findingInFiles(finding.file, filesRoot, artifactDir);
  const place = placeOf(finding);
  return (
    <li data-slot="review-finding" data-verdict={finding.verdict} data-outcome={finding.outcome}>
      <Collapsible data-kind="review-finding">
        <CollapsibleTrigger>
          {finding.verdict !== undefined ? (
            <span data-slot="review-tag" data-verdict={finding.verdict}>
              {t(`review.verdict.${finding.verdict}`)}
            </span>
          ) : null}
          {finding.outcome !== undefined ? (
            <span data-slot="review-tag" data-outcome={finding.outcome}>
              {t(`review.outcome.${finding.outcome}`)}
            </span>
          ) : null}
          <span data-slot="review-summary" title={finding.short ?? finding.summary}>
            {finding.short ?? finding.summary}
          </span>
        </CollapsibleTrigger>
        <div data-slot="review-place">
          {inFiles !== undefined ? (
            <button
              type="button"
              data-slot="review-file"
              aria-label={t("review.open", { file: place })}
              title={place}
              onClick={() => {
                store.showInFiles(inFiles.path, { line: finding.line, scope: inFiles.scope });
                store.track("file_shown_from_conversation", {
                  target: "file",
                  from: "review",
                  line: finding.line !== undefined,
                  ...(inFiles.scope === "artifact" ? { scope: "artifact" } : {}),
                });
              }}
            >
              {place}
            </button>
          ) : (
            <span data-slot="review-file" title={place}>
              {place}
            </span>
          )}
          {finding.category !== undefined ? (
            <span data-slot="review-category">{finding.category}</span>
          ) : null}
        </div>
        <CollapsiblePanel>
          {finding.short !== undefined ? (
            <section data-slot="review-part" aria-label={t("review.issue")}>
              <h4 data-slot="tool-block-label">{t("review.issue")}</h4>
              <p>{finding.summary}</p>
            </section>
          ) : null}
          <section data-slot="review-part" aria-label={t("review.scenario")}>
            <h4 data-slot="tool-block-label">{t("review.scenario")}</h4>
            <p>{finding.scenario}</p>
          </section>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}
