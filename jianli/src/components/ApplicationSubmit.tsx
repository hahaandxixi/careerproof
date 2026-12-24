"use client";
import ConsentField from "./ConsentField";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { api, ApiError, errorMessage, type ApplicationView } from "@/lib/api/client";
import { displayJobTitle, displayMaterialTitle, displayOrganizationName, displayOriginalFilename } from "@/lib/demo-display-identity.js";
import { safeCitationPath } from "@/lib/safe-citation-path";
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
    kind: material?.kind ?? "", id: material?.id ?? "",
    versionNumber: material?.versionNumber ?? null, contentHash: material?.contentHash ?? "",
  })).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)));
}
function fixedMaterialVersion(material: NonNullable<SharingReport["materials"]>[number]): string {
  return Number.isInteger(material.versionNumber) && material.versionNumber > 0 ? `第 ${material.versionNumber} 版` : "版本未记录";
}
function fixedMaterialLabel(material: NonNullable<SharingReport["materials"]>[number]): string {
  return material.materialRole === "reference" || material.kind === "reference" ? "参考资料" : "项目证据";
}

function reportScope(report: SharingReport) {
  const cited = new Set<string>();
  const all = report.materials ?? [];
  let valid = Array.isArray(report.items) && all.every(m => !!m) && new Set(all.map(m => m?.id)).size === all.length;
  for (const row of report.items ?? []) {
    for (const source of [row.evidence, ...(row.evidenceList ?? [])]) {
      if (!source) continue;
      if (!source.projectVersionId) valid = false;
      else cited.add(source.projectVersionId);
    }
  }
  const materials = (report.materials ?? []).filter(m => m?.kind === "resume" || cited.has(m?.id));
  if ([...cited].some(id => !materials.some(m => m.id === id && m.kind !== "resume"))) valid = false;
  return { materials, valid };
}

function accessSummary(materials: MatchReport["materials"], canDownload: boolean) {
  const content = materials.some(file => file.kind !== "resume") ? "完整报告、评分和引用片段" : "完整报告和评分";
  return `负责初筛的部门成员和初筛通过后负责约面的 HR 可查看${content}，${canDownload ? "只能下载简历原件" : "不能下载材料"}。`;
}

function withdrawalNotice(canDownload: boolean) {
  return `撤回后企业不能再通过智能捷聘查看，未完成的面试安排会取消。${canDownload ? "已下载的副本无法收回。" : ""}再次投递需重新授权。`;
}

function materialTitle(material: MatchReport["materials"][number]) {
  const title = displayMaterialTitle(material.title?.trim() || "", material.id);
  if (!title || /[\\/]|[a-f0-9]{16}|[a-f0-9]{8}-[a-f0-9-]{25,}/i.test(title)
      || title === material.id || title === material.contentHash) return "名称未记录";
  return title;
}

