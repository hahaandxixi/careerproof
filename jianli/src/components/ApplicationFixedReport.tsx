import type { ReactNode } from "react";
import type { ApplicationView } from "@/lib/api/client";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { displayJobTitle, displayMaterialTitle, identityLabel } from "@/lib/demo-display-identity.js";
import { evidenceWorkspace } from "@/lib/evidence-workspace";
import { heatmapReview } from "@/lib/heatmap-cell.js";
import { invalidNarrativeCitations, readableCitationText } from "@/lib/report-citations";
import { isRuleCountSummary, reportModeLabel, reportSummaryText } from "@/lib/report-display";
import { resolveSupportScale, supportMeasure, supportScaleNote, type SupportScale } from "@/lib/support-index.js";
import { REVIEW_VERDICT_LABELS as VERDICT } from "@/lib/verdict-display.js";
import EvidenceSnippet from "./EvidenceSnippet";
import IdentityName from "./IdentityName";
import ReportMaterialVersions from "./ReportMaterialVersions";
import { ReportStamp, RequirementScope, SavedScope, sourceRole } from "./ReportScope";
import SourceIdentity, { SourceIdentityDetails } from "./SourceIdentity";
import SupportMeasureDetails from "./SupportMeasureDetails";

export default function ApplicationFixedReport({ application, requirementId, children }: {
  application: ApplicationView;
  requirementId: string;
  children: ReactNode;
}) {
  const report = frozenReport(application);
  if (!report) return null;
  if (application.partialShare) return <AuthorizedReportReader report={report} />;
  return <>
    <FixedReportOverview application={application} />
    <div className="enterprise-fixed-review">
      <div className="enterprise-fixed-source"><SelectedRequirementEvidence application={application} requirementId={requirementId} embeddedInReport /></div>
      {children}
    </div>
  </>;
}

export function AuthorizedReportReader({ report }: { report: MatchReport }) {
  const { materials, items } = report;
  const byId = new Map<string, MatchReport["materials"]>();
  materials.forEach(m => byId.set(m.id, [...(byId.get(m.id) ?? []), m]));
  const visibleItems = items.map(({ requirementId, requirementTitle, evidenceList }) => ({
    requirementId, requirementTitle,
    sources: (evidenceList ?? []).filter(source => {
      const matches = byId.get(source.projectVersionId ?? "") ?? [];
      return matches.length === 1 && matches[0].kind !== "resume";
    }),
  })).filter(item => item.sources.length);
  return <section aria-label="本次授权材料" className="space-y-3">
    <h2 className="text-lg font-semibold">本次授权材料</h2>
    <p className="text-sm text-slate-600">求职者仅分享了部分材料。完整报告和评分未授权，不能用于评分对照或生成核验建议。</p>
    <ReportMaterialVersions materials={materials} />
    {!visibleItems.length && <p className="text-sm">{materials.length && materials.every(m => m.kind === "resume")
      ? "本次仅授权简历，没有项目片段。" : "所选材料暂无可核对的项目片段。"}</p>}
    {visibleItems.map(item => <section key={item.requirementId} className="space-y-2">
      <h3 className="font-semibold">{item.requirementTitle}</h3>
      {item.sources.map((source, i) => <EvidenceSnippet key={i} evidence={source} materials={materials} theme="dark" />)}
    </section>)}
  </section>;
}

export function frozenReport(application: ApplicationView) {
  const report = application.report;
  if (!report || application.status === "withdrawn" || report.id !== application.reportId || report.jobId !== application.jobId) return undefined;
  return report;
}

