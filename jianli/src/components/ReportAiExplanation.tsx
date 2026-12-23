"use client";

import { useEffect, useState } from "react";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { adoptedReportExplanation } from "@/lib/report-workspace";
import EvidenceLink from "./EvidenceLink";
import { sourceLinkLabels, sourceLocationId } from "@/lib/source-label";
import { invalidNarrativeCitations } from "@/lib/report-citations";
import { historicalScopeOnly, readableSoleReportSource, unsentRuleSources } from "@/lib/source-limits";
import ReportNarrative from "./ReportNarrative";

type SourceOpenDetail = { requirementId?: string; locationId?: string };

/** Project the accepted, saved explanation; never infer a new model result. */
export default function ReportAiExplanation({ report, item, applicant = false, showAdditionalSources = true, scopeInSummary = false }: {
  report: MatchReport; item: ReportItem; applicant?: boolean; showAdditionalSources?: boolean; scopeInSummary?: boolean;
}) {
  const [openSource, setOpenSource] = useState("");
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<SourceOpenDetail>).detail;
      if (detail?.requirementId === item.requirementId && detail.locationId) setOpenSource(detail.locationId);
    };
    window.addEventListener("careerproof:source-open", onOpen);
    return () => window.removeEventListener("careerproof:source-open", onOpen);
  }, [item.requirementId]);
  const explanation = adoptedReportExplanation(report, item, applicant);
  if (!explanation) return null;
  const invalid = invalidNarrativeCitations(item);
  const unsent = unsentRuleSources(item);
  const inlineCitations = new Set(explanation.match(/\bR\d+-E\d+\b/g) ?? []);
  // The source reader has its own entry for a sole readable source.
  const visibleCitation = readableSoleReportSource(report, item)?.citationId;
  if (invalid.length && applicant) return <p role="note" className="text-sm text-amber-900">
    这段 AI 解释与材料不符，请查看下方原文。
  </p>;
  if (invalid.length) return <section className="rounded-lg border border-amber-200 p-4 text-base leading-7" role="note">
    <p>这份历史解释含有未与本项来源对齐的引用，暂不能作为已核验解释。请核对本项固定来源。</p>
    <details className="mt-2"><summary className="cursor-pointer text-brand-ink">查看保存原文与异常编号</summary><p className="mt-2 whitespace-pre-wrap">{explanation}</p><p>{invalid.join("、")}</p></details>
  </section>;
  const labels = sourceLinkLabels(item.evidenceList, report.materials);
  const additional = item.evidenceList.flatMap(({ citationId }, index) =>
    citationId && citationId !== visibleCitation && (!item.aiCitationIds.includes(citationId) || !inlineCitations.has(citationId))
      ? [{ citationId, index }] : [],
  );
  const renderUnsent = (entries: typeof unsent) => <ul>{entries.map(({source,index}) =>
    <li key={index}><EvidenceLink className="inline-flex min-h-10 items-center text-brand-ink underline" targetId={sourceLocationId(item.requirementId, source, index)}>{labels[index]}</EvidenceLink></li>,
  )}</ul>;
  return <section aria-label={`${item.skill}的AI证据解释`}>
    <h4 className="font-semibold text-brand-ink">{applicant && report.aiProvider === "deepseek" ? "DeepSeek 对原文的说明" : "AI 解释"}</h4>
    {unsent.length>0 && <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-amber-900">{scopeInSummary ? `查看未分析的 ${unsent.length} 处来源` : "本次 AI 只分析了部分来源"}</summary>
      <p className="mt-2">以下片段没有发给 AI。请结合原文再判断这项要求是否有依据。</p>
      {renderUnsent(unsent.slice(0,3))}
      {unsent.length>3 && <details><summary className="disclosure">查看其余 {unsent.length - 3} 条未分析来源</summary>{renderUnsent(unsent.slice(3))}</details>}
    </details>}
    {historicalScopeOnly(item)&&<p className="mt-3 text-sm text-amber-900">{applicant
      ? "旧报告没有保留具体缺少哪些材料，请结合原文核对。"
      : "旧记录仅保存了分析范围提示，具体缺口原文无法恢复。请核对来源及现有建议，不据此断言整个项目缺失。"}</p>}
    <p className="mt-2 whitespace-pre-wrap break-words text-base leading-7 text-slate-900"><ReportNarrative text={explanation} item={item} report={report} sourceLabels={labels}/></p>
    {showAdditionalSources && additional.length > 0 && <section className="mt-3 flex flex-wrap gap-2" aria-label={additional.every(({citationId})=>item.aiCitationIds.includes(citationId)) ? "其他解释来源" : "其他来源"}>
      {additional.map(({ citationId,index }) => {
        const locationId = sourceLocationId(item.requirementId, item.evidenceList[index], index);
        return <EvidenceLink key={citationId} citationId={citationId} className="report-citation-chip" active={openSource === locationId}>{labels[index]}</EvidenceLink>;
      })}
    </section>}
  </section>;
}
