"use client";

import { displayJobCompany, displayJobTitle, experienceJobCopy } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import { CATEGORY_LABELS, EMPLOYMENT_LABELS, type Page, type JobSummary } from "@/lib/api/domain";
import { EMPTY_MANAGED_FILTER, managedJobListQuery, readManagedJobEntry, saveManagedJobEntry } from "@/lib/managed-job-navigation";
import { ErrorNotice } from "./AccessGate";
import JobAssignments from "./JobAssignments";
import JobDiscovery from "./JobDiscovery";
import ListPagination from "./ListPagination";
import OverflowMenu from "./OverflowMenu";
import { useAuth } from "./AuthProvider";
import { redirect } from "next/navigation";
import { departments, type Department } from "@/lib/departments";
import { readWorkspace, saveWorkspace, type Workspace } from "@/lib/workspace";

export function ManagedJobCard({ job, groups, changing, onStatusChange, managementQuery, canViewApplications, onViewApplications }: {
  job: JobSummary; changing: string; groups?: Department[]; onStatusChange(job: JobSummary, departmentId?: string): void; managementQuery?: string; canViewApplications: boolean;
  onViewApplications?(): void;
}) {
  const display = experienceJobCopy(job);
  const published = job.status === "published";
  const draft = job.status === "draft";
  const paused = published && job.staffingStatus !== undefined && job.staffingStatus !== "ready";
  const editHref = `/jobs/${job.id}/edit${managementQuery ? `?manage=${encodeURIComponent(managementQuery)}` : ""}`;
  const teamOnly = (job.teamApplicationCount ?? 0) > 0 && job.applicationCount === 0;
  const applicationsLink = {
    href: teamOnly ? `/recruitment?jobId=${encodeURIComponent(job.id)}#preview` : `/jobs/${job.id}/applications`,
    onNavigate: onViewApplications,
  };
  const applicationsLabel = teamOnly ? "查看团队进度" : "查看投递";
  return <article className="workspace-row managed-job-card grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_auto]">
    <div className="min-w-0 space-y-2">
    <div className="flex items-start justify-between gap-3"><div className="min-w-0"><Link className="break-words text-lg font-semibold hover:text-brand-primary" href={`/jobs/${job.id}${managementQuery === undefined ? "" : `?manage=${encodeURIComponent(managementQuery)}`}`}>{displayJobTitle(job.title, job.id)}</Link><p className="mt-1 text-sm text-slate-600">{displayJobCompany(display.companyName, job.id)} · {job.city || "城市未填写"} · {EMPLOYMENT_LABELS[job.employmentType] ?? job.employmentType}</p></div><span className="status-chip">{({ draft: "草稿", published: "已发布", closed: "已关闭" } as Record<string, string>)[job.status] ?? job.status}</span></div>
    {paused && <p className="text-sm text-amber-800">
      {job.staffingStatus === "pending_assignment" ? "待分工，暂不接收新投递。" : job.staffingStatus === "missing_hr"
        ? "暂停接收新投递，请管理员邀请 HR。" : "暂停接收新投递，请管理员邀请本部门核验人。"}
      <Link className="action-link ml-2" href={`/jobs/mine?jobId=${encodeURIComponent(job.id)}#assignments`}>岗位分工</Link>
    </p>}
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600">
      <span>{CATEGORY_LABELS[job.category] ?? job.category} · {job.requirementCount} 项要求</span>
      {canViewApplications && job.teamApplicationCount != null && <span>团队投递 {job.teamApplicationCount} 份</span>}
      {canViewApplications && !!job.teamInProgressCount && <span>在办 {job.teamInProgressCount} 份</span>}
      {canViewApplications && job.applicationCount != null && <span>我可查看的材料 {job.applicationCount} 份</span>}
      {canViewApplications && !!job.pendingApplicationCount && <span>待回复 {job.pendingApplicationCount} 份</span>}
    </div>
    </div>
    <div className="card-actions managed-job-actions">
      {draft || !canViewApplications ? <Link className="btn" href={editHref}>编辑岗位</Link>
        : <Link className="btn" {...applicationsLink}>{applicationsLabel}</Link>}
      {published ? canViewApplications && <Link className="btn-ghost" href={editHref}>编辑岗位</Link>
        : groups?.length && job.staffingStatus === "pending_assignment"
        ? <form className="flex items-center gap-2" onSubmit={event => {
            event.preventDefault();
            onStatusChange(job, String(new FormData(event.currentTarget).get("departmentId") || ""));
          }}>
            <select className="field" aria-label="负责部门" name="departmentId" disabled={!!changing}>
              <option value="">稍后分工</option>
              {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
            <button className="btn-ghost shrink-0" disabled={!!changing}>发布岗位</button>
          </form>
        : <button type="button" className="btn-ghost" disabled={!!changing} onClick={() => onStatusChange(job)}>
          {changing === job.id ? "更新中…" : "发布岗位"}
        </button>}
      {(published || canViewApplications) && <OverflowMenu className="row-action-more" name="managed-job-actions" popoverClassName="row-action-popover" label={`更多操作：${displayJobTitle(job.title, job.id)}`}>
          {published ? <button type="button" className="btn-ghost btn-ghost-danger" disabled={!!changing} onClick={() => {
            const pending = job.teamInProgressCount == null ? "请核对在办投递。" : `团队在办 ${job.teamInProgressCount} 份。`;
            if (window.confirm(`确认关闭【${displayJobTitle(job.title, job.id)}】？\n${pending}关闭后不再接收新投递，已有投递和固定报告保留，仍可继续跟进。`)) onStatusChange(job);
          }}>{changing === job.id ? "更新中…" : "关闭岗位"}</button>
          : draft ? <Link className="btn-ghost" {...applicationsLink}>{applicationsLabel}</Link>
            : <Link className="btn-ghost" href={editHref}>编辑岗位</Link>}
      </OverflowMenu>}
    </div>
  </article>;
}
export default function JobList({ mine = false, initialQuery = "" }: { mine?: boolean; initialQuery?: string }) {
  const { user } = useAuth();
  if (!mine) return <JobDiscovery/>;
  if (user?.role === "enterprise" && user.id) {
    return <EnterpriseMine key={user.id} userId={user.id} initialQuery={initialQuery}/>;
  }
  return <ManagedJobList key={user?.id} ownerId={user?.id ?? ""} initialQuery={initialQuery} canViewApplications={user?.role === "enterprise"}/>;
}



function membershipWorkspace(value: unknown): Workspace | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  if (row.role !== "owner" && row.role !== "hr" && row.role !== "reviewer") return null;
  return {
    id: row.id,
    name: typeof row.name === "string" ? row.name : "",
    role: row.role,
    code: typeof row.code === "string" ? row.code : "",
  };
}

