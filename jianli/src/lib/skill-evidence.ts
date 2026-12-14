import type { ReportEvidence } from "./api/domain";
import type { SkillContext } from "./skill-panorama";
import { reportMaterialAnchor } from "./report-reader";
import { sourceLimit } from "./source-limits";

type Citation = { source: ReportEvidence; index: number; materialTarget: string; label: string };
export type SkillExcerpt = {
  source: ReportEvidence;
  reference: boolean;
  partial: boolean;
  citations: Citation[];
};

/** Only the selected requirement owns these sources. A saved citation ID can
 * repeat, and the source IDs belong to the individual records, not the text. */
export function skillEvidence(context: SkillContext) {
  const sources = context.item.evidenceList ?? [];
  const files = new Map<string, Map<string, SkillExcerpt>>();
  const notices = new Set<string>();
  const unavailable = new Map<string, number>();
  sources.forEach((source, index) => {
    const limit = sourceLimit(context, source);
    if (limit?.readable === false || !Number.isSafeInteger(source.lineStart) || !Number.isSafeInteger(source.lineEnd)) {
      const reason = limit?.readable === false ? limit.label : "来源暂不可读";
      unavailable.set(reason, (unavailable.get(reason) ?? 0) + 1);
      return;
    }
    const material = context.materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
    const reference = source.provenance === "reference" || material?.materialRole === "reference";
    const identified = material && source.projectVersionId?.trim() && source.projectFileId?.trim()
      && source.filePath?.trim() && source.contentHash?.trim();
    // Never group a historical source by a display name, a path suffix or its text alone.
    const fileKey = identified
      ? JSON.stringify([source.projectVersionId, source.projectFileId, source.filePath, source.contentHash])
      : `unverified-${index}`;
    const excerpts = files.get(fileKey) ?? new Map<string, SkillExcerpt>();
    files.set(fileKey, excerpts);
    const key = JSON.stringify([source.lineStart, source.lineEnd, source.snippet, source.provenance,
      source.contextComplete, source.unitComplete, source.truncatedLines, source.contextNote]);
    // The reader also resolves legacy excerpts with no file ID against this saved row.
    const citation = {
      source, index, materialTarget: reportMaterialAnchor(context.item, index),
      label: material && source.projectFileId?.trim() ? "查看原文" : "查看摘录",
    };
    const previous = excerpts.get(key);
    if (previous) {
      previous.citations.push(citation);
      return;
    }
    const partial = (source.unitComplete ?? source.contextComplete) === false || (source.truncatedLines ?? 0) > 0;
    excerpts.set(key, { source, reference, partial, citations: [citation] });
    if (limit) notices.add(limit.label);
    if (partial) notices.add(source.contextNote || "来源上下文不完整，请核对原报告。");
  });

  // The report saves the strongest evidence first. Prefer the applicant's
  // readable work over reference material, keeping the saved order within each.
  const rows = [...files.values()].flatMap(file => [...file.values()]);
  const first = rows.find(row => !row.reference) ?? rows[0];
  const version = first?.source.projectVersionId;
  const material = version && rows.every(row => row.source.projectVersionId === version)
    ? context.materials.find(m => m.kind === "project" && m.id === version) : undefined;
  return { first, rows, material, sourceCount: sources.length, notices, unavailable };
}
