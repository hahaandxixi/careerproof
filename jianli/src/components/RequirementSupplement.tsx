"use client";

import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { ACTION_SOURCE_LABELS } from "@/lib/evidence-workspace";
import { followUpGuidance, followUpCopyText } from "@/lib/report-follow-up";
import { workspaceStatusLabel } from "@/lib/report-workspace";
import { CopySupplementAdvice } from "./ReportFollowUpActions";
import SupplementPlanDetails from "./SupplementPlanDetails";

/** Keep individual advice linkable. File selection belongs to the whole report. */
export function RequirementSupplementTarget({ report, item, targeted = false }: {
  report: MatchReport; item: ReportItem; targeted?: boolean;
}) {
  const guidance = followUpGuidance(report, item, true);
  const { gap, action, plan, text } = guidance;
  const summary = plan?.deliverable || text?.advice || item.requirementTitle;
  const focus = gap === plan?.deliverable ? "" : gap;
  const copyText = followUpCopyText(report, item, guidance);
  return <section id={`supplement-${item.requirementId}`} aria-current={targeted ? "location" : undefined} className="supplement-reading space-y-3 border-t border-brand-line py-5 scroll-mt-24">
    <div className="supplement-reading__head min-w-0">
      <h3 className="break-words text-lg font-semibold">{item.skill || "岗位要求"} · {workspaceStatusLabel(item)}{targeted && <span className="supplement-reading__current">当前要求</span>}</h3>
      <p className="mt-1 break-words text-sm leading-6 text-slate-700">{summary.length > 50 ? summary.slice(0, 49) + "…" : summary}</p>
    </div>
    {(plan || text?.advice || text?.gap || item.aiTaskPlanWarning) && <div className="supplement-reading__body space-y-3">
      {item.aiTaskPlanWarning && <p role="alert" className="supplement-reading__warning text-sm leading-6 text-amber-900">{item.aiTaskPlanWarning}</p>}
      <details>
        <summary className="disclosure">查看指南</summary>
        {(summary !== item.requirementTitle || summary.length > 50) && <p className="mt-2 text-sm">{item.requirementTitle}</p>}
      {(plan || text?.advice) &&
      <div className="supplement-reading__heading">
        <div className="supplement-reading__heading-text flex flex-wrap items-baseline gap-x-2">
          <h4 className="supplement-reading__title font-semibold">补证要求</h4>
          {action && ACTION_SOURCE_LABELS[action.source] && <span className="supplement-reading__source">{ACTION_SOURCE_LABELS[action.source]}</span>}
        </div>
        {copyText && <CopySupplementAdvice variant="icon" scope={`${report.id}:${item.requirementId}`} text={copyText} />}
      </div>}
      {!plan && text?.advice && summary.length > 50 && <p className="supplement-reading__advice whitespace-pre-wrap break-words text-slate-800">{text.advice}</p>}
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
