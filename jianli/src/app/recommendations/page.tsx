import Link from "next/link";
import "./material-selection.css";
import { recommendationWorkbenchOrigin } from "@/lib/report-navigation";
import AccessGate from "@/components/AccessGate";
import CareerRecommendations from "@/components/CareerRecommendations";
import MatchesForUpload from "@/components/MatchedJobs";
import { normalizeJobsContext, recommendationDiscoveryReturnHref } from "@/lib/job-discovery";

export default async function RecommendationsPage({ searchParams }: {
  searchParams: Promise<{
    match?: string;
    explore?: string;
    plan?: string;
    resumeVersionId?: string | string[];
    projectVersionId?: string | string[];
    jobsContext?: string | string[];
    from?: string;
    returnPlan?: string | string[];
    returnTask?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const resume = Array.isArray(query.resumeVersionId) ? query.resumeVersionId[0] ?? "" : query.resumeVersionId ?? "";
  const projects = Array.isArray(query.projectVersionId) ? query.projectVersionId.slice(0, 10)
    : query.projectVersionId ? [query.projectVersionId] : [];
  const explicitSelection = query.resumeVersionId !== undefined || query.projectVersionId !== undefined;
  const jobsContext = normalizeJobsContext(query.jobsContext);
  const workbenchOrigin = recommendationWorkbenchOrigin(query.from);
  const returnHref = workbenchOrigin === "workbench" ? "/applications" : workbenchOrigin || recommendationDiscoveryReturnHref(jobsContext);
  if (query.explore === "projects") {
    const { default: ProjectExploration } = await import("@/components/ProjectExploration");
    return <AccessGate roles={["student"]}>
      <Link className="review-back" href="/recommendations">← 返回常规推荐</Link>
      <ProjectExploration key={projects.join(",")} initialIds={projects} />
    </AccessGate>;
  }
  const selectionQuery = new URLSearchParams();
  if (resume) selectionQuery.set("resumeVersionId", resume);
  projects.forEach(id => selectionQuery.append("projectVersionId", id));
  if (jobsContext) selectionQuery.set("jobsContext", jobsContext);
  if (workbenchOrigin) selectionQuery.set("from", workbenchOrigin);
  const backLink = <Link className="review-back" href={returnHref} scroll={!returnHref.includes("#")}>
    {workbenchOrigin ? "← 返回求职工作台" : "← 返回岗位发现"}
  </Link>;
  const planMode = query.plan === "1" || query.returnPlan !== undefined || query.returnTask !== undefined;
  if (planMode) {
    return <AccessGate roles={["student"]}>
      {backLink}
      <Link className="btn-secondary btn-compact ml-4" href={`/recommendations${selectionQuery.size ? `?${selectionQuery}` : ""}`}>← 返回匹配岗位</Link>
      <CareerRecommendations initialResumeVersionId={resume} initialProjectVersionIds={projects} jobsContext={jobsContext} workbenchOrigin={workbenchOrigin} />
    </AccessGate>;
  }
  return <AccessGate roles={["student"]}>
    {backLink}
    <MatchesForUpload key={JSON.stringify([resume, projects, explicitSelection, jobsContext, workbenchOrigin])} auto
      explicitSelection={explicitSelection} fromUpload={query.match === "1"} resume={resume} projects={projects}
      jobsContext={jobsContext} workbenchOrigin={workbenchOrigin} />
  </AccessGate>;
}
