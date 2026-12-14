"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { InterviewSessionSummary, Page, ReportSummary } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { readPracticeEntry, type PracticeLinkContext } from "@/lib/practice-bridge";
import AccessGate, { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import InterviewSetup from "./InterviewSetup";
import styles from "./InterviewHub.module.css";
import ListPagination from "./ListPagination";
import { pageBounds } from "@/lib/list-pagination.js";
import { practiceStatusLabel } from "@/lib/interview-practice";


const reportsPage = (page: number) => api.listReports(page, 12, { scope: "product", view: "jobs" });
type PracticeStatus = "pending" | "completed";
type PracticeReturn = { ownerId: string; groupKey: string; sessionId: string };

function practiceGroupKey(session: InterviewSessionSummary) {
  return session.requirementId ? JSON.stringify([session.jobId, session.requirementId]) : session.id;
}

function practiceLinkId(sessionId: string) {
  return `saved-practice-${sessionId}`;
}

function replacePracticeReturn(target: PracticeReturn | null) {
  window.history.replaceState({ ...window.history.state, interviewPracticeReturn: target }, "");
}

function useRead<T>(read: (page: number) => Promise<T>, page = 1) {
  const [revision, setRevision] = useState(0);
  const [response, setResponse] = useState<{ read: typeof read; key: string; data: T | null; error: string; accessDenied?: boolean }>();
  const key = `${page}:${revision}`;
  useEffect(() => {
    let active = true;
    void read(page).then(
      data => { if (active) setResponse({ read, key, data, error: "" }); },
      reason => {
        if (active) setResponse({ read, key, data: null, error: errorMessage(reason),
          accessDenied: reason instanceof ApiError && (reason.status === 401 || reason.status === 403) });
      },
    );
    return () => { active = false; };
  }, [key, page, read]);
  const current = response?.read === read && response.key === key ? response : undefined;
  return { data: current?.data, error: current?.error, accessDenied: current?.accessDenied, busy: !current, retry: () => setRevision(value => value + 1) };
}

export default function InterviewHub() {
  const { user } = useAuth();
  return <AccessGate roles={["student"]}>{user?.role === "student" && <Suspense fallback={<p role="status">正在读取练习…</p>}><Workspace key={user.id} ownerId={user.id} /></Suspense>}</AccessGate>;
}

function Workspace({ ownerId }: { ownerId: string }) {
  const search = useSearchParams();
  const entry = readPracticeEntry(search);
  const history = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => {
    const state = window.history.state;
    if (state?.interviewHistoryOpen === ownerId || state?.interviewPracticeReturn?.ownerId === ownerId ||
        (state?.interviewHistoryOpen == null && (window.location.hash === "#saved-interviews" ||
          ["practiceStatus", "practiceSkill", "practicePage"].some(key => search.has(key))))) {
      if (!history.current?.open) history.current?.showModal();
    }
  }, [ownerId, search]);
  function toggleHistory(open: boolean) {
    window.history.replaceState({ ...window.history.state, interviewHistoryOpen: open ? ownerId : false }, "");
    if (open) history.current?.showModal();
    else {
      replacePracticeReturn(null);
      trigger.current?.focus({ preventScroll: true });
    }
  }
  return <div className="interview-hub">
    <header className={styles.top}>
      <h1>模拟面试</h1>
      {entry && <Link replace href={entry.from} className={styles.back}>← 返回技能全景</Link>}
      <div className={styles.tools}>
        {failed && <Link href={`/interview/${encodeURIComponent(failed)}`} className={styles.warning}>上次练习生成失败，查看记录 ›</Link>}
        <button className="btn-secondary" type="button" aria-haspopup="dialog" ref={trigger} onClick={() => toggleHistory(true)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M3 4v6h6M4 10a9 9 0 1 1 1 7M12 7v6l3 2"/></svg>我的练习
        </button>
      </div>
    </header>
    <StartPractice key={entry?.from ?? "hub"} entry={entry} ownerId={ownerId} />
    <dialog ref={history} aria-labelledby="saved-interviews" className={styles.history} onClose={() => toggleHistory(false)}>
      <div className={styles.dialogHead}>
        <h2 id="saved-interviews">我的练习</h2>
        <button type="button" className="btn-ghost" onClick={() => history.current?.close()}>关闭</button>
      </div>
      <Sessions ownerId={ownerId} onFailed={setFailed} />
    </dialog>
  </div>;
}

function SessionRow({ session, showSavedTime = false, onNavigate }: {
  session: InterviewSessionSummary; showSavedTime?: boolean; onNavigate: () => void;
}) {
  const title = session.requirementTitle || session.skill || "岗位要求未记录";
  const status = session.status === "draft" || session.status === "in_progress" || session.status === "completed"
    ? practiceStatusLabel(session.status) : "";
  const action = session.status === "completed" ? "查看结果" : session.needsAttention ? "读取保存状态" : "继续练习";
  const savedTime = showSavedTime ? new Date(session.updatedAt).toLocaleString("zh-CN") : "";
  const Heading = showSavedTime ? "p" : "h3";
  return <div className="interview-session-row">
    <Heading className="interview-session-title">{title}</Heading>
    <time className="interview-session-date page-meta" dateTime={session.updatedAt} title={savedTime || undefined}>{savedTime || new Date(session.updatedAt).toLocaleDateString("zh-CN")}</time>
    <p className="interview-session-job page-meta">{displayJobTitle(session.jobTitle ?? "", session.jobId) || "岗位名称未记录"}{session.skill ? ` · ${session.skill}` : ""}</p>
    {status && <span className="interview-session-status">{status}</span>}
    <Link className="btn-secondary btn-compact" href={`/interview/${session.id}`} id={showSavedTime ? practiceLinkId(session.id) : undefined}
      onNavigate={onNavigate} aria-label={`${action} · ${title}${savedTime ? ` · 保存于 ${savedTime}` : ""}`}>{action}</Link>
  </div>;
}

function Sessions({ ownerId, onFailed }: { ownerId: string; onFailed?: (id: string) => void }) {
  const search = useSearchParams();
  const status = search.get("practiceStatus") === "completed" ? "completed" : "pending";
  const savedSkill = search.get("practiceSkill") ?? "";
  const skill = Array.from(savedSkill).length <= 100 ? savedSkill : "";
  const savedPage = Number(search.get("practicePage"));
  const page = Number.isSafeInteger(savedPage) && savedPage > 0 ? savedPage : 1;
  const read = useCallback((page: number) => api.listInterviewSessions(page, 12, status, skill), [status, skill]);
  const { data, busy, error, accessDenied, retry } = useRead(read, page);
  useEffect(() => {
    const first = data?.items[0];
    onFailed?.(status === "pending" && !skill && page === 1 && first?.needsAttention ? first.id : "");
  }, [data, onFailed, status, skill, page]);
  const skills = data?.skills ?? [];
  const options = skill && !skills.includes(skill) ? [skill, ...skills] : skills;
  const groups = new Map<string, InterviewSessionSummary[]>();
  for (const session of data?.items ?? []) {
    const key = practiceGroupKey(session);
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }
  useEffect(() => {
    const saved = window.history.state?.interviewPracticeReturn as PracticeReturn | undefined;
    if (!saved) return;
    if (saved.ownerId !== ownerId || accessDenied) {
      replacePracticeReturn(null);
      return;
    }
    if (busy || error) return;
    const onCurrentPage = data?.page === page && data.items.some(session => session.id === saved.sessionId && practiceGroupKey(session) === saved.groupKey);
    const link = onCurrentPage ? document.getElementById(practiceLinkId(saved.sessionId)) : null;
    const details = link?.closest("details");
    if (!link || !details) {
      replacePracticeReturn(null);
      return;
    }
    details.open = true;
    if (document.activeElement === document.body) link.focus();
  }, [accessDenied, busy, data, error, ownerId, page]);

  function clearReturn(groupKey?: string) {
    const saved = window.history.state?.interviewPracticeReturn as PracticeReturn | undefined;
    if (saved && (groupKey === undefined || saved.groupKey === groupKey)) replacePracticeReturn(null);
  }

  function updateCriteria(nextStatus: PracticeStatus, nextSkill: string, nextPage: number) {
    const url = new URL(window.location.href);
    if (nextStatus === "completed") url.searchParams.set("practiceStatus", nextStatus);
    else url.searchParams.delete("practiceStatus");
    if (nextSkill) url.searchParams.set("practiceSkill", nextSkill);
    else url.searchParams.delete("practiceSkill");
    if (nextPage > 1) url.searchParams.set("practicePage", String(nextPage));
    else url.searchParams.delete("practicePage");
    const state = { ...window.history.state };
    delete state.interviewPracticeReturn;
    window.history.replaceState(state, "", url);
  }
  return <section className="interview-sessions-card" aria-labelledby="saved-interviews">
    <div className="interview-filter-row">
      <div role="group" aria-label="练习状态" className="interview-filter-pills">
        {(["pending", "completed"] as const).map(value => <button key={value} type="button"
          className="selection-toggle btn-compact"
          aria-pressed={status === value} onClick={() => updateCriteria(value, "", 1)}>
          {value === "pending" ? "待继续" : "已完成"}
        </button>)}
      </div>
    <label className="interview-skill-filter">技能
      <select className="field" value={skill} onChange={event => updateCriteria(status, event.target.value, 1)}>
        <option value="">全部技能</option>
        {options.map(value => <option key={value}>{value}</option>)}
      </select>
    </label>
    </div>
    {busy && <p role="status">正在读取练习…</p>}
    {error && <ErrorNotice message={`暂时无法读取已有练习。 ${error}`} retry={retry} />}
    {data?.total === 0 && <p className="text-slate-600">当前筛选下没有练习。</p>}
    {!!groups.size && <ul className="interview-session-list">
      {[...groups].map(([key, [latest, ...older]]) => <li key={key}>
        <SessionRow session={latest} onNavigate={() => clearReturn()} />
        {older.length > 0 && <details onToggle={event => { if (!event.currentTarget.open) clearReturn(key); }}>
          <summary className="disclosure">较早练习（{older.length} 笔）</summary>
          <ul className="interview-session-earlier">
            {older.map(session => <li key={session.id}>
              <SessionRow session={session} showSavedTime
                onNavigate={() => replacePracticeReturn({ ownerId, groupKey: key, sessionId: session.id })} />
            </li>)}
          </ul>
        </details>}
      </li>)}
    </ul>}
    {data && <ListPagination value={data} busy={busy} label="练习分页" onPage={next => updateCriteria(status, skill, next)} />}
  </section>;
}

const timeLabel = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });
type JobChoice = { id: string; jobId: string; jobReportCount?: number };
type SavedPick = { ownerId: string; jobId: string; reportId: string; requirementId: string; page: number };

