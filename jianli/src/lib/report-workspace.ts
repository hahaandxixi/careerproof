import type { MatchReport, ReportItem } from "./api/domain.ts";
import { validatedGrowthAdvice } from "./analysis-status";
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

/** Action-plan entries are bounded suggestions, not another list of requirements. */
export function savedRequirementGuidance(report: MatchReport, item: ReportItem) {
  const advice = validatedGrowthAdvice(report, item);
  const action = report.actionPlan?.find(value => value.requirementId === item.requirementId);
  const allowed = action && (action.source === "rules" || action.source === "review"
    || (action.source === "ai_suggestion" && advice));
  return { advice, action: allowed ? action : null };
}

/** Visibility only: saved ratings and explanations are never recomputed. */
export function adoptedReportExplanation(report: MatchReport, item: ReportItem): string | null {
  if (!["ai_evidence", "ai_evidence_manual"].includes(report.analysisMode)
    || report.aiProvider?.startsWith("mock") || report.aiFallbackUsed
    || item.aiStatus !== "validated"
    || ["rejected", "corrected"].includes(item.confirmationStatus ?? "")) return null;
  return item.aiExplanation?.trim() || null;
}
