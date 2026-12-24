"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { InterviewSessionSummary, Page, ReportSummary } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { workspaceStatusLabel } from "@/lib/report-workspace";
import AccessGate, { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import EditorialPageHeader from "./EditorialPageHeader";
import ListPagination from "./ListPagination";
import { pageBounds } from "@/lib/list-pagination.js";
import { practiceStatusLabel } from "@/lib/interview-practice";
import PracticeEntry from "./PracticeEntry";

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
  return <AccessGate roles={["student"]}>{user?.role === "student" && <Workspace key={user.id} ownerId={user.id} />}</AccessGate>;
}

function Workspace({ ownerId }: { ownerId: string }) {
  return <div className="interview-hub">
    <EditorialPageHeader kicker="智能捷聘 / 求职者端" title="面试练习" />
    <div className="interview-hub-grid">
      <div className="interview-hub-main">
        <Suspense fallback={<p role="status">正在读取练习…</p>}><Sessions ownerId={ownerId} /></Suspense>
      </div>
      <aside className="interview-hub-rail" aria-label="开始新的练习">
        <StartPractice />
      </aside>
    </div>
  </div>;
}

function repeatedSkill(title: string, skill?: string | null) {
  const name = skill?.trim().toLowerCase();
  if (!name) return false;
  const source = title.toLowerCase();
  const index = source.indexOf(name);
  return index >= 0 && !/[a-z0-9]/.test(source[index - 1] ?? "")
    && !/[a-z0-9]/.test(source[index + name.length] ?? "");
}

function SessionRow({ session, showSavedTime = false, onNavigate }: {
  session: InterviewSessionSummary; showSavedTime?: boolean; onNavigate: () => void;
}) {
  const title = session.requirementTitle || session.skill || "岗位要求未记录";
  const status = session.status === "draft" ? practiceStatusLabel(session.status) : "";
  const action = session.status === "completed" ? "查看小结" : session.needsAttention ? "读取保存状态" : "继续练习";
  const savedTime = showSavedTime ? new Date(session.updatedAt).toLocaleString("zh-CN") : "";
  const Heading = showSavedTime ? "p" : "h3";
  return <div className="interview-session-row">
    <Heading className="interview-session-title">{title}</Heading>
    <time className="interview-session-date page-meta" dateTime={session.updatedAt} title={savedTime || undefined}>{savedTime || new Date(session.updatedAt).toLocaleDateString("zh-CN")}</time>
    <p className="interview-session-job page-meta">{displayJobTitle(session.jobTitle ?? "", session.jobId) || "岗位名称未记录"}{session.skill && !repeatedSkill(title, session.skill) ? ` · ${session.skill}` : ""}</p>
    {status && <span className="interview-session-status">{status}</span>}
    <Link className="btn-secondary btn-compact" href={`/interview/${session.id}`} id={showSavedTime ? practiceLinkId(session.id) : undefined}
      onNavigate={onNavigate} aria-label={`${action} · ${title}${savedTime ? ` · 保存于 ${savedTime}` : ""}`}>{action}</Link>
  </div>;
}

