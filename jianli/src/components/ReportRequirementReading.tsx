import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { evidenceWorkspace } from "@/lib/evidence-workspace";
import { reportMaterialSource } from "@/lib/report-reader";
import { adoptedReportExplanation, applicantAiReview, workspaceStatusLabel, type WorkspaceFilter } from "@/lib/report-workspace";
import { compactSourceLabel, sourceLocationId, sourceRelativePath } from "@/lib/source-label";
import { distinctReportSources, historicalScopeOnly, sourceLimit, unsentRuleSources } from "@/lib/source-limits";
import { applicantBrief, testRecordMatch, plainRequirementTitle } from "@/lib/applicant-brief";
import EvidenceLink from "./EvidenceLink";
import ReportAiExplanation from "./ReportAiExplanation";
import { RequirementActionPanel } from "./ReportEvidenceWorkspace";
import { applicantStatusLabel } from "./ReportRequirementReader";
import ReportSourcePanel from "./ReportSourcePanel";
import { RequirementScope } from "./ReportScope";
import styles from "./ReportRequirementReading.module.css";

/** Link to the exact saved excerpt. Never substitute the latest project file. */
function SourceLinks({ report, item, onMaterialOpen }: { report: MatchReport; item: ReportItem; onMaterialOpen?: () => void }) {
  const cited = applicantAiReview(report, item) === "adopted" ? item.aiCitationIds : [];
  const entries = distinctReportSources(item, cited);
  const firstProject = entries.find(({index}) =>
    reportMaterialSource(report, item, index)?.reference === false)?.source.projectVersionId;
  const records = entries.map(({source, index}) => firstProject && source.projectVersionId === firstProject &&
    !cited.includes(source.citationId ?? "") && reportMaterialSource(report, item, index)
    ? testRecordMatch(report, item, source) : null);
  const record = records.includes("specific") ? records.indexOf("specific") : records.indexOf("summary");
  const labels = entries.map(({source}) => compactSourceLabel(source, report.materials));
  const links = entries.map(({source, index}, position) => {
    const version = report.materials.find(m => m.kind === "project" && m.id === source.projectVersionId);
    const { fileName, material } = labels[position];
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
    return <a key={index} href={hash} className="report-source-link" title={label} onClick={event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // Preserve the open requirement when returning from the exact file.
      onMaterialOpen?.();
      navigateEvidenceFragment(hash);
    }}>{position === record ? "查看测试记录 ↗" : label}</a>;
  });
  const firstCited = links.findIndex((link, index) => (link.type === "a" || link.type === EvidenceLink)
    && cited.includes(entries[index].source.citationId ?? ""));
  const firstMention = item.aiExplanation?.match(/\bR\d+-E\d+\b/)?.[0];
  const firstInline = firstMention && cited.includes(firstMention)
    ? entries.findIndex(({source}, index) => source.citationId === firstMention && links[index].type !== "span")
    : -1;
  const primary = firstInline >= 0 ? firstInline : firstCited >= 0 ? firstCited :
    Math.max(0, links.findIndex(link => link.type === "a" || link.type === EvidenceLink));
  const remaining = links.filter((_, index) => index !== primary && index !== record);
  return <div className="report-source-links">
    <strong>材料出处</strong>
    {links[primary]}
    {record >= 0 && record !== primary && links[record]}
    {remaining.length > 0 && <details><summary>其余 {remaining.length} 处来源</summary>{remaining}</details>}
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
  const partial = canOpenMaterial && item.evidenceList.some(source => source.contextComplete === false);
  const brief = canOpenMaterial ? applicantBrief(report, item) : null;
  const limited = check === "adopted" && (unsentRuleSources(item).length > 0 || historicalScopeOnly(item));
  const title = item.requirementTitle || item.skill;
  const plainTitle = plainRequirementTitle(title);

  return <div className={styles.reading}>
    <header className={styles.heading}>
      {canOpenMaterial ? <>
        <div className={styles.metaRow}>
          <p className={styles.weight}>
            {number > 0 && `要求 ${String(number).padStart(2, "0")} · `}
            <span className={styles.status} data-supported={supported}>{brief?.status ?? applicantStatusLabel(item)}</span>
          </p>
          <details className={styles.weightDetails}>
            <summary>{plainTitle === title ? "这项有多重要" : "查看岗位原文"}</summary>
            <p className={styles.weightDetailText}>{plainTitle !== title && <>{title}<br /></>}岗位给这项要求的重要程度为 {item.weight} / 5。这个数字只用来排序。</p>
          </details>
        </div>
        <h3 tabIndex={-1} className={`requirement-title ${styles.title}`}>{plainTitle}</h3>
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
    {check === "blocked" && <p className="text-sm leading-6 text-amber-900">
      AI 未核验通过，以下是站内判断。{partial && "部分片段不完整，"}
      {blocked || !item.evidenceList.length ? "暂无可读原文。" : "点材料出处查看原文。"}
    </p>}
    {check === "noSource" && !brief && <p className="text-sm leading-6 text-slate-600">没有可供 AI 核对的片段，可补充项目证明。</p>}
    {check === "unavailable" && report.aiFallbackUsed && <p className="text-sm leading-6 text-slate-600">未获得可用的 AI 解释，以下采用站内判断。</p>}
    {check && (check === "local" || check === "unavailable") && !report.aiFallbackUsed && item.aiStatus && !["validated", "not_used", "not_requested", "rules_only", "skipped"].includes(item.aiStatus) &&
      <p className="text-sm leading-6 text-amber-900">本项未采用 AI 解释。</p>}
    {partial && check !== "blocked" && <p className="text-sm leading-6 text-amber-900">
      部分片段不完整，{blocked ? "暂无可读原文。" : "请打开原文核对。"}
    </p>}
    <RequirementScope report={report} item={item} applicant={canOpenMaterial} />
    <RequirementActionPanel
      report={report} item={item}
      continuousReading={canOpenMaterial}
      narrowReading={narrowReading}
      brief={brief}
      detailLabel={check === "adopted"
        ? "查看 AI 解读" + (limited ? "（只分析了部分材料）" : "")
        : "查看判断依据"}
      explanationVisible={canOpenMaterial ? check === "adopted" : !!adoptedReportExplanation(report, item)}
      explanationPanel={check !== "blocked" && <ReportAiExplanation report={report} item={item} applicant={canOpenMaterial} showAdditionalSources={!canOpenMaterial} scopeInSummary={!!brief && limited} />}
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
