import type { MatchReport, Page, ReportItem, ReportSummary } from "./api/domain.ts";

import { skillIdentity } from "./skill-identity.js";
export { skillIdentity };
import { isMaterialGap, VERDICT_LABELS } from "./verdict-display.js";
import { effectiveReportStatus, reportStatusTone } from "./evidence-workspace.ts";
import { resolveSupportScale, supportMeasure } from "./support-index.js";

export const PANORAMA_PAGE_SIZE = 12;
export const PANORAMA_CONCURRENCY = 3;
export const PANORAMA_STATUSES = ["supported", "claimed_only", "gap", "unsupported", "unknown"] as const;
export type PanoramaStatus = typeof PANORAMA_STATUSES[number];
export const PANORAMA_STATUS_LABELS: Record<PanoramaStatus, string> = {
  supported: VERDICT_LABELS.supported, claimed_only: VERDICT_LABELS.claimed_only,
  gap: VERDICT_LABELS.gap, unsupported: VERDICT_LABELS.unsupported, unknown: "暂无判断",
};
export type StatusCounts = Record<PanoramaStatus, number>;
export const PANORAMA_FILTERS = ["all", "supported", "claimed_only", "gap"] as const;
export type PanoramaFilter = typeof PANORAMA_FILTERS[number];
export const PANORAMA_FILTER_LABELS: Record<PanoramaFilter, string> = {
  all: "全部", supported: VERDICT_LABELS.supported, claimed_only: VERDICT_LABELS.claimed_only, gap: VERDICT_LABELS.gap,
};
/** One record can match several views; the original saved status is never rewritten. */
export function panoramaFilterMatches(status: PanoramaStatus, filter: PanoramaFilter): boolean {
  return filter === "all" || status === filter;
}
export function filterSkillContexts(contexts: SkillContext[], filter: PanoramaFilter): SkillContext[] {
  return contexts.filter(context => panoramaFilterMatches(panoramaStatus(context.item.verdict), filter));
}
export function skillJobCount(contexts: SkillContext[]): number {
  return new Set(contexts.map(context => context.jobId)).size;
}
export interface JobContextGroup { jobId: string; jobTitle: string; contexts: SkillContext[]; }
/** Group by the saved jobId, never by a display title that two jobs may share. */
export function groupContextsByJob(contexts: SkillContext[]): JobContextGroup[] {
  const groups = new Map<string, JobContextGroup>();
  for (const context of contexts) {
    const group = groups.get(context.jobId);
    if (group) { group.contexts.push(context); continue; }
    groups.set(context.jobId, { jobId: context.jobId, jobTitle: context.jobTitle, contexts: [context] });
  }
  for (const group of groups.values()) {
    group.contexts.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    // The newest saved report is shown first, but only an explicit server flag is
    // ever labelled "最新报告"; recency in a loaded batch is not a global claim.
    const flagged = group.contexts.find(context => context.isLatestForJob === true);
    if (flagged && group.contexts[0] !== flagged) {
      group.contexts = [flagged, ...group.contexts.filter(context => context !== flagged)];
    }
  }
  return [...groups.values()].sort((a, b) =>
    (Date.parse(b.contexts[0]?.createdAt ?? "") || 0) - (Date.parse(a.contexts[0]?.createdAt ?? "") || 0));
}
export interface SkillContext {
  currentForOverview?: boolean;
  key: string; reportId: string; jobId: string; jobTitle: string; createdAt: string;
  isLatestForJob?: boolean; jobReportCount?: number; materials: MatchReport["materials"]; evidenceContextVersion: MatchReport["evidenceContextVersion"]; item: ReportItem;
}
export interface PanoramaSkill {
  key: string; name: string; category: string; contexts: SkillContext[]; counts: StatusCounts;
  jobMeasure?: SkillJobMeasure;
}

/** All saved counts stay independent of the visible status filter. */
export function skillRecordMeasure(skill: PanoramaSkill) {
  const total = skill.contexts.length;
  const { supported, unsupported, unknown } = skill.counts;
  const review = skill.contexts.filter(({ item }) => item.confirmationStatus === "rejected" || item.confirmationStatus === "corrected").length;
  return { supported, total, review, unassessed: unsupported + unknown };
}

export function hasAssessedRecord({ counts }: PanoramaSkill) {
  return counts.supported + counts.claimed_only + counts.gap > 0;
}

export interface SkillJobMeasure {
  supported: number; total: number; review: number; unassessed: number;
  jobs: number; omitted: number;
}

/** One current report per job: an explicit server "latest" flag wins, otherwise the
 * newest loaded report for that exact jobId, never a display title two jobs may share.
 * Every requirement record of the chosen report stays in the current set. */
