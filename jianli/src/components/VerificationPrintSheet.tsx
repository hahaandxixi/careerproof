import type { ApplicationView } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import { displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { heatmapReview } from "@/lib/heatmap-cell.js";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import { REVIEW_VERDICT_LABELS as VERDICT_LABELS, reviewVerdictLabel as verdictLabel } from "@/lib/verdict-display.js";
import { frozenReport } from "./ApplicationFixedReport";

export function verificationSnapshot(application: ApplicationView) {
  if (application.partialShare) return;
  const report = frozenReport(application);
  if (report?.candidateId && report.candidateId !== application.candidateId) return;
  return report;
}

export default function VerificationPrintSheet({ application, report }: {
  application: ApplicationView;
  report: MatchReport;
}) {
  // Keep the portal's print isolation even if the supplied snapshot is stale.
  if (!report || verificationSnapshot(application) !== report) return <article className="verification-print-sheet" />;
  const materials = report.materials ?? [];
  const projects = new Set(materials.filter(material => material.kind === "project").map(material => material.id));

  return (
    <article className="verification-print-sheet" aria-label="投递核验摘要">
      <header>
        <h1>投递核验摘要</h1>
        <dl className="verification-print-meta">
          <dt>固定材料</dt>
          <dd>{materials.length ? materials.map(material => (
            <div key={`${material.kind}:${material.id}`}>{displayMaterialTitle(material.title, material.id)} · 第 {material.versionNumber} 版</div>
          )) : "未记录材料版本"}</dd>
        </dl>
      </header>
      <ol className="verification-print-requirements">
        {report.items.map((item, index) => {
          const review = heatmapReview(item).label;
          const verdict = Object.hasOwn(VERDICT_LABELS, item.verdict) || item.verdict === "not_evaluated"
            ? verdictLabel(item.verdict) : "待核实";
          // For legacy reports without version IDs keep only the saved line range.
          const sources = item.evidenceList.filter(source => source.projectVersionId
            ? projects.has(source.projectVersionId) : !materials.length);
          return (
            <li key={item.requirementId} className="verification-print-item">
              <h2><span>{String(index + 1).padStart(2, "0")}</span> {item.requirementTitle || item.skill}</h2>
              <p>{verdict}{review && ` · ${review}`}</p>
              {sources.length ? (
                <ul>{sources.map((source, sourceIndex) => (
                  <li className="verification-print-source" key={`${source.citationId ?? "source"}:${sourceIndex}`}>
                    <span className="verification-print-path">{source.projectVersionId && sourceRelativePath(source)}</span>
                    <span>{compactSourceLabel(source, materials).material}</span>
                    <span className="verification-print-lines">{source.lineStart > 0 && source.lineEnd >= source.lineStart
                      ? `L${source.lineStart}–L${source.lineEnd}`
                      : "暂无引用"}</span>
                  </li>
                ))}</ul>
              ) : <p>暂无引用</p>}
            </li>
          );
        })}
      </ol>
    </article>
  );
}
