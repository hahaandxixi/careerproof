"use client";

import Link from "next/link";
import { evidenceDistribution } from "@/lib/applicant-workbench";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { reportCardLink } from "@/lib/report-navigation";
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

export function ReportHistoryCard({ report, onToggle, expanded, origin, own = false }: {
  report: ReportSummary; onToggle?: () => void; expanded?: boolean; origin?: string; own?: boolean;
}) {
  const view = reportCardLink(report.id, "title", origin);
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
    <div className={styles.actions}>
      {onToggle && <button type="button" className={styles.sameJob} aria-expanded={!!expanded}
        aria-controls={`versions-${report.id}`} id={`version-toggle-${report.id}`} onClick={onToggle}>
        {expanded ? "收起历史" : `版本历史 · ${report.jobReportCount} 份`}
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>}
      <span className={styles.cardHint} aria-hidden="true">点击查看详情</span>
      <svg className={styles.chevron} aria-hidden="true" focusable="false" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="m7 4 6 6-6 6" />
      </svg>
    </div>
  </article>;
}