export function currentJobContexts(contexts: SkillContext[]): { current: SkillContext[]; omitted: number } {
  const byJob = new Map<string, SkillContext[]>();
  for (const context of contexts) {
    const list = byJob.get(context.jobId);
    if (list) list.push(context); else byJob.set(context.jobId, [context]);
  }
  const current: SkillContext[] = [];
  for (const list of byJob.values()) {
    if (list.every(context => context.currentForOverview !== undefined)) {
      current.push(...list.filter(context => context.currentForOverview));
      continue;
    }
    const flagged = list.filter(context => context.isLatestForJob === true);
    const chosen = (flagged.length ? flagged : list).reduce((best, context) =>
      (Date.parse(context.createdAt) || 0) > (Date.parse(best.createdAt) || 0) ? context : best);
    for (const context of list) if (context.reportId === chosen.reportId) current.push(context);
  }
  return { current, omitted: contexts.length - current.length };
}

/** Count assessed requirements on current reports. Keep unsupported, unknown
 * and older records available in the evidence drawer. */
export function skillJobMeasure(skill: Pick<PanoramaSkill, "contexts">): SkillJobMeasure {
  const { current, omitted } = currentJobContexts(skill.contexts);
  const counts = countContexts(current);
  const total = counts.supported + counts.claimed_only + counts.gap;
  return { supported: counts.supported, total,
    review: current.filter(({ item }) => item.confirmationStatus === "rejected" || item.confirmationStatus === "corrected").length,
    unassessed: counts.unsupported + counts.unknown,
    jobs: skillJobCount(current), omitted };
}

// Category membership never implies two skills are interchangeable.
const categories: [string, string[]][] = [
  ["编程语言", ["python", "java", "javascript", "typescript", "c", "c++", "c#", "go", "rust", "r"]],
  ["数据与存储", ["sql", "mysql", "postgresql", "redis", "mongodb", "pandas", "numpy", "excel", "数据分析", "数据清洗", "数据可视化", "机器学习", "深度学习"]],
  ["框架与应用", ["react", "vue", "django", "flask", "fastapi", "spring", "spring boot", "node.js", "rest api", "html", "css"]],
  ["工程与协作", ["git", "linux", "docker", "kubernetes", "ci/cd", "pytest", "单元测试", "软件测试", "测试用例", "接口测试", "缺陷记录", "测试报告", "沟通", "团队协作"]],
];
export const PANORAMA_CATEGORIES = [...categories.map(([name]) => name), "其他 / 未分类"];
export function skillDisplayName(value: string): string { return value.trim().replace(/\s+/g, " "); }
export function panoramaStatus(verdict: string): PanoramaStatus {
  if (verdict === "verified") return "supported";
  if (isMaterialGap(verdict)) return "gap";
  return PANORAMA_STATUSES.includes(verdict as PanoramaStatus) ? verdict as PanoramaStatus : "unknown";
}
export function countContexts(contexts: SkillContext[]): StatusCounts {
  const counts = Object.fromEntries(PANORAMA_STATUSES.map(status => [status, 0])) as StatusCounts;
  for (const context of contexts) counts[panoramaStatus(context.item.verdict)]++;
  return counts;
}
export function buildSkillPanorama(reports: MatchReport[]) {
  const grouped = new Map<string, PanoramaSkill>(), unclassified: SkillContext[] = [], seen = new Set<string>();
  // Choose the report before grouping skills. A requirement dropped from a later
  // version belongs to history even if no newer item has the same skill name.
  const latest = new Map<string, MatchReport>();
  for (const report of reports) {
    // Explicit history must not become current while the latest detail is missing.
    if (report.isLatestForJob === false) continue;
    const previous = latest.get(report.jobId);
    const preferred = report.isLatestForJob === true;
    const flagged = previous?.isLatestForJob === true;
    if (!previous || (preferred && !flagged) || (preferred === flagged &&
        (Date.parse(report.createdAt) || 0) > (Date.parse(previous.createdAt) || 0))) {
      latest.set(report.jobId, report);
    }
  }
  for (const report of reports) for (const item of report.items) {
    const key = JSON.stringify([report.id, item.requirementId]);
    if (seen.has(key)) continue;
    seen.add(key);
    const context: SkillContext = { key, reportId: report.id, jobId: report.jobId, jobTitle: report.jobTitle,
      currentForOverview: latest.get(report.jobId)?.id === report.id,
      createdAt: report.createdAt, isLatestForJob: report.isLatestForJob, jobReportCount: report.jobReportCount, materials: report.materials, evidenceContextVersion: report.evidenceContextVersion, item };
    const { key: normalized, name } = skillIdentity(item.skill || "");
    if (!name) { unclassified.push(context); continue; }
    if (!grouped.has(normalized)) grouped.set(normalized, { key: normalized, name,
      category: categories.find(([, names]) => names.includes(normalized))?.[0] ?? "其他 / 未分类",
      contexts: [], counts: countContexts([]) });
    grouped.get(normalized)!.contexts.push(context);
  }
  const skills = [...grouped.values()].map(skill => ({ ...skill, counts: countContexts(skill.contexts),
    jobMeasure: skillJobMeasure({ contexts: skill.contexts }) }));
  const contexts = [...skills.flatMap(skill => skill.contexts), ...unclassified];
  return { skills, unclassified, counts: countContexts(contexts), contextCount: contexts.length,
    currentReports: [...latest.values()] };
}