function readSavedPick(ownerId: string, entry: PracticeLinkContext | null): SavedPick | null {
  if (typeof window === "undefined") return null;
  // On Back, the user may have chosen another report or question after arriving
  // from skills. The original link still owns the route back to that skill.
  const source = window.history.state?.practiceSourceReturn;
  if (source && (!Number.isSafeInteger(source.ordinal) || source.ordinal < 1)) return null;
  const saved = (source ?? (entry ? null : window.history.state?.interviewPick)) as SavedPick | null;
  if (!saved || saved.ownerId !== ownerId || !Number.isSafeInteger(saved.page) || saved.page < 1) return null;
  if (![saved.jobId, saved.reportId, saved.requirementId].every(id => typeof id === "string" && /^[\w-]{1,200}$/.test(id))) return null;
  return saved;
}

function savePick(selection: SavedPick | null) {
  window.history.replaceState({ ...window.history.state, interviewPick: selection }, "");
}

function StartPractice({ ownerId, entry }: { ownerId: string; entry: PracticeLinkContext | null }) {
  const [saved] = useState(() => readSavedPick(ownerId, entry));
  const [page, setPage] = useState(saved?.page ?? 1);
  const [jobId, setJobId] = useState<string | null>(null);
  function changeJob(id: string) {
    savePick(null);
    setJobId(id);
  }
  const { data, busy, error, retry } = useRead<Page<ReportSummary>>(reportsPage, page);
  const imported = jobId === null ? entry : null;
  const restored = jobId === null ? saved : null;
  const pinned = restored ?? imported;
  const jobs = data?.items.filter(item => item.candidateId === ownerId) ?? [];
  const job = pinned ? { id: pinned.reportId, jobId: pinned.jobId }
    : jobs.find(item => item.jobId === jobId) ?? jobs[0];
  const bounds = data && pageBounds(data);
  const controls = <>
    {busy && <p role="status">正在读取岗位…</p>}
    {error && <ErrorNotice message={error} retry={retry} />}
    {data && jobs.length !== data.items.length && <ErrorNotice message="部分报告与当前账号不符，请刷新后重试。" retry={retry} />}
    {data?.total === 0 && !job && <p>还没有保存的报告。<Link href="/reports" className="action-link ml-2">先查看岗位报告</Link></p>}
    {data && (bounds?.previous || bounds?.next) && <ListPagination value={data} busy={busy} label="岗位分页" onPage={next => { changeJob(""); setPage(next); }} />}
  </>;
  if (!job) return <div className={styles.empty}>{controls}</div>;
  return <ReportVersionChoice key={job.jobId} ownerId={ownerId} job={job} entry={imported}
    jobs={jobs} onJob={changeJob} saved={restored} page={page}>
    {controls}
  </ReportVersionChoice>;
}

