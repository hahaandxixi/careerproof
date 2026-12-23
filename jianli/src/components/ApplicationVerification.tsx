"use client";
import { useEffect, useMemo, useState } from "react";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import type { VerificationReplyQuestion } from "@/lib/verification-reply-draft";
import SourceIdentity, { SourceIdentityDetails } from "./SourceIdentity";
import {
  verificationReadingSources, createApplicationVerificationSession, initialApplicationVerificationState, verificationFailureMessage, verificationMatchesReport, verificationReadingText,
} from "@/lib/application-verification-session";

const NEXT_STEP = {
  review_materials: "核对授权材料",
  request_evidence: "请候选人补充材料",
  discuss_implementation: "请候选人讲解实现",
};

export default function ApplicationVerification({ applicationId, report, onUnavailable, onUseQuestion, requirementComparison }: {
  applicationId: string; report: MatchReport; onUnavailable(): void;
  onUseQuestion?: (question: VerificationReplyQuestion) => void;
  requirementComparison?: {status:"same"|"changed"|"unknown";changes:string[];missingFields:string[]};
}) {
  const [state, setState] = useState(initialApplicationVerificationState);
  const [consent, setConsent] = useState(false);
  const [operation, setOperation] = useState<"read" | "generate">("read");
  const session = useMemo(() => createApplicationVerificationSession({
    latest: signal => api.applicationVerification(applicationId, undefined, signal),
    create: signal => api.createApplicationVerification(applicationId, signal),
    read: (taskId, signal) => api.applicationVerification(applicationId, taskId, signal),
    errorMessage,
    unavailable: error => error instanceof ApiError && (error.status === 403 || error.status === 404),
    onUnavailable,
    accepts: task => verificationMatchesReport(task, report),
  }, setState), [applicationId, report, onUnavailable]);

  useEffect(() => {
    session.activate();
    void session.load();
    const visibility = () => {
      if (document.visibilityState === "hidden") { setConsent(false); session.clear(); }
    };
    document.addEventListener("visibilitychange", visibility);
    return () => { session.dispose(); document.removeEventListener("visibilitychange", visibility); };
  }, [session]);

  const { task, loading, error, notice } = state;
  const pending = task?.status === "pending" || task?.status === "running";
  const analysis = task?.status === "completed" && task.aiStatus === "validated" ? task.analysis : null;
  return <section className="space-y-4" aria-labelledby="verification-title">
    <h3 id="verification-title" className="sr-only">面试追问与代码依据</h3>
    <p className="text-sm text-slate-600">AI 帮你准备面试问题，不参与评分。请对照原文核实。</p>
    {!analysis && !pending && !loading && <label className="flex items-start gap-2 text-sm leading-6">
      <input type="checkbox" className="mt-1.5 shrink-0" checked={consent} onChange={event => setConsent(event.target.checked)} />
      <span>同意本次将岗位要求（当前和投递时）、报告中的逐项判断、候选人说明和已授权的材料片段发给 DeepSeek。可能产生费用。</span>
    </label>}
    <div className="flex flex-wrap items-center gap-3">
      {analysis && <h4 className="mr-auto font-semibold text-brand-primary">值得追问的问题</h4>}
      {!analysis && !pending && !loading && <button type="button" className="btn" disabled={!consent} onClick={() => {
        setOperation("generate");
        setConsent(false);
        void session.generate(consent);
      }}>生成追问</button>}
      <button type="button" className="btn-quiet" disabled={loading} onClick={() => {
        setOperation("read");
        setConsent(false);
        void session.load();
      }}>刷新结果</button>
    </div>
    {requirementComparison && requirementComparison.status !== "same" && <details className="text-sm text-amber-900">
      <summary className="cursor-pointer">{requirementComparison.status === "changed" ? "岗位要求已更新，本报告基于投递时版本" : "版本信息不足，无法确认岗位要求是否一致"}</summary>
      {!!requirementComparison.changes.length && <ul className="mt-2">{requirementComparison.changes.map(change => <li key={change}>{change}</li>)}</ul>}
      {!!requirementComparison.missingFields.length && <p>缺少比较依据：{requirementComparison.missingFields.join("、")}</p>}
    </details>}
    {loading ? <p role="status" className="text-sm text-brand-secondary">{pending || operation === "generate" ? "正在生成面试追问…" : "正在读取已保存的追问…"}</p>
      : error ? <p role="alert" className="text-sm leading-6 text-rose-700">{error}</p>
      : notice ? <p role="status" className="text-sm leading-6 text-amber-800">{notice}</p>
      : !task ? null
      : !analysis ? <p role="status" className="text-sm text-amber-800">{verificationFailureMessage(task)}</p> : null}
    {analysis && <div className="divide-y divide-[var(--border-hairline)]">
      {analysis.items.map((item, index) => {
        const requirement = report.items.find(value => value.requirementId === item.requirementId)!;
        const { cited, sources } = verificationReadingSources(requirement, item.citationIds);
        const support = verificationReadingText(item.visibleSupport || "");
        const gap = verificationReadingText(item.informationGap || "");
        const reason = item.nextStepReason?.trim();
        const repeated = reason && [item.visibleSupport, item.informationGap, ...item.verificationQuestions]
          .some(text => text?.trim() === reason);
        const title = requirement.requirementTitle || requirement.skill;
        return <details key={item.requirementId} open={index < 2} className="min-w-0 space-y-2 py-3 text-sm leading-6">
          <summary className="cursor-pointer break-words font-semibold text-brand-primary">{title}</summary>
          <ol className="space-y-2">
            {item.verificationQuestions.map((question, questionIndex) => <li className="break-words" key={questionIndex}>
              <span className="whitespace-pre-wrap text-base font-medium text-slate-900">{question}</span>
              {onUseQuestion && <button type="button" className="action-link" onClick={() => onUseQuestion({
                requirementId: item.requirementId, requirementIndex: report.items.indexOf(requirement),
                requirementTitle: title, question, citationIds: item.citationIds,
              })}>加入回复草稿</button>}
            </li>)}
          </ol>
          {sources.length ? <div>
            <p className="text-slate-600">{cited ? "AI 引用的原文" : "同一要求的授权材料，AI 未引用"}</p>
            {sources.map((source, sourceIndex) => <details key={`${source.citationId}:${sourceIndex}`}
              open={index === 0 && sourceIndex === 0 && cited}>
              <summary className="cursor-pointer break-words py-1 text-brand-hover">
                <SourceIdentity source={source} materials={report.materials} compact /> · 第 {source.lineStart}–{source.lineEnd} 行
                {source.provenance === "reference" && <span className="block text-amber-800">参考材料，不能证明候选人亲自完成。</span>}
              </summary>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-3">{source.snippet}</pre>
              {source.contextNote && <p className="mt-1 text-slate-600">{source.contextNote}</p>}
              <SourceIdentityDetails source={source} />
            </details>)}
          </div> : <p className="text-slate-600">没有找到可核对的授权片段，请向候选人确认。</p>}
          <details className="space-y-2 whitespace-pre-wrap break-words text-slate-700">
            <summary className="disclosure">为什么这样问</summary>
            {support && <p><strong>材料里能看到　</strong>{support}</p>}
            {gap && <p><strong>还要确认　</strong>{gap}</p>}
            {item.nextStep && <p><strong>{NEXT_STEP[item.nextStep]}</strong>{reason && !repeated && <>　{reason}</>}</p>}
            {((item.visibleSupport && support !== item.visibleSupport) || (item.informationGap && gap !== item.informationGap)) && <details>
              <summary className="disclosure">查看保存原文</summary>
              {item.visibleSupport && support !== item.visibleSupport && <p>{item.visibleSupport}</p>}
              {item.informationGap && gap !== item.informationGap && <p>{item.informationGap}</p>}
            </details>}
          </details>
        </details>;
      })}
      <p className="pt-3 text-sm text-slate-600">{task?.createdAt ? `生成于 ${new Date(task.createdAt).toLocaleString("zh-CN")}` : "生成时间未记录"}</p>
    </div>}
  </section>;
}
