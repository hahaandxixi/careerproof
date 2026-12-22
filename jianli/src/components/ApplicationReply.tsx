import type { ApplicationView } from "@/lib/api/client";
import { applicationReplyInfo, RESULT_LABELS } from "@/lib/application-display";

export default function ApplicationReply({ application, sent = false }: { application: ApplicationView; sent?: boolean }) {
  const result = application.finalResult;
  if (!application.replyText && !result) return null;
  const reply = applicationReplyInfo(application);
  return <>
    {result && <div className="rounded-lg border border-brand-line bg-[var(--bg-paper)] p-4 text-sm" aria-label="招聘结果">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <strong className="text-brand-ink">招聘结果 · {RESULT_LABELS[result.kind] ?? "请联系企业核实"}</strong>
        {Number.isFinite(Date.parse(result.at)) ? <time className="text-slate-600" dateTime={result.at}>{new Date(result.at).toLocaleString("zh-CN")}</time> : <span className="text-slate-600">结果时间未记录</span>}
      </div>
      {result.message?.trim() && <div className="mt-3">
        <strong className="text-brand-ink">{sent ? "已发送留言" : "企业留言"}</strong>
        <p className="mt-1 whitespace-pre-wrap break-words text-slate-700">{result.message}</p>
      </div>}
      {result.kind === "passed" && <p className="mt-1 text-slate-600">正式录用安排以企业另行通知为准。</p>}
    </div>}
    {application.replyText && <blockquote aria-label={sent ? "已发送回复" : "企业最新回复"} className="application-reply rounded-lg border border-brand-line bg-[var(--bg-paper)] p-3 text-sm whitespace-pre-wrap">
    <div className="application-reply-heading mb-2 flex flex-wrap items-baseline justify-between gap-2">
      <span className="font-semibold text-brand-ink">{result ? "此前沟通 · " : sent ? "已发送 · " : "企业最新回复 · "}{reply.kind}</span>
      {reply.at ? <time className="text-sm text-slate-600" dateTime={reply.at}>{new Date(reply.at).toLocaleString("zh-CN")}</time> : <span className="text-sm text-slate-600">回复时间未记录</span>}
    </div>
    <p className="application-reply-content">{application.replyText}</p>
    </blockquote>}
  </>;
}
