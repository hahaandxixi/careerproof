"use client";

import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { ACTION_SOURCE_LABELS } from "@/lib/evidence-workspace";
import { followUpGuidance, followUpCopyText } from "@/lib/report-follow-up";
import { applicantRequirementLabel } from "@/lib/report-workspace";
import { additionalReportText, repeatsRequestedMaterial, specificAdvice } from "@/lib/applicant-guidance";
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
  const step = [text?.advice, plan?.deliverable, savedGap]
    .find(value => specificAdvice(value, item.requirementTitle, status, "材料待补充"));
  const label = step === plan?.deliverable ? "补充内容"
    : step === savedGap && !/^(?:请|建议|核对|补充|添加|提供|上传|提交)/.test(step ?? "") ? "当前缺口" : "下一步";
  const preview = brief?.action || step;
  const deliverable = additionalReportText(plan?.deliverable, preview);
  const focus = repeatsRequestedMaterial(gap, preview) ? "" : additionalReportText(
    plan ? gap : savedGap, preview, deliverable, ...(plan?.steps ?? []), ...(plan?.acceptanceChecks ?? []),
  );
  const note = additionalReportText(text?.advice, preview, deliverable, focus);
  const other = additionalReportText(text?.gap, preview, deliverable, focus, note);
  const showDetails = !!(plan || focus || note || other);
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
    {(showDetails || copyText || item.aiTaskPlanWarning) && <div className="supplement-reading__body space-y-3">
      {item.aiTaskPlanWarning && <p role="alert" className="supplement-reading__warning text-sm leading-6 text-amber-900">{item.aiTaskPlanWarning}</p>}
      {copyText && <div className="supplement-reading__heading">
        {action && ACTION_SOURCE_LABELS[action.source] && <span className="supplement-reading__source">{ACTION_SOURCE_LABELS[action.source]}</span>}
        <CopySupplementAdvice variant="icon" scope={`${report.id}:${item.requirementId}`} text={copyText} />
      </div>}
      {showDetails && <details className="supplement-reading__notes">
        <summary className="disclosure">{plan ? "查看详细步骤" : "查看补充说明"}</summary>
        {plan ? <SupplementPlanDetails {...plan} deliverable={deliverable} gap={focus} supplement />
          : focus && <p className="whitespace-pre-wrap break-words">{focus}</p>}
        {note && <p className="whitespace-pre-wrap break-words">{note}</p>}
        {other && <p className="whitespace-pre-wrap break-words text-slate-600">{other}</p>}
      </details>}
    </div>}
    <span id={`growth-${item.requirementId}`} className="block scroll-mt-24" />
  </section>;
}
