import type { api } from "./api/client";
import type { JobDetail, JobRecommendation, JobRecommendationResult, MatchReport, ReportSummary } from "./api/domain";

type Materials = NonNullable<ReportSummary["materials"]>;
type Readers = Pick<typeof api, "listReports" | "getJob" | "getReport">;

// Only the versions the recommendation actually used may cross into a match.
export function recommendationVersions(materials?: Materials) {
  if (!materials?.length) return null;
  const resumes = materials.filter(item => item.kind === "resume");
  const projects = materials.filter(item => item.kind === "project").map(item => item.id);
  if (resumes.length !== 1 || projects.length > 10 || materials.length !== projects.length + 1 ||
    materials.some(item => !item.id) || new Set(projects).size !== projects.length) return null;
  return { resumeVersionId: resumes[0].id, projectVersionIds: projects };
}

function sameMaterials(used: Materials, saved?: Materials) {
  return saved?.length === used.length && used.every(item => item.contentHash && item.versionNumber > 0 &&
    saved.some(other => item.kind === other.kind && item.id === other.id &&
      item.versionNumber === other.versionNumber && item.contentHash === other.contentHash &&
      (item.materialRole ?? null) === (other.materialRole ?? null)));
}

// Older recommendations carry the complete fields but no requirement IDs. Resolve
// their IDs against the job only after comparing the entire unformatted snapshot.
function sameRequirements(job: JobRecommendation, live: JobDetail) {
  if (live.id !== job.jobId || !job.requirements || live.requirements.length !== job.requirementCount ||
    live.requirements.some(row => !row.id) || new Set(live.requirements.map(row => row.id)).size !== job.requirementCount) return false;
  const remaining = [...live.requirements];
  return job.requirements.every(row => {
    const index = remaining.findIndex(item => (!row.requirementId || row.requirementId === item.id)
      && row.text === item.rawText && row.skill === item.skillName
      && row.weight === item.weight && row.isRequired === item.isRequired);
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

function sameReport(job: JobDetail, report: MatchReport) {
  const byId = new Map(report.items.map(item => [item.requirementId, item]));
  return report.jobId === job.id && report.items.length === job.requirements.length &&
    byId.size === job.requirements.length && job.requirements.every(row => {
      const item = byId.get(row.id);
      return item?.requirementTitle === row.rawText && item.skill === row.skillName && item.weight === row.weight;
    });
}

export async function recommendationReports(result: JobRecommendationResult, readers: Readers, signal: AbortSignal) {
  const reports = new Map<string, string>();
  const used = result.materials;
  if (!recommendationVersions(used)) return reports;
  const pending = new Map(result.recommendations.filter(job => job.requirementCount > 0 &&
    !job.requirementsTruncated && job.requirements?.length === job.requirementCount).map(job => [job.jobId, job]));
  const candidates = new Map<JobRecommendation, string>();
  // History is newest first. The service locks job requirements once a match exists,
  // so we need just one detail read per job with an exact material match.
  for (let page = 1; pending.size && !signal.aborted; page++) {
    const history = await readers.listReports(page, 100, { scope: "product", view: "reports" });
    for (const row of history.items) {
      const job = pending.get(row.jobId);
      if (!job || !row.id || row.recordProvenance === "test_fixture" || !sameMaterials(used, row.materials)) continue;
      candidates.set(job, row.id);
      pending.delete(row.jobId);
    }
    if (!history.items.length || history.page * history.pageSize >= history.total) break;
  }
  await Promise.allSettled(Array.from(candidates, async ([job, id]) => {
    if (signal.aborted) return;
    const live = await readers.getJob(job.jobId);
    if (signal.aborted || !sameRequirements(job, live)) return;
    const report = await readers.getReport(id);
    if (report.id === id && sameMaterials(used, report.materials) && sameReport(live, report)) reports.set(job.jobId, id);
  }));
  return reports;
}