export const SKILL_MATERIAL_LABELS = {
  missing: "待补材料", partial: "待完善", supported: "有依据", review: "待核对",
} as const;
export type SkillMaterialStatus = keyof typeof SKILL_MATERIAL_LABELS;

function materialStatus(item: ReportItem): SkillMaterialStatus {
  const tone = reportStatusTone(item);
  if (tone === "other") return "review";
  if (tone === "supported") return "supported";
  return effectiveReportStatus(item) === "gap" ? "missing" : "partial";
}

const statusOrder = { missing: 0, partial: 1, review: 2, supported: 3 };
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** The report resolves its scale across all requirements before choosing a skill.
 * A real zero is valid. Missing, invalid and unassessed scores are not zeroes.
 * Aggregate within a job first so a longer requirements list never gets more votes. */
export function skillMaterialRows({ currentReports, skills }: ReturnType<typeof buildSkillPanorama>, unverified = new Set<string>()) {
  const statusOf = (context: SkillContext) => unverified.has(context.key) ? "review" : materialStatus(context.item);
  const scales = new Map(currentReports.map(report => [report.id, resolveSupportScale(report.items)]));
  const rows = skills.flatMap(skill => {
    const contexts = skill.contexts.filter(context => context.currentForOverview);
    if (!contexts.length) return [];
    const groups = groupContextsByJob(contexts);
    const requirementScores = new Map<string, number>();
    let unrecorded = 0;
    const jobs = groups.map(group => {
      const scores = group.contexts.flatMap(context => {
        if (statusOf(context) === "review") return [];
        const { key, reportId, item } = context;
        const scale = scales.get(reportId)!;
        const { value } = supportMeasure({ score: item.finalScore, formulaVersion: item.formulaVersion, verdict: item.verdict }, scale);
        if (typeof value === "number") {
          requirementScores.set(key, value);
          return [value];
        }
        unrecorded++;
        return [];
      });
      return { ...group, score: mean(scores) };
    });
    const score = mean(jobs.flatMap(job => job.score === null ? [] : [job.score]));
    const pending = contexts.filter(context => !unverified.has(context.key) && reportStatusTone(context.item) === "gap");
    const pendingJobs = skillJobCount(pending);
    // Open an included record first when a different job lacks a verifiable source.
    const order = (context: SkillContext) => unverified.has(context.key) ? 4 : statusOrder[statusOf(context)];
    contexts.sort((a, b) => order(a) - order(b) || b.item.weight - a.item.weight);
    const status = statusOf(contexts[0]);
    const review = contexts.filter(context => statusOf(context) === "review").length;
    return [{ skill, contexts, status, jobs, score, requirementScores, unrecorded, pendingJobs, pending, review }];
  });
  rows.sort((a, b) => statusOrder[a.status] - statusOrder[b.status] || b.pendingJobs - a.pendingJobs
    || b.contexts[0].item.weight - a.contexts[0].item.weight);
  const priority = rows.filter(row => row.pendingJobs).sort((a, b) => b.pendingJobs - a.pendingJobs)[0];
  const rawReports = [...scales.values()].filter(scale => scale.mode === "raw").length;
  return { rows, priority, rawReports };
}

/** Compare presence by job, while each requirement keeps its own verdict and provenance. */
export function compareJobSkills(skills: PanoramaSkill[], left: string, right: string) {
  const rows = skills.flatMap(skill => {
    const current = skill.contexts.filter(context => context.currentForOverview);
    const a = current.filter(context => context.jobId === left);
    const b = current.filter(context => context.jobId === right);
    return left !== right && (a.length || b.length) ? [{ skill, a, b }] : [];
  });
  return {
    shared: rows.filter(row => row.a.length && row.b.length),
    onlyA: rows.filter(row => !row.b.length),
    onlyB: rows.filter(row => !row.a.length),
  };
}

/** Keep the selected skill while it has a record in the new filter; otherwise move
 * to the first skill that does, so the rail never describes a hidden card. */
export function selectionForFilter(landscape: ReturnType<typeof buildSkillPanorama>, selected: string | null, filter: PanoramaFilter): string | null {
  if (selected === null) return null;
  const assessed = landscape.skills.filter(hasAssessedRecord);
  const contexts = selected === "" ? landscape.unclassified : assessed.find(skill => skill.key === selected)?.contexts ?? [];
  if (filterSkillContexts(contexts, filter).length) return selected;
  const first = assessed.find(skill => filterSkillContexts(skill.contexts, filter).length);
  if (first) return first.key;
  return filterSkillContexts(landscape.unclassified, filter).length ? "" : null;
}

