"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import { displayJobTitle, displayMaterialTitle, displayOrganizationName } from "@/lib/demo-display-identity.js";
import type { MatchReport } from "@/lib/api/domain";
import { createApplicationSubmitSession, type ApplicationSubmitState } from "@/lib/application-submit-session";
import { TRACKING_HREF } from "@/lib/notification-session";

type SharingReport = Pick<MatchReport, "id" | "jobId" | "jobTitle" | "createdAt" | "reviewRevision"> & {
  materials?: MatchReport["materials"] | null;
};
type RecipientRead = { status: "loading" | "unavailable" } | { status: "resolved"; jobId: string; title: string; companyName: string | null };

export default function ApplicationSubmit({ report, blocked = false, onRefresh }: { report: SharingReport; blocked?: boolean; onRefresh?: () => void }) {
  const { id: reportId, jobId, reviewRevision } = report;
  const [recipient, setRecipient] = useState<RecipientRead>({ status: "loading" });
  const [readAttempt, setReadAttempt] = useState(0);
  const recipientRead = useRef(0);
  const [jobUnavailable, setJobUnavailable] = useState("");
  const [consent, setConsent] = useState(false);
  const [state, setState] = useState<ApplicationSubmitState>({ busy: false, notice: "", done: false, applicationId: "" });
  const synchronized = !blocked && Number.isSafeInteger(reviewRevision) && (reviewRevision ?? 0) >= 1;
  const recipientReady = recipient.status === "resolved" && recipient.jobId === jobId && Boolean(recipient.companyName);
  const resume = report.materials?.find(material => material.kind === "resume");
  const reportTitle = report.jobTitle?.trim() ? displayJobTitle(report.jobTitle, jobId) : "";
  const reportTimeKnown = Number.isFinite(Date.parse(report.createdAt));
  const resumeLabel = resume?.title?.trim() && Number.isInteger(resume.versionNumber) && resume.versionNumber > 0
    ? `${displayMaterialTitle(resume.title, resume.id)} · 第 ${resume.versionNumber} 版` : "";
  useEffect(() => { setConsent(false); }, [reportId, jobId, blocked, reviewRevision]);
  useEffect(() => {
    const ticket = ++recipientRead.current;
    let current = true;
    setConsent(false);
    setRecipient({ status: "loading" });
    void api.getJob(jobId).then(job => {
      if (!current || ticket !== recipientRead.current) return;
      if (job.id === jobId) setJobUnavailable("");
      setRecipient(job.id === jobId && job.title?.trim()
        ? { status: "resolved", jobId, title: displayJobTitle(job.title, job.id),
          companyName: job.enterpriseId && job.companyName?.trim() ? displayOrganizationName(job.companyName, job.enterpriseId) : null }
        : { status: "unavailable" });
    }, error => {
      if (!current || ticket !== recipientRead.current) return;
      setRecipient({ status: "unavailable" });
      if (error instanceof ApiError && error.status === 404 && error.code === 4040) {
        setJobUnavailable(error.message);
        setConsent(false);
      }
    });
    return () => { current = false; };
  }, [jobId, readAttempt]);

  const session = useMemo(() => createApplicationSubmitSession({ submit: () => api.createApplication(reportId, reviewRevision!), errorMessage }, value => {
    if (value.jobClosed) {
      // A lookup started before the POST cannot clear its closure receipt.
      ++recipientRead.current;
      setRecipient({ status: "unavailable" });
      setJobUnavailable(value.notice);
    }
    setState(value);
    if (value.notice && !value.done) setConsent(false);
  }), [reportId, reviewRevision]);
  const showUnknownReceipt = state.receiptUnknown === true;
  const retryRecipient = <button type="button" className="btn-secondary" onClick={() => setReadAttempt(value => value + 1)}>重试读取接收方</button>;

  return <section id="application-submit" className="applicant-consent panel space-y-4" aria-labelledby="application-submit-title">
    <h2 id="application-submit-title" className="section-title">投递授权</h2>
    <dl className="min-w-0 text-sm leading-6">
      <div className="applicant-consent-fact"><dt>投递给</dt><dd>{recipient.status === "resolved"
        ? <><strong>{recipient.companyName ? `${recipient.companyName} · ${recipient.title}` : recipient.title}</strong>{!recipient.companyName && <p>该岗位未记录接收企业。</p>}</>
        : recipient.status === "unavailable" ? "接收方暂未核对" : "正在读取接收方…"}</dd></div>
      <div className="applicant-consent-fact"><dt>报告</dt><dd><strong>{reportTitle || "报告名称未记录"}</strong><p>{reportTimeKnown
        ? <>生成于 <time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleString("zh-CN")}</time></> : "生成时间未记录"}</p></dd></div>
      <div className="applicant-consent-fact"><dt>可查看</dt><dd><strong>投递时固定的报告和代码引用片段</strong><p>后续报告不会替换本次内容。</p></dd></div>
      <div className="applicant-consent-fact"><dt>可下载</dt><dd><strong>{resumeLabel || "简历版本信息不足"}</strong>
        <p>企业须先查看本次报告，才可下载这版简历原文件。原件可能含联系方式。</p></dd></div>
    </dl>
    <p className="text-sm leading-6 text-slate-700">可随时撤回授权。撤回后企业不能继续通过职证访问，已下载的副本无法收回。</p>
    {!recipientReady && recipient.status !== "loading" && (!jobUnavailable || state.done) && retryRecipient}
    {state.done ? <Link href={state.applicationId ? `/applications#application-${encodeURIComponent(state.applicationId)}` : TRACKING_HREF} className="btn inline-flex items-center gap-1.5">查看投递进度 <span aria-hidden="true">→</span></Link> : jobUnavailable ? <>
      <p role="status" className="text-sm text-rose-700">{jobUnavailable}</p>
      {recipient.status !== "loading" && retryRecipient}
    </> : <>
      {!synchronized && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-amber-800"><p>请先同步最新核对记录，再确认投递。</p>{!blocked && onRefresh && <button type="button" className="btn-secondary" onClick={onRefresh}>重新读取报告</button>}</div>}
      <label className="flex items-start gap-2 text-sm leading-6"><input className="mt-1" type="checkbox" checked={consent} disabled={state.busy || !synchronized || !recipientReady} onChange={event => { if (recipientReady) setConsent(event.target.checked); }} /><span>我已核对接收方和材料，同意向该岗位所属企业授权上述内容。</span></label>
      <button type="button" className="btn" disabled={!consent || state.busy || !synchronized || !recipientReady} onClick={() => { if (consent && synchronized && recipientReady) void session.submit(); }}>{state.busy ? "正在投递…" : "确认投递"}</button>
    </>}
    {state.notice && !state.jobClosed && <p role="status" className={state.done ? "text-sm text-brand-ink" : "text-sm text-rose-700"}>{state.notice}</p>}
    {showUnknownReceipt && <Link href={TRACKING_HREF} className="btn-secondary">查看投递记录</Link>}
    {state.notice && !state.jobClosed && !state.done && onRefresh && <button type="button" className="btn-secondary" disabled={state.busy || blocked} onClick={() => { setConsent(false); onRefresh(); }}>重新读取报告后确认</button>}
  </section>;
}
