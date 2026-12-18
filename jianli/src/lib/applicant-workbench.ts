import { ApiError, errorMessage, type api, type ProjectHistory, type ResumeHistory } from "./api/client";
import type { JobRecommendation, JobRecommendationResult, MatchReport, ReportSummary, VerdictCounts } from "./api/domain";
import { displayFixtureText, displayJobTitle } from "./demo-display-identity.js";
import { evidenceWorkspace } from "./evidence-workspace";
import { isListedMaterialProject, latestMaterialVersions } from "./material-upload";
import { followUpGuidance } from "./report-follow-up";

export function workbenchMaterials(resumes: ResumeHistory[], projects: ProjectHistory[]) {
  const versions = [
    ...resumes.filter(resume => !resume.isArchived).flatMap(resume => resume.versions.map(version => ({
      ...version, kind: "resume" as const, resourceId: resume.id, title: resume.title,
    }))),
    ...projects.filter(project => !project.isArchived && isListedMaterialProject(project.id))
      .flatMap(project => project.versions.map(version => ({
        ...version, kind: "project" as const, resourceId: project.id, title: project.name,
      }))),
  ];
  const ready = latestMaterialVersions(versions.filter(version => version.status === "completed"))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const resume = ready.find(version => version.kind === "resume");
  const readyProjects = ready.filter(version => version.kind === "project");
  const preview = [...(resume ? [resume] : []), ...readyProjects, ...ready.filter(version => version.kind === "resume" && version !== resume)]
    .slice(0, 3);
  return {
    total: latestMaterialVersions(versions).length,
    readyCount: ready.length,
    preview,
    resumeVersionId: resume?.id ?? "",
    projectVersionIds: readyProjects.slice(0, 10).map(version => version.id),
  };
}

type WorkbenchMaterials = ReturnType<typeof workbenchMaterials>;
type WorkbenchReaders = Pick<typeof api, "listResumes" | "listProjects" | "listReports" | "recommendJobs">;

export type WorkbenchSummary = {
  materials?: WorkbenchMaterials;
  materialsError?: string;
  reportTotal?: number;
  recommendation?: JobRecommendationResult | null;
  recommendationError?: string;
};

export const emptyWorkbenchSummary: WorkbenchSummary = {};
const recommendationTtlMs = 30_000;

export function workbenchCounts(summary: WorkbenchSummary) {
  return {
    materials: summary.materials?.total,
    reports: summary.reportTotal,
    recommendations: summary.recommendation === null ? 0 : summary.recommendation?.recommendations.length,
  };
}

export function workbenchRecommendationError(reason: unknown) {
  if (reason instanceof ApiError) {
    const message = reason.code === 4095 || reason.code === 4045
      ? "当前简历暂不可用，请到我的材料核对解析状态。"
      : [4025, 4026, 4096].includes(reason.code ?? 0) ? "暂时无法匹配推荐岗位。可以重试，或前往岗位发现。" : null;
    if (message) return reason.requestId ? `${message}（请求编号：${reason.requestId}）` : message;
  }
  return displayFixtureText(errorMessage(reason));
}

export function skippedProjectNotice(count?: number | null) {
  return count ? `已跳过 ${count} 份不可用的项目材料` : "";
}

export function createWorkbenchSummary(readers: WorkbenchReaders, session: AbortSignal) {
  let snapshot = emptyWorkbenchSummary;
  const listeners = new Set<() => void>();
  let materialRead: Promise<void> | undefined;
  let reportRead: Promise<void> | undefined;
  let recommendationRead: { key: string; expiresAt: number; pending?: Promise<void> } | undefined;

  function publish(change: Partial<WorkbenchSummary>) {
    if (session.aborted) return;
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  }

  function refreshRecommendations(materials: WorkbenchMaterials, force = false) {
    if (session.aborted) return;
    const { resumeVersionId, projectVersionIds } = materials;
    if (!resumeVersionId) {
      recommendationRead = undefined;
      publish({ recommendation: null, recommendationError: undefined });
      return;
    }
    const key = JSON.stringify([resumeVersionId, ...projectVersionIds]);
    if (recommendationRead?.key === key) {
      if (recommendationRead.pending || (!force && Date.now() < recommendationRead.expiresAt)) return recommendationRead.pending;
      publish({ recommendationError: undefined });
    } else {
      publish({ recommendation: undefined, recommendationError: undefined });
    }
    const read: NonNullable<typeof recommendationRead> = { key, expiresAt: 0 };
    recommendationRead = read;
    read.pending = readers.recommendJobs({ resumeVersionId, projectVersionIds }).then(result => {
      if (recommendationRead !== read) return;
      read.expiresAt = Date.now() + recommendationTtlMs;
      publish({ recommendation: result });
    }, reason => {
      if (recommendationRead === read) publish({ recommendationError: workbenchRecommendationError(reason) });
    }).finally(() => { read.pending = undefined; });
    return read.pending;
  }

  function setMaterials(resumes: ResumeHistory[], projects: ProjectHistory[]) {
    materialRead = undefined;
    const materials = workbenchMaterials(resumes, projects);
    publish({ materials, materialsError: undefined });
    return refreshRecommendations(materials);
  }

  return {
    getSnapshot: () => session.aborted ? emptyWorkbenchSummary : snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      session.addEventListener("abort", listener);
      return () => {
        listeners.delete(listener);
        session.removeEventListener("abort", listener);
      };
    },
    setMaterials,
    refreshMaterials() {
      if (materialRead || session.aborted) return materialRead;
      publish({ materialsError: undefined });
      const read = Promise.all([readers.listResumes(), readers.listProjects()]).then(([resumes, projects]) => {
        if (materialRead === read) void setMaterials(resumes, projects);
      }, reason => {
        if (materialRead === read) publish({ materialsError: displayFixtureText(errorMessage(reason)) });
      }).finally(() => { if (materialRead === read) materialRead = undefined; });
      materialRead = read;
      return read;
    },
    refreshReports() {
      if (reportRead || session.aborted) return reportRead;
      reportRead = readers.listReports(1, 1, { scope: "product", view: "reports" }).then(
        result => publish({ reportTotal: result.total }),
        () => { /* Retain the last known total. The report page handles list errors. */ },
      ).finally(() => { reportRead = undefined; });
      return reportRead;
    },
    retryRecommendations: () => snapshot.materials && refreshRecommendations(snapshot.materials, true),
  };
}

