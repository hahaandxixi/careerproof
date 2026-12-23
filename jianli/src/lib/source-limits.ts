import type { MatchReport, ReportEvidence, ReportItem } from "./api/domain";
import { sourceContextVerified } from "./analysis-status";

export function sourceLimit(report: Pick<MatchReport, "materials" | "evidenceContextVersion">, source: ReportEvidence): { label: string; detail: string; readable: boolean } | null {
  if (source.projectVersionId && !report.materials.some(m => m.id === source.projectVersionId))
    return { label: "不在本报告材料范围", detail: "不能展示未包含在固定材料清单中的来源；请核对原报告授权与版本。", readable: false };
  if (!source.snippet?.trim() || source.lineStart < 1 || source.lineEnd < source.lineStart)
    return { label: "来源暂不可读", detail: "本条引用缺少可读取原文或有效定位，请核对历史材料；不会跳转到最新版本替代。", readable: false };
  if (!sourceContextVerified(report.evidenceContextVersion))
    return { label: "历史完整性信息不足", detail: "保留当时来源，尚不能确认完整上下文；请核对原始版本。", readable: true };
  return null;
}

// Different detectors can point to exactly the same saved lines. Keep the
// original index for links and prefer the actual citation over an uncited hit.
export function distinctReportSources(item: ReportItem, cited: readonly string[] = []) {
  const groups = new Map<string, {source: ReportEvidence; index: number}>();
  const priority = (source: ReportEvidence) => !source.citationId ? 0 : cited.includes(source.citationId) ? 2 : 1;
  item.evidenceList.forEach((source, index) => {
    // A missing path or version in an old report cannot establish identity.
    const key = source.filePath && source.projectVersionId && source.snippet
      ? JSON.stringify([source.projectVersionId, source.projectFileId, source.filePath, source.provenance,
        source.lineStart, source.lineEnd, source.contentHash, source.snippet])
      : String(index);
    const previous = groups.get(key);
    if (!previous || priority(source) > priority(previous.source)) groups.set(key, {source, index});
  });
  return Array.from(groups.values());
}

export function unsentRuleSources(item: ReportItem) {
  return distinctReportSources(item).filter(({source})=>!source.citationId);
}

export function readableSoleReportSource(report: MatchReport, item: ReportItem): ReportEvidence | undefined {
  if (item.evidenceList.length !== 1) return undefined;
  const [source] = item.evidenceList;
  return sourceLimit(report, source)?.readable === false ? undefined : source;
}

export function historicalScopeOnly(item: ReportItem) {
  return /规则层保存了未发送证据/.test(item.aiInformationGap ?? "");
}
