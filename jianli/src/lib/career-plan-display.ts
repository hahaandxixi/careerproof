import type { CareerPlanResult, JobRecommendation } from "./api/domain.ts";
import { displayCareerComparisonText as careerComparisonText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "./demo-display-identity.js";

import { skillIdentity } from "./skill-identity.js";

export { careerComparisonText };

/** Project labels and fixture markers in saved prose at render time. */
export function careerPlanDisplayIdentity(result: CareerPlanResult): CareerPlanResult {
  return {
    ...result,
    materials: result.materials.map(material => ({
      ...material, title: displayMaterialTitle(material.title, material.id),
    })),
    recommendations: result.recommendations.map(job => ({
      ...job, jobTitle: displayJobTitle(job.jobTitle, job.jobId),
      companyName: displayJobCompany(job.companyName, job.jobId),
    })),
    changes: result.changes.map(change => ({
      ...change, jobTitle: displayJobTitle(change.jobTitle, change.jobId),
      detail: careerComparisonText(change.detail, [change]),
    })),
  };
}

export function careerPlanConfigurationBlocked(status: string): boolean {
  return ["external_ai_disabled", "mock_provider", "model_configuration_error", "model_auth_error", "model_request_rejected", "model_quota_exceeded"].includes(status);
}

export function careerPlanFailureMessage(status: string): string {
  const messages: Record<string, string> = {
    external_ai_disabled: "当前环境未启用外部 AI，本次没有调用模型。",
    mock_provider: "当前环境使用模拟模型，无法生成真实 AI 建议。",
    model_configuration_error: "当前 AI 服务配置不可用，尚未调用模型；请联系维护者核对配置。",
    model_auth_error: "AI 服务未通过身份验证，请联系维护者核对配置。",
    model_timeout: "AI 请求超时，稍后可主动重试。",
    model_network_error: "暂时无法连接 AI 服务，请稍后重试。",
    model_rate_limited: "AI 服务请求受限，请稍后重试。",
    model_quota_exceeded: "AI 服务额度不足，请联系维护者核对额度。",
    model_request_rejected: "AI 服务拒绝了本次请求，请联系维护者核对请求配置。",
    model_http_error: "AI 服务暂时返回错误，请稍后重试。",
    model_request_budget: "本次请求超出允许的输入或输出预算，未发送模型请求。",
    daily_report_limit: "今日 AI 规划次数已达上限，未调用模型。",
    daily_input_token_limit: "今日 AI 输入额度不足，未调用模型。",
    daily_output_token_limit: "今日 AI 输出额度不足，未调用模型。",
    usage_budget: "当前 AI 使用额度不足，未调用模型。",
    model_output_truncated: "模型输出达到长度上限，规划未完整返回。",
    model_json_invalid: "这次无法读出 AI 返回的规划。",
    model_output_schema_invalid: "AI 没有按要求给出完整的学习计划。",
    task_plan_evidence_gap_conflict: "AI 建议提交运行记录，但没有说明对应的代码或测试。请先核对项目原文。",
    visible_code_fact_conflict: "AI 对缺少哪些材料的判断与代码原文不符，已隐藏这次建议。",
    change_fact_conflict: "AI 对变化的说明与已保存的岗位或材料不符，已隐藏这次建议。",
    change_attribution_conflict: "无法确认推荐变化由补充材料引起，已隐藏这次建议。",
    model_business_validation_failed: "AI 建议没有通过核对，请先查看岗位要求和项目原文。",
    saved_plan_needs_recheck: "这份历史规划的 AI 建议暂不可用，可继续核对已保存的岗位与材料。",
  };
  if (messages[status]) return messages[status];
  return "本次未生成可用的 AI 规划。";
}

export function careerPlanRecommendations(
  result: Pick<CareerPlanResult, "recommendations" | "aiPlan" | "partialAdvice" | "aiValidationIssues">,
  expanded: boolean,
): JobRecommendation[] {
  if (expanded) return result.recommendations;
  const comparedIds = new Set(result.aiPlan?.advice.map(advice => advice.jobId) ?? []);
  for (const advice of result.partialAdvice ?? []) comparedIds.add(advice.jobId);
  if (result.aiPlan?.focusJobId) comparedIds.add(result.aiPlan.focusJobId);
  const hasComparedCandidate = result.recommendations.some(item => comparedIds.has(item.jobId));
  if (!hasComparedCandidate) result.recommendations.slice(0, 3).forEach(item => comparedIds.add(item.jobId));
  // Rejected outputs still need their current evidence visible for inspection.
  const diagnosticIds = new Set(
    result.aiValidationIssues?.flatMap(issue => issue.citationIds) ?? [],
  );
  const relevant = result.recommendations.filter(item =>
    comparedIds.has(item.jobId)
    || item.evidence.some(evidence => evidence.citationId && diagnosticIds.has(evidence.citationId)),
  );
  return relevant;
}

export function visibleCareerChanges(
  changes: CareerPlanResult["changes"], visibleRecommendations: JobRecommendation[],
): CareerPlanResult["changes"] {
  const visibleJobIds = new Set(visibleRecommendations.map(item => item.jobId));
  return changes.filter(change => change.status === "not_in_current" || visibleJobIds.has(change.jobId));
}

type SavedRequirement = NonNullable<JobRecommendation["requirements"]>[number];

export function careerRequirementRows(jobs: readonly JobRecommendation[]) {
  const rows = new Map<string, { label: string; requirements: Map<string, SavedRequirement[]> }>();
  for (const job of jobs) {
    for (const requirement of job.requirements ?? []) {
      const { name: skill, key: identity } = skillIdentity(requirement.skill);
      const key = JSON.stringify(skill ? ["skill", identity] : ["text", requirement.text]);
      const row = rows.get(key) ?? { label: skill || requirement.text, requirements: new Map<string, SavedRequirement[]>() };
      const items = row.requirements.get(job.jobId) ?? [];
      items.push(requirement);
      row.requirements.set(job.jobId, items);
      rows.set(key, row);
    }
  }
  // Only identical saved requirements and judgments count as common. Multiplicity matters.
  const signature = (items: SavedRequirement[], fields: (item: SavedRequirement) => unknown) =>
    JSON.stringify(items.map(item => JSON.stringify(fields(item))).sort());
  const complete = jobs.every(job => !job.requirementsTruncated && job.requirements?.length === job.requirementCount && job.requirements !== undefined);
  return Array.from(rows, ([key, row]) => {
    const groups = [...row.requirements.values()];
    const comparable = complete && groups.length === jobs.length;
    const shared = comparable && new Set(groups.map(items =>
      signature(items, item => [item.text, item.weight, item.isRequired, item.ruleVerdict]))).size === 1;
    const sameJudgments = comparable && !shared && new Set(groups.map(items =>
      signature(items, item => item.ruleVerdict))).size === 1;
    return { key, ...row, shared, sameJudgments };
  }).sort((a, b) => Number(a.shared) - Number(b.shared));
}

export function careerMissingRequirementLabel(job: JobRecommendation) {
  const saved = job.requirements;
  if (!saved || (!saved.length && job.requirementCount > 0)) return "未保存明细";
  if (job.requirementsTruncated || saved.length < job.requirementCount) return "明细不全";
  return "明细未列";
}
