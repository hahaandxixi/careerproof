import type { MatchReport, ReportEvidence } from "@/lib/api/domain";
import { agentEvidenceRows, agentProcessSummary } from "@/lib/agent-evidence";
import { validatedGrowthAdvice } from "@/lib/analysis-status";
import EvidenceLink from "./EvidenceLink";
import EvidenceSnippet from "./EvidenceSnippet";
import SourceIdentity, { SourceIdentityDetails } from "./SourceIdentity";

function Source({ evidence, report }: { evidence: ReportEvidence; report: MatchReport }) {
  return <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
    <p className="break-all text-xs leading-6 text-slate-700"><SourceIdentity source={evidence} materials={report.materials} /> · 第 {evidence.lineStart}—{evidence.lineEnd} 行</p>
    <EvidenceSnippet evidence={evidence} materials={report.materials} />
    <SourceIdentityDetails source={evidence} />
    {evidence.citationId && <EvidenceLink citationId={evidence.citationId} className="mt-2 inline-block text-sm text-brand-ink underline">定位完整引用 →</EvidenceLink>}
  </div>;
}

export default function ReportAgentEvidence({ report, canGrow }: { report: MatchReport; canGrow: boolean }) {
  const rows = agentEvidenceRows(report);
  if (!rows.length) return null;
  const mock = report.aiProvider?.startsWith("mock") === true;
  if (canGrow) {
    const sources = rows.filter(row => row.item && row.added);
    if (sources.length === 0) return null;
    return <details className="min-w-0 space-y-3 border-t border-slate-200 pt-2">
      <summary id="agent-evidence-title" className="disclosure">补充找到的材料（{sources.length}）</summary>
      {mock && <p className="text-sm">示例材料，未调用实际模型。</p>}
      {sources.map(({ item, added }, index) => item && added && (
        <article key={index} className="min-w-0 space-y-2">
          <h3 className="font-semibold">{item.requirementTitle}</h3>
          <Source evidence={added} report={report} />
          <div className="flex flex-wrap gap-4 text-sm">
            <a className="action-link" href={`#requirement-${item.requirementId}`}>查看对应要求</a>
            <a className="action-link" href={`#growth-${item.requirementId}`}>补充材料</a>
          </div>
        </article>
      ))}
    </details>;
  }
  const executedCalls = rows.filter(row => row.call.status !== "not_requested").length;
  const hasValidatedAi = !report.aiFallbackUsed && rows.some(row => row.item?.aiStatus === "validated");
  return <details className="min-w-0 space-y-3 border-t border-slate-200 pt-2">
    <summary id="agent-evidence-title" className="disclosure">检索记录（{rows.length}）</summary>
    {mock && <p className="rounded-lg border border-brand-line bg-brand-surface p-3 text-sm font-medium text-brand-ink">演示结果：材料与片段可核对，工具选择和模型输出为预设。</p>}
    <p className="text-sm leading-7 text-slate-700">{agentProcessSummary(report)}</p>
    <dl className="grid min-w-0 gap-2 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 sm:grid-cols-2">
      <div><dt className="inline">已保存记录：</dt><dd className="inline">{rows.length} 条（实际调用 {executedCalls} 次）</dd></div>
      <div><dt className="inline">检索到的新证据：</dt><dd className="inline">{rows.filter(row => row.added).length} 条</dd></div>
      <div><dt className="inline">最终被 AI 采用：</dt><dd className="inline">{rows.filter(row => row.used).length} 条</dd></div>
      <div><dt className="inline">引用守卫：</dt><dd className="inline">{report.aiFallbackUsed ? "规则兜底" : hasValidatedAi ? "引用守卫已核验" : "暂无已核验 AI 解释"}</dd></div>
    </dl>
    {rows.map(({ call, item, added, otherSaved, action, influence }, index) => {
      const suggestion = item && validatedGrowthAdvice(report, item)?.suggestion;
      const useAiExplanation = item?.aiStatus === "validated" && !report.aiFallbackUsed;
      return <article key={index} className="min-w-0 space-y-3 rounded-xl border border-brand-line bg-brand-surface/30 p-4">
        <h3 className="break-words font-semibold text-slate-900">{item?.requirementTitle ?? "本次分析的工具记录"}</h3>
        {call.query && <p className="break-words text-sm leading-7 text-slate-700"><strong>本轮待核对的问题：</strong>{call.query}（来自已保存的工具请求，不是初始判断）</p>}
        <p className="text-sm leading-7 text-slate-700"><strong>实际动作：</strong>{action}</p>
        {added && <div><p className="mb-2 text-sm font-medium text-brand-ink">补充找到的证据</p><Source evidence={added} report={report} /></div>}
        {added && otherSaved.length > 0 && <details className="rounded-lg border border-slate-200 bg-white p-3"><summary className="cursor-pointer text-sm font-medium text-slate-700">对照其他已保存引用 · {otherSaved.length} 条</summary><p className="mt-2 text-xs leading-6 text-slate-600">这里排除本轮记录的新增编号；没有保存补检索前的完整输入，不能据此还原首轮实际发送了哪些片段。</p><div className="mt-3 space-y-3">{otherSaved.map(evidence => <Source key={evidence.citationId} evidence={evidence} report={report} />)}</div></details>}
        <p className="text-sm leading-7 text-slate-700"><strong>结论中的作用：</strong>{influence}</p>
        {item && <><p className="whitespace-pre-wrap break-words text-sm leading-7 text-slate-700"><strong>最终保存的解释：</strong>{useAiExplanation ? item.aiExplanation || item.explanation : item.explanation}</p>
          <p className="break-words text-sm leading-7 text-slate-700"><strong>当前仍待确认：</strong>{useAiExplanation ? item.aiInformationGap || item.evidenceLevelGap : item.evidenceLevelGap || "请核对逐项缺口。"}</p>
          {suggestion && <p className="break-words text-sm leading-7 text-slate-700"><strong>下一步建议：</strong>{suggestion}</p>}
          <div className="flex flex-wrap gap-4 text-sm"><a href={`#requirement-${item.requirementId}`} className="btn-secondary">核对完整要求与结论 →</a></div></>}
      </article>;
    })}
    <details className="text-xs text-slate-600"><summary className="cursor-pointer">技术记录与范围</summary><ul className="mt-2 space-y-2">{rows.map(({ call }, index) => <li key={index} className="break-all">{call.tool} · {call.status ?? "未保存状态"} · {call.scope ?? "未保存范围"}{call.round ? ` · 第${call.round}轮` : ""}</li>)}</ul></details>
  </details>;
}
