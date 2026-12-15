import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { compactSourceLabel } from "@/lib/source-label";
import EvidenceLink from "./EvidenceLink";

/** Display aliases as source links; keep saved model text untouched in storage. */
export default function ReportNarrative({text,item,report,sourcePrefix="",sourceLabels}:{text:string;item:ReportItem;report:MatchReport;sourcePrefix?:string;sourceLabels?:readonly string[]}) {
  return <>{text.split(/(\bR\d+-E\d+\b)/g).map((part,i)=>{
    const index=item.aiCitationIds.includes(part)?item.evidenceList.findIndex(e=>e.citationId===part):-1;
    const source=item.evidenceList[index];
    return source ? <EvidenceLink key={i} targetId={`${sourcePrefix}citation-${part}`} className="report-inline-citation-chip">{sourceLabels?.[index] ?? `${compactSourceLabel(source,report.materials).fileName} · L${source.lineStart}–L${source.lineEnd}`}</EvidenceLink> : part;
  })}</>;
}
