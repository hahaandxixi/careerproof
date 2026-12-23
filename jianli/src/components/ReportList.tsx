"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, clearReadCache, errorMessage } from "@/lib/api/client";
import type { Page, ReportSummary } from "@/lib/api/domain";
import { readReportListState, readReportVisit, reportListHref, reportListQuery } from "@/lib/report-navigation";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import ListPagination from "./ListPagination";
import { ReportHistoryCard } from "./ReportHistoryCard";
import ReportVersionHistory from "./ReportVersionHistory";
import styles from "./ReportList.module.css";

export { ReportHistoryCard, ReportVerdictDistribution } from "./ReportHistoryCard";

/** Three ledger-height placeholder rows so the first paint does not jump. */
export function ReportListSkeleton({ rows = 3 }: { rows?: number }) {
  return <div className="report-skeleton-list" role="status" aria-busy="true" aria-label="正在加载报告">
    <span className="sr-only">正在加载报告…</span>
    {Array.from({ length: rows }, (_, index) => <div className="report-skeleton-row" data-skeleton-row key={index} aria-hidden="true">
      <span className="report-skeleton-icon" />
      <span className="report-skeleton-copy">
        <span className="report-skeleton-line report-skeleton-title" />
        <span className="report-skeleton-line report-skeleton-meta" />
      </span>
      <span className="report-skeleton-action" />
    </div>)}
  </div>;
}

