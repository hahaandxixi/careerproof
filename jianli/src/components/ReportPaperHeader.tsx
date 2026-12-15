import IdentityName from "./IdentityName";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import EvidenceLink from "./EvidenceLink";
import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { reportReadingStatus } from "@/lib/report-display";
import { resolveRetrievalMode } from "@/lib/retrieval-mode";
import { reportJobHref } from "@/lib/report-follow-up";
import Link from "next/link";
import ReportMaterialVersions from "./ReportMaterialVersions";
import { ReportStamp, SavedScope } from "./ReportScope";

/** Identity shared by all report sections; it must stay outside the hidden panels. */
export default function ReportPaperHeader({ report, backHref = "/reports", backLabel = "我的报告", compact = false, supportedCount, priority }: {
  report: MatchReport; backHref?: string; backLabel?: string; compact?: boolean; supportedCount?: number;
  priority?: ReportItem;
}) {
  const status = reportReadingStatus(report);
  const retrieval = resolveRetrievalMode(report);
  // The API also returns lexical_only for historical reports without a retrieval record.
  const missingRetrieval = !report.retrievalSummary?.mode
    || (retrieval.mode === "lexical_only" && !report.retrievalSummary.steps?.length);
  const retrievalName = missingRetrieval ? "检索方式未记录"
    : retrieval.semanticActive ? "关键词与语义检索"
    : retrieval.mode === "grounding_failed" ? "检索异常" : "关键词检索";
  const legacyCount = report.items?.filter(item => /^evidence-v[345]$/.test(item.formulaVersion)).length ?? 0;
  const title = <h1 id="report-title" className="page-title break-words">{displayJobTitle(report.jobTitle, report.jobId)}</h1>;
  const statusLabel = status && <span className="report-status-pill">{status.label}</span>;
  const retrievalLabel = <span className="report-retrieval-chip" data-retrieval-mode={retrieval.mode} data-retrieval-tone={retrieval.tone} title={retrieval.detail}>{retrieval.label}</span>;
  const back = <Link className="review-back" href={backHref}><span aria-hidden="true">←</span> {backLabel}</Link>;
  const identity = <p className="report-command-subline">
    <IdentityName name={report.candidateName} identityId={report.candidateId}/>
    <span aria-hidden="true">·</span>
    <ReportStamp report={report} />
  </p>;
  const versions = <ReportMaterialVersions materials={report.materials ?? []} />;
  const lead = report.materials?.find(material => material.kind === "project" && material.materialRole !== "reference")
    ?? report.materials?.[0];

  if (supportedCount !== undefined) return <header className="report-paper-heading report-masthead" aria-labelledby="report-title">
    <div className="report-masthead-meta">
      {back}
      <span aria-hidden="true">/</span>
      <span>求职者端</span>
    </div>
    {title}
    <div className="report-masthead-links">
      {lead?.title && <span className="report-masthead-material">
        {displayMaterialTitle(lead.title, lead.id)} v{lead.versionNumber}
        {lead.materialRole === "reference" && " · 第三方参考"}
        {report.materials.length > 1 && ` · 共 ${report.materials.length} 份材料`}
      </span>}
      <details className="min-w-0 text-sm leading-6 text-slate-700">
        <summary className="w-fit cursor-pointer py-1 text-brand-hover">报告信息</summary>
        <div className="flex flex-wrap gap-x-4">
          <IdentityName name={report.candidateName} identityId={report.candidateId} />
          {legacyCount > 0 && <span>{legacyCount === report.items.length ? "旧版规则" : "含旧版规则"}</span>}
          <ReportStamp report={report} />
          {missingRetrieval ? <span>{retrievalName}</span>
            : <span data-retrieval-mode={retrieval.mode} title={retrieval.detail} aria-label={retrieval.detail}>{retrievalName}</span>}
          {status ? <span>{status.label}{status.reason && ` · ${status.reason}`}</span>
            : report.analysisMode === "rules" && <span>规则分析</span>}
        </div>
        <SavedScope report={report} />
        {priority && <p className="min-w-0 break-words">建议先补充「<EvidenceLink targetId={`requirement-${priority.requirementId}`}
          className="font-semibold text-brand-ink underline underline-offset-4">{priority.requirementTitle || priority.skill}</EvidenceLink>」的依据。</p>}
        <div className="flex flex-wrap items-baseline gap-x-4">
          {report.id && report.jobId && <Link className="py-1 text-brand-hover underline underline-offset-4" prefetch={false}
            title="按当前岗位复查。条件相同可能打开已有报告，原投递不变，分享新版须重新授权。"
            href={reportJobHref({ ...report, materials: report.materials ?? [] }) + "#job-match"}>选择材料并复查</Link>}
          <a className="py-1 text-brand-hover underline underline-offset-4" href="#report-comparison">对比同岗位报告</a>
          {report.id && report.jobId && <span>新报告仅自己可见</span>}
        </div>
      </details>
    </div>
  </header>;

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
