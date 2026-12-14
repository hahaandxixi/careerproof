import { notFound } from "next/navigation";
import AccessGate from "@/components/AccessGate";
import { recommendationWorkbenchOrigin } from "@/lib/report-navigation";
import { materialReportReturn } from "@/lib/material-report-link";
import { normalizeJobsContext } from "@/lib/job-discovery";
import MaterialPreview from "@/components/MaterialPreview";
import LegacyResumeRedirect from "@/components/LegacyResumeRedirect";
export default async function MaterialPage({ params, searchParams }: { params: Promise<{ id: string; kind: string }>; searchParams: Promise<{ fileId?: string; lineStart?: string; lineEnd?: string; reportId?: string; requirementId?: string; sourceId?: string; filter?: string; from?: string; materialType?: string; materialPage?: string; materialSearch?: string; materialVersion?: string; planCitation?: string; planId?: string; returnTask?: string | string[]; jobsContext?: string | string[]; recommendationFrom?: string }> }) {
  const { id, kind } = await params;
  const source = await searchParams;
  if (kind !== "resume" && kind !== "project") notFound();
  const reportReturnHref = materialReportReturn(source);
  const portfolioReturn = source.from === "portfolio" ? `/portfolio?${new URLSearchParams({
    materialType: source.materialType ?? "all", materialPage: source.materialPage ?? "1",
    materialSearch: source.materialSearch ?? "", materialVersion: id,
  })}` : undefined;
  let recommendationReturn: string | undefined;
  if (source.from === "recommendations") {
    const params = new URLSearchParams();
    const workbenchOrigin = recommendationWorkbenchOrigin(source.recommendationFrom);
    if (workbenchOrigin) params.set("from", workbenchOrigin);
    const jobsContext = normalizeJobsContext(source.jobsContext);
    if (jobsContext) params.set("jobsContext", jobsContext);
    let hash = "";
    const handle = source.planId ?? source.returnTask;
    if (typeof handle === "string" && handle && (source.planId === undefined || source.returnTask === undefined)) {
      params.set(source.planId ? "returnPlan" : "returnTask", handle);
      if (typeof source.planCitation === "string" && source.planCitation) {
        hash = `#plan-citation-${encodeURIComponent(source.planCitation)}`;
      }
    }
    recommendationReturn = `/recommendations${params.size ? `?${params}` : ""}${hash}`;
  }
  return <AccessGate roles={["student"]}>{kind === "resume"
    ? <LegacyResumeRedirect destination={reportReturnHref ?? "/portfolio"} />
    : <MaterialPreview id={id} reportReturnHref={reportReturnHref ?? portfolioReturn ?? recommendationReturn} />
  }</AccessGate>;
}
