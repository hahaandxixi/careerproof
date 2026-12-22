import type { MatchReport, ReportItem } from "./api/domain.ts";
import { sourceContextVerified, validatedGrowthAdvice, validatedItemAdvice } from "./analysis-status";
import { invalidNarrativeCitations } from "./report-citations";
import { effectiveReportStatus, evidenceWorkspace } from "./evidence-workspace";
import { VERDICT_LABELS } from "./verdict-display.js";

export type WorkspaceFilter = "priority" | "all" | "supported" | "gaps" | "other";

/** Reading filters project saved states; they never change a verdict or material. */
export function workspaceRequirements(items: ReportItem[], filter: WorkspaceFilter): ReportItem[] {
  if (filter === "all") return items;
  const state = evidenceWorkspace(items);
  return filter === "priority" ? [...state.priorities, ...state.other] : state[filter];
}

export function initialWorkspaceFilter(items: ReportItem[]): WorkspaceFilter {
  return workspaceRequirements(items, "priority").length ? "priority" : "all";
}

export function filterForRequirement(items: ReportItem[], filter: WorkspaceFilter, id: string): WorkspaceFilter {
  return workspaceRequirements(items, filter).some(item => item.requirementId === id) ? filter : "all";
}

/** Lists up to this size stay complete on first read. */
export const COMPLETE_REQUIREMENT_LIST = 8;

/** Bonus requirements are exactly the ones the job marks as not required.
    Weight never decides this, so a low-weight mandatory requirement stays required. */
export function bonusRequirementIds(job?: { requirements: readonly { id: string; isRequired?: boolean | null }[] } | null) {
  return new Set(job?.requirements.filter(requirement => requirement.isRequired === false).map(requirement => requirement.id));
}

export type RequirementEntry = { item: ReportItem; index: number };

/** Long lists read required first and bonus after. Each entry keeps its authored
    position, so numbers, text and weights never change; an unknown flag counts
    as required. Short lists keep the authored order untouched. */
export function requirementEntries(items: ReportItem[], bonusIds: ReadonlySet<string> = new Set()): RequirementEntry[] {
  const entries = items.map((item, index) => ({ item, index }));
  if (items.length <= COMPLETE_REQUIREMENT_LIST || !bonusIds.size) return entries;
  const bonus = entries.filter(entry => bonusIds.has(entry.item.requirementId));
  return bonus.length ? [...entries.filter(entry => !bonusIds.has(entry.item.requirementId)), ...bonus] : entries;
}

export function workspaceStatusLabel(item: ReportItem): string {
  const status = effectiveReportStatus(item);
  if (status === "rejected") return "本人已驳回 · 需复核";
  if (status === "corrected") return "本人标记修正 · 需复核";
  if (status === "not_evaluated") return "尚未评估";
  return status === "unknown" ? "暂无判断" : VERDICT_LABELS[status];
}

/** Use the same saved judgment for comparison rows, supplement cards and copied guidance. */
export function applicantRequirementLabel(item: ReportItem, compact = true): string {
  switch (effectiveReportStatus(item)) {
    case "partial": return "部分支持";
    case "gap": return "证据不足";
    case "unsupported": return "暂未自动识别";
    case "supported": return compact ? "有依据" : workspaceStatusLabel(item);
    case "claimed_only": return compact ? "简历提及" : workspaceStatusLabel(item);
    case "rejected": case "corrected": return compact ? "需复核" : workspaceStatusLabel(item);
  }
  return workspaceStatusLabel(item);
}

/** Keep raw technical explanations intact in the evidence reader, not in the scan list. */
export function requirementConclusion(item: ReportItem, includeFallback = true): string {
  const technical = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{20,}|[\\/][^\s，。；]+\.(?:py|tsx?|jsx?|sql|json|txt)\b|本项静态引用/i;
  const candidates = [item.explanation, item.evidenceLevelReason].map(text => text?.trim()).filter(Boolean) as string[];
  const concise = candidates.find(text => !technical.test(text));
  if (concise) return concise;
  if (!includeFallback) return "";
  return `${workspaceStatusLabel(item)}；本报告保存了 ${item.evidenceList.length} 条来源，可展开核对判断范围。`;
}

