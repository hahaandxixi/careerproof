"use client";

import { demoJobAlias, displayJobCompany, displayJobTitle, experienceJobCopy } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type Page, type JobSummary } from "@/lib/api/domain";
import { EMPTY_MANAGED_FILTER, managedJobListQuery, readManagedJobEntry, saveManagedJobEntry } from "@/lib/managed-job-navigation";
import { ErrorNotice } from "./AccessGate";
import JobDiscovery from "./JobDiscovery";
import ListPagination from "./ListPagination";
import OverflowMenu from "./OverflowMenu";
import { useAuth } from "./AuthProvider";

export function ManagedJobCard({ job, changing, onStatusChange, managementQuery, canViewApplications, onViewApplications }: {
  job: JobSummary; changing: string; onStatusChange(job: JobSummary): void; managementQuery?: string; canViewApplications: boolean;
  onViewApplications?(): void;
}) {
  const alias = demoJobAlias(job.id);
  const display = experienceJobCopy(job);
  const published = job.status === "published";
  const draft = job.status === "draft";
  const editHref = `/jobs/${job.id}/edit${managementQuery ? `?manage=${encodeURIComponent(managementQuery)}` : ""}`;
  const applicationsLink = { href: `/jobs/${job.id}/applications`, onNavigate: onViewApplications };
  return <article className="workspace-row managed-job-card grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_auto]">
    <div className="min-w-0 space-y-2">
    <div className="flex items-start justify-between gap-3"><div className="min-w-0"><Link className="break-words text-lg font-semibold hover:text-brand-primary" href={`/jobs/${job.id}${managementQuery === undefined ? "" : `?manage=${encodeURIComponent(managementQuery)}`}`}>{displayJobTitle(job.title, job.id)}</Link><p className="mt-1 text-sm text-slate-600">{displayJobCompany(display.companyName, job.id)} · {job.city || "城市未填写"} · {EMPLOYMENT_LABELS[job.employmentType] ?? job.employmentType}</p></div><span className="status-chip">{({ draft: "草稿", published: "已发布", closed: "已关闭" } as Record<string, string>)[job.status] ?? job.status}</span></div>
    <p className="line-clamp-3 text-sm leading-6 text-slate-600">{(alias?.description ?? display.description) || "暂无描述"}</p>
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600"><span>{CATEGORY_LABELS[job.category] ?? job.category} · {job.requirementCount} 项要求</span>{job.applicationCount != null && <span>投递 {job.applicationCount} · 待回复 {job.pendingApplicationCount ?? 0}</span>}</div>
    </div>
    <div className="card-actions managed-job-actions">
      {draft || !canViewApplications ? <Link className="btn" href={editHref}>编辑岗位</Link>
        : <Link className="btn" {...applicationsLink}>查看投递</Link>}
      {published ? canViewApplications && <Link className="btn-ghost" href={editHref}>编辑岗位</Link>
        : <button type="button" className="btn-ghost" disabled={!!changing} onClick={() => onStatusChange(job)}>
          {changing === job.id ? "更新中…" : "发布岗位"}
        </button>}
      {(published || canViewApplications) && <OverflowMenu className="row-action-more" name="managed-job-actions" popoverClassName="row-action-popover" label={`更多操作：${displayJobTitle(job.title, job.id)}`}>
          {published ? <button type="button" className="btn-ghost btn-ghost-danger" disabled={!!changing} onClick={() => {
            if (window.confirm("关闭此岗位？关闭后将停止接收新投递，已有投递和固定报告仍会保留。")) onStatusChange(job);
          }}>{changing === job.id ? "更新中…" : "关闭岗位"}</button>
          : draft ? <Link className="btn-ghost" {...applicationsLink}>查看投递</Link>
            : <Link className="btn-ghost" href={editHref}>编辑岗位</Link>}
      </OverflowMenu>}
    </div>
  </article>;
}
export default function JobList({ mine = false, initialQuery = "" }: { mine?: boolean; initialQuery?: string }) {
  const { user } = useAuth();
  return mine ? <ManagedJobList key={user?.id} ownerId={user?.id ?? ""} initialQuery={initialQuery} canViewApplications={user?.role === "enterprise"}/> : <JobDiscovery/>;
}
function ManagedJobList({ ownerId, initialQuery, canViewApplications }: { ownerId: string; initialQuery: string; canViewApplications: boolean }) {
  const [initial] = useState(() => readManagedJobEntry(ownerId, initialQuery, typeof window === "undefined" ? undefined : window));
  const pendingReturn = useRef(initial.target);
  const search = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initial.filter);
  const [filter, setFilter] = useState(initial.filter);
  const [page, setPage] = useState(initial.page);
  const [data, setData] = useState<Page<JobSummary> | null>(null);
  const [readFilter, setReadFilter] = useState<typeof filter | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [changing, setChanging] = useState("");
  useEffect(() => {
    let current = true;
    setBusy(true); setError("");
    api.listJobs({ ...filter, page, pageSize: 12 }, true).then(value => {
      if (!current) return;
      setData(value);
      setReadFilter(filter);
      if (value.page !== page) {
        setPage(value.page);
        saveManagedJobEntry(ownerId, filter, value.page);
      }
    })
      .catch(reason => { if (current) setError(errorMessage(reason)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [ownerId, filter, page, revision]);
  useLayoutEffect(() => {
    const saved = pendingReturn.current;
    if (!saved || busy || error || !data || data.page !== page || readFilter !== filter) return;
    pendingReturn.current = undefined;
    if (document.activeElement !== document.body || window.location.pathname !== "/jobs/mine") return;
    const link = document.querySelector<HTMLAnchorElement>(`.managed-job-card a[href="/jobs/${saved.jobId}/applications"]`);
    if (!link) {
      search.current?.focus();
      return;
    }
    const menu = link.closest("details");
    if (menu) menu.open = true;
    link.focus({ preventScroll: true });
    window.scrollTo({ top: saved.scrollY, behavior: "instant" });
    const bounds = link.getBoundingClientRect();
    const header = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
    if (bounds.top < header || bounds.bottom > window.innerHeight) link.scrollIntoView({ block: "center", behavior: "instant" });
  }, [busy, error, data, page, readFilter, filter]);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  function applyFilter(next: typeof EMPTY_MANAGED_FILTER, nextPage: number) {
    pendingReturn.current = undefined;
    setFilter(next);
    setPage(nextPage);
    saveManagedJobEntry(ownerId, next, nextPage);
  }
  function clearFilters() {
    setDraft(EMPTY_MANAGED_FILTER);
    applyFilter(EMPTY_MANAGED_FILTER, 1);
  }
  async function changeStatus(job: JobSummary) {
    setChanging(job.id); setError("");
    try { await api.updateJob(job.id, { status: job.status === "published" ? "closed" : "published" }); refresh(); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setChanging(""); }
  }
  return <div className="space-y-6">
    <div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="page-title mt-1">我的岗位</h1></div><Link className="btn" href="/jobs/new">发布新岗位</Link></div>
    <form className="panel grid gap-3 sm:grid-cols-2 lg:grid-cols-5" onSubmit={event => { event.preventDefault(); applyFilter({ ...draft }, 1); }}>
      <label className="space-y-1 text-sm">关键词<input ref={search} className="field" value={draft.q} maxLength={200} placeholder="岗位、企业或描述" onChange={e => setDraft({ ...draft, q: e.target.value })} /></label>
      <label className="space-y-1 text-sm">方向<select className="field" value={draft.category} onChange={e => setDraft({ ...draft, category: e.target.value })}><option value="">全部方向</option>{Object.entries(CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="space-y-1 text-sm">城市<input className="field" value={draft.city} maxLength={100} placeholder="如：杭州" onChange={e => setDraft({ ...draft, city: e.target.value })} /></label>
      <label className="space-y-1 text-sm">工作类型<select className="field" value={draft.employmentType} onChange={e => setDraft({ ...draft, employmentType: e.target.value })}><option value="">全部类型</option>{Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <div className="flex items-end gap-2"><button className="btn" disabled={busy}>筛选</button><button className="btn-ghost" type="button" onClick={clearFilters}>重置</button></div>
    </form>
    {error && <ErrorNotice message={error} retry={refresh} />}
    {busy && <p role="status" className="text-sm text-slate-500">正在加载岗位…</p>}
    {!busy && !error && data?.items.length === 0 && <div className="panel space-y-3"><h2 className="section-title">{Object.values(filter).some(Boolean) ? "没有符合筛选的岗位" : "暂无岗位"}</h2>{Object.values(filter).some(Boolean) ? <button type="button" className="btn-ghost" onClick={clearFilters}>清除筛选</button> : <Link className="btn" href="/jobs/new">创建第一个岗位</Link>}</div>}
    {!busy && !error && <div className={data?.items.length ? "workspace-sheet workspace-list" : undefined}>{data?.items.map(job => <ManagedJobCard key={job.id} job={job} changing={changing}
      canViewApplications={canViewApplications} managementQuery={managedJobListQuery(filter, page)}
      onViewApplications={() => saveManagedJobEntry(ownerId, filter, page, job.id)} onStatusChange={job => void changeStatus(job)}/>)}</div>}
    {!error && data && readFilter === filter && <ListPagination label="岗位分页" value={data} busy={busy} onPage={next => applyFilter(filter, next)}/>}
  </div>;
}
