import IdentityName from "./IdentityName";
import type { MatchReport } from "@/lib/api/domain";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import { reportReadingStatus } from "@/lib/report-display";
import { resolveRetrievalMode } from "@/lib/retrieval-mode";
import Link from "next/link";
import ReportMaterialVersions from "./ReportMaterialVersions";
import { ReportStamp } from "./ReportScope";

/** Identity shared by all report sections; it must stay outside the hidden panels. */
export default function ReportPaperHeader({ report, backHref = "/reports", backLabel = "我的报告", compact = false, student = false, shared = false }: {
  report: MatchReport; backHref?: string; backLabel?: string; compact?: boolean; student?: boolean; shared?: boolean;
}) {
  const title = <h1 id="report-title" className="page-title break-words">{displayJobTitle(report.jobTitle, report.jobId)}</h1>;
  const back = <Link className="review-back" href={backHref}><span aria-hidden="true">←</span> {backLabel}</Link>;
  if (student) return <header className="report-paper-heading report-masthead" aria-labelledby="report-title">
    <div className="report-masthead-meta">
      {back}
      <span aria-hidden="true">/</span>
      <span>求职者端</span>
    </div>
    <div className="job-report-title">
      {title}
      <a className="btn" href="#report-sharing">{shared ? "查看授权" : "核对投递材料"} →</a>
    </div>
  </header>;

  const status = reportReadingStatus(report);
  const retrieval = resolveRetrievalMode(report);
  const statusLabel = status && <span className="report-status-pill">{status.label}</span>;
  const retrievalLabel = <span className="report-retrieval-chip" data-retrieval-mode={retrieval.mode} data-retrieval-tone={retrieval.tone} title={retrieval.detail}>{retrieval.label}</span>;
  const identity = <p className="report-command-subline">
    <IdentityName name={report.candidateName} identityId={report.candidateId}/>
    <span aria-hidden="true">·</span>
    <ReportStamp report={report} />
  </p>;
  const versions = <ReportMaterialVersions materials={report.materials ?? []} />;

  if (compact) return <header className="report-paper-heading report-command-bar" data-compact-header aria-labelledby="report-title">
    <div className="report-command-title-row">{title}{statusLabel}</div>
    <div className="report-context-links">
      {back}
      <details>
        <summary>岗位匹配报告</summary>
        {identity}{retrievalLabel}{versions}
      </details>
    </div>
  </header>;

  return <header className="report-paper-heading report-command-bar" aria-labelledby="report-title">
    {back}
    <div className="report-command-identity">
      <div className="min-w-0">
        <p className="workspace-meta">岗位匹配报告</p>
        <div className="report-command-title-row">
          {title}{statusLabel}{retrievalLabel}
        </div>
        {identity}
      </div>
      {versions}
    </div>
  </header>;
}
