"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import { displayJobTitle, displayMaterialTitle, displayOrganizationName, displayOriginalFilename } from "@/lib/demo-display-identity.js";
import { safeCitationPath } from "@/lib/safe-citation-path";
import ConsentSources from "./ConsentSources";
import { appliedReport } from "@/lib/matching-funnel";
import type { MatchReport } from "@/lib/api/domain";
import { createApplicationSubmitSession, type ApplicationSubmitState } from "@/lib/application-submit-session";
import { TRACKING_HREF } from "@/lib/notification-session";
import { reportTimestamp } from "@/lib/report-timestamp";

type SharingReport = Pick<MatchReport, "id" | "jobId" | "jobTitle" | "createdAt" | "reviewRevision"> & {
  materials?: MatchReport["materials"] | null;
  items?: MatchReport["items"] | null;
};
type RecipientRead = { status: "loading" | "unavailable" } | { status: "resolved"; jobId: string; title: string; companyName: string | null };

// 固定材料指纹只用于本地判断授权是否仍对应同一批版本，不向界面输出 ID 或哈希。
export function applicationConsentMaterialsKey(materials: SharingReport["materials"]): string {
  return JSON.stringify((materials ?? []).map(material => ({
    kind: material.kind, id: material.id, versionNumber: material.versionNumber, contentHash: material.contentHash ?? "",
  })).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)));
}
function fixedMaterialVersion(material: NonNullable<SharingReport["materials"]>[number]): string {
  return Number.isInteger(material.versionNumber) && material.versionNumber > 0 ? `第 ${material.versionNumber} 版` : "版本未记录";
}
function fixedMaterialLabel(material: NonNullable<SharingReport["materials"]>[number]): string {
  return material.materialRole === "reference" || material.kind === "reference" ? "参考资料" : "项目证据";
}

function materialTitle(material: MatchReport["materials"][number]) {
  const title = displayMaterialTitle(material.title?.trim() || "", material.id);
  if (!title || /[\\/]|[a-f0-9]{16}|[a-f0-9]{8}-[a-f0-9-]{25,}/i.test(title)
      || title === material.id || title === material.contentHash) return "名称未记录";
  return title;
}

function consentRows(report: SharingReport, allowed?: ReadonlySet<string>) {
  return (report.items ?? []).map((item, index) => {
    const seen = new Set<string>();
    const sources = [];
    for (const source of [...(item.evidenceList ?? []), item.evidence]) {
      if (!source) continue;
      const { projectVersionId, projectFileId, lineStart, lineEnd, filePath, contentHash } = source;
      if (allowed && (!projectVersionId || !allowed.has(projectVersionId))) continue;
      const key = JSON.stringify([projectVersionId, projectFileId, filePath, lineStart, lineEnd, contentHash]);
      if (seen.has(key)) continue;
      seen.add(key);
      const matches = (report.materials ?? []).filter(m => m.kind !== "resume"
        && projectVersionId?.trim() && m.id === projectVersionId);
      const material = matches.length === 1 ? matches[0] : null;
      if (!material) {
        sources.push("无法核对固定材料版本，请查看原报告。");
        continue;
      }
      const role = source.provenance === "reference" ? "参考资料" : fixedMaterialLabel(material);
      const label = `${role}「${materialTitle(material)}」${fixedMaterialVersion(material)}`;
      const path = safeCitationPath(filePath);
      const located = path && Number.isSafeInteger(lineStart) && lineStart > 0
        && Number.isSafeInteger(lineEnd) && lineEnd >= lineStart;
      const lines = lineStart === lineEnd ? `${lineStart}` : `${lineStart}–${lineEnd}`;
      sources.push(located ? `${label} · ${displayOriginalFilename(path)} 第 ${lines} 行`
        : `${label} · 无法显示文件或行号`);
    }
    return { ordinal: index + 1, sources };
  });
}