export function FixedReportOverview({application}:{application:ApplicationView}){
  const report=application.report;
  if(!report)return null;
  const counts=evidenceWorkspace(report.items);
  const materials=report.materials ?? [];
  return <div className="space-y-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0"><h2 className="break-words text-xl font-semibold"><IdentityName name={application.candidateName} identityId={application.candidateId}/> · 投递时固定报告</h2><p className="mt-1 break-words text-sm text-slate-600">{displayJobTitle(report.jobTitle || application.jobTitle, application.jobId)}</p></div>
      {reportModeLabel(report) && <span className="rounded-lg bg-brand-surface px-3 py-2 text-sm text-brand-secondary">{reportModeLabel(report)}</span>}
    </div>
    <div className="flex flex-wrap gap-x-4 text-sm text-slate-700"><ReportStamp report={report} /></div>
    <dl className="flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-slate-200 py-2 text-sm text-slate-700">
      <div className="flex items-baseline gap-2"><dt>有证据支持</dt><dd className="text-base font-semibold tabular-nums text-emerald-700">{counts.supported.length}</dd></div>
      <div className="flex items-baseline gap-2"><dt>待补材料</dt><dd className="text-base font-semibold tabular-nums text-amber-700">{counts.gaps.length}</dd></div>
      <div className="flex items-baseline gap-2"><dt>岗位要求</dt><dd className="text-base font-semibold tabular-nums text-slate-900">{report.items.length}</dd></div>
    </dl>
    {counts.other.length>0&&<p className="text-sm text-slate-600">未覆盖或需复核 {counts.other.length} 项</p>}
    {!application.canTransfer && <details className="border-t border-slate-200 pt-3 text-sm text-slate-600"><summary className="w-fit cursor-pointer py-1 text-brand-hover">报告时间、材料版本与判断范围</summary>
      <div className="mt-2 leading-6"><SavedScope report={report} /></div>
      <ul className="mt-2 space-y-1">{materials.map(material=><li key={`${material.kind}:${material.id}`} className="break-words">{displayMaterialTitle(material.title, material.id)} · {material.versionNumber ? <>第{material.versionNumber}版</> : "版本未记录"}{material.materialRole === "reference" && " · 第三方参考"}</li>)}</ul>
      {!materials.length&&<p className="mt-2">历史报告未记录材料版本清单，请按保存的来源核对。</p>}
      {report.summary && !isRuleCountSummary(report.summary) && <p className="mt-3 leading-6">{reportSummaryText(report.summary)}</p>}
      <p className="mt-2 leading-6">此处仅展示投递时授权的版本。平台未执行代码，不判断录用结果。</p>
    </details>}
  </div>;
}

function savedRequirementInterpretation(item: ReportItem, report: MatchReport) {
  // Rejected text may remain in a fixed snapshot. Both compact and complete
  // views adopt only validated, non-fallback AI interpretation.
  const invalidCitations = invalidNarrativeCitations(item).length > 0;
  const useAi = item.aiStatus === "validated" && !report.aiFallbackUsed && !invalidCitations;
  const aiExplanation = useAi && item.aiExplanation?.trim() ? item.aiExplanation : null;
  const ruleGap = item.evidenceLevelGap;
  const genericFollowUp = ruleGap?.startsWith("先对照") && ruleGap.includes("，逐条核对本项岗位要求。")
    && ruleGap.endsWith("文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。");
  const gap = (useAi ? item.aiInformationGap : null) || (genericFollowUp ? null : ruleGap);
  return { aiExplanation, gap, invalidCitations };
}

function SavedRequirementInterpretation({ item, interpretation }: {
  item: ReportItem;
  interpretation: ReturnType<typeof savedRequirementInterpretation>;
}) {
  const { aiExplanation, gap, invalidCitations } = interpretation;
  return <>
    {invalidCitations && <p className="text-sm text-amber-900">历史AI解释的引用需重新核对，当前显示规则判断。</p>}
    <p className="break-words text-base leading-7"><span className="font-medium">{aiExplanation ? "AI解释" : "规则解释"}：</span>{aiExplanation?readableCitationText(item,aiExplanation):item.explanation}</p>
    {gap && <p className="text-sm text-slate-700">待核对：{gap}</p>}
  </>;
}

export function CompleteFixedRequirements({ report }: { report: MatchReport }) {
  const scale = resolveSupportScale(report.items);
  return <details className="rounded-xl border border-slate-200 p-4">
    <summary className="cursor-pointer text-sm font-medium text-brand-hover">查看完整逐项报告（{report.items.length}项）</summary>
    <ul className="mt-4 space-y-3">
      {report.items.map(item => <SavedRequirementDetail key={item.requirementId} item={item} report={report} scale={scale} />)}
    </ul>
    {report.items.length > 0 && <details className="mt-4 text-sm leading-6 text-slate-600">
      <summary className="w-fit cursor-pointer py-2 text-brand-hover">计量详情</summary>
      <p>{supportScaleNote(scale)}</p>
    </details>}
  </details>;
}

