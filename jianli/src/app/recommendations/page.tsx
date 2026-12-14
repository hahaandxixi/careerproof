import Link from "next/link";
import "./material-selection.css";
import { recommendationWorkbenchOrigin } from "@/lib/report-navigation";
import AccessGate from "@/components/AccessGate";
import CareerRecommendations from "@/components/CareerRecommendations";
import WorkbenchTabs from "@/components/WorkbenchTabs";
import { normalizeJobsContext, recommendationDiscoveryReturnHref } from "@/lib/job-discovery";

export default async function RecommendationsPage({ searchParams }: {
  searchParams: Promise<{ explore?: string; resumeVersionId?: string | string[]; projectVersionId?: string | string[]; jobsContext?: string | string[]; from?: string }>;
}) {
  const query = await searchParams;
  const resume = Array.isArray(query.resumeVersionId) ? query.resumeVersionId[0] ?? "" : query.resumeVersionId ?? "";
  const projects = Array.isArray(query.projectVersionId) ? query.projectVersionId.slice(0, 10)
    : query.projectVersionId ? [query.projectVersionId] : [];
  const jobsContext = normalizeJobsContext(query.jobsContext);
  const workbenchOrigin = recommendationWorkbenchOrigin(query.from);
  const jobsHref = recommendationDiscoveryReturnHref(jobsContext);
  const returnHref = workbenchOrigin === "workbench" ? "/applications" : workbenchOrigin || jobsHref;
  const preview = new URLSearchParams({ explore: "projects" });
  projects.forEach(id => preview.append("projectVersionId", id));
  if (jobsContext) preview.set("jobsContext", jobsContext);
  if (workbenchOrigin) preview.set("from", workbenchOrigin);
  if (query.explore === "projects") {
    const { default: ProjectExploration } = await import("@/components/ProjectExploration");
    return <AccessGate roles={["student"]}>
      <WorkbenchTabs active="recommendations" jobsHref={jobsHref} />
      <Link className="review-back" href="/recommendations">← 返回常规推荐</Link>
      <ProjectExploration key={projects.join(",")} initialIds={projects} />
    </AccessGate>;
  }
  return <AccessGate roles={["student"]}>
    <WorkbenchTabs active="recommendations" jobsHref={jobsHref} />
    <Link className="review-back" href={returnHref} scroll={!returnHref.includes("#")}>{workbenchOrigin ? "← 返回求职工作台" : "← 返回岗位发现"}</Link>
    <Link className="btn-secondary btn-compact ml-4" href={`/recommendations?${preview}`}>没有简历？用项目探索岗位</Link>
    <CareerRecommendations initialResumeVersionId={resume} initialProjectVersionIds={projects} jobsContext={jobsContext} workbenchOrigin={workbenchOrigin} />
  </AccessGate>;
}
