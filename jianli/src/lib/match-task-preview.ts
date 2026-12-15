import type { AnalysisTask } from "./api/client";
import type { MatchReport, ReportItem } from "./api/domain";
import { taskUsedExternalAI } from "./analysis-status";
import { adoptedReportExplanation } from "./report-workspace";
import { invalidNarrativeCitations } from "./report-citations";
import type { SourceMaterial } from "./source-label";

export type MatchReadingItem = Pick<ReportItem, "requirementId" | "requirementTitle" | "claimText" | "verdict" | "evidenceList" | "aiExplanation" | "aiStatus" | "aiCitationIds">;

export interface MatchPreview {
  jobTitle: string;
  materials: SourceMaterial[];
  items: MatchReadingItem[];
  provider: string | null;
  fallbackUsed: boolean;
}

export type MatchTask = AnalysisTask & { matchPreview?: MatchPreview | null };

export function readingFromReport(report: MatchReport): MatchPreview {
  return {
    jobTitle: report.jobTitle,
    materials: report.materials,
    provider: report.aiProvider,
    fallbackUsed: report.aiFallbackUsed,
    items: report.items.map(item => ({
      ...item,
      aiExplanation: invalidNarrativeCitations(item).length ? null : adoptedReportExplanation(report, item),
    })),
  };
}

export function firstReadingItem(items: MatchReadingItem[]) {
  return items.find(item => item.aiStatus === "validated" && item.aiExplanation && item.evidenceList.length)
    ?? items.find(item => item.evidenceList.length) ?? items[0];
}
/** Only attribute a finding when its accepted explanation points to this run's readable, selected source. */
export function verifiedMatchFinding(preview: MatchPreview, item: MatchReadingItem) {
  if (preview.fallbackUsed !== false || !taskUsedExternalAI(preview.provider, preview.fallbackUsed) || item.aiStatus !== "validated" || !item.aiExplanation?.trim() || !item.aiCitationIds.length) return null;
  if (invalidNarrativeCitations({ ...item, aiInformationGap: null, aiSuggestion: null }).length) return null;
  const cited = item.aiCitationIds.map(id => item.evidenceList.find(source => source.citationId === id));
  if (!cited.every(source => source && source.lineStart > 0 && source.lineEnd >= source.lineStart && source.snippet?.trim()
    && preview.materials.some(material => material.kind === "project" && material.id === source.projectVersionId))) return null;
  const source = cited[0];
  if (!source) return null;
  return { source, text: item.aiExplanation.trim(), provider: preview.provider === "deepseek" ? "DeepSeek" : preview.provider };
}
