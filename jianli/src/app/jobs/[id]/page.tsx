import "../../recommendations/material-selection.css";
import "../../styles/job-match.css";
import JobDetailView from "@/components/JobDetailView";
import { normalizeJobsContext, recommendationDiscoveryReturnHref } from "@/lib/job-discovery";
import { managedJobListHref } from "@/lib/managed-job-navigation";
import { recommendationJobReturnHref } from "@/lib/recommendation-selection";
import { applicationWorkspaceOrigin, recommendationWorkbenchOrigin } from "@/lib/report-navigation";
export default async function JobDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    resumeVersionId?: string | string[];
    projectVersionId?: string | string[];
    compareTo?: string | string[];
    sourceRequirement?: string | string[];
    jobsContext?: string | string[];
    manage?: string | string[];
    review?: string | string[];
    returnPlan?: string | string[];
    returnTask?: string | string[];
    returnRecommendations?: string | string[];
    from?: string;
  }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const initialResumeVersionId = Array.isArray(query.resumeVersionId)
    ? query.resumeVersionId[0] ?? ""
    : query.resumeVersionId ?? "";
  const initialProjectVersionIds = Array.isArray(query.projectVersionId)
    ? query.projectVersionId.slice(0, 10)
    : query.projectVersionId
      ? [query.projectVersionId]
      : [];
  const compareTo = Array.isArray(query.compareTo) ? query.compareTo[0] ?? "" : query.compareTo ?? "";
  const sourceRequirement = typeof query.sourceRequirement === "string" ? query.sourceRequirement : "";
  const jobsContext = normalizeJobsContext(query.jobsContext);
  const discoveryBackHref = recommendationDiscoveryReturnHref(jobsContext);
  const workbenchOrigin = recommendationWorkbenchOrigin(query.from);
  const recommendationBackHref = recommendationJobReturnHref(id, initialResumeVersionId, initialProjectVersionIds, {
    currentRecommendations: query.returnRecommendations === "1" && query.returnPlan === undefined && query.returnTask === undefined,
    planId: typeof query.returnPlan === "string" && query.returnTask === undefined ? query.returnPlan : undefined,
    taskId: typeof query.returnTask === "string" && query.returnPlan === undefined ? query.returnTask : undefined,
    jobsContext, workbenchOrigin,
  });
  const managementBackHref = typeof query.manage === "string" ? managedJobListHref(query.manage) : undefined;
  const applicationBackHref = !(workbenchOrigin && recommendationBackHref) && typeof query.from === "string" ? applicationWorkspaceOrigin(query.from) ?? undefined : undefined;
  const reviewTab = query.review === "mine" || query.review === "available" || query.review === "rating" || query.review === "interviews" ? query.review : undefined;
  return <JobDetailView id={id} reviewTab={reviewTab} initialResumeVersionId={initialResumeVersionId} initialProjectVersionIds={initialProjectVersionIds} compareTo={compareTo} sourceRequirement={sourceRequirement} discoveryBackHref={discoveryBackHref} managementBackHref={managementBackHref} recommendationBackHref={recommendationBackHref} applicationBackHref={applicationBackHref} />;
}
