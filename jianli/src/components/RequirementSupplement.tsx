"use client";

import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { ACTION_SOURCE_LABELS } from "@/lib/evidence-workspace";
import { followUpGuidance, followUpCopyText } from "@/lib/report-follow-up";
import { workspaceStatusLabel } from "@/lib/report-workspace";
import ReportFollowUpActions, { CopySupplementAdvice } from "./ReportFollowUpActions";
import SupplementPlanDetails from "./SupplementPlanDetails";

/** The supplement item owns the saved advice and the existing copy/upload actions. */
export function RequirementSupplementTarget({ report, item, projectVersionId }: {
  report: MatchReport; item: ReportItem; projectVersionId?: string;
}) {
  const guidance = followUpGuidance(report, item, true);
  const { gap, action, plan, text } = guidance;
  const focus = gap === plan?.deliverable ? "" : gap;
  const copyText = followUpCopyText(report, item, guidance);
  return <section id={`supplement-${item.requirementId}`} className="supplement-reading space-y-3 border-t border-brand-line py-5 scroll-mt-24">
    <div className="supplement-reading__head min-w-0">
      <h3 className="break-words text-lg font-semibold">{item.skill || "岗位要求"} · {workspaceStatusLabel(item)}</h3>
      <p className="mt-1 break-words text-sm leading-6 text-slate-700">{item.requirementTitle}</p>
    </div>
    {(plan || text?.advice || text?.gap || item.aiTaskPlanWarning) && <div className="supplement-reading__body space-y-3">
      {item.aiTaskPlanWarning && <p role="alert" className="supplement-reading__warning text-sm leading-6 text-amber-900">{item.aiTaskPlanWarning}</p>}
      {(plan || text?.advice) &&
      <div className="supplement-reading__heading">
        <div className="supplement-reading__heading-text flex flex-wrap items-baseline gap-x-2">
          <h4 className="supplement-reading__title font-semibold">补证要求</h4>
          {action && ACTION_SOURCE_LABELS[action.source] && <span className="supplement-reading__source">{ACTION_SOURCE_LABELS[action.source]}</span>}
        </div>
        {copyText && <CopySupplementAdvice variant="icon" scope={`${report.id}:${item.requirementId}`} text={copyText} />}
      </div>}
      {!plan && text?.advice && <p className="supplement-reading__advice whitespace-pre-wrap break-words text-slate-800">{text.advice}</p>}
      {plan && <SupplementPlanDetails {...plan} gap={focus} supplement />}
      {text && (text.gap || (plan && text.advice)) ? <details className="supplement-reading__notes"><summary className="disclosure">报告补充说明</summary><div className="mt-2 space-y-2 text-slate-700">
        {plan && text.advice && <p className="whitespace-pre-wrap break-words">{text.advice}</p>}
        {text.gap && <p className="whitespace-pre-wrap break-words text-slate-600">{text.gap}</p>}</div>
      </details> : null}
    </div>}
    <div id={`growth-${item.requirementId}`} className="scroll-mt-24">
      <ReportFollowUpActions reportId={report.id} requirementId={item.requirementId} projectVersionId={projectVersionId} text={copyText} showCopy={false} />
    </div>
  </section>;
}
