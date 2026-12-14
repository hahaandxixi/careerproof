import type { MatchReport, Page, ReportItem, ReportSummary } from "./api/domain.ts";

import { isMaterialGap, VERDICT_LABELS } from "./verdict-display.js";

export const PANORAMA_PAGE_SIZE = 12;
export const PANORAMA_CONCURRENCY = 3;
export const PANORAMA_STATUSES = ["supported", "claimed_only", "gap", "unsupported", "unknown"] as const;
export type PanoramaStatus = typeof PANORAMA_STATUSES[number];
export const PANORAMA_STATUS_LABELS: Record<PanoramaStatus, string> = {
  supported: VERDICT_LABELS.supported, claimed_only: VERDICT_LABELS.claimed_only,
  gap: VERDICT_LABELS.gap, unsupported: VERDICT_LABELS.unsupported, unknown: "状态未知 / 未评估",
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
type SkillItem = Pick<ReportItem, "requirementId" | "requirementTitle" | "skill" | "verdict" | "confirmationStatus"> & Partial<ReportItem>;
export type PanoramaReport = ReportSummary & Pick<MatchReport, "materials" | "reviewRevision"> & { items: SkillItem[] };

export interface SkillContext {
  key: string; reportId: string; jobId: string; jobTitle: string; createdAt: string;
  isLatestForJob?: boolean; jobReportCount?: number; materials: MatchReport["materials"]; evidenceContextVersion: MatchReport["evidenceContextVersion"]; item: SkillItem;
}
export interface PanoramaSkill {
  key: string; name: string; category: string; contexts: SkillContext[]; counts: StatusCounts;
}

/** The denominator is the full loaded, deduplicated record set, never the active status filter. */
export function skillRecordMeasure(skill: PanoramaSkill) {
  const total = skill.contexts.length;
  const { supported, claimed_only, gap, unsupported, unknown } = skill.counts;
  const assessed = supported + claimed_only + gap;
  const review = skill.contexts.filter(({ item }) => item.confirmationStatus === "rejected" || item.confirmationStatus === "corrected").length;
  return { supported, total, review, unassessed: unsupported + unknown,
    ratio: total && assessed ? supported / total : null };
}

// Exact display grouping only, not an ontology, alias resolver or ability taxonomy.
const categories: [string, string[]][] = [
  ["编程语言", ["python", "java", "javascript", "typescript", "c", "c++", "c#", "go", "rust", "r"]],
  ["数据与存储", ["sql", "mysql", "postgresql", "redis", "mongodb", "pandas", "numpy", "excel", "数据分析", "数据清洗"]],
  ["框架与应用", ["react", "vue", "django", "flask", "fastapi", "spring", "spring boot", "node.js", "html", "css"]],
  ["工程与协作", ["git", "linux", "docker", "kubernetes", "pytest", "单元测试", "软件测试", "测试用例", "接口测试", "缺陷记录", "测试报告", "沟通", "团队协作"]],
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
export function buildSkillPanorama(reports: PanoramaReport[]) {
  const grouped = new Map<string, PanoramaSkill>(), unclassified: SkillContext[] = [], seen = new Set<string>();
  for (const report of reports) for (const item of report.items) {
    const key = JSON.stringify([report.id, item.requirementId]);
    if (seen.has(key)) continue;
    seen.add(key);
    const context: SkillContext = { key, reportId: report.id, jobId: report.jobId, jobTitle: report.jobTitle,
      createdAt: report.createdAt, isLatestForJob: report.isLatestForJob, jobReportCount: report.jobReportCount, materials: report.materials, evidenceContextVersion: report.evidenceContextVersion, item };
    const name = skillDisplayName(item.skill || "");
    if (!name) { unclassified.push(context); continue; }
    const normalized = name.toLowerCase();
    if (!grouped.has(normalized)) grouped.set(normalized, { key: normalized, name,
      category: categories.find(([, names]) => names.includes(normalized))?.[0] ?? "其他 / 未分类",
      contexts: [], counts: countContexts([]) });
    grouped.get(normalized)!.contexts.push(context);
  }
  const skills = [...grouped.values()].map(skill => ({ ...skill, counts: countContexts(skill.contexts) }));
  const contexts = [...skills.flatMap(skill => skill.contexts), ...unclassified];
  return { skills, unclassified, counts: countContexts(contexts), contextCount: contexts.length };
}

/** Keep the selected skill while it has a record in the new filter; otherwise move
 * to the first skill that does, so the rail never describes a hidden card. */
export function selectionForFilter(landscape: ReturnType<typeof buildSkillPanorama>, selected: string | null, filter: PanoramaFilter): string | null {
  if (selected === null) return null;
  const assessed = landscape.skills.filter(skill => skillRecordMeasure(skill).ratio !== null);
  const contexts = selected === "" ? landscape.unclassified : assessed.find(skill => skill.key === selected)?.contexts ?? [];
  if (filterSkillContexts(contexts, filter).length) return selected;
  const first = assessed.find(skill => filterSkillContexts(skill.contexts, filter).length);
  if (first) return first.key;
  return filterSkillContexts(landscape.unclassified, filter).length ? "" : null;
}

export interface PanoramaState {
  summaries: ReportSummary[]; reports: PanoramaReport[]; total: number | null; loadingReportId?: string;
  failures: Record<string, string>; listError: string; busy: boolean; hasMore: boolean; blocked: boolean;
}
export function initialPanoramaState(): PanoramaState {
  return { summaries: [], reports: [], total: null, failures: {}, loadingReportId: undefined, listError: "", busy: false, hasMore: true, blocked: false };
}

interface PanoramaReader {
  listSkillPanorama?(page: number, pageSize: number): Promise<Page<PanoramaReport>>;
  listReports(page: number, pageSize: number, filters?: { scope?: "product" | "all" }): Promise<Page<ReportSummary>>;
  getReport(id: string): Promise<MatchReport>;
}

export function panoramaReader(api: PanoramaReader): PanoramaReader {
  return { listSkillPanorama: api.listSkillPanorama, listReports: api.listReports, getReport: api.getReport };
}

// A detail view must belong to exactly the snapshot that supplied the chart.
// Display names alone cannot distinguish two uploads or two same-title jobs.
function sameSnapshot(summary: PanoramaReport, detail: PanoramaReport) {
  if (summary.evidenceContextVersion !== detail.evidenceContextVersion ||
      (summary.reviewRevision ?? 0) !== (detail.reviewRevision ?? 0) ||
      summary.materials.length !== detail.materials.length || summary.items.length !== detail.items.length) return false;
  const materialKey = (m: PanoramaReport["materials"][number]) =>
    JSON.stringify([m.kind, m.id, m.versionNumber, m.contentHash, m.materialRole ?? "portfolio"]);
  const keys = new Set(detail.materials.map(materialKey));
  if (!summary.materials.every(m => keys.has(materialKey(m)))) return false;
  const requirements = new Map(detail.items.map(item => [item.requirementId, item]));
  return summary.items.every(item => {
    const actual = requirements.get(item.requirementId);
    return actual && actual.skill === item.skill && actual.requirementTitle === item.requirementTitle &&
      actual.verdict === item.verdict && actual.confirmationStatus === item.confirmationStatus;
  });
}

/** One account, one bounded batch. No persistence, prefetch loop, report writes or latest inference. */
export function createSkillPanoramaSession(ownerId: string, api: PanoramaReader & {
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
  function withListMetadata(report: PanoramaReport, summary: ReportSummary): PanoramaReport {
    if (report.isLatestForJob === summary.isLatestForJob && report.jobReportCount === summary.jobReportCount) return report;
    return { ...report, isLatestForJob: summary.isLatestForJob, jobReportCount: summary.jobReportCount };
  }
  const pending = new Set<string>();
  async function details(ids: string[], ticket: number) {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(PANORAMA_CONCURRENCY, ids.length) }, async () => {
      while (current(ticket) && cursor < ids.length) {
        const id = ids[cursor++];
        if (pending.has(id)) continue;
        pending.add(id);
        if (api.listSkillPanorama) update({ loadingReportId: id });
        try {
          const report = await api.getReport(id);
          if (!current(ticket)) return;
          const summary = state.summaries.find(value => value.id === id);
          if (report.id !== id || report.candidateId !== ownerId || report.jobId !== summary?.jobId) { identityFailure(); return; }
          if (api.listSkillPanorama) {
            const listed = state.reports.find(value => value.id === id);
            if (!listed || !sameSnapshot(listed, report)) {
              update({ failures: { ...state.failures, [id]: "报告或材料版本已变化，请刷新后核对。" } });
              continue;
            }
          }
          const failures = { ...state.failures }; delete failures[id];
          const available = new Map(state.reports.map(value => [value.id, value]));
          available.set(id, withListMetadata(report, summary));
          update({ reports: state.summaries.flatMap(row => available.get(row.id) ?? []), failures });
        } catch (error) {
          if (!current(ticket) || sessionFailure(error)) return;
          update({ failures: { ...state.failures, [id]: api.errorMessage(error) } });
        } finally {
          if (current(ticket)) {
            pending.delete(id);
            if (state.loadingReportId === id) update({ loadingReportId: [...pending].pop() });
          }
        }
      }
    }));
  }
  async function loadMore() {
    if (!active || state.busy || !state.hasMore || state.blocked) return;
    const ticket = generation;
    update({ busy: true, listError: "" });
    try {
      const batch = api.listSkillPanorama ? await api.listSkillPanorama(nextPage, PANORAMA_PAGE_SIZE) : undefined;
      const page = batch ?? await api.listReports(nextPage, PANORAMA_PAGE_SIZE, { scope: "product" });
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
      const available = new Map(state.reports.map(report => [report.id, report]));
      for (const row of batch?.items ?? []) {
        const previous = available.get(row.id);
        if (!previous || !sameSnapshot(row, previous)) available.set(row.id, row);
      }
      const reports = summaries.flatMap(summary => {
        const ready = available.get(summary.id);
        return ready ? [withListMetadata(ready, summary)] : [];
      });
      nextPage = page.page + 1;
      update({ summaries, reports, total: page.total, hasMore: page.page * page.pageSize < page.total });
      if (!batch) await details([...fresh], ticket);
    } catch (error) {
      if (current(ticket) && !sessionFailure(error)) update({ listError: api.errorMessage(error) });
    } finally { if (current(ticket)) update({ busy: false }); }
  }
  return {
    activate() { active = true; generation++; pending.clear(); nextPage = 1; update(initialPanoramaState()); },
    dispose() { active = false; generation++; },
    loadMore,
    async loadReport(context: SkillContext) {
      if (!active || state.blocked) return;
      const row = state.reports.find(value => value.id === context.reportId && value.jobId === context.jobId);
      const item = row?.items.find(value => value.requirementId === context.item.requirementId);
      if (!item || item.evidenceList !== undefined) return;
      await details([context.reportId], generation);
    },
    async refresh() {
      if (!active || state.busy || state.blocked) return;
      generation++;
      pending.clear();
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