export default function ApplicationSubmit({ report, blocked = false, onRefresh }: { report: SharingReport; blocked?: boolean; onRefresh?: () => void }) {
  const { id: reportId, jobId, reviewRevision } = report;
  const [recipient, setRecipient] = useState<RecipientRead>({ status: "loading" });
  const [readAttempt, setReadAttempt] = useState(0);
  const recipientRead = useRef(0);
  const [jobUnavailable, setJobUnavailable] = useState("");
  const materialsKey = applicationConsentMaterialsKey(report.materials);
  const scopeKey = JSON.stringify([reportId, jobId, reviewRevision, materialsKey]);
  const [selection, setSelection] = useState<{ scope: string; ids: string[] } | null>(null);
  const materials = report.materials ?? [];
  const selectedIds = selection?.scope === scopeKey ? selection.ids : materials.map(m => m.id);
  const selected = new Set(selectedIds);
  const scopeValid = selected.size > 0 && materials.every(m => m.id?.trim())
    && new Set(materials.map(m => m.id)).size === materials.length;
  const shared = materials.filter(m => selected.has(m.id));
  const partial = shared.length < materials.length;
  const shareKey = JSON.stringify([scopeKey, selectedIds]);
  const [consentKey, setConsentKey] = useState<string | null>(null);
  const consent = scopeValid && consentKey === shareKey;
  const [state, setState] = useState<ApplicationSubmitState>({ busy: false, notice: "", done: false, applicationId: "" });
  useEffect(() => {
    if (state.done && state.applicationId) appliedReport(reportId);
  }, [state.done, state.applicationId, reportId]);
  const synchronized = !blocked && Number.isSafeInteger(reviewRevision) && (reviewRevision ?? 0) >= 1;
  const recipientReady = recipient.status === "resolved" && recipient.jobId === jobId && Boolean(recipient.companyName);
  const resume = shared.find(material => material.kind === "resume");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const dialog = panel.current?.closest("dialog");
    const clearConsent = () => setConsentKey(null);
    dialog?.addEventListener("close", clearConsent);
    return () => dialog?.removeEventListener("close", clearConsent);
  }, []);
  function toggleMaterial(id: string) {
    if (state.busy || state.done || !recipientReady || !synchronized || jobUnavailable) return;
    setConsentKey(null);
    setSelection(prev => {
      const ids = new Set(prev?.scope === scopeKey ? prev.ids : materials.map(m => m.id));
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { scope: scopeKey, ids: materials.filter(m => ids.has(m.id)).map(m => m.id) };
    });
  }
  const reportTitle = report.jobTitle?.trim() ? displayJobTitle(report.jobTitle, jobId) : "";
  const reportTime = report.createdAt && reportTimestamp(report.createdAt);
  const reportTimeKnown = Boolean(reportTime) && Number.isFinite(Date.parse(reportTime));
  useEffect(() => { setSelection(null); }, [scopeKey]);
  useEffect(() => { setConsentKey(null); }, [scopeKey, blocked]);
  useEffect(() => {
    const ticket = ++recipientRead.current;
    let current = true;
    setConsentKey(null);
    setRecipient({ status: "loading" });
    void api.getJob(jobId).then(job => {
      if (!current || ticket !== recipientRead.current) return;
      if (job.id === jobId && job.status && job.status !== "published") {
        setJobUnavailable("该岗位已暂停接收新投递，原报告仍可查看。");
        setRecipient({ status: "unavailable" });
        setConsentKey(null);
        return;
      }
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
        setConsentKey(null);
      }
    });
    return () => { current = false; };
  }, [jobId, readAttempt]);

  const requestIds = useMemo(() => selection?.scope === scopeKey ? selection.ids : report.materials?.map(m => m.id) ?? [], [selection, scopeKey, report.materials]);
  const session = useMemo(() => createApplicationSubmitSession({ submit: () => api.createApplication(reportId, reviewRevision!, requestIds), errorMessage }, value => {
    if (value.jobClosed) {
      // A lookup started before the POST cannot clear its closure receipt.
      ++recipientRead.current;
      setRecipient({ status: "unavailable" });
      setJobUnavailable(value.notice);
    }
    setState(value);
    if (value.notice && !value.done) setConsentKey(null);
  }), [reportId, reviewRevision, requestIds]);
  const showUnknownReceipt = state.receiptUnknown === true;
  const retryRecipient = <button type="button" className="btn-secondary" onClick={() => setReadAttempt(value => value + 1)}>重试读取接收方</button>;

  const canChoose = !state.busy && !state.done && synchronized && recipientReady && !jobUnavailable;
  const title = recipient.status === "resolved" ? recipient.title : reportTitle;
  return <section ref={panel} id="application-submit" className="applicant-consent" aria-labelledby="application-submit-title">
    <div className="consent-heading">
      <h2 id="application-submit-title">投递授权</h2>
      {!!materials.length && <span aria-live="polite">已选 {shared.length} / {materials.length} 份材料</span>}
    </div>
    <div>
      <h3>{recipient.status === "resolved" && recipient.companyName ? `${recipient.companyName} · ${title}` : title || "岗位名称未记录"}</h3>
      <p>{recipient.status === "resolved"
        ? recipient.companyName ? "企业 HR 和负责核验的用人部门成员可查看你选中的内容。" : "该岗位未记录接收企业。"
        : recipient.status === "loading" ? "正在读取接收方…" : "接收方暂未核对"}</p>
    </div>
    {!!materials.length && <div className="consent-list" role="group" aria-label="选择授权材料">
      {materials.map((material, index) => {
        const chosen = selected.has(material.id);
        const isResume = material.kind === "resume";
        const name = materialTitle(material);
        const version = fixedMaterialVersion(material);
        return <button key={index} type="button" aria-pressed={chosen} className="consent-item"
          disabled={!canChoose} onClick={() => toggleMaterial(material.id)}>
          <span className="consent-check" aria-hidden="true">{chosen && "✓"}</span>
          <span className="consent-name">{`${name} · ${version}`}
            {isResume && chosen && <small>原件可能含联系方式。</small>}
            {!isResume && <small>{fixedMaterialLabel(material)}</small>}
          </span>
          <span className="consent-permission">{!chosen ? isResume ? "本次不授权下载简历" : "不共享" :
            isResume ? partial ? "查看授权内容后可下载简历原件" : "查看报告后可下载简历原件" : "仅看引用片段，不可下载"}</span>
        </button>;
      })}
      <div className="consent-item consent-report" aria-live="polite" data-shared={scopeValid && !partial}>
        <span className="consent-name">匹配报告及综合评分</span>
        <span className="consent-permission">{!scopeValid || partial ? "不共享" : "可查看"}</span>
      </div>
    </div>}
    {!scopeValid && <p role="status" className="text-amber-800">{!selected.size && materials.length ? "请至少选择一份材料。" : "材料版本无法核对，请重新读取报告。"}</p>}
    <div className="consent-details">
      {scopeValid && <p>投递后内容固定，更新材料不会改变这次投递。</p>}
      <details>
        <summary>核对报告与引用范围</summary>
        {reportTitle && reportTitle !== title && <p>报告中的岗位名称为「{reportTitle}」</p>}
        <p>{reportTimeKnown
          ? <>报告生成于 <time dateTime={reportTime}>{new Date(reportTime).toLocaleString("zh-CN")}</time></> : "生成时间未记录"}</p>
        {resume && <p>只想分享部分简历内容时，请先另存一版简历。</p>}
        <ConsentSources rows={consentRows(report, partial ? selected : undefined)} />
      </details>
    </div>
    <p className="consent-risk">可随时撤回。撤回后企业不能再通过职证查看，未完成的面试安排会取消，已下载的副本无法收回。</p>
    {!recipientReady && recipient.status !== "loading" && (!jobUnavailable || state.done) && retryRecipient}
    {state.done ? <Link href={state.applicationId ? `/applications#application-${encodeURIComponent(state.applicationId)}` : TRACKING_HREF} className="btn inline-flex items-center gap-1.5">查看投递进度 <span aria-hidden="true">→</span></Link> : jobUnavailable ? <>
      <p role="status" className="text-sm text-rose-700">{jobUnavailable}</p>
      {recipient.status !== "loading" && retryRecipient}
    </> : <>
      {!synchronized && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-amber-800"><p>请先同步最新核对记录，再确认投递。</p>{!blocked && onRefresh && <button type="button" className="btn-secondary" onClick={onRefresh}>重新读取报告</button>}</div>}
      <label className="consent-agree"><input className="mt-1" type="checkbox" checked={consent} disabled={!scopeValid || state.busy || !synchronized || !recipientReady} onChange={event => { if (scopeValid && !state.busy && synchronized && recipientReady) setConsentKey(event.target.checked ? shareKey : null); }} /><span>我同意向{recipient.status === "resolved" && recipient.companyName || "该企业"}分享以上内容。</span></label>
      <button type="button" className="btn consent-submit" disabled={!consent || state.busy || !synchronized || !recipientReady} onClick={() => { if (consent && !state.busy && synchronized && recipientReady) void session.submit(); }}>{state.busy ? "正在投递…" : "确认投递"}</button>
    </>}
    {state.notice && !state.jobClosed && <p role="status" className={state.done ? "text-sm text-brand-ink" : "text-sm text-rose-700"}>{state.notice}</p>}
    {showUnknownReceipt && <Link href={TRACKING_HREF} className="btn-secondary">查看投递记录</Link>}
    {state.notice && !state.jobClosed && !state.done && onRefresh && <button type="button" className="btn-secondary" disabled={state.busy || blocked} onClick={() => { setConsentKey(null); onRefresh(); }}>重新读取报告后确认</button>}
  </section>;
}