function Sessions({ ownerId }: { ownerId: string }) {
  const search = useSearchParams();
  const status = search.get("practiceStatus") === "completed" ? "completed" : "pending";
  const savedSkill = search.get("practiceSkill") ?? "";
  const skill = Array.from(savedSkill).length <= 100 ? savedSkill : "";
  const savedPage = Number(search.get("practicePage"));
  const page = Number.isSafeInteger(savedPage) && savedPage > 0 ? savedPage : 1;
  const read = useCallback((page: number) => api.listInterviewSessions(page, 12, status, skill), [status, skill]);
  const { data, busy, error, accessDenied, retry } = useRead(read, page);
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
    window.history.replaceState(null, "", url);
  }
  return <section className="editorial-card interview-sessions-card" aria-labelledby="saved-interviews">
    <header className="workbench-card-head">
      <h2 id="saved-interviews" className="section-title">我的练习</h2>
    </header>
    <div className="interview-filter-row">
      <div role="group" aria-label="练习状态" className="interview-filter-pills">
        {(["pending", "completed"] as const).map(value => <button key={value} type="button"
          className="selection-toggle btn-compact"
          aria-pressed={status === value} onClick={() => updateCriteria(value, "", 1)}>
          {value === "pending" ? "待继续" : "已完成"}
        </button>)}
      </div>
      {(skill || options.length > 1) && <label className="interview-skill-filter">技能
        <select className="field" value={skill} onChange={event => updateCriteria(status, event.target.value, 1)}>
          <option value="">全部技能</option>
          {options.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>}
    </div>
    {busy && <p role="status">正在读取练习…</p>}
    {error && <ErrorNotice message={`暂时无法读取已有练习。 ${error}`} retry={retry} />}
    {data?.total === 0 && <p className="text-slate-600">{skill ? "没有匹配的练习。" : status === "completed" ? "还没有完成的练习。" : "暂无待继续的练习。"}</p>}
    {!!groups.size && <ul className="interview-session-list">
      {[...groups].map(([key, [latest, ...older]]) => <li key={key}>
        <SessionRow session={latest} onNavigate={() => clearReturn()} />
        {older.length > 0 && <details onToggle={event => { if (!event.currentTarget.open) clearReturn(key); }}>
          <summary className="disclosure">较早练习（{older.length} 次）</summary>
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

function StartPractice() {
  const [page, setPage] = useState(1);
  const [jobId, setJobId] = useState("");
  const { data, busy, error, retry } = useRead<Page<ReportSummary>>(reportsPage, page);
  const job = data?.items.find(report => report.jobId === jobId) ?? data?.items[0];
  const bounds = data && pageBounds(data);
  return <section className="editorial-card interview-start-card" aria-labelledby="start-interview">
    <header className="workbench-card-head">
      <h2 id="start-interview" className="section-title">开始新练习</h2>
    </header>
    {busy && <p role="status">正在读取报告…</p>}
    {error && <ErrorNotice message={error} retry={retry} />}
    {data?.total === 0 && <p>还没有保存的报告。<Link href="/reports" className="action-link ml-2">先查看岗位报告</Link></p>}
    {job && <label className="interview-start-field">
      <span>选择岗位</span>
      <select className="field w-full" value={job.jobId} onChange={event => setJobId(event.target.value)}>
        {data?.items.map(report => <option key={report.jobId} value={report.jobId}>{displayJobTitle(report.jobTitle, report.jobId)}</option>)}
      </select>
    </label>}
    {data && (bounds?.previous || bounds?.next) && <ListPagination value={data} busy={busy} label="岗位分页" onPage={next => { setJobId(""); setPage(next); }} />}
    {job && <ReportVersionChoice key={job.jobId} job={job} />}
  </section>;
}

function ReportVersionChoice({ job }: { job: ReportSummary }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [reportId, setReportId] = useState(job.id);
  const [requirementId, setRequirementId] = useState("");
  const read = useCallback((page: number) => api.listReports(page, 12, { scope: "product", jobId: job.jobId }), [job.jobId]);
  const load = useCallback(() => api.getReport(reportId), [reportId]);
  const { data, error, busy, retry } = useRead(load);
  const selected = data?.items.find(item => item.requirementId === requirementId);
  return <div className="space-y-3">
    {busy && <p role="status">正在读取岗位要求…</p>}
    {error && <ErrorNotice message={error} retry={retry} />}
    {data?.items.length === 0 && <p>这份报告没有可练习的岗位要求。</p>}
    {!!data?.items.length && <>
      <label className="interview-start-field">
        <span>想练哪一项</span>
        <select className="field w-full" value={requirementId} onChange={event => setRequirementId(event.target.value)}>
          <option value="">选择练习内容</option>
          {data.items.map(item => <option key={item.requirementId} value={item.requirementId}>{item.skill && !repeatedSkill(item.requirementTitle ?? "", item.skill) ? `${item.skill} · ` : ""}{item.requirementTitle} · {workspaceStatusLabel(item)}</option>)}
        </select>
      </label>
      <PracticeEntry key={requirementId} reportId={reportId} requirementId={selected?.requirementId ?? ""} quick />
    </>}
    {((job.jobReportCount ?? 0) > 1 || selected) && <div className="interview-start-utilities">
      {(job.jobReportCount ?? 0) > 1 && <details onToggle={event => setHistoryOpen(event.currentTarget.open)}>
        <summary className="btn-ghost">切换报告版本</summary>
        {historyOpen && <ReportHistory read={read} page={page} onPage={setPage} selected={reportId} onSelect={id => {
          if (id === reportId) return;
          setReportId(id);
          setRequirementId("");
        }} />}
      </details>}
      {selected && <Link className="btn-ghost" href={`/reports/${reportId}#requirement-${requirementId}`}>在原报告查看判断和证据 →</Link>}
    </div>}
  </div>;
}

function ReportHistory({ read, page, onPage, selected, onSelect }: {
  read(page: number): Promise<Page<ReportSummary>>; page: number; onPage(page: number): void; selected: string; onSelect(id: string): void;
}) {
  const { data, busy, error, retry } = useRead(read, page);
  return <div className="space-y-2 py-2">
    {busy && <p role="status">正在读取历史报告…</p>}
    {error && <ErrorNotice message={error} retry={retry} />}
    {!!data?.items.length && <label className="block max-w-xl space-y-1">报告版本
      <select className="field w-full" value={data.items.some(report => report.id === selected) ? selected : ""} onChange={event => { if (event.target.value) onSelect(event.target.value); }}>
        <option value="">选择本页版本</option>
        {data.items.map(report => <option key={report.id} value={report.id}>{new Date(report.createdAt).toLocaleString("zh-CN")}{report.isLatestForJob ? " · 最新" : ""}</option>)}
      </select>
    </label>}
    {data && <ListPagination value={data} busy={busy} label="历史报告分页" onPage={onPage} />}
  </div>;
}
