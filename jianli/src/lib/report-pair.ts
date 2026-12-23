import type { MatchReport, Page, ReportComparison, ReportSummary } from "./api/domain";
import type { ReportComparisonReturn } from "./report-navigation";
import { displayJobTitle, displayMaterialTitle } from "./demo-display-identity.js";

export function sameReportScope(reference: ReportSummary, report: ReportSummary) {
  return report.jobId === reference.jobId && report.candidateId === reference.candidateId;
}
export function reportPairOptionLabel(report: ReportSummary, peers: readonly ReportSummary[] = []) {
  const content = (row: ReportSummary) => {
    const time = new Date(row.createdAt).toLocaleString("zh-CN", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const versions = row.materials?.map(material =>
      `${displayMaterialTitle(material.title || (material.kind === "resume" ? "简历" : "项目"), material.id)} v${material.versionNumber}`,
    ).join(" / ") || "未记录材料版本";
    return `${time} · ${versions}`;
  };
  const label = content(report);
  return peers.some(row => row.id !== report.id && content(row) === label) ? `${label} · 报告 ${report.id}` : label;
}

export function reportPairLabel(report: ReportSummary, peers: readonly ReportSummary[] = []) {
  return `${displayJobTitle(report.jobTitle || "岗位报告", report.jobId)} · ${reportPairOptionLabel(report, peers)}`;
}
export type ReportPairValue = { comparison: ReportComparison; base: MatchReport; current: MatchReport; returnTo?: ReportComparisonReturn };
export type ReportPairState = {
  reports: ReportSummary[]; page: number; hasMore: boolean; listing: boolean;
  baseId: string; targetId: string; busy: boolean; error: string; value: ReportPairValue | null;
};
type PairApi = {
  listReports(page: number, size: number, filters: { jobId: string; candidateId: string; scope: "product" }): Promise<Page<ReportSummary>>;
  getReport(id: string): Promise<MatchReport>;
  compareReports(baseId: string, targetId: string): Promise<ReportComparison>;
  errorMessage(error: unknown): string;
};
export function createReportPairSession(
  reference: ReportSummary, api: PairApi, publish: (state: ReportPairState) => void,
  initialBaseId = "",
) {
  let active = true, listEpoch = 0, compareEpoch = 0;
  let state: ReportPairState = {
    reports: [reference], page: 0, hasMore: true, listing: false,
    baseId: initialBaseId && initialBaseId !== reference.id ? initialBaseId : "",
    targetId: reference.id, busy: false, error: "", value: null,
  };
  const emit = (patch: Partial<ReportPairState>) => { if (active) { state = { ...state, ...patch }; publish(state); } };
  async function comparePair(baseId: string, targetId: string, returnTo?: ReportComparisonReturn) {
    const ticket = ++compareEpoch;
    emit({ busy: true, error: "", value: null });
    try {
      const [comparison, base, current] = await Promise.all([api.compareReports(baseId, targetId), api.getReport(baseId), api.getReport(targetId)]);
      if (!active || ticket !== compareEpoch) return;
      if (base.id !== baseId || current.id !== targetId || comparison.baseId !== baseId || comparison.targetId !== targetId ||
          !sameReportScope(reference, base) || !sameReportScope(reference, current) ||
          base.recordProvenance === "test_fixture" || current.recordProvenance === "test_fixture") throw new Error("报告身份或岗位不一致，已停止显示对照。");
      const value = { comparison, base, current };
      if (!returnTo) {
        emit({ value });
        return;
      }
      // Saved choices can be beyond page one. Their authorized reads supply the options.
      const reports = [...new Map([...state.reports, base, current].map(report => [report.id, report])).values()];
      emit({ reports, baseId, targetId, value: { ...value, returnTo } });
    } catch (error) { if (ticket === compareEpoch) emit({ error: api.errorMessage(error) }); }
    finally { if (ticket === compareEpoch) emit({ busy: false }); }
  }
  return {
    activate() { active = true; emit({ listing: false, busy: false }); },
    dispose() { active = false; listEpoch++; compareEpoch++; state = { ...state, listing: false, busy: false }; },
    select(side: "baseId" | "targetId", id: string) {
      compareEpoch++;
      emit({ [side]: id, busy: false, error: "", value: null });
    },
    async loadMore(returnTo?: ReportComparisonReturn | Pick<ReportPairState, "baseId" | "targetId">, compareInitial = false) {
      if (!active || state.listing || !state.hasMore) return;
      const ticket = ++listEpoch, page = state.page + 1;
      const interaction = compareEpoch;
      emit({ listing: true, error: "" });
      try {
        const result = await api.listReports(page, 50, { jobId: reference.jobId, candidateId: reference.candidateId, scope: "product" });
        if (!active || ticket !== listEpoch) return;
        const reports = [...new Map([...state.reports, ...result.items.filter(report => sameReportScope(reference, report) && report.recordProvenance !== "test_fixture")].map(report => [report.id, report])).values()];
        const requested = page === 1 && state.baseId === initialBaseId && initialBaseId && !reports.some(report => report.id === initialBaseId);
        let baseUnavailable = false;
        if (requested) {
          const saved = await api.getReport(initialBaseId).catch(() => undefined);
          if (!active || ticket !== listEpoch) return;
          if (saved?.id === initialBaseId && sameReportScope(reference, saved) && saved.recordProvenance !== "test_fixture") reports.push(saved);
          else baseUnavailable = state.baseId === initialBaseId;
        }
        emit({ reports, page: result.page, hasMore: result.page * result.pageSize < result.total,
          baseId: baseUnavailable ? "" : state.baseId || reports.find(report => report.id !== state.targetId)?.id || "",
          ...(baseUnavailable ? { error: "无法读取链接指定的基准报告，请从列表选择同岗位报告。" } : {}) });
      } catch (error) { if (ticket === listEpoch) emit({ error: api.errorMessage(error) }); }
      finally { if (ticket === listEpoch) emit({ listing: false }); }
      if (!active || ticket !== listEpoch || interaction !== compareEpoch || state.page !== 1 || state.error) return;
      if (returnTo) {
        const { baseId, targetId } = returnTo;
        if ("hash" in returnTo) await comparePair(baseId, targetId, returnTo);
        else if (baseId !== targetId && [baseId, targetId].every(id => state.reports.some(row => row.id === id))) {
          emit({ baseId, targetId });
        }
      } else if (compareInitial && initialBaseId && state.baseId === initialBaseId && state.baseId !== state.targetId) {
        await comparePair(state.baseId, state.targetId);
      }
    },
    async compare() {
      const { baseId, targetId } = state;
      if (!baseId || !targetId || baseId === targetId) { emit({ error: "请选择两份不同的报告。", value: null }); return; }
      if (![baseId, targetId].every(id => state.reports.some(report => report.id === id && sameReportScope(reference, report)))) {
        emit({ error: "请从列表选择两份同岗位报告。", value: null }); return;
      }
      await comparePair(baseId, targetId);
    },
  };
}