export interface PanoramaState {
  summaries: ReportSummary[]; reports: MatchReport[]; total: number | null;
  failures: Record<string, string>; listError: string; busy: boolean; hasMore: boolean; blocked: boolean;
}
export function initialPanoramaState(): PanoramaState {
  return { summaries: [], reports: [], total: null, failures: {}, listError: "", busy: false, hasMore: true, blocked: false };
}

/** One account, one bounded batch. No persistence, prefetch loop, report writes or latest inference. */
export function createSkillPanoramaSession(ownerId: string, api: {
  listReports(page: number, pageSize: number, filters?: { scope?: "product" | "all" }): Promise<Page<ReportSummary>>;
  getReport(id: string): Promise<MatchReport>;
  errorMessage(error: unknown): string;
}, publish: (state: PanoramaState) => void) {
  let state = initialPanoramaState(), active = false, generation = 0, nextPage = 1;
  const update = (patch: Partial<PanoramaState>) => { state = { ...state, ...patch }; publish(state); };
  const current = (ticket: number) => active && ticket === generation && !state.blocked;
  function block(message: string) {
    generation++;
    update({ ...initialPanoramaState(), blocked: true, hasMore: false, listError: message });
  }
  function identityFailure() { block("报告归属与当前账号不一致，已清空本次读取。请重新确认登录账号。"); }
  function sessionFailure(error: unknown): boolean {
    if ((error as { status?: number } | null)?.status !== 401) return false;
    block("登录状态已失效，已清空本次读取。请重新登录后查看。");
    return true;
  }
  function withListMetadata(report: MatchReport, summary: ReportSummary): MatchReport {
    if (report.isLatestForJob === summary.isLatestForJob && report.jobReportCount === summary.jobReportCount) return report;
    return { ...report, isLatestForJob: summary.isLatestForJob, jobReportCount: summary.jobReportCount };
  }
  async function details(ids: string[], ticket: number) {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(PANORAMA_CONCURRENCY, ids.length) }, async () => {
      while (current(ticket) && cursor < ids.length) {
        const id = ids[cursor++];
        try {
          const report = await api.getReport(id);
          if (!current(ticket)) return;
          const summary = state.summaries.find(value => value.id === id);
          if (report.id !== id || report.candidateId !== ownerId || report.jobId !== summary?.jobId) { identityFailure(); return; }
          const failures = { ...state.failures }; delete failures[id];
          update({ reports: [...state.reports.filter(value => value.id !== id), withListMetadata(report, summary)], failures });
        } catch (error) {
          if (!current(ticket) || sessionFailure(error)) return;
          update({ failures: { ...state.failures, [id]: api.errorMessage(error) } });
        }
      }
    }));
  }
  async function loadMore() {
    if (!active || state.busy || !state.hasMore || state.blocked) return;
    const ticket = generation;
    update({ busy: true, listError: "" });
    try {
      const page = await api.listReports(nextPage, PANORAMA_PAGE_SIZE, { scope: "product" });
      if (!current(ticket)) return;
      if (page.items.some(report => report.candidateId !== ownerId)) { identityFailure(); return; }
      const summariesById = new Map(state.summaries.map(summary => [summary.id, summary]));
      const fresh = new Set<string>();
      for (const summary of page.items) {
        const previous = summariesById.get(summary.id);
        if (previous && previous.jobId !== summary.jobId) { identityFailure(); return; }
        if (!previous) fresh.add(summary.id);
        summariesById.set(summary.id, summary);
      }
      const summaries = [...summariesById.values()];
      const reports = state.reports.map(report => withListMetadata(report, summariesById.get(report.id)!));
      nextPage = page.page + 1;
      update({ summaries, reports, total: page.total, hasMore: page.page * page.pageSize < page.total });
      await details([...fresh], ticket);
    } catch (error) {
      if (current(ticket) && !sessionFailure(error)) update({ listError: api.errorMessage(error) });
    } finally { if (current(ticket)) update({ busy: false }); }
  }
  return {
    activate() { active = true; generation++; nextPage = 1; update(initialPanoramaState()); },
    dispose() { active = false; generation++; },
    loadMore,
    async refresh() {
      if (!active || state.busy || state.blocked) return;
      generation++;
      nextPage = 1;
      update(initialPanoramaState());
      await loadMore();
    },
    async retryFailed() {
      if (!active || state.busy || state.blocked) return;
      const ticket = generation;
      update({ busy: true });
      try { await details(Object.keys(state.failures), ticket); }
      finally { if (current(ticket)) update({ busy: false }); }
    },
  };
}

