import { safeReturnJob } from "./job-return.js";
import type { AnalysisTask } from "./api/client";

export function matchTaskHref(taskId: string, compareTo?: string | null, requirementId?: string | null) {
  const params = new URLSearchParams();
  if (compareTo) params.set("compareTo", compareTo);
  if (compareTo && requirementId) params.set("sourceRequirement", requirementId);
  return `/tasks/${encodeURIComponent(taskId)}${params.size ? `?${params}` : ""}`;
}

/** Retrying into a new task keeps the report-comparison context. */
export function retryTaskHref(currentId: string, acceptedId: string, compareTo?: string | null, requirementId?: string | null) {
  return acceptedId === currentId ? null : matchTaskHref(acceptedId, compareTo, requirementId);
}

export interface TaskOutcomeLink {
  label: string;
  href: string;
}

export interface TaskOutcome {
  kind: "report" | "career_plan" | "material_parse" | "fallback";
  primary: TaskOutcomeLink;
  secondary?: TaskOutcomeLink;
}

export interface TaskOutcomeOptions {
  compareTo?: string | null;
  requirementId?: string | null;
  returnJob?: string | null;
}

/** Material ingestion task types: a finished parse owns no report and no plan. */
const MATERIAL_PARSE_TASK_TYPES = new Set([
  "resume_parse",
  "resume_scan",
  "project_parse",
  "project_scan",
  "material_parse",
  "material_scan",
]);

/** The saved report keeps its comparison context exactly like the task link did. */
export function matchReportHref(reportId: string, compareTo?: string | null, requirementId?: string | null) {
  const params = new URLSearchParams();
  if (compareTo) params.set("compareBase", compareTo);
  const base = `/reports/${encodeURIComponent(reportId)}${params.size ? `?${params}` : ""}`;
  return compareTo && requirementId ? `${base}#requirement-${encodeURIComponent(requirementId)}` : base;
}

/**
 * Round 10: one pure resolver for the end of a task. The destination depends on
 * the saved result the backend actually produced, never on a guess from status:
 * a completed parse is not a report, and a generic task is not a material parse.
 */
export function resolveTaskOutcome(
  task: Pick<AnalysisTask, "id" | "taskType" | "reportId"> & { resultId?: string | null },
  options: TaskOutcomeOptions = {},
): TaskOutcome {
  if (task.reportId) {
    return {
      kind: "report",
      primary: { label: "查看匹配报告", href: matchReportHref(task.reportId, options.compareTo, options.requirementId) },
    };
  }
  // Only the career-plan pipeline stores resultId; either signal is enough.
  if (task.taskType === "career_plan" || task.resultId) {
    // A self-linked async result can be an unsaved shortlist.
    const query = new URLSearchParams();
    if (task.taskType === "career_plan" && task.resultId === task.id) query.set("returnTask", task.id);
    else query.set("returnPlan", task.resultId || task.id);
    return {
      kind: "career_plan",
      primary: { label: "查看职业规划", href: `/recommendations?${query}` },
    };
  }
  if (task.taskType && MATERIAL_PARSE_TASK_TYPES.has(task.taskType)) {
    const returnJob = safeReturnJob(options.returnJob);
    if (returnJob) {
      return {
        kind: "material_parse",
        primary: { label: "回到原岗位生成报告", href: `/jobs/${encodeURIComponent(returnJob)}` },
        secondary: { label: "查看解析后的材料", href: "/portfolio" },
      };
    }
    return { kind: "material_parse", primary: { label: "返回材料，查看解析结果", href: "/portfolio" } };
  }
  return { kind: "fallback", primary: { label: "返回求职工作台", href: "/applications" } };
}
