import type * as P from "@cycle/protocol/loop";
import type { TicketDocumentsPort } from "./ports/documents.ts";

export const ARTIFACT_DOCS_MAX_BYTES = 200 * 1024;
export const ARTIFACT_DOCS_UPDATED_EVENT = "artifact_docs_updated";

export type ArtifactDoc = {
  documentId: string;
  title: string;
  version: number;
  content: string;
  updatedAfterPin?: boolean | undefined;
  latestVersion?: number | undefined;
};

export type UpdatedArtifactDoc = {
  documentId: string;
  title: string;
  pinnedVersion: number;
  latestVersion: number;
};

export type ArtifactDocsLoadResult =
  | {
      ok: true;
      docs: ArtifactDoc[];
      updatedAfterPin: UpdatedArtifactDoc[];
      note?: string;
    }
  | {
      ok: false;
      reason: string;
    };

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes}B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)}KB`;
};

const formatReadError = (err: unknown): string => {
  const raw = (err instanceof Error ? err.message : String(err)).trim().slice(0, 200);
  if (!raw) return "未知错误";
  if (/\b40[13]\b|forbidden|unauthorized|permission/i.test(raw)) return `没有权限（${raw}）`;
  if (/\b404\b|not found|deleted|missing/i.test(raw)) return `文档或版本不存在/已被删除（${raw}）`;
  if (/econn|enotfound|fetch|network|timeout|timed out|\b5\d\d\b|unavailable/i.test(raw))
    return `网关不可用（${raw}）`;
  return raw;
};

export const formatUpdatedAfterPinNote = (updated: readonly UpdatedArtifactDoc[]): string => {
  const items = updated
    .map((d) => `「${d.title}」（钉住 v${d.pinnedVersion}，最新 v${d.latestVersion}）`)
    .join("、");
  return `文档有更新但未采用，继续按排产时钉住的版本执行：${items}`;
};

export type ArtifactDocUpdatedEventData = {
  note: string;
  count: number;
  docs: string;
};

export const formatArtifactDocUpdatedEvent = (
  updated: readonly UpdatedArtifactDoc[],
): ArtifactDocUpdatedEventData => ({
  note: formatUpdatedAfterPinNote(updated),
  count: updated.length,
  docs: updated.map((d) => `${d.title}@v${d.pinnedVersion}->v${d.latestVersion}`).join(", "),
});

export function diffUpdatedArtifactDocs(
  stored: readonly ArtifactDoc[],
  pins: readonly P.LoopTicketDocumentPin[],
): { nextDocs: ArtifactDoc[]; newlyUpdated: UpdatedArtifactDoc[] } {
  const byId = new Map(pins.map((p) => [p.documentId, p]));
  const newlyUpdated: UpdatedArtifactDoc[] = [];
  const nextDocs = stored.map((doc) => {
    const pin = byId.get(doc.documentId);
    if (!pin) return doc;
    const notedVersion = doc.latestVersion ?? doc.version;
    const hasNewer =
      (pin.updatedAfterPin || pin.latestVersion > doc.version) && pin.latestVersion > notedVersion;
    if (!hasNewer) return doc;
    newlyUpdated.push({
      documentId: doc.documentId,
      title: doc.title,
      pinnedVersion: doc.version,
      latestVersion: pin.latestVersion,
    });
    return { ...doc, updatedAfterPin: true, latestVersion: pin.latestVersion };
  });
  return { nextDocs, newlyUpdated };
}

export async function loadTicketArtifactDocs(
  port: TicketDocumentsPort,
  projectKey: string,
  ticketKey: string,
  maxBytes = ARTIFACT_DOCS_MAX_BYTES,
): Promise<ArtifactDocsLoadResult> {
  let pins: P.LoopTicketDocumentPin[];
  try {
    pins = await port.listTicketDocumentPins(projectKey, ticketKey);
  } catch (err) {
    return { ok: false, reason: `读取工单钉住文档列表失败：${formatReadError(err)}` };
  }
  if (pins.length === 0) return { ok: true, docs: [], updatedAfterPin: [] };

  const docs: ArtifactDoc[] = [];
  const updatedAfterPin: UpdatedArtifactDoc[] = [];
  let totalBytes = 0;

  for (const pin of pins) {
    let res: P.LoopTicketDocumentContentResult;
    try {
      res = await port.readTicketDocumentContent(
        projectKey,
        ticketKey,
        pin.documentId,
        pin.pinnedVersion,
      );
    } catch (err) {
      return {
        ok: false,
        reason: `无法读取钉住的文档「${pin.path}」（v${pin.pinnedVersion}）：${formatReadError(err)}`,
      };
    }
    const title = res.document.path || pin.path;
    if (res.encoding !== "utf8") {
      return {
        ok: false,
        reason: `无法读取钉住的文档「${title}」（v${pin.pinnedVersion}）：文档内容不是 UTF-8 文本`,
      };
    }
    if (res.version.version !== pin.pinnedVersion) {
      return {
        ok: false,
        reason: `无法读取钉住的文档「${title}」（v${pin.pinnedVersion}）：返回版本为 v${res.version.version}，与钉住版本不符`,
      };
    }
    const docBytes = Buffer.byteLength(res.content, "utf8");
    if (totalBytes + docBytes > maxBytes) {
      const limitLabel = `${Math.round(maxBytes / 1024)}KB`;
      return {
        ok: false,
        reason: `钉住的文档合计超过 ${limitLabel} 上限：文档「${title}」（v${pin.pinnedVersion}，${formatSize(docBytes)}）放不下（加入后合计 ${formatSize(totalBytes + docBytes)}），请精简后再试`,
      };
    }
    totalBytes += docBytes;
    const isUpdated = res.pin.updatedAfterPin || pin.updatedAfterPin;
    const latestVersion = Math.max(res.pin.latestVersion, pin.latestVersion);
    if (isUpdated) {
      updatedAfterPin.push({
        documentId: pin.documentId,
        title,
        pinnedVersion: pin.pinnedVersion,
        latestVersion,
      });
    }
    docs.push({
      documentId: pin.documentId,
      title,
      version: pin.pinnedVersion,
      content: res.content,
      ...(isUpdated ? { updatedAfterPin: true, latestVersion } : {}),
    });
  }

  return {
    ok: true,
    docs,
    updatedAfterPin,
    ...(updatedAfterPin.length > 0 ? { note: formatUpdatedAfterPinNote(updatedAfterPin) } : {}),
  };
}
