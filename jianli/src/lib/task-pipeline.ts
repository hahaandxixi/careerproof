/**
 * Pure stage model for the analysis-task page.
 *
 * The bar is only a re-description of data the API already returned: task type,
 * status and progress. Nothing here invents sub-steps, timestamps or durations,
 * so the page can never show a stage that has not been reached, and the same
 * input always produces the same output.
 */

export type TaskStageState = "done" | "current" | "pending" | "failed";

export interface TaskStageItem {
  key: string;
  label: string;
  state: TaskStageState;
}

export interface TaskStageStep {
  name?: string;
  eventType?: string;
}

export interface TaskStageSource {
  taskType?: string;
  status: string;
  progress: number;
  /** Recorded step events from the backend; used when deciding whether a model step finished. */
  steps?: readonly TaskStageStep[];
  /** Accepted for call-site parity; stage state comes from status, progress and steps only. */
  currentStep?: string | null;
}

const STAGE_SETS: Record<string, readonly string[]> = {
  job_match: ["读取材料", "检索证据", "AI 证据核验", "生成报告"],
  resume_parse: ["读取简历", "提取与 OCR", "结构化切片"],
  project_scan: ["扫描文件", "解析源码单元", "建立检索索引"],
  career_plan: ["汇总材料", "岗位匹配", "生成职业规划"],
};

const FALLBACK_STAGES = ["任务排队", "执行分析", "保存结果"] as const;
const MODEL_STEP_NAMES = new Set(["模型证据分析", "千问证据分析"]);

function resolveTaskType(taskType?: string) {
  return taskType && Object.prototype.hasOwnProperty.call(STAGE_SETS, taskType) ? taskType : "generic";
}

/** Clamped 0..100, so a missing or out-of-range value cannot address a stage that does not exist. */
function normalizedProgress(progress: number) {
  if (!Number.isFinite(progress)) return 0;
  return Math.min(100, Math.max(0, progress));
}

function modelStepCompleted(steps?: readonly TaskStageStep[]) {
  return Boolean(steps?.some(step => MODEL_STEP_NAMES.has(step.name ?? "") && (step.eventType ?? "").endsWith(".completed")));
}

/** For job_match, AI verification (index 2) stays current during 55..84% unless the model step completed. */
function stageIndex(taskType: string, progress: number, count: number, steps?: readonly TaskStageStep[]) {
  if (count <= 1) return 0;
  const pct = normalizedProgress(progress);
  if (taskType === "job_match") {
    if (pct < 25) return 0;
    if (pct < 55) return 1;
    if (pct < 85 && !modelStepCompleted(steps)) return 2;
    return 3;
  }
  return Math.min(count - 1, Math.floor((pct / 100) * count));
}

function hasRecordedProgress(task: TaskStageSource) {
  return normalizedProgress(task.progress) > 0
    || Boolean(task.steps?.some(step => (step.eventType ?? "").endsWith(".completed")));
}

function stageState(task: TaskStageSource, position: number, current: number): TaskStageState {
  if (task.status === "completed") return "done";
  if (task.status === "failed" || task.status === "cancelled") {
    // Failures may reset progress to 0; without positive progress or recorded steps,
    // leave stage positions pending rather than blaming the first stage.
    if (!hasRecordedProgress(task)) return "pending";
    return position < current ? "done" : position === current ? "failed" : "pending";
  }
  if (task.status === "pending" || task.status === "queued") return "pending";
  // Running and any other in-flight status: progress and recorded model completion decide the stage.
  return position < current ? "done" : position === current ? "current" : "pending";
}

export function buildTaskStages(task: TaskStageSource): TaskStageItem[] {
  const taskType = resolveTaskType(task.taskType);
  const labels = STAGE_SETS[taskType] ?? FALLBACK_STAGES;
  const current = stageIndex(taskType, task.progress, labels.length, task.steps);
  return labels.map((label, position) => ({
    key: `${taskType}-${position + 1}`,
    label,
    state: stageState(task, position, current),
  }));
}
