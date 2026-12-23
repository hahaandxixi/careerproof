"use client";

import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { ACTION_SOURCE_LABELS } from "@/lib/evidence-workspace";
import { followUpGuidance, followUpCopyText } from "@/lib/report-follow-up";
import { applicantRequirementLabel } from "@/lib/report-workspace";
import { specificAdvice } from "@/lib/applicant-guidance";
import { applicantBrief, plainRequirementTitle } from "@/lib/applicant-brief";
import { CopySupplementAdvice } from "./ReportFollowUpActions";
import SupplementPlanDetails from "./SupplementPlanDetails";

/** Keep individual advice linkable. File selection belongs to the whole report. */
export function RequirementSupplementTarget({ report, item, targeted = false, upload }: {
  report: MatchReport; item: ReportItem; targeted?: boolean; upload?: React.ReactNode;
}) {
  const guidance = followUpGuidance(report, item, true);
  const { gap, action, plan, text } = guidance;
  const brief = applicantBrief(report, item);
  const status = brief?.status ?? applicantRequirementLabel(item);
  const savedGap = guidance.savedGap;
  const step = [plan?.deliverable, text?.advice, savedGap]
    .find(value => specificAdvice(value, item.requirementTitle, status, "材料待补充"));
  const label = step === plan?.deliverable ? "补充内容"
    : step === savedGap && !/^(?:请|建议|核对|补充|添加|提供|上传|提交)/.test(step ?? "") ? "当前缺口" : "下一步";
  const focus = gap === plan?.deliverable ? "" : gap;
  const copyText = followUpCopyText(report, item, guidance);
  return <section id={`supplement-${item.requirementId}`} aria-current={targeted ? "location" : undefined} className="supplement-reading space-y-3 border-t border-brand-line py-5 scroll-mt-24">
    <div className="supplement-reading__head min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 break-words text-lg font-semibold">{item.skill || "岗位要求"} · {status}{targeted && <span className="supplement-reading__current">当前要求</span>}</h3>
        {upload}
      </div>
      <p className="mt-1 break-words text-sm leading-6 text-slate-700">{plainRequirementTitle(item.requirementTitle)}</p>
      {brief?.action ? <p className="mt-1 break-words text-sm leading-6 text-slate-800"><strong>怎么补</strong> · {brief.action}</p>
        : step && <p className="mt-1 break-words text-sm leading-6 text-slate-800"><strong>{label}</strong> · {step}</p>}
    </div>
    {(plan || text?.advice || text?.gap || item.aiTaskPlanWarning || (brief?.action && step)) && <div className="supplement-reading__body space-y-3">
      {item.aiTaskPlanWarning && <p role="alert" className="supplement-reading__warning text-sm leading-6 text-amber-900">{item.aiTaskPlanWarning}</p>}
      <details>
        <summary className="disclosure">查看详细步骤</summary>
        {brief?.action && step && !plan && <p>{step}</p>}
      {(plan || text?.advice) &&
      <div className="supplement-reading__heading">
        <div className="supplement-reading__heading-text flex flex-wrap items-baseline gap-x-2">
          <h4 className="supplement-reading__title font-semibold">补证要求</h4>
          {action && ACTION_SOURCE_LABELS[action.source] && <span className="supplement-reading__source">{ACTION_SOURCE_LABELS[action.source]}</span>}
        </div>
        {copyText && <CopySupplementAdvice variant="icon" scope={`${report.id}:${item.requirementId}`} text={copyText} />}
      </div>}
      {plan && <SupplementPlanDetails {...plan} gap={focus} supplement />}
      {text && (text.gap || (plan && text.advice)) ? <details className="supplement-reading__notes"><summary className="disclosure">报告补充说明</summary><div className="mt-2 space-y-2 text-slate-700">
        {plan && text.advice && <p className="whitespace-pre-wrap break-words">{text.advice}</p>}
        {text.gap && <p className="whitespace-pre-wrap break-words text-slate-600">{text.gap}</p>}</div>
      </details> : null}
      </details>
    </div>}
    <span id={`growth-${item.requirementId}`} className="block scroll-mt-24" />
  </section>;
}
