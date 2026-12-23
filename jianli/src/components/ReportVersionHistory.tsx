import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { readReportVisit, reportCardLink } from "@/lib/report-navigation";
import { createReportPairSession, type ReportPairState } from "@/lib/report-pair";
import styles from "./ReportList.module.css";

const categories = [
  ["supported", "有依据"], ["partial", "待补充"], ["claimedOnly", "简历写过"],
  ["gap", "缺口"], ["unsupported", "未覆盖"],
] as const;

export function countChange(base?: VerdictCounts | null, target?: VerdictCounts | null) {
  if (!base?.total || !target?.total) return "";
  const changes = categories.flatMap(([key, label]) => {
    const change = target[key] - base[key];
    return change ? [`${label} ${change > 0 ? "+" : "−"}${Math.abs(change)}`] : [];
  });
  return changes.join("　") || "分类数量相同";
}

function brief(counts?: VerdictCounts | null) {
  if (!counts?.total) return "暂无逐项证据";
  return categories.filter(([key]) => counts[key] > 0)
    .map(([key, label]) => `${counts[key]} 项${label}`).join(" · ");
}

const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export default function ReportVersionHistory({ report, origin, onReady }: {
  report: ReportSummary; origin: string; onReady: () => void;
}) {
  const [state, setState] = useState<ReportPairState>();
  const session = useMemo(() => createReportPairSession(report, { ...api, errorMessage }, setState), [report]);
  useEffect(() => {
    session.activate();
    void session.loadMore(readReportVisit()?.pair);
    return () => session.dispose();
  }, [session]);
  const ready = !!state && !state.listing;
  useEffect(() => { if (ready) onReady(); }, [ready, onReady]);

  if (!state || (!state.page && !state.error)) return <p role="status">正在读取报告…</p>;
  const { reports, baseId, targetId } = state;
  const base = reports.find(row => row.id === baseId);
  const target = reports.find(row => row.id === targetId);
  const times = reports.map(row => timestamp.format(new Date(row.createdAt)));
  const labels = times.map((time, index) => times.indexOf(time) === times.lastIndexOf(time)
    ? time : `${time} · ${index + 1}`);
  const difference = countChange(base?.verdictCounts, target?.verdictCounts);
  return <>
    {reports.length > 1 && <div className={styles.picker}>
      {(["baseId", "targetId"] as const).map(side => <label key={side}>
        {side === "baseId" ? "基准" : "对照"}
        <select value={state[side]} onChange={event => session.select(side, event.target.value)}>
          {reports.map((row, index) => <option key={row.id} value={row.id}
            disabled={row.id === state[side === "baseId" ? "targetId" : "baseId"]}>{labels[index]}</option>)}
        </select>
      </label>)}
      {base && target && base.id !== target.id &&
        <Link className="btn-secondary btn-compact" {...reportCardLink(target.id, "compare", origin, base.id)}>版本对比</Link>}
      {difference && <span role="status">{difference}</span>}
    </div>}
    {state.error && <p role="alert">{state.error}</p>}
    {!!state.page && <ol className={styles.versions}>
      {reports.map((row, index) => <li key={row.id}>
        <Link {...reportCardLink(row.id, "open", origin)}>
          <time dateTime={row.createdAt}>{labels[index]}</time>
          <span>{row.id === report.id && <em>最新</em>}</span>
          <span>{brief(row.verdictCounts)}</span>
          <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none">
            <path d="m7 4 6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </Link>
      </li>)}
    </ol>}
    {state.hasMore && <button type="button" className="btn-ghost" disabled={state.listing}
      onClick={() => void session.loadMore()}>{state.listing ? "读取中…" : state.error ? "重试" : "加载更多报告"}</button>}
  </>;
}