export function requirementSummary(item: ReportItem): string {
  const text = requirementConclusion(item);
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

// Only the applicant can read a specifically retained item after a partial repair.
// A generic fallback, an older snapshot or another requirement's references do not qualify.
function retainedApplicantItem(report: MatchReport, item: ReportItem): boolean {
  const stage = report.aiProcess?.failureStage;
  const citations = item.aiCitationIds;
  return report.aiFallbackUsed === true && report.analysisMode === "ai_evidence"
    && report.aiProvider === "deepseek" && (stage === "salvage" || stage === "repair")
    && sourceContextVerified(report.evidenceContextVersion)
    && item.aiStatus === "validated" && !!item.aiExplanation?.trim()
    && !["rejected", "corrected"].includes(item.confirmationStatus ?? "")
    && !!citations?.length && new Set(citations).size === citations.length
    && !report.guardAudit?.interceptions.some(hit => hit.requirementId === item.requirementId && hit.action === "blocked_fallback")
    && invalidNarrativeCitations(item).length === 0;
}

/** Read only the saved item. A provider name alone says nothing about adoption. */
export function applicantAiReview(report: MatchReport, item: ReportItem) {
  if (report.aiProvider?.startsWith("mock")) return "example";
  if (item.confirmationStatus === "corrected" || item.confirmationStatus === "rejected") return "manual";
  if (report.guardAudit?.interceptions.some(hit => hit.requirementId === item.requirementId && hit.action === "blocked_fallback")) return "blocked";
  if (adoptedReportExplanation(report, item, true)) {
    const ids = item.aiCitationIds;
    if (!ids?.length || new Set(ids).size !== ids.length || invalidNarrativeCitations(item).length) return "blocked";
    return "adopted";
  }
  // Only requirements with a project excerpt enter the model's evidence check.
  // Older reports marked every other row as fallback if one check failed.
  if (report.aiProcess?.skippedReason === "no_evidence" ||
      (report.analysisMode === "ai_evidence" && !item.evidenceList?.length && !item.evidence)) return "noSource";
  if (item.aiStatus === "fallback" && report.aiProcess?.fallbackReason === "invalid_output_or_config") return "blocked";
  if (report.aiFallbackUsed || item.aiStatus === "failed") return "unavailable";
  return "local";
}

/** Action-plan entries are bounded suggestions, not another list of requirements. */
export function savedRequirementGuidance(report: MatchReport, item: ReportItem, applicant = false) {
  const partial = applicant && retainedApplicantItem(report, item);
  const advice = partial ? validatedItemAdvice(item) : validatedGrowthAdvice(report, item);
  const action = report.actionPlan?.find(value => value.requirementId === item.requirementId
    && (!partial || value.source !== "ai_suggestion" || (value.action.trim() === advice?.suggestion
      && value.citationIds.every(id => item.aiCitationIds.includes(id)))));
  const allowed = action && (action.source === "rules" || action.source === "review"
    || (action.source === "ai_suggestion" && advice));
  return { advice, action: allowed ? action : null };
}

/** Visibility only: saved ratings and explanations are never recomputed. */
export function adoptedReportExplanation(report: MatchReport, item: ReportItem, applicant = false): string | null {
  if (applicant && retainedApplicantItem(report, item)) return item.aiExplanation!.trim();
  if (!["ai_evidence", "ai_evidence_manual"].includes(report.analysisMode)
    || report.aiProvider?.startsWith("mock") || report.aiFallbackUsed
    || item.aiStatus !== "validated"
    || ["rejected", "corrected"].includes(item.confirmationStatus ?? "")) return null;
  return item.aiExplanation?.trim() || null;
}
