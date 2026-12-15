type JobOrigin = {
  planId?: string;
  taskId?: string;
  currentRecommendations?: boolean;
  jobsContext?: string;
  workbenchOrigin?: string;
};

function jobSelectionQuery(resumeVersionId: string, projectVersionIds: string[], origin?: JobOrigin) {
  const query = new URLSearchParams({ resumeVersionId });
  projectVersionIds.slice(0, 10).forEach(id => query.append("projectVersionId", id));
  if (origin) {
    if (origin.planId && origin.taskId === undefined) query.set("returnPlan", origin.planId);
    if (origin.taskId && origin.planId === undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(origin.taskId)) {
      query.set("returnTask", origin.taskId);
    }
    if (origin.jobsContext) query.set("jobsContext", origin.jobsContext);
    if (origin.workbenchOrigin) query.set("from", origin.workbenchOrigin);
  }
  return query;
}

export function jobAnalysisHref(jobId: string, resumeVersionId: string, projectVersionIds: string[], origin?: JobOrigin) {
  const query = jobSelectionQuery(resumeVersionId, projectVersionIds, origin);
  if (origin?.currentRecommendations && origin.planId === undefined && origin.taskId === undefined) {
    query.set("returnRecommendations", "1");
  }
  return `/jobs/${encodeURIComponent(jobId)}?${query.toString()}`;
}

export function recommendationJobReturnHref(jobId: string, resumeVersionId: string, projectVersionIds: string[], origin?: JobOrigin) {
  const query = jobSelectionQuery(resumeVersionId, projectVersionIds, origin);
  if (origin?.currentRecommendations && origin.planId === undefined && origin.taskId === undefined) {
    return `/recommendations?${query}#recommendation-job-${encodeURIComponent(jobId)}`;
  }
  if (!query.has("returnPlan") && !query.has("returnTask")) return undefined;
  return `/recommendations?${query}#plan-job-${encodeURIComponent(jobId)}`;
}

export function careerPlanHref(resumeVersionId: string, projectVersionIds: string[]) {
  const query = new URLSearchParams({ resumeVersionId });
  projectVersionIds.slice(0, 10).forEach(id => query.append("projectVersionId", id));
  return `/recommendations?${query.toString()}`;
}

export function resolveInitialMaterialSelection(
  completedResumeIds: string[],
  completedProjectIds: string[],
  requestedResumeId: string,
  requestedProjectIds: string[],
) {
  const resumeIds = new Set(completedResumeIds);
  const projectIds = new Set(completedProjectIds);
  return {
    resumeVersionId: resumeIds.has(requestedResumeId)
      ? requestedResumeId
      : "",
    projectVersionIds: [...new Set(requestedProjectIds)]
      .filter(id => projectIds.has(id))
      .slice(0, 10),
  };
}

export function unavailableRequestedMaterials(
  selection: ReturnType<typeof resolveInitialMaterialSelection>,
  requestedResumeId: string,
  requestedProjectIds: string[],
) {
  const missing = [...new Set(requestedProjectIds)].filter(id => !selection.projectVersionIds.includes(id));
  return [
    ...(requestedResumeId && !selection.resumeVersionId ? ["简历版本"] : []),
    ...(missing.length ? [`${missing.length} 个项目版本`] : []),
  ];
}
