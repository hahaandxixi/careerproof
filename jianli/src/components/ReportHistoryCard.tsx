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
  { key: "supported", tone: "supported", label: "有依据" },
  { key: "partial", tone: "partial", label: "待补充" },
  { key: "claimedOnly", tone: "claimed", label: "简历写过" },
  { key: "gap", tone: "gap", label: "缺口" },
  { key: "unsupported", tone: "unsupported", label: "未覆盖" },
];

const spokenLabel = (row: { tone: string; label: string }) =>
  row.tone === "claimed" ? "简历提过，项目佐证不足" : row.tone === "supported" ? "材料里有依据" : row.label;

const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function ReportVerdictDistribution({ counts }: { counts: VerdictCounts }) {
  const distribution = evidenceDistribution(
    VERDICT_TONES.map(row => ({ tone: row.tone, label: row.label, count: counts[row.key] ?? 0 })), counts.total);
  if (!distribution) return null;
  const { rows, total } = distribution;
  const label = rows.map(row => `${spokenLabel(row)} ${row.count} 项`).join("，");
  return <div className={styles.verdicts} role="group" aria-label={`证据分布：${label}，共 ${total} 项`}>
    {rows.map(row => <span key={row.tone} data-tone={row.tone} title={spokenLabel(row)} aria-hidden="true">
      {row.label} <strong>{row.count}</strong> 项
    </span>)}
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
      {report.isLatestForJob === false && <span className={styles.historyMark}>历史报告</span>}
    </div>
    <p className={styles.meta}>{!own && <><IdentityName name={report.candidateName} identityId={report.candidateId}/>{" · "}</>}<time dateTime={report.createdAt}>{timestamp.format(new Date(report.createdAt))}</time>{" · "}{reportMaterialCount(report.materials)}</p>
    {report.verdictCounts && report.verdictCounts.total > 0 ? <ReportVerdictDistribution counts={report.verdictCounts} />
      : <p className={styles.noEvidence}>暂无逐项证据</p>}
    <div className={styles.actions}>
      {onToggle && <button type="button" className={styles.sameJob} aria-expanded={!!expanded}
        aria-controls={`versions-${report.id}`} id={`version-toggle-${report.id}`} onClick={onToggle}>
        {expanded ? "收起历史" : `版本历史 · ${report.jobReportCount} 份`}
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>}
      <svg className={styles.chevron} aria-hidden="true" focusable="false" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="m7 4 6 6-6 6" />
      </svg>
    </div>
  </article>;
}
