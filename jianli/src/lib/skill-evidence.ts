import type { MatchReport, ReportEvidence, ReportItem } from "./api/domain";
import { skillDisplayName, skillIdentity, panoramaStatus, type SkillContext } from "./skill-panorama";
import { reportVersionHref, skillPracticeOrigin } from "./report-navigation";
import { sourceLocationId } from "./source-label";
import { sourceLimit } from "./source-limits";

type Citation = { source: ReportEvidence; index: number };
export type SkillExcerpt = {
  source: ReportEvidence;
  reference: boolean;
  partial: boolean;
  citations: Citation[];
};

/** The report reader resolves a numbered fragment to its first occurrence.
 * Use it only when every occurrence belongs to this exact excerpt and
 * requirement. Unnumbered records keep their original one-based positions. */
export function skillExcerptLinks(row: SkillExcerpt, item: ReportItem, reportItems: ReportItem[]) {
  const groups = new Map<string, Citation[]>();
  for (const citation of row.citations) {
    const anchor = sourceLocationId(item.requirementId, citation.source, citation.index);
    const entries = groups.get(anchor) ?? [];
    entries.push(citation);
    groups.set(anchor, entries);
  }
  return [...groups].map(([anchor, entries]) => {
    const id = entries[0].source.citationId;
    const ambiguous = !!id && reportItems.some(other => other.evidenceList?.some((source, index) =>
      source.citationId === id && (other !== item || !entries.some(entry => entry.index === index))));
    return { anchor: ambiguous ? `requirement-${item.requirementId}` : anchor, ambiguous, entries };
  });
}

/** Only the selected requirement owns these sources. A saved citation ID can
 * repeat, and the source IDs belong to the individual records, not the text. */
export function skillEvidence(context: Pick<SkillContext, "item" | "materials" | "evidenceContextVersion">) {
  const sources = context.item.evidenceList ?? [];
  const files = new Map<string, Map<string, SkillExcerpt>>();
  const notices = new Set<string>();
  const unavailable = new Map<string, number>();
  sources.forEach((source, index) => {
    // Keep the original citation ordinal. A different skill's excerpt is not a fallback.
    const skill = skillIdentity(context.item.skill ?? "").key;
    const sourceSkill = skillIdentity(source.skill ?? "").key;
    if (skill && (sourceSkill ? sourceSkill !== skill :
        (context.item.finalScore ?? 0) > 0 && !source.snippet?.toLowerCase().includes(skill))) {
      const label = "引用与当前技能不一致";
      unavailable.set(label, (unavailable.get(label) ?? 0) + 1);
      return;
    }
    const limit = sourceLimit(context, source);
    if (limit?.readable === false) {
      unavailable.set(limit.label, (unavailable.get(limit.label) ?? 0) + 1);
      return;
    }
    const material = context.materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
    const reference = source.provenance === "reference" || material?.materialRole === "reference";
    const identified = material && source.projectVersionId?.trim() && source.projectFileId?.trim()
      && source.filePath?.trim() && source.contentHash?.trim()
      && Number.isSafeInteger(source.lineStart) && Number.isSafeInteger(source.lineEnd);
    // Never group a historical source by a display name, a path suffix or its text alone.
    const fileKey = identified
      ? JSON.stringify([source.projectVersionId, source.projectFileId, source.filePath, source.contentHash])
      : `unverified-${index}`;
    const excerpts = files.get(fileKey) ?? new Map<string, SkillExcerpt>();
    files.set(fileKey, excerpts);
    const key = JSON.stringify([source.lineStart, source.lineEnd, source.snippet, source.provenance,
      source.contextComplete, source.unitComplete, source.truncatedLines, source.contextNote]);
    const previous = excerpts.get(key);
    if (previous) {
      previous.citations.push({ source, index });
      return;
    }
    const partial = (source.unitComplete ?? source.contextComplete) === false || (source.truncatedLines ?? 0) > 0;
    excerpts.set(key, { source, reference, partial, citations: [{ source, index }] });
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

export function needsSkillReview(context: SkillContext) {
  const { item } = context;
  if (!(typeof item.finalScore === "number" && item.finalScore > 0)) return false;
  if (item.verdict === "claimed_only" && item.claimText?.trim()) return false;
  return !skillEvidence(context).rows.some(row => !row.reference);
}

/** Resolve against the immutable report. Interview evidence can omit unreadable
 * rows, so its indices cannot identify the drawer's original citation. */
export function skillPracticeTarget(report: MatchReport, ownerId: string, origin: string) {
  if (!ownerId || report.candidateId !== ownerId || !skillPracticeOrigin(origin, report.id)) return null;
  const params = new URLSearchParams(origin.slice("/skills?".length));
  const matches = report.items.filter(item => item.requirementId === params.get("requirement"));
  if (matches.length !== 1) return null;
  const [item] = matches;
  const skill = skillDisplayName(item.skill || "");
  if (skill.toLowerCase() !== params.get("skill") || (params.has("filter") && panoramaStatus(item.verdict) !== params.get("filter"))) return null;

  let anchor = `requirement-${item.requirementId}`;
  if (params.has("source")) {
    const index = Number(params.get("source")) - 1;
    const { rows } = skillEvidence({ item, materials: report.materials, evidenceContextVersion: report.evidenceContextVersion });
    const row = rows.find(row => row.citations.some(entry => entry.index === index));
    const link = row && skillExcerptLinks(row, item, report.items).find(group => group.entries.some(entry => entry.index === index));
    if (!link) return null;
    anchor = link.anchor;
  }
  const hash = "#" + encodeURIComponent(anchor);
  return {
    origin, hash, reportId: report.id, jobId: report.jobId, requirementId: item.requirementId,
    reportHref: reportVersionHref(report.id, origin, hash),
  };
}