export function findWorkbenchReports(reports: ReportSummary[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  return reports.filter(report => displayJobTitle(report.jobTitle, report.jobId).toLocaleLowerCase().includes(term)).slice(0, 3);
}

export function reportGapCount(counts?: VerdictCounts | null) {
  return counts ? counts.partial + counts.gap + counts.claimedOnly : 0;
}

export type EvidenceShare = { tone: string; label: string; count: number };

/** One proportional bar: each share is its saved tally over the report's own
    requirement total. Nothing is weighted, slotted or redistributed; a total
    above the classified tallies simply stays unfilled. */
export function evidenceDistribution(shares: readonly EvidenceShare[], reportedTotal = 0) {
  const counted = shares.reduce((sum, share) => sum + Math.max(0, share.count), 0);
  if (!counted) return null;
  const total = Math.max(Number(reportedTotal) || 0, counted);
  const present = shares.filter(share => share.count > 0 || share.tone === "supported");
  const segments = present.filter(share => share.count > 0)
    .map(share => ({ ...share, width: (Math.min(share.count, total) * 100) / total }));
  return { rows: present, segments, total };
}

export function workbenchEvidenceDistribution(counts: VerdictCounts) {
  return evidenceDistribution([
    { tone: "supported", label: "材料里有依据", count: counts.supported },
    { tone: "partial", label: "还需补充", count: reportGapCount(counts) },
    { tone: "uncovered", label: "暂未自动识别", count: counts.unsupported },
  ], counts.total);
}

export function workbenchReportGaps(report: MatchReport) {
  const job = displayJobTitle(report.jobTitle, report.jobId);
  return evidenceWorkspace(report.items).gaps.map(item => ({
    reportId: report.id,
    requirementId: item.requirementId,
    title: displayFixtureText(item.requirementTitle),
    job,
    hint: displayFixtureText(followUpGuidance(report, item).gap),
  }));
}

export function recommendationCoverage(job: JobRecommendation) {
  const requirements = job.requirements ?? [];
  if (!requirements.length) {
    const summary = job.partialCount == null
      ? `${job.supportedCount}/${job.requirementCount} 项材料里有依据（未区分完整与部分支持）`
      : `已覆盖 ${job.supportedCount}/${job.requirementCount} 项要求`;
    return [summary, job.partialCount ? `${job.partialCount} 项部分支持` : "", displayFixtureText(job.gaps[0])]
      .filter(Boolean).join(" · ");
  }

  // The recommendation API orders requirements by importance before returning them.
  const core = requirements.slice(0, 5);
  const supported = core.filter(requirement => requirement.ruleVerdict === "supported");
  const partial = core.filter(requirement => requirement.ruleVerdict === "partial");
  const missing = core.find(requirement => ["gap", "claimed_only"].includes(requirement.ruleVerdict));
  const unsupported = core.some(requirement => requirement.ruleVerdict === "unsupported");
  const pending = core.some(requirement => requirement.ruleVerdict === "not_evaluated");
  const unchecked = [unsupported && "暂未自动识别", pending && "尚未核对"].filter(Boolean);
  const hint = missing
    ? (missing.text ? `还需说明「${displayFixtureText(missing.text)}」` : "有要求还需说明")
    : unchecked.length ? `有要求${unchecked.join("或")}` : "";
  return [`已覆盖 ${supported.length}/${core.length} 项核心要求`, partial.length ? `${partial.length} 项部分支持` : "", hint]
    .filter(Boolean).join(" · ");
}