export default function ReportList() {
  const { user } = useAuth();
  return <HistoryWorkspace key={user?.id} />;
}
function HistoryWorkspace() {
  const { user } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const { q, jobId, candidateId, page, versions } = readReportListState(params);
  const state = { q, jobId, candidateId, page, includeHistory: false };
  const canonicalHref = reportListHref({ ...state, versions });
  const hasLegacyScope = params.has("scope") || params.has("history");
  const origin = reportListQuery({ ...state, versions }).toString();
  const pendingFocus = useRef<ReturnType<typeof readReportVisit>>(undefined);
  const [draft, setDraft] = useState(q);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: Page<ReportSummary>; error?: string }>();
  const key = JSON.stringify([q, jobId, candidateId, page, revision]);
  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const expanded = data?.items.find(row => row.id === versions && (row.jobReportCount ?? 0) > 1);
  const error = current?.error;
  const loading = !current;
  const refresh = () => {
    clearReadCache("/match-reports");
    setRevision(value => value + 1);
  };
  const navigate = (next: Partial<typeof state>) => router.push(reportListHref({ ...state, ...next }), { scroll: false });
  function toggleVersions(id: string) {
    pendingFocus.current = undefined;
    if (expanded?.id === id) {
      if (history.state?.versionGroup === id) history.back();
      else history.replaceState({}, "", reportListHref(state));
      return;
    }
    const href = reportListHref({ ...state, versions: id });
    const entry = { versionGroup: id };
    if (expanded && history.state?.versionGroup === expanded.id) history.replaceState(entry, "", href);
    else history.pushState(entry, "", href);
  }
  useEffect(() => {
    pendingFocus.current = readReportVisit();
    if (!pendingFocus.current) return;
    const cancel = () => { pendingFocus.current = undefined; };
    document.addEventListener("focusin", cancel, { once: true });
    return () => document.removeEventListener("focusin", cancel);
  }, []);
  const restoreFocus = useCallback(() => {
    const visit = pendingFocus.current;
    if (!visit) return;
    pendingFocus.current = undefined;
    if (document.activeElement !== document.body) return;
    const target = document.getElementById(visit.focus)
      ?? document.getElementById(visit.focus.replace(/^report-card-(?:open|compare)-/, "report-card-title-"))
      ?? document.getElementById("report-list-search");
    if (visit.y !== undefined) window.scrollTo({ top: visit.y, behavior: "instant" });
    target?.focus({ preventScroll: visit.y !== undefined });
  }, []);
  useEffect(() => {
    if (current && !expanded) restoreFocus();
  }, [current, expanded, restoreFocus]);
  useEffect(() => setDraft(q), [q]);
  useEffect(() => {
    if (hasLegacyScope) router.replace(canonicalHref, { scroll: false });
  }, [hasLegacyScope, canonicalHref, router]);
  useEffect(() => {
    let current = true;
    api.listReports(page, 20, { q, jobId, candidateId: jobId ? candidateId : undefined, scope: "product", view: "jobs" }).then(data => {
      if (!current) return;
      if (data.page !== page) {
        router.replace(reportListHref({ q, jobId, candidateId, includeHistory: false, page: data.page }), { scroll: false });
        return;
      }
      setResult({ key, data });
    }, reason => { if (current) setResult({ key, error: errorMessage(reason) }); });
    return () => { current = false; };
  }, [key, q, jobId, candidateId, page, router]);
  return <div className="report-workspace space-y-5"><div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="page-title">我的报告</h1></div><div className="flex flex-wrap gap-2">{user?.role === "student" && <Link className="btn-ghost" href="/reports?tab=supplements">补充历史</Link>}<Link className="btn-ghost" href="/jobs">选择岗位</Link></div></div>
    <form className="report-searchbar" role="search" onSubmit={event => { event.preventDefault(); navigate({ q: draft.trim(), page: 1 }); }}>
      <label className="report-search-field min-w-0 flex-1 text-sm"><span className="sr-only">按岗位名称查找全部报告</span><input id="report-list-search" className="field" type="search" maxLength={200} value={draft} onChange={event => setDraft(event.target.value)} placeholder="按岗位名称查找报告" /></label>
      <button className={`btn ${styles.toolbarIconButton}`} type="submit" aria-label="查找" title="查找" disabled={loading && draft.trim() === q}>
        <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
          <circle cx="10.5" cy="10.5" r="5.5" />
          <path d="m14.5 14.5 4.5 4.5" />
        </svg>
      </button>
      {(draft || q || jobId) && <button className="btn-ghost" type="button" onClick={() => { setDraft(""); if (q || jobId) navigate({ q: "", jobId: "", candidateId: undefined, page: 1 }); }}>清除筛选</button>}
      <button className={`btn-ghost ${styles.toolbarIconButton}`} type="button" aria-label="刷新" title="刷新" aria-busy={loading} disabled={loading} onClick={refresh}>
        <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 5v5h-5m4.5 0a8 8 0 1 0 0 4" />
        </svg>
      </button>
    </form>
    {error && <ErrorNotice message={error} retry={refresh} />}
    {loading && <ReportListSkeleton />}
    {!loading && !error && data?.items.length === 0 && <div className="panel space-y-3 text-sm text-slate-600"><p>{q || jobId ? "没有符合条件的报告，可以修改或清除筛选。" : "还没有匹配报告。选择岗位，用已上传的材料生成报告，再决定是否投递。"}</p>{!q && !jobId && <Link className="btn-ghost" href="/jobs">去选择岗位 →</Link>}</div>}
    <div className={data?.items.length ? styles.cards : undefined} aria-busy={loading}>
      {data?.items.map(report => {
        const hasHistory = (report.jobReportCount ?? 0) > 1;
        const open = expanded?.id === report.id;
        return <Fragment key={report.id}>
          <ReportHistoryCard report={report} origin={origin} own={user?.role === "student"} expanded={open}
            onToggle={hasHistory ? () => toggleVersions(report.id) : undefined} />
          {hasHistory && <div id={`versions-${report.id}`} hidden={!open} className={styles.history}>
            {open && <ReportVersionHistory report={report} origin={origin} onReady={restoreFocus} />}
          </div>}
        </Fragment>;
      })}
    </div>
    {data && <ListPagination label="岗位分页" value={data} busy={loading} onPage={next => navigate({ page: next })} />}
  </div>;
}