function SavedRequirementDetail({ item, report, scale }: { item: ReportItem; report: MatchReport; scale: SupportScale }) {
  const measure=supportMeasure({score:item.finalScore,formulaVersion:item.formulaVersion,verdict:item.verdict},scale);
  const interpretation = savedRequirementInterpretation(item, report);
  const duplicateReason = interpretation.aiExplanation === null && item.evidenceLevelReason === item.explanation;
  const levelReason = duplicateReason ? undefined : item.evidenceLevelReason;
  return <li className="rounded-lg border border-slate-200 p-3 text-sm">
    <strong>{item.requirementTitle || item.skill}</strong>
    <p className="mt-2 text-base">{VERDICT[item.verdict] ?? item.verdict}</p>
    <RequirementScope report={report} item={item} />
    {measure.ratio!=null&&<p className="mt-2">{scale.label} {measure.text}</p>}
    {measure.issue&&item.verdict!=="unsupported"&&<p role="status" className="mt-2 text-amber-900">{measure.issue}；原始值 {String(measure.raw??"未记录")}。</p>}
    <details className="mt-2 text-sm"><summary className="cursor-pointer text-brand-hover">原报告计量与等级</summary><SupportMeasureDetails raw={item.finalScore} formulaVersion={item.formulaVersion}/><p>{item.evidenceLevelLabel??"未评级"}{levelReason && <> · {levelReason}</>}</p></details>
    <div className="mt-2 space-y-2"><SavedRequirementInterpretation item={item} interpretation={interpretation}/></div>
    {item.evidenceList.length > 0 && <details className="mt-2"><summary className="cursor-pointer text-brand-hover">查看本次授权引用片段</summary>{item.evidenceList.map((source, index) => <div key={index} className="mt-2 text-xs"><p className="break-all">{sourceRole(report, source)} · <SourceIdentity source={source} materials={report.materials ?? []} /> · 第{source.lineStart}—{source.lineEnd}行</p><pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-2">{source.snippet}</pre><SourceIdentityDetails source={source} /></div>)}</details>}
  </li>;
}

export function SelectedRequirementEvidence({ application, requirementId, embeddedInReport = false, onOpenReport }: {
  application: ApplicationView; requirementId: string; embeddedInReport?: boolean; onOpenReport?: () => void;
}) {
  const report = frozenReport(application);
  const item = report?.items.find(value => value.requirementId === requirementId);
  const source = item?.evidenceList[0];
  const review = item ? heatmapReview(item).label : "";
  const department = embeddedInReport && application.canTransfer;
  const verdict = item && (department && item.verdict === "partial" ? "部分支持"
    : department && item.verdict === "gap" ? "待补" : VERDICT[item.verdict] ?? item.verdict);
  if (!report) return null;
  return <section className="panel space-y-2 border-brand-line" aria-label="当前格子的固定报告依据">
    <h2 className="font-semibold">
      {!embeddedInReport && <><IdentityName name={application.candidateName} identityId={application.candidateId}/> · </>}
      {item?.requirementTitle || "该报告未包含这条要求"}
    </h2>
    {item ? <>
      <div className="flex flex-wrap items-baseline gap-x-3 text-sm"><strong>{verdict}</strong>{review && <span className="font-medium text-amber-900">{review}</span>}</div>
      {!department && <RequirementScope report={report} item={item} />}
      {source ? <div className="enterprise-source-code"><p className="enterprise-source-code-meta">{item.evidenceList.length > 1 && sourceRole(report, source) + " · "}<SourceIdentity source={source} materials={report.materials} /> · 第{source.lineStart}–{source.lineEnd}行</p><EvidenceSnippet evidence={source} materials={report.materials} showContextNote={false} theme="dark"/><SourceIdentityDetails source={source} /></div> : <p className="rounded border border-dashed border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{department ? "暂无可定位的项目片段" : item.verdict === "unsupported" ? "此项暂未评估，请核对岗位要求与材料。" : item.verdict === "claimed_only" ? "暂无可定位引用；目前仅见简历声明。" : "这份固定报告没有记录可定位引用。"}</p>}
      {(!department || item.evidenceList.length > 1) && <details className="text-sm">
        <summary className="disclosure">{department ? `其他证据（${item.evidenceList.length - 1}）` : "判断依据"}</summary>
        <div className="mt-2 space-y-2">
          {!department && <SavedRequirementInterpretation item={item} interpretation={savedRequirementInterpretation(item, report)}/>}
          {item.evidenceList.slice(1).map((extra, index) => <div key={`${extra.citationId}-${index}`} className="rounded bg-slate-50 p-2 text-xs"><p>{sourceRole(report, extra)} · <SourceIdentity source={extra} materials={report.materials} /> · 第{extra.lineStart}–{extra.lineEnd}行</p><EvidenceSnippet evidence={extra} materials={report.materials} showContextNote={false}/></div>)}
        </div>
      </details>}
      {!embeddedInReport && <ReportMaterialVersions materials={report.materials ?? []} />}
    </> : <p className="text-sm text-slate-600">不同报告的要求版本可能不同；请按各自固定要求核对，不能把空格子当作能力不足。</p>}
    {!embeddedInReport && (onOpenReport ? <button type="button" className="btn-secondary" data-single-report={application.id} onClick={onOpenReport}>查看{identityLabel(application.candidateName,application.candidateId)}的报告与回复</button> : <a className="btn-secondary" href="#selected-application-report">查看报告与回复</a>)}
  </section>;
}