function EnterpriseMine({ userId, initialQuery }: { userId: string; initialQuery: string }) {
  const [saved] = useState<Workspace | null>(() => readWorkspace(userId));
  const [fallback, setFallback] = useState<{ status: "ready" | "loading" | "choose" | "error"; workspace?: Workspace; message?: string }>(
    () => saved ? { status: "ready", workspace: saved } : { status: "loading" },
  );
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (saved) return;
    let current = true;
    setFallback({ status: "loading" });
    Promise.resolve(api.listEnterprises()).then(list => {
      if (!current) return;
      const rows = Array.isArray(list) ? list : [];
      if (rows.length === 1) {
        const workspace = membershipWorkspace(rows[0]);
        if (!workspace) {
          setFallback({ status: "choose", message: "当前成员身份不可用，请切换企业或身份后再试。" });
          return;
        }
        if (typeof saveWorkspace === "function") saveWorkspace(userId, workspace);
        setFallback({ status: "ready", workspace });
        return;
      }
      setFallback({
        status: "choose",
        message: rows.length > 1 ? "你有多个企业身份，请先选择当前企业与身份。" : "尚未加入有效企业，请先通过邀请加入或切换身份。",
      });
    }).catch(reason => {
      if (current) setFallback({ status: "error", message: errorMessage(reason) });
    });
    return () => { current = false; };
  }, [saved, userId, revision]);

  if (fallback.status === "loading") return <p role="status" className="panel text-sm text-slate-600">正在确认企业身份…</p>;
  if (fallback.status === "error") return <div className="space-y-6">
    <h1 className="page-title">我的岗位</h1>
    <ErrorNotice message={`企业身份读取失败：${fallback.message ?? ""}`} retry={() => setRevision(value => value + 1)}/>
  </div>;
  if (fallback.status === "choose" || !fallback.workspace) return <div className="space-y-6">
    <h1 className="page-title">我的岗位</h1>
    <div className="panel space-y-3">
      <p className="text-sm leading-6 text-slate-600">{fallback.message}</p>
      <Link className="btn-secondary btn-compact" href="/?switch=1">切换企业或身份</Link>
    </div>
  </div>;
  const workspace = fallback.workspace;
  if (workspace.role === "owner") return <OwnerJobs workspace={workspace}/>;
  if (workspace.role === "reviewer") redirect("/");
  return <HrJobs ownerId={userId} initialQuery={initialQuery}/>;
}

function OwnerJobs({ workspace }: { workspace: Workspace }) {
  return <div className="space-y-6">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="text-sm text-slate-500">企业管理员 · {workspace.name}</p>
        <h1 className="page-title mt-1">岗位分工</h1>
      </div>
      <Link className="btn-secondary btn-compact" href="/hr-team">团队成员与分工</Link>
    </div>
    <p className="text-sm leading-6 text-slate-600">企业管理员只分配岗位分工，不查看投递、评分或面试安排。</p>
    <JobAssignments />
  </div>;
}