function consentRows(report: SharingReport) {
  return (report.items ?? []).map((item, index) => {
    const seen = new Set<string>();
    const sources = [];
    for (const source of [...(item.evidenceList ?? []), item.evidence]) {
      if (!source) continue;
      const { projectVersionId, projectFileId, lineStart, lineEnd, filePath, contentHash } = source;
      const key = JSON.stringify([projectVersionId, projectFileId, filePath, lineStart, lineEnd, contentHash]);
      if (seen.has(key)) continue;
      seen.add(key);
      const matches = (report.materials ?? []).filter(m => m && m.kind !== "resume"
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

function ConsentSourceList({ rows }: { rows: { ordinal: number; sources: string[] }[] }) {
  if (rows.length === 0) return <p>这份报告未记录逐项引用来源。</p>;
  const normalized = rows.map(row => ({ ordinal: row.ordinal, sources: row.sources.map(source => source.trim()).filter(Boolean) }));
  const citedCount = normalized.filter(row => row.sources.length > 0).length;
  return <div className="consent-sources">
    <p>{citedCount} 项要求有引用。以下引用来自本次固定版本的全部材料。</p>
    <ul className="space-y-2">
      {normalized.map((row, index) => <li key={`${row.ordinal}-${index}`} className="min-w-0 break-words [overflow-wrap:anywhere]">
        <span className="font-medium text-blue-950">第 {row.ordinal} 项要求　</span>
        {row.sources.length === 0 ? <span className="text-stone-600">无引用</span> : row.sources.map((source, i) => <span key={i} className="block">{source}</span>)}
      </li>)}
    </ul>
  </div>;
}

export function useReportDelivery(jobId?: string) {
  const [revision, setRevision] = useState(0);
  const [receipt, setReceipt] = useState<{ job: string; record: ApplicationView | null; error?: string }>();
  useEffect(() => {
    if (!jobId) return;
    let live = true;
    let sequence = 0;
    const read = async () => {
      const key = ++sequence;
      try {
        const page = await api.myApplications(1, 1, jobId, { view: "active" });
        if (!live || key !== sequence) return;
        const record = page.items[0] ?? null;
        if ((record && (record.jobId !== jobId || !record.id || record.status === "withdrawn")) ||
            page.total !== (record ? 1 : 0)) throw new Error("投递记录已变化");
        setReceipt({ job: jobId, record });
      } catch {
        if (live && key === sequence) setReceipt({ job: jobId, record: null, error: "暂时无法核对投递状态" });
      }
    };
    void read();
    const restore = () => { if (!document.hidden) void read(); };
    const opened = () => { if (["#report-sharing", "#application-submit"].includes(window.location.hash)) void read(); };
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("hashchange", opened);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("hashchange", opened);
    };
  }, [jobId, revision]);
  const current = receipt?.job === jobId ? receipt : undefined;
  return { checking: !current, error: current?.error, record: current?.record,
    reload: () => { setReceipt(undefined); setRevision(n => n + 1); } };
}

type SubmitProps = { report: SharingReport; active?: boolean; blocked?: boolean; onRefresh?: () => void;
  onCheckReceipt?: () => void };

export function ReportAuthorization({ delivery, ...props }: SubmitProps & {
  delivery: ReturnType<typeof useReportDelivery>;
}) {
  if (delivery.checking) return <p id="application-submit" role="status">正在核对投递记录…</p>;
  if (delivery.error) return <section id="application-submit" className="space-y-3">
    <p role="alert">{delivery.error}</p>
    <div className="flex gap-4"><button className="btn-secondary" onClick={delivery.reload}>重新核对</button>
      <Link className="action-link" href={TRACKING_HREF}>查看投递记录</Link></div>
  </section>;
  const row = delivery.record;
  if (!row) return <ApplicationSubmit {...props} onCheckReceipt={delivery.reload} />;
  const same = row.reportId === props.report.id;
  const receiptIds = new Set(row.sharedMaterialIds);
  const all = props.report.materials ?? [];
  const materials = receiptIds.size === all.length ? all : reportScope(props.report).materials;
  const verified = same && materials.length > 0 && receiptIds.size === materials.length
    && materials.every(m => m && receiptIds.has(m.id))
    && new Set(materials.map(m => m.id)).size === materials.length;
  return <section id="application-submit" className="applicant-consent" aria-label="已投递的授权">
    <h2>{same ? "已投递 · 查看授权" : "该岗位已有投递"}</h2>
    <p>{displayOrganizationName(row.companyName)} · {displayJobTitle(row.jobTitle, row.jobId)}</p>
    {!same && <p>已投递的是另一份报告。当前材料没有替换原授权。</p>}
    {verified && <p>{accessSummary(materials, row.canDownloadResume === true)}</p>}
    {verified && <ul className="consent-list">{materials.map(file =>
      <li key={file.id} className="consent-item">
        <strong className="consent-name">{materialTitle(file)} · {fixedMaterialVersion(file)}</strong>
        <span className="consent-permission">{file.kind === "resume"
          ? row.canDownloadResume ? "可下载原件，可能含联系方式" : "不可下载原件"
          : "仅看引用片段，不可下载"}</span>
      </li>)}</ul>}
    {same && !verified && <p role="status">暂时无法核对投递版本，请到投递记录查看授权详情。</p>}
    <p className="consent-risk">{withdrawalNotice(row.canDownloadResume === true)}</p>
    <Link href={`${TRACKING_HREF}#application-${encodeURIComponent(row.id)}`} className="btn">查看投递记录</Link>
  </section>;
}

export default function ApplicationSubmit({ report, active = true, blocked = false, onRefresh, onCheckReceipt }: SubmitProps) {
  const { id: reportId, jobId, reviewRevision } = report;
  const [recipient, setRecipient] = useState<RecipientRead>({ status: "loading" });
  const [readAttempt, setReadAttempt] = useState(0);
  const recipientRead = useRef(0);
  const [jobUnavailable, setJobUnavailable] = useState("");
  const { materials, valid } = reportScope(report);
  const materialsKey = applicationConsentMaterialsKey(materials);
  const scopeKey = JSON.stringify([reportId, jobId, reviewRevision, materialsKey]);
  const validMaterials = materials.filter(material => Boolean(material && typeof material === "object"));
  const scopeValid = valid && materials.length > 0 && validMaterials.length === materials.length
    && materials.every(material => material && typeof material.id === "string" && material.id.trim()
      && ["resume", "project", "portfolio", "reference"].includes(material.kind)
      && Number.isInteger(material.versionNumber) && material.versionNumber > 0)
    && materials.filter(material => material.kind === "resume").length <= 1
    && new Set(materials.map(material => material.id)).size === materials.length;
  const canDownload = scopeValid && materials.some(file => file.kind === "resume");
  const [consentKey, setConsentKey] = useState<string | null>(null);
  const consent = active && scopeValid && consentKey === scopeKey;
  const [state, setState] = useState<ApplicationSubmitState>({ busy: false, notice: "", done: false, applicationId: "" });
  useEffect(() => {
    if (state.done && state.applicationId) appliedReport(reportId);
  }, [state.done, state.applicationId, reportId]);
  const synchronized = !blocked && Number.isSafeInteger(reviewRevision) && (reviewRevision ?? 0) >= 1;
  const recipientReady = recipient.status === "resolved" && recipient.jobId === jobId && Boolean(recipient.companyName);
  const reportTitle = report.jobTitle?.trim() ? displayJobTitle(report.jobTitle, jobId) : "";
  const reportTime = report.createdAt && reportTimestamp(report.createdAt);
  const reportTimeKnown = Boolean(reportTime) && Number.isFinite(Date.parse(reportTime));
  useEffect(() => { setConsentKey(null); }, [scopeKey, blocked, active]);
  useEffect(() => {
    const ticket = ++recipientRead.current;
    let current = true;
    setConsentKey(null);
    setRecipient({ status: "loading" });
    void api.getJob(jobId).then(job => {
      if (!current || ticket !== recipientRead.current) return;
      if (job.id === jobId && ((job.status && job.status !== "published") ||
        (job.staffingStatus && job.staffingStatus !== "ready"))) {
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

  const session = useMemo(() => createApplicationSubmitSession({ submit: async () => {
    const created = await api.createApplication(reportId, reviewRevision!, {confirmedMaterialIds: materials.map(m => m.id)});
    return created;
  }, errorMessage }, value => {
    if (value.jobClosed) {
      // A lookup started before the POST cannot clear its closure receipt.
      ++recipientRead.current;
      setRecipient({ status: "unavailable" });
      setJobUnavailable(value.notice);
    }
    setState(value);
    if (value.notice && !value.done) setConsentKey(null);
    if (value.done || value.receiptUnknown) onCheckReceipt?.();
  }), [reportId, reviewRevision, onCheckReceipt, materialsKey]);
  const showUnknownReceipt = state.receiptUnknown === true;
  const retryRecipient = <button type="button" className="btn-secondary" onClick={() => setReadAttempt(value => value + 1)}>重试读取接收方</button>;

  const title = recipient.status === "resolved" ? recipient.title : reportTitle;
  return <section id="application-submit" className="applicant-consent" aria-labelledby="application-submit-title">
    <div className="consent-heading">
      <h2 id="application-submit-title">投递授权</h2>
    </div>
    <div>
      <h3>{recipient.status === "resolved" && recipient.companyName ? `${recipient.companyName} · ${title}` : title || "岗位名称未记录"}</h3>
      <p>{recipient.status === "resolved"
        ? recipient.companyName ? scopeValid && accessSummary(materials, canDownload) : "该岗位未记录接收企业。"
        : recipient.status === "loading" ? "正在读取接收方…" : "接收方暂未核对"}</p>
    </div>
    {scopeValid && <p>简历 {canDownload ? 1 : 0} 份 · 引用作品 {materials.length - Number(canDownload)} 份 · 匹配报告 1 份</p>}
    {!!materials.length && <div className="consent-list" role="group" aria-label="本次授权内容">
      {validMaterials.map((material, index) => {
        const isResume = material.kind === "resume";
        return <div key={index} className="consent-item">
          <strong className="consent-name">{`${materialTitle(material)} · ${fixedMaterialVersion(material)}`}
            <small>{isResume ? "可能含联系方式" : fixedMaterialLabel(material)}</small>
          </strong>
          <span className="consent-permission">{isResume ? "查看报告后可下载简历原件" : "仅看引用片段，不可下载"}</span>
        </div>;
      })}
      <div className="consent-item">
        <strong className="consent-name">匹配报告及评分 · 第 {reviewRevision} 版</strong>
        <span className="consent-permission">可查看</span>
      </div>
    </div>}
    {!scopeValid && <p role="status" className="text-amber-800">材料版本无法核对，请重新匹配生成报告后再投递。</p>}
    <div className="consent-details">
      {scopeValid && <p>投递后内容固定，不随材料更新。</p>}
      <details>
        <summary>核对报告与引用范围</summary>
        {reportTitle && reportTitle !== title && <p>报告中的岗位名称为「{reportTitle}」</p>}
        <p>{reportTimeKnown
          ? <>报告生成于 <time dateTime={reportTime}>{new Date(reportTime).toLocaleString("zh-CN")}</time></> : "生成时间未记录"}</p>
        <ConsentSourceList rows={consentRows(report)} />
      </details>
    </div>
    <p className="consent-risk">可随时撤回。{withdrawalNotice(canDownload)}</p>
    {!recipientReady && recipient.status !== "loading" && (!jobUnavailable || state.done) && retryRecipient}
    {state.done ? <Link href={state.applicationId ? `/applications#application-${encodeURIComponent(state.applicationId)}` : TRACKING_HREF} className="btn inline-flex items-center gap-1.5">查看投递进度 <span aria-hidden="true">→</span></Link> : showUnknownReceipt ? null : jobUnavailable ? <>
      <p role="status" className="text-sm text-rose-700">{jobUnavailable}</p>
      {recipient.status !== "loading" && retryRecipient}
    </> : <>
      {!synchronized && <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-amber-800"><p>请先同步最新核对记录，再确认投递。</p>{!blocked && onRefresh && <button type="button" className="btn-secondary" onClick={onRefresh}>重新读取报告</button>}</div>}
      <ConsentField title="投递授权书" checked={consent} disabled={!scopeValid || state.busy || !synchronized || !recipientReady}
        onChange={checked => { if (scopeValid && !state.busy && synchronized && recipientReady) setConsentKey(checked ? scopeKey : null); }}>
        <p>我同意向{recipient.status === "resolved" && recipient.companyName || "该企业"}分享以上内容，授权范围包括全部列出的材料和报告评分。</p>
        {scopeValid && <p>{accessSummary(materials, canDownload)}</p>}
        <p>本次只授权列出的版本，包含全部报告评分与综合结论。{withdrawalNotice(canDownload)}</p>
      </ConsentField>
      <button type="button" className="btn consent-submit" disabled={!consent || state.busy || !synchronized || !recipientReady} onClick={() => { if (consent && !state.busy && synchronized && recipientReady) void session.submit(); }}>{state.busy ? "正在投递…" : "确认投递"}</button>
    </>}
    {state.notice && !state.jobClosed && <p role="status" className={state.done ? "text-sm text-brand-ink" : "text-sm text-rose-700"}>{state.notice}</p>}
    {showUnknownReceipt && <Link href={TRACKING_HREF} className="btn-secondary">查看投递记录</Link>}
    {state.notice && !state.jobClosed && !state.done && onRefresh && <button type="button" className="btn-secondary" disabled={state.busy || blocked} onClick={() => { setConsentKey(null); onRefresh(); }}>重新读取报告后确认</button>}
  </section>;
}
