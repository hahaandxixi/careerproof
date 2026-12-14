import type { MatchReport, ReportItem } from "./api/domain.ts";
import { evidenceWorkspace } from "./evidence-workspace";
import { sourceLocationId } from "./source-label";
import { sourceLimit } from "./source-limits";

// A citation ID can be shared by different excerpts. Keep the original row
// index and resolve version, file and lines only from this report's snapshot.
export function reportMaterialAnchor(item: Pick<ReportItem, "requirementId">, index: number) {
  return `report-materials/${encodeURIComponent(item.requirementId)}/${index + 1}`;
}

export function reportMaterialSource(
  report: Pick<MatchReport, "materials" | "evidenceContextVersion">,
  item: Pick<ReportItem, "requirementId" | "evidenceList">,
  index: number,
) {
  const source = item.evidenceList[index];
  if (!source?.projectFileId?.trim() || !source.projectVersionId ||
    !Number.isSafeInteger(source.lineStart) || !Number.isSafeInteger(source.lineEnd) ||
    sourceLimit(report, source)?.readable === false) return null;
  const material = report.materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
  if (!material) return null;
  return {
    targetId: reportMaterialAnchor(item, index),
    requirementId: item.requirementId, material, fileId: source.projectFileId,
    lineStart: source.lineStart, lineEnd: source.lineEnd,
    reference: source.provenance === "reference" || material.materialRole === "reference",
  };
}

export function reportMaterialExcerpt(report: MatchReport, anchor: string) {
  const match = /^report-materials\/(.+)\/([1-9]\d*)$/.exec(anchor);
  if (!match) return null;
  const item = report.items.find(entry => entry.requirementId === match[1]);
  const index = Number(match[2]) - 1;
  const source = item?.evidenceList[index];
  if (!item || !source || !Number.isSafeInteger(source.lineStart) || !Number.isSafeInteger(source.lineEnd) ||
    sourceLimit(report, source)?.readable === false) return null;
  return { item, index, source };
}

export function reportMaterialTarget(report: MatchReport, anchor: string) {
  const excerpt = reportMaterialExcerpt(report, anchor);
  return excerpt ? reportMaterialSource(report, excerpt.item, excerpt.index) : null;
}

// Never guess which of two identically numbered citations a legacy link meant.
export function legacyMaterialAnchor(report: MatchReport, anchor: string) {
  if (!anchor.startsWith("citation-") && !anchor.startsWith("rule-source-")) return null;
  const matches = report.items.flatMap(item => item.evidenceList.flatMap((source, index) =>
    sourceLocationId(item.requirementId, source, index) === anchor ? [reportMaterialAnchor(item, index)] : []));
  return matches.length === 1 ? matches[0] : "report-materials/unavailable";
}

/** Reading order follows the existing saved-evidence priority, never a new score. */
export function initialReportRequirement(items: ReportItem[]): string | null {
  const state = evidenceWorkspace(items);
  return state.priorities[0]?.requirementId ?? state.other[0]?.requirementId ?? items[0]?.requirementId ?? null;
}

export function reportAnchorId(hash: string): string | null {
  if (!hash.startsWith("#") || hash.length < 2) return null;
  try { return decodeURIComponent(hash.slice(1)); } catch { return null; }
}

/** Match saved identities exactly; citation IDs need not encode a requirement index. */
export function requirementForReportAnchor(items: ReportItem[], anchor: string | null): string | null {
  if (!anchor) return null;
  return items.find(item =>
    anchor === `requirement-${item.requirementId}` || anchor === `supplement-${item.requirementId}` || anchor === `growth-${item.requirementId}` || anchor === `judgement-${item.requirementId}` ||
    item.evidenceList.some((source, index) => anchor === sourceLocationId(item.requirementId, source, index))
  )?.requirementId ?? null;
}

export function reportEntryRequirement(items: ReportItem[], hash: string, search = ""): string | null {
  const linked = requirementForReportAnchor(items, reportAnchorId(hash));
  if (linked) return linked;
  const params = new URLSearchParams(search);
  // A report section changes the panel, not the saved requirement. Only an
  // exact requirement or citation fragment can override the selection.
  const selected = params.get("requirement") ?? (hash ? null : params.get("enterpriseReply"));
  return items.some(item => item.requirementId === selected) ? selected : null;
}

type ReadingBounds = { top: number; height: number };

export function requirementReadingScroll(headingTop: number, judgment: ReadingBounds, source: ReadingBounds, viewportTop: number, viewportBottom: number): number {
  const height = viewportBottom - viewportTop;
  if (height <= 0) return 0;

  const first = judgment.height > 0 ? judgment : source;
  const previewEnd = ({ top, height }: ReadingBounds) => top + Math.min(height, 160);
  const firstEnd = previewEnd(first);
  const start = firstEnd - headingTop <= height ? headingTop : first.top;
  // Show the start of the source alongside the judgment when both fit. For a
  // long explanation, keep its start in view and let the reader continue below.
  const sourceEnd = previewEnd(source);
  const end = sourceEnd - start <= height ? Math.max(firstEnd, sourceEnd) : firstEnd;
  if (start < viewportTop) return start - viewportTop;
  return Math.max(0, Math.min(end, start + height) - viewportBottom);
}