type MineView = "jobs" | "assignments";
function readMineView(): MineView {
  return typeof window !== "undefined" && window.location.hash === "#assignments" ? "assignments" : "jobs";
}
function useMineView() {
  const [view, setView] = useState<MineView>("jobs");
  useEffect(() => {
    const sync = () => setView(readMineView());
    sync();
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);
  return view;
}
function HrJobs({ ownerId, initialQuery }: { ownerId: string; initialQuery: string }) {
  const view = useMineView();
  return <div className="space-y-6">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="text-sm text-slate-500">企业 HR</p>
        <h1 className="page-title mt-1">{view === "assignments" ? "岗位分工" : "岗位列表"}</h1>
      </div>
      {view === "jobs" && <div className="flex flex-wrap items-center gap-4">
        <Link className="action-link" href="/jobs">查看公开岗位</Link>
        <Link className="btn" href="/jobs/new">发布新岗位</Link>
      </div>}
    </div>
    {view === "assignments"
      ? <JobAssignments />
      : <ManagedJobList key={ownerId} ownerId={ownerId} initialQuery={initialQuery} canViewApplications embedded />}
  </div>;
}

function ManagedJobList({ ownerId, initialQuery, canViewApplications, embedded = false }: { ownerId: string; initialQuery: string; canViewApplications: boolean; embedded?: boolean }) {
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
  const [groups, setGroups] = useState<Department[]>([]);
  const needsDepartment = canViewApplications;
  const [departmentError, setDepartmentError] = useState(false);
  useEffect(() => {
    let current = true;
    setGroups([]);
    setDepartmentError(false);
    if (needsDepartment) void departments().then(rows => { if (current) setGroups(rows); })
      .catch(() => { if (current) setDepartmentError(true); });
    return () => { current = false; };
  }, [needsDepartment, ownerId, revision]);
  async function changeStatus(job: JobSummary, departmentId?: string) {
    setChanging(job.id); setError("");
    try {
      const publishing = job.status !== "published";
      await api.updateJob(job.id, { status: publishing ? "published" : "closed", ...(publishing && departmentId ? { departmentId } : {}) });
      refresh();
    }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setChanging(""); }
  }
  return <div className="space-y-6">
    {!embedded && <div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="page-title mt-1">我的岗位</h1></div><Link className="btn" href="/jobs/new">发布新岗位</Link></div>}
    <form className="panel grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6" onSubmit={event => { event.preventDefault(); applyFilter({ ...draft }, 1); }}>
      <label className="space-y-1 text-sm">关键词<input ref={search} className="field" value={draft.q} maxLength={200} placeholder="岗位、企业或描述" onChange={e => setDraft({ ...draft, q: e.target.value })} /></label>
      {canViewApplications && <label className="space-y-1 text-sm">部门
        <select className="field" aria-label="部门" value={draft.departmentId} onChange={e => setDraft({ ...draft, departmentId: e.target.value })}>
          <option value="">全部部门</option>
          {draft.departmentId && !groups.some(g => g.id === draft.departmentId) && <option value={draft.departmentId}>已选部门</option>}
          {groups.map(g => <option key={g.id} value={g.id}>{g.name} · 在聘</option>)}
        </select>
        {departmentError && <button type="button" className="action-link" onClick={() => setRevision(n => n + 1)}>重新读取部门</button>}
      </label>}
      <label className="space-y-1 text-sm">方向<select className="field" value={draft.category} onChange={e => setDraft({ ...draft, category: e.target.value })}><option value="">全部方向</option>{Object.entries(CATEGORY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label className="space-y-1 text-sm">城市<input className="field" value={draft.city} maxLength={100} placeholder="如：杭州" onChange={e => setDraft({ ...draft, city: e.target.value })} /></label>
      <label className="space-y-1 text-sm">工作类型<select className="field" value={draft.employmentType} onChange={e => setDraft({ ...draft, employmentType: e.target.value })}><option value="">全部类型</option>{Object.entries(EMPLOYMENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <div className="flex items-end gap-2"><button className="btn" disabled={busy}>筛选</button><button className="btn-ghost" type="button" onClick={clearFilters}>重置</button></div>
    </form>
    {error && <ErrorNotice message={error} retry={refresh} />}
    {busy && <p role="status" className="text-sm text-slate-500">正在加载岗位…</p>}
    {!busy && !error && data?.items.length === 0 && <div className="panel space-y-3"><h2 className="section-title">{Object.values(filter).some(Boolean) ? "没有符合筛选的岗位" : "暂无岗位"}</h2>{Object.values(filter).some(Boolean) ? <button type="button" className="btn-ghost" onClick={clearFilters}>清除筛选</button> : <Link className="btn" href="/jobs/new" data-guide="publish">创建第一个岗位</Link>}</div>}
    {!busy && !error && <div className={data?.items.length ? "workspace-sheet workspace-list" : undefined}>{data?.items.map(job => <ManagedJobCard key={job.id} job={job} changing={changing}
      canViewApplications={canViewApplications} managementQuery={managedJobListQuery(filter, page)}
      onViewApplications={() => saveManagedJobEntry(ownerId, filter, page, job.id)} groups={groups} onStatusChange={changeStatus}/>)}</div>}
    {!error && data && readFilter === filter && <ListPagination label="岗位分页" value={data} busy={busy} onPage={next => applyFilter(filter, next)}/>}
  </div>;
}
