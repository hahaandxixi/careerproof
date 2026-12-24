import type { MatchReport, ReportEvidence, ReportItem } from "@/lib/api/domain";
import { reportTimestamp } from "@/lib/report-timestamp";

type SavedReport = { report: MatchReport };

function ruleLabel(version?: string) {
  const saved = version?.trim();
  if (!saved) return "未记录";
  if (/^evidence-v[345]$/.test(saved)) return saved.slice(9) + "（旧版）";
  if (/^evidence-v\d+$/.test(saved)) return saved.slice(9);
  return saved;
}

export function ReportStamp({ report }: SavedReport) {
  const versions = [...new Set((report.items ?? []).map(item => item.formulaVersion?.trim() || "未记录"))];
  const reportTime = report.createdAt && reportTimestamp(report.createdAt);
  const hasDate = Boolean(reportTime) && Number.isFinite(Date.parse(reportTime));
  return <>
    {hasDate ? <time dateTime={reportTime}>生成于 {new Date(reportTime).toLocaleString("zh-CN")}</time>
      : <span>生成时间未记录</span>}
    <span className="break-words" title={versions.join(" / ")}>规则 {versions.length > 1 ? "按项记录 · " : ""}{versions.map(ruleLabel).join(" / ") || "未记录"}</span>
  </>;
}

function counts(labels: string[], unit: string) {
  const groups = new Map<string, number>();
  for (const label of labels) groups.set(label, (groups.get(label) ?? 0) + 1);
  return [...groups].map(([label, count]) => label + " " + count + " " + unit).join(" · ");
}

function materialRole(material: MatchReport["materials"][number]) {
  if (material.kind === "resume") return "简历";
  if (material.materialRole === "reference") return "第三方参考";
  if (material.kind === "project" && material.materialRole === "portfolio") return "项目作品";
  return "用途未记录";
}

function semanticStep(report: MatchReport) {
  return report.retrievalSummary?.steps?.find(step => step.engine === "multilingual-minilm-docs-v1");
}

export function SavedScope({ report }: SavedReport) {
  const materials = report.materials ?? [];
  const step = semanticStep(report);
  const skipped = step?.skippedRequirementIds;
  const skippedCount = Array.isArray(skipped)
    ? report.items.filter(item => skipped.includes(item.requirementId)).length : 0;
  return <p>
    {materials.length > 0 ? counts(materials.map(materialRole), "份") : "材料版本未记录"}
    {skippedCount > 0 && <span className="text-amber-900"> · {skippedCount} 项未做语义检索</span>}
  </p>;
}

export function sourceRole(report: MatchReport, source: ReportEvidence) {
  const material = report.materials?.find(m => m.kind === "project" && m.id === source.projectVersionId);
  if (source.provenance === "reference" || material?.materialRole === "reference") return "第三方参考";
  if (source.evidenceType === "change_note") return "协作说明";
  if (source.evidenceType === "semantic_document_candidate" || source.evidenceType === "retrieved_context") return "检索线索";
  // The API defaults an absent source provenance to portfolio. Only the saved
  // selection establishes a project role on an older report.
  if (material?.materialRole === "portfolio") return "项目作品";
  return "来源用途未记录";
}

function skippedReason(report: MatchReport, requirementId: string) {
  const step = semanticStep(report);
  if (!Array.isArray(step?.skippedRequirementIds) || !step.skippedRequirementIds.includes(requirementId)) return null;
  const limit = step.semanticRequirementLimit;
  if (step.skipReason === "requirement_limit" && typeof limit === "number" && Number.isInteger(limit) && limit > 0) {
    return "本项未做语义检索，已达本次 " + limit + " 项上限。";
  }
  if (step.skipReason === "unavailable") return "本项未做语义检索，本地语义检索不可用。";
  return "本项未做语义检索，原因未记录。";
}

export function RequirementScope({ report, item, applicant = false }: SavedReport & { item: ReportItem; applicant?: boolean }) {
  const roles = item.evidenceList.map(source => sourceRole(report, source));
  const sources = counts(roles, "处");
  const collaboration = roles.includes("协作说明") || (item.skill === "Git" && roles.includes("检索线索"));
  const reference = roles.includes("第三方参考");
  const booking = /预约/.test(item.requirementTitle) && /冲突|重复/.test(item.requirementTitle);
  const pythonOnly = booking && !reference && /python/i.test(item.skill + item.requirementTitle)
    && item.evidenceList.some(s => /\.py$/i.test(s.filePath) && s.snippet?.trim())
    && !item.evidenceList.some(s => /预约|reserv|booking|slot/i.test(s.snippet)
      && /冲突|重复|conflict|duplicate|overlap|409|unique/i.test(s.snippet));
  if (pythonOnly) return <p className="mt-1 text-sm leading-6 text-amber-900">
    片段可核对 Python 的使用。预约时段如何判重、冲突时如何处理，仍需核实。
  </p>;
  if (applicant) {
    if (!collaboration && !reference) return null;
    return <p className="mt-1 text-sm leading-6 text-slate-700">
      {reference && "第三方参考不计入个人评级。"}
      {collaboration && "请说明你在协作中负责的部分。"}
    </p>;
  }
  const claimed = item.claimed || item.verdict === "claimed_only";
  const mixed = report.items.some(other => other.formulaVersion !== item.formulaVersion);
  const skipped = skippedReason(report, item.requirementId);
  const label = collaboration ? "协作说明 · 本人分工待核实"
    : reference ? "第三方参考 · 不计个人评级"
    : claimed && !sources ? "简历自述" : sources ? "来源信息" : "";
  const parts = [
    mixed && "规则 " + ruleLabel(item.formulaVersion),
    sources,
    claimed && "简历自述",
  ].filter(Boolean);
  if (!collaboration && !reference && !claimed && !mixed && !skipped) return null;
  return <details className="mt-1 break-words text-sm leading-6 text-slate-700">
    <summary className="w-fit cursor-pointer text-brand-hover">
      {label || (!skipped && "本项规则")}
      {skipped && <span className="text-amber-900">{label && " · "}仅查关键词和规则</span>}
    </summary>
    {!!parts.length && <p title={item.formulaVersion}>{parts.join(" · ")}</p>}
    {reference && <p>第三方参考不计入个人评级。</p>}
    {collaboration && <p>说明可能包含转述，实际分工待面试核对。</p>}
    {skipped && <p className="text-amber-900">{skipped}</p>}
  </details>;
}
