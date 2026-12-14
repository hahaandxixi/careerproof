"use client";

import Link from "next/link";
import { evidenceDistribution, type EvidenceShare } from "@/lib/applicant-workbench";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { reportVersionHref } from "@/lib/report-navigation";
import IdentityName from "./IdentityName";
import { reportMaterialCount } from "./ReportMaterialVersions";
import styles from "./ReportList.module.css";

const VERDICT_TONES: { key: keyof Omit<VerdictCounts, "total">; tone: string; label: string }[] = [
  { key: "supported", tone: "supported", label: "有证据支持" },
  { key: "partial", tone: "partial", label: "待补充" },
  { key: "claimedOnly", tone: "claimed", label: "仅声明" },
  { key: "gap", tone: "gap", label: "证据不足" },
  { key: "unsupported", tone: "unsupported", label: "未评估" },
];

const reportTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** Use only the saved snapshot. The lead material follows the detail page. */
export function reportVersionSummary(report: ReportSummary, showMaterial = true) {
  const lead = report.materials?.find(material => material.kind === "project" && material.materialRole !== "reference")
    ?? report.materials?.[0];
  const material = showMaterial && lead?.title
    ? `${displayMaterialTitle(lead.title, lead.id)} v${lead.versionNumber}${lead.materialRole === "reference" ? " · 第三方参考" : ""}`
    : "";
  const time = reportTime.format(new Date(report.createdAt));
  const title = displayJobTitle(report.jobTitle, report.jobId);
  return { title, time, material, identity: [title, time, material].filter(Boolean).join(" · ") };
}

/** The total can include historical verdicts outside the five list fields.
 * Leave that part of the bar blank and never count it as "unsupported". */
export function reportDistributionLegend(rows: EvidenceShare[], total: number) {
  const unclassified = total - rows.reduce((sum, row) => sum + row.count, 0);
  const label = rows.map(row => `${row.label} ${row.count}`).join("，") + (unclassified ? `，未分类 ${unclassified}` : "");
  return { unclassified, label: `证据分布：${label}，共 ${total} 项` };
}

export function ReportDistributionLegend() {
  return <ul className={styles.legend} aria-label="报告证据图例">
    {VERDICT_TONES.map(row => <li key={row.tone} data-tone={row.tone}><i className="report-verdict-dot" aria-hidden="true" />{row.label}</li>)}
  </ul>;
}

/** One proportional evidence bar for a saved report, over its own requirement total. */
export function ReportVerdictDistribution({ counts }: { counts: VerdictCounts }) {
  const distribution = evidenceDistribution(
    VERDICT_TONES.map(row => ({ tone: row.tone, label: row.label, count: counts[row.key] ?? 0 })), counts.total);
  if (!distribution) return <p className={styles.noEvidence}>共 {counts.total} 项 · 暂无分类明细</p>;
  const { rows, segments, total } = distribution;
  const { label, unclassified } = reportDistributionLegend(rows, total);
  return <div className={`report-verdict-strip ${styles.verdicts ?? ""}`} data-total={total}>
    <div className="report-verdict-bar" role="img" aria-label={label}>
      {segments.map(row => <span key={row.tone} className="report-verdict-segment" data-tone={row.tone} style={{ width: `${Math.min(100, row.width)}%` }} />)}
    </div>
    <p className="report-verdict-counts" aria-hidden="true">
      <span data-tone="supported">有证据支持 <strong>{counts.supported}/{total}</strong></span>
      {counts.unsupported > 0 && <span data-tone="unsupported">未评估 <strong>{counts.unsupported}</strong></span>}
      {unclassified > 0 && <span>未分类 <strong>{unclassified}</strong></span>}
    </p>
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
  const { title, time, material, identity } = reportVersionSummary(report, own);
  return <article className={styles.card}>
    <svg aria-hidden="true" focusable="false" className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3h8l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 0v5h5M8 17v-3m3 3v-6m4 6v-4" />
    </svg>
    <div className={styles.heading}>
      <h2 className={styles.title}>
        <Link className={styles.cardLink} {...view} aria-label={`查看报告 · ${identity}`}>{title}</Link>
      </h2>
      {report.isLatestForJob === true && <span className="status-chip">最新报告</span>}
      {report.isLatestForJob === false && <span className={styles.historyMark}>历史报告</span>}
    </div>
    <p className={styles.meta}>
      {!own && <><IdentityName name={report.candidateName} identityId={report.candidateId}/>{" · "}</>}
      <time dateTime={report.createdAt}>{time}</time>{" · "}{reportMaterialCount(report.materials)}
      {material && <span className={styles.version}>{material}</span>}
    </p>
    {report.verdictCounts && report.verdictCounts.total > 0 ? <ReportVerdictDistribution counts={report.verdictCounts} />
      : <p className={styles.noEvidence}>暂无逐项统计</p>}
    {onSameJob && <button type="button" className={styles.sameJob} aria-describedby={view.id} onClick={() => onSameJob(report.jobId, report.candidateId)}>同岗位共{report.jobReportCount !== undefined ? ` ${report.jobReportCount} ` : ""}份报告</button>}
    <div className={styles.actions}>
      <span className={styles.cardHint} aria-hidden="true">点击查看详情</span>
      {report.jobReportCount !== undefined && report.jobReportCount > 1 && <Link className="btn-ghost" {...cardLink("compare")} aria-label={`版本对比 · ${identity}`}>版本对比</Link>}
    </div>
  </article>;
}
