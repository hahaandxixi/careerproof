"use client";

import Link from "next/link";
import { evidenceDistribution } from "@/lib/applicant-workbench";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { reportVersionHref } from "@/lib/report-navigation";
import IdentityName from "./IdentityName";
import { reportMaterialCount } from "./ReportMaterialVersions";
import styles from "./ReportList.module.css";

const VERDICT_TONES: { key: keyof Omit<VerdictCounts, "total">; tone: string; label: string }[] = [
  { key: "supported", tone: "supported", label: "材料里有依据" },
  { key: "partial", tone: "partial", label: "待补充" },
  { key: "claimedOnly", tone: "claimed", label: "简历写过" },
  { key: "gap", tone: "gap", label: "缺口" },
  { key: "unsupported", tone: "unsupported", label: "未覆盖" },
];

const spokenLabel = (row: { tone: string; label: string }) =>
  row.tone === "claimed" ? "简历提过，项目佐证不足" : row.label;

/** One proportional evidence bar for a saved report, over its own requirement total. */
export function ReportVerdictDistribution({ counts }: { counts: VerdictCounts }) {
  const distribution = evidenceDistribution(
    VERDICT_TONES.map(row => ({ tone: row.tone, label: row.label, count: counts[row.key] ?? 0 })), counts.total);
  if (!distribution) return null;
  const { rows, segments, total } = distribution;
  const label = rows.map(row => `${spokenLabel(row)} ${row.count}`).join("，");
  return <div className={`report-verdict-strip ${styles.verdicts ?? ""}`} data-total={total}>
    <div className="report-verdict-bar" role="img" aria-label={`证据分布：${label}，共 ${total} 项`}>
      {segments.map(row => <span key={row.tone} className="report-verdict-segment" data-tone={row.tone} style={{ width: `${Math.min(100, row.width)}%` }} />)}
    </div>
    <p className="report-verdict-counts">{rows.map(row => <span key={row.tone} data-tone={row.tone} title={spokenLabel(row)}><i aria-hidden="true" className="report-verdict-dot" />{row.label} <strong>{row.count}</strong></span>)}<span data-tone="total">共 <strong>{total}</strong> 项</span></p>
  </div>;
}

export function ReportHistoryCard({ report, onSameJob, origin, own = false }: { report: ReportSummary; onSameJob?: (jobId: string, candidateId: string) => void; origin?: string; own?: boolean }) {
  function cardLink(action: "title" | "compare") {
    const id = `report-card-${action}-${report.id}`;
    const from = new URLSearchParams(origin);
    from.set("focus", id);
    return {
      id, href: reportVersionHref(report.id, from.toString(), action === "compare" ? "#report-comparison" : ""),
      onNavigate: () => history.replaceState({ ...history.state, reportCardFocus: id }, ""),
    };
  }
  // The row's single primary target: returning from the report restores focus here.
  const view = cardLink("title");
  const title = displayJobTitle(report.jobTitle, report.jobId);
  return <article className={styles.card}>
    <svg aria-hidden="true" focusable="false" className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3h8l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 0v5h5M8 17v-3m3 3v-6m4 6v-4" />
    </svg>
    <div className={styles.heading}>
      <h2 className={styles.title}>
        <Link className={styles.cardLink} {...view} aria-label={`查看报告 · ${title}`}>{title}</Link>
      </h2>
      {report.isLatestForJob === true && <span className="status-chip">最新报告</span>}
      {report.isLatestForJob === false && <span className={styles.historyMark}>历史报告</span>}
    </div>
    <p className={styles.meta}>{!own && <><IdentityName name={report.candidateName} identityId={report.candidateId}/>{" · "}</>}<time dateTime={report.createdAt}>{new Date(report.createdAt).toLocaleString("zh-CN")}</time>{" · "}{reportMaterialCount(report.materials)}</p>
    {report.verdictCounts && report.verdictCounts.total > 0 ? <ReportVerdictDistribution counts={report.verdictCounts} />
      : <p className={`${styles.noEvidence} report-verdict-counts`}>暂无逐项证据</p>}
    {onSameJob && <button type="button" className={styles.sameJob} onClick={() => onSameJob(report.jobId, report.candidateId)}>同岗位共{report.jobReportCount !== undefined ? ` ${report.jobReportCount} ` : ""}份报告</button>}
    <div className={styles.actions}>
      {report.jobReportCount !== undefined && report.jobReportCount > 1 && <Link className="btn-ghost" {...cardLink("compare")}>版本对比</Link>}
      <span className={styles.cardHint} aria-hidden="true">点击查看详情</span>
      <svg className={styles.chevron} aria-hidden="true" focusable="false" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="m7 4 6 6-6 6" />
      </svg>
    </div>
  </article>;
}