function ReportVersionChoice({ ownerId, job, entry, saved, page, jobs, onJob, children }: {
  saved: SavedPick | null; page: number;
  ownerId: string; job: JobChoice; entry: PracticeLinkContext | null;
  jobs: ReportSummary[]; onJob: (id: string) => void; children: React.ReactNode;
}) {
  const [reportId, setReportId] = useState(job.id);
  const [requirementId, setRequirementId] = useState(saved?.requirementId ?? entry?.requirementId ?? "");
  const load = useCallback(() => api.getReport(reportId), [reportId]);
  const { data, error, busy, retry } = useRead(load);
  const report = data?.id === reportId && data.jobId === job.jobId && data.candidateId === ownerId ? data : null;
  const selected = report?.items.find(item => item.requirementId === requirementId);
  const origin = report && entry && entry.reportId === report.id && selected?.requirementId === entry.requirementId ? entry.from : undefined;
  const jobLabel = (item: ReportSummary) => displayJobTitle(item.jobTitle, item.jobId);
  const offPage = !jobs.some(item => item.jobId === job.jobId);
  function pick(id: string) {
    setRequirementId(id);
    if (!entry) savePick({ ownerId, jobId: job.jobId, reportId, requirementId: id, page });
  }
  return <InterviewSetup report={report} selected={selected} onPick={pick} skillOrigin={origin} page={page}>
    <label className={styles.job}>
      <span>练习岗位</span>
      <select aria-label="选择岗位" value={job.jobId} onChange={event => onJob(event.target.value)}>
        {offPage && <option value={job.jobId}>{report ? jobLabel(report) : "已选岗位"}</option>}
        {jobs.map(item => <option key={item.jobId} value={item.jobId}>
          {jobLabel(item)}{jobs.some(other => other.jobId !== item.jobId && jobLabel(other) === jobLabel(item)) ? " · " + timeLabel(item.createdAt) : ""}
        </option>)}
      </select>
    </label>
    {children}
    {(entry || saved || (job.jobReportCount ?? 0) > 1) ? <ReportHistory ownerId={ownerId} jobId={job.jobId} selected={reportId} date={report?.createdAt}
      onSelect={id => { if (id !== reportId) { if (!entry) savePick(null); setReportId(id); setRequirementId(""); } }} />
      : report && <div className={styles.version}>报告版本 <time dateTime={report.createdAt}>{timeLabel(report.createdAt)}</time></div>}
    {busy && <p role="status">正在读取岗位要求…</p>}
    {error && <ErrorNotice message={error} retry={retry} />}
    {data && !report && <ErrorNotice message="报告与当前账号、岗位或版本不符，无法选题。" retry={retry} />}
    {report && requirementId && !selected && <p role="alert">原要求已不可用，请重新选择。</p>}
    {report?.items.length === 0 && <p>这份报告没有可练习的岗位要求。</p>}
  </InterviewSetup>;
}

function ReportHistory({ ownerId, jobId, selected, date, onSelect }: {
  ownerId: string; jobId: string; selected: string; date?: string; onSelect(id: string): void;
}) {
  const [page, setPage] = useState(1);
  const read = useCallback((page: number) => api.listReports(page, 12, { scope: "product", jobId }), [jobId]);
  const { data, busy, error, retry } = useRead(read, page);
  const versions = data?.items.filter(item => item.jobId === jobId && item.candidateId === ownerId) ?? [];
  return <div className={styles.versions}>
    <label className={styles.version}>报告版本
      <select aria-label="报告版本" disabled={busy || !versions.length} value={selected} onChange={event => onSelect(event.target.value)}>
        {!versions.some(item => item.id === selected) && <option value={selected}>{date ? timeLabel(date) : "正在读取…"}</option>}
        {versions.map(item => <option key={item.id} value={item.id}>{timeLabel(item.createdAt)}{item.isLatestForJob ? " · 最新" : ""}</option>)}
      </select>
    </label>
    {error && <ErrorNotice message={error} retry={retry} />}
    {data && (pageBounds(data).previous || pageBounds(data).next) && <ListPagination value={data} busy={busy} label="历史报告分页" onPage={setPage} />}
  </div>;
}

