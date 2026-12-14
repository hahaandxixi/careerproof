"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, clearReadCache, errorMessage } from "@/lib/api/client";
import type { Page, ReportSummary } from "@/lib/api/domain";
import { readReportListState, reportCardFocusId, reportGroupEntries, reportListHref, reportListQuery } from "@/lib/report-navigation";
import { useAuth } from "./AuthProvider";
import { ErrorNotice } from "./AccessGate";
import ListPagination from "./ListPagination";
import { ReportDistributionLegend, ReportHistoryCard } from "./ReportHistoryCard";
import WorkbenchTabs from "./WorkbenchTabs";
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
  const { q, jobId, candidateId, page, includeHistory } = readReportListState(params);
  const state = { q, jobId, candidateId, page, includeHistory };
  const canonicalHref = reportListHref(state);
  const hasLegacyScope = params.has("scope");
  const origin = reportListQuery(state).toString();
  const pendingFocus = useRef<string | undefined>(undefined);
  const [draft, setDraft] = useState(q);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: Page<ReportSummary>; error?: string }>();
  const key = JSON.stringify([q, jobId, candidateId, page, includeHistory, revision]);
  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const groupEntries = reportGroupEntries(data?.items ?? []);
  const error = current?.error;
  const loading = !current;
  const refresh = () => {
    clearReadCache("/match-reports");
    setRevision(value => value + 1);
  };
  const navigate = (next: Partial<typeof state>) => router.push(reportListHref({ ...state, ...next }), { scroll: false });
  useEffect(() => {
    pendingFocus.current = reportCardFocusId(history.state?.reportCardFocus) ?? reportCardFocusId(location.hash.slice(1));
    if (!pendingFocus.current) return;
    const cancel = () => { pendingFocus.current = undefined; };
    document.addEventListener("focusin", cancel, { once: true });
    return () => document.removeEventListener("focusin", cancel);
  }, []);
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id || !current) return;
    pendingFocus.current = undefined;
    if (document.activeElement !== document.body) return;
    const target = document.getElementById(id)
      ?? document.getElementById(id.replace(/^report-card-(?:open|compare)-/, "report-card-title-"))
      ?? document.getElementById("report-list-search");
    target?.focus();
  }, [current]);
  useEffect(() => setDraft(q), [q]);
  useEffect(() => {
    if (hasLegacyScope) router.replace(canonicalHref, { scroll: false });
  }, [hasLegacyScope, canonicalHref, router]);
  useEffect(() => {
    let current = true;
    api.listReports(page, 20, { q, jobId, candidateId: jobId ? candidateId : undefined, scope: "product", view: includeHistory ? "reports" : "jobs" }).then(data => {
      if (!current) return;
      if (data.page !== page) {
        router.replace(reportListHref({ q, jobId, candidateId, includeHistory, page: data.page }), { scroll: false });
        return;
      }
      setResult({ key, data });
    }, reason => { if (current) setResult({ key, error: errorMessage(reason) }); });
    return () => { current = false; };
  }, [key, q, jobId, candidateId, page, includeHistory, router]);
  return <div className={`report-workspace ${styles.workspace}`}>
    <header className={styles.masthead}>
      <span className={styles.grid} aria-hidden="true" />
      <h1 className="page-title">我的报告</h1>
      <Link className="btn" href="/jobs">选择岗位</Link>
    </header>
    {user?.role === "student" && <WorkbenchTabs active="reports" />}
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
      <label className="report-history-toggle"><input type="checkbox" checked={includeHistory} onChange={event => navigate({ includeHistory: event.target.checked, page: 1 })} />展示历史报告</label>
    </form>
    {data && data.total > 0 && <p role="status" className={styles.scope}>
      {jobId && "同岗位 · "}
      {includeHistory ? `含历史版本，共 ${data.total} 份报告` : `每个岗位显示最新报告，共 ${data.total} 个岗位`}
    </p>}
    {error && <ErrorNotice message={error} retry={refresh} />}
    {loading && <ReportListSkeleton />}
    {data?.items.length === 0 && <p role="status" className={styles.empty}>
      {q || jobId ? "没有符合条件的报告，可以修改或清除筛选。" : "选择岗位并完成对照后，报告会保存在这里。"}
    </p>}
    {data && data.items.length > 0 && <ReportDistributionLegend />}
    <div className={data?.items.length ? styles.cards : undefined} aria-busy={loading}>{data?.items.map(report => <ReportHistoryCard report={report} key={report.id} origin={origin} own={user?.role === "student"} onSameJob={!jobId && groupEntries.has(report.id) && (report.jobReportCount ?? 0) > 1 ? (id, candidateId) => { setDraft(""); navigate({ q: "", jobId: id, candidateId, includeHistory: true, page: 1 }); } : undefined} />)}</div>
    {data && data.total > data.pageSize && <ListPagination label={includeHistory ? "报告分页" : "岗位分页"} value={data} busy={loading} onPage={next => navigate({ page: next })} />}
  </div>;
}
