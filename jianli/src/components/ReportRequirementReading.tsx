import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { evidenceWorkspace } from "@/lib/evidence-workspace";
import { reportMaterialSource } from "@/lib/report-reader";
import { adoptedReportExplanation, applicantAiReview, workspaceStatusLabel, type WorkspaceFilter } from "@/lib/report-workspace";
import { compactSourceLabel, sourceLocationId, sourceRelativePath } from "@/lib/source-label";
import { sourceLimit } from "@/lib/source-limits";
import EvidenceLink from "./EvidenceLink";
import ReportAiExplanation from "./ReportAiExplanation";
import { RequirementActionPanel } from "./ReportEvidenceWorkspace";
import { applicantStatusLabel } from "./ReportRequirementReader";
import ReportSourcePanel from "./ReportSourcePanel";
import { RequirementScope } from "./ReportScope";
import styles from "./ReportRequirementReading.module.css";

/** Link to the exact saved excerpt. Never substitute the latest project file. */
function SourceLinks({ report, item, onMaterialOpen }: { report: MatchReport; item: ReportItem; onMaterialOpen?: () => void }) {
  const labels = item.evidenceList.map(source => compactSourceLabel(source, report.materials));
  const cited = applicantAiReview(report, item) === "adopted" ? item.aiCitationIds : [];
  const links = item.evidenceList.map((source, index) => {
    const version = report.materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
    const { fileName, material } = labels[index];
    const peers = labels.filter(label => label.fileName === fileName);
    const fullPath = peers.filter(label => label.material === material).length > 1;
    const versionName = !version || peers.some(label => label.material !== material) ? material : `第 ${version.versionNumber} 版`;
    const range = source.lineStart === source.lineEnd ? `第 ${source.lineStart} 行` : `第 ${source.lineStart}–${source.lineEnd} 行`;
    const reference = source.provenance === "reference" || version?.materialRole === "reference";
    const limit = sourceLimit(report, source);
    if (limit?.readable === false) return <span key={index}>{limit.label} · {limit.detail}</span>;
    const label = `${source.citationId && cited.includes(source.citationId) ? "AI 引用 · " : ""}${fullPath ? sourceRelativePath(source) : fileName} · ${versionName} · ${range}${reference ? " · 第三方参考" : ""} ↗`;
    const target = reportMaterialSource(report, item, index);
    if (!target) return <EvidenceLink key={index} targetId={sourceLocationId(item.requirementId, source, index)} className="report-source-link">{label}</EvidenceLink>;
    const hash = `#${target.targetId}`;
    return <a key={index} href={hash} className="report-source-link" onClick={event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // Preserve the open requirement when returning from the exact file.
      onMaterialOpen?.();
      navigateEvidenceFragment(hash);
    }}>{label}</a>;
  });
  const firstCited = links.findIndex((link, index) => (link.type === "a" || link.type === EvidenceLink)
    && cited.includes(item.evidenceList[index].citationId ?? ""));
  const primary = firstCited >= 0 ? firstCited : Math.max(0, links.findIndex(link => link.type === "a" || link.type === EvidenceLink));
  return <div className="report-source-links">
    <strong>材料出处</strong>
    {links[primary]}
    {links.length > 1 && <details><summary>其余 {links.length - 1} 处来源</summary>{links.filter((_, index) => index !== primary)}</details>}
  </div>;
}

export default function ReportRequirementReading({ report, item, canOpenMaterial, narrowReading, filter, origin, onMaterialOpen }: {
  report: MatchReport;
  item: ReportItem;
  canOpenMaterial: boolean;
  narrowReading?: boolean;
  filter: WorkspaceFilter;
  origin: string;
  onMaterialOpen?: () => void;
}) {
  const supported = evidenceWorkspace([item]).supported.length > 0;
  const hasPinnedProject = canOpenMaterial && item.evidenceList.some(source =>
    report.materials.some(material => material.kind === "project" && material.id === source.projectVersionId));
  const blocked = canOpenMaterial && item.evidenceList.length > 0 &&
    item.evidenceList.every(source => sourceLimit(report, source)?.readable === false);
  const number = report.items.findIndex(entry => entry.requirementId === item.requirementId) + 1;
  const check = canOpenMaterial ? applicantAiReview(report, item) : null;

  return <div className={styles.reading}>
    <header className={styles.heading}>
      {canOpenMaterial ? <>
        <div className={styles.metaRow}>
          <p className={styles.weight}>
            {number > 0 && `要求 ${String(number).padStart(2, "0")} · `}
            <span className={styles.status} data-supported={supported}>{applicantStatusLabel(item)}</span>
          </p>
          <details className={styles.weightDetails}>
            <summary>岗位权重</summary>
            <p className={styles.weightDetailText}>岗位权重 {item.weight} / 5 · 权重用于按重要性排序核对，不代表能力评分。</p>
          </details>
        </div>
        <h3 tabIndex={-1} className={`requirement-title ${styles.title}`}>{item.requirementTitle || item.skill}</h3>
      </> : <>
      <h3 tabIndex={-1} className={`requirement-title ${supported ? "conclusion-supported" : "conclusion-attention"}`}>
        <span>{item.skill || "岗位要求"}<span className="requirement-title-state">，{workspaceStatusLabel(item)}</span></span>
      </h3>
      <blockquote className="requirement-original">{item.requirementTitle}</blockquote>
      <details className={styles.weightDetails}>
        <summary>岗位权重</summary>
        <p className={styles.weightDetailText}>岗位权重 {item.weight} / 5 · 权重用于按重要性排序核对，不代表能力评分。</p>
      </details>
      </>}
    </header>
    {check === "blocked" && <p className="text-sm leading-6 text-amber-900">AI 解释未通过核验，以下采用站内判断。请对照材料原文。</p>}
    {check === "noSource" && <p className="text-sm leading-6 text-slate-600">没有可供 AI 核对的片段，可补充项目证明。</p>}
    {check === "unavailable" && report.aiFallbackUsed && <p className="text-sm leading-6 text-slate-600">未获得可用的 AI 解释，以下采用站内判断。</p>}
    <RequirementScope report={report} item={item} applicant={canOpenMaterial} />
    <RequirementActionPanel
      report={report} item={item}
      continuousReading={canOpenMaterial}
      narrowReading={narrowReading}
      explanationVisible={canOpenMaterial ? check === "adopted" : !!adoptedReportExplanation(report, item)}
      explanationPanel={check !== "blocked" && <ReportAiExplanation report={report} item={item} applicant={canOpenMaterial} showAdditionalSources={!canOpenMaterial} />}
      sourceLinks={blocked ? <div className="report-source-links requirement-source-context">
        {item.evidenceList.map((source, index) => {
          const id = sourceLocationId(item.requirementId, source, index);
          const limit = sourceLimit(report, source);
          return <span key={id} id={id}>{limit?.label} · {limit?.detail}</span>;
        })}
      </div> : canOpenMaterial && item.evidenceList.length > 0 && <SourceLinks report={report} item={item} onMaterialOpen={onMaterialOpen} />}
      evidenceVerification={(hasPinnedProject || blocked) && <a className="report-evidence-link report-version-verification" href="#report-material-versions">核对本报告引用的版本 →</a>}
      sourcePanel={!blocked && <ReportSourcePanel report={report} item={item} canOpenMaterial={canOpenMaterial} filter={filter} origin={origin} />}
    />
  </div>;
}
