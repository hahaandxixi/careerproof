"use client";
import { displayMaterialTitle, identityLabel } from "@/lib/demo-display-identity.js";
import IdentityName from "./IdentityName";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReportItem } from "@/lib/api/domain";
import { effectiveReportStatus } from "@/lib/evidence-workspace";
import type { ApplicationView } from "@/lib/api/client";
import { comparableRadarAxes, pairSourceScroll } from "@/lib/application-comparison";
import { radarPosition, radarLabelPosition, radarPointKind, radarSegments, radarRequirementLabels, RADAR_STATUS } from "@/lib/skill-radar";
import { resolveSupportScale, supportMeasure, supportScaleNote } from "@/lib/support-index.js";
import SupportMeasureDetails from "./SupportMeasureDetails";
import { reportModeLabel } from "@/lib/report-display";
import { adoptedReportExplanation, workspaceStatusLabel } from "@/lib/report-workspace";
import type { ApplicationEvidenceCounts } from "@/lib/application-evidence-counts";
import { heatmapCellClass } from "@/lib/heatmap-cell.js";
import { SourceIdentityDetails } from "./SourceIdentity";
import { invalidNarrativeCitations } from "@/lib/report-citations";
import { compactSourceLabel, sourceRelativePath } from "@/lib/source-label";
import { sourceLimit } from "@/lib/source-limits";
import ReportNarrative from "./ReportNarrative";
import EvidenceSnippet, { evidenceFocusLines } from "./EvidenceSnippet";
import { pairScreeningRows, pairScreeningView } from "@/lib/enterprise-pair-screening";
import styles from "./CandidatePairComparison.module.css";

const NARROW_PAIR_VIEW = "(max-width: 640px)";
const RADAR_CENTER = 200;
const RADAR_RADIUS = 108;
const SCREENING_RADAR_RADIUS = 154;

function screeningRadarPosition(index: number, count: number, ratio: number) {
  const angle = index * 2 * Math.PI / count - Math.PI / 2;
  return {
    x: RADAR_CENTER + SCREENING_RADAR_RADIUS * ratio * Math.cos(angle),
    y: RADAR_CENTER + SCREENING_RADAR_RADIUS * ratio * Math.sin(angle),
  };
}

function revealExpandedPairSource(code: HTMLPreElement) {
  const sources = code.closest(".pair-workbench-sources");
  const tabs = sources?.querySelector(".pair-source-tabs");
  const identity = code.closest(".pair-evidence-column")?.querySelector(".pair-source-identity");
  const thirdLine = code.querySelector(".evidence-code-line:nth-child(3)");
  if (!tabs || !identity || !thirdLine) return;
  const headerBottom = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
  const distance = pairSourceScroll(
    tabs.getBoundingClientRect().top,
    thirdLine.getBoundingClientRect().bottom,
    headerBottom,
    window.innerHeight,
    identity.getBoundingClientRect().top,
  );
  if (distance) window.scrollBy({ top: distance, behavior: "instant" });
}

function reviewLabel(item?: ReportItem): string | undefined {
  if (!item) return undefined;
  const status = effectiveReportStatus(item);
  return status === "rejected" || status === "corrected" ? workspaceStatusLabel(item) : undefined;
}

// Compare only recorded conclusions. Older snapshots use "verified" for "supported".
function pairJudgment(verdict?: string, item?: ReportItem) {
  const review = reviewLabel(item);
  if (review) return { status: "review", label: review, comparable: false };
  const status = verdict === "verified" ? "supported" : verdict;
  switch (status) {
    case "partial": return { status, label: "部分支持", comparable: true };
    case "gap": return { status, label: "未找到支持依据", comparable: true };
    case "supported":
    case "claimed_only": return { status, label: RADAR_STATUS[status], comparable: true };
    case "unsupported": return { status, label: RADAR_STATUS[status], comparable: false };
    case "not_evaluated": return { status, label: "尚未评估", comparable: false };
    default: return { status: "unrecorded", label: verdict ? "待核实" : "未记录判断", comparable: false };
  }
}

function savedJudgments(candidate: ApplicationView, counts?: ApplicationEvidenceCounts) {
  const report = candidate.report?.id === candidate.reportId ? candidate.report : undefined;
  const byId = new Map(report?.items.map(item => [item.requirementId, item]));
  // Before opening the report, the counts contain the snapshot's review flags.
  // Never borrow flags from a different submission, even for the same person.
  const buckets = new Map<string, string>();
  if (!report && counts?.people.some(person => person.id === candidate.id
    && person.candidateId === candidate.candidateId && person.reportId === candidate.reportId)) {
    for (const row of counts.requirements) {
      for (const [bucket, ids] of Object.entries(row.buckets)) {
        if (ids.includes(candidate.id)) buckets.set(row.requirementId, bucket);
      }
    }
  }
  return new Map(candidate.dimensions.map(axis => {
    const summary = pairJudgment(axis.verdict);
    const item = byId.get(axis.requirementId);
    let judgment = summary;
    if (report) {
      judgment = pairJudgment(item?.verdict, item);
      if (axis.verdict && judgment.comparable && judgment.status !== summary.status) {
        judgment = { status: "review", label: "摘要与报告不一致", comparable: false };
      }
    } else if (counts) {
      // Filtering can retain a selected candidate but remove their review information.
      const bucket = buckets.get(axis.requirementId);
      const expected = summary.status === "partial" ? "gap" : summary.status === "claimed_only" ? "claimed" : summary.status;
      if (bucket === "unrecorded") {
        judgment = summary.status === "not_evaluated" || summary.status === "unrecorded" ? summary : pairJudgment();
      } else if (bucket !== expected) {
        const label = bucket === "rejected" ? "本人已驳回 · 需复核"
          : bucket === "corrected" ? "本人标记修正 · 需复核" : "打开报告核实";
        judgment = { status: "review", label, comparable: false };
      }
    }
    return [axis.requirementId, judgment] as const;
  }));
}

function hasReadableSource(report: ApplicationView["report"], item?: ReportItem) {
  return !!report && !!item?.evidenceList.some(source => sourceLimit(report, source)?.readable !== false);
}

type PairView = "screening" | "verification";
export type PairReadingMode = { view: PairView; sourceSide: number; singleSource: boolean; focusOnCitation?: boolean };

export function PairReadingSwitch({view, busy, onSelect}:{view:PairView; busy:boolean; onSelect:(view:PairView)=>void}) {
  return <fieldset className="pair-reading-switch" aria-label="对照阶段">
    <button type="button" aria-pressed={view==="screening"} onClick={()=>onSelect("screening")}>HR 初筛</button>
    <button type="button" aria-pressed={view==="verification"} disabled={busy} onClick={()=>onSelect("verification")}>技术核验</button>
  </fieldset>;
}

export default function CandidatePairComparison({candidates, evidenceCounts, busy, onOpen, initialIds, onRequirementChange, workbench = false, initialView = "screening", initialSourceSide = 0, initialSingleSource = false, reading, onReadingChange, onOpenReport}:{
  candidates: [ApplicationView, ApplicationView]; busy: boolean; onOpen:()=>void;
  evidenceCounts?: ApplicationEvidenceCounts;
  initialIds?: string[]; onRequirementChange?:(id:string,side:number)=>void;
  workbench?: boolean; initialView?: PairView; initialSourceSide?: number; initialSingleSource?: boolean;
  reading?: PairReadingMode;
  onReadingChange?:(reading:PairReadingMode)=>void;
  onOpenReport?:(candidate:ApplicationView,requirementId:string,reading:PairReadingMode)=>void;
}) {
  const [selectedId,setFirst]=useState(initialIds?.[0]||candidates[0].dimensions[0]?.requirementId||"");
  // The screening table unmounts in verification; keep its filter in the pair scope.
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const screeningReturn = useRef<{ requirementId: string; side: number; scrollY: number } | null>(null);
  const [localReading, setLocalReading] = useState<PairReadingMode>({ view: initialView, sourceSide: initialSourceSide, singleSource: initialSingleSource });
  const { view, sourceSide, singleSource } = reading ?? localReading;
  const verificationSources = useRef<HTMLDivElement>(null);
  const activatedTab = useRef<HTMLButtonElement | null>(null);
  const focusCitation = useRef<{ axisId?: string } | null>(reading?.focusOnCitation ? {} : null);
  const unavailable = candidates.some(({ status, jobId, candidateId, reportId, report }) =>
    status === "withdrawn" || (report && (report.id !== reportId ||
      (report.jobId && report.jobId !== jobId) || (report.candidateId && report.candidateId !== candidateId))));
  const ready = !unavailable && candidates.every(candidate => !!candidate.report);
  const updateReading = (next: PairReadingMode) => {
    if (!reading) setLocalReading(next);
    onReadingChange?.(next);
  };
  const readCandidate = (index: number, button?: HTMLButtonElement) => {
    if (button && (!singleSource || sourceSide !== index)) activatedTab.current = button;
    updateReading({ view: "verification", sourceSide: index, singleSource: true });
  };
  useLayoutEffect(() => {
    if (view !== "verification") {
      focusCitation.current = null;
      return;
    }
    if (!ready || !focusCitation.current) return;
    const { axisId } = focusCitation.current;
    if (axisId) {
      const readableSides = candidates.map(({ report }) =>
        hasReadableSource(report, report?.items.find(item => item.requirementId === axisId)),
      );
      const oppositeSide = sourceSide === 0 ? 1 : 0;
      if (!readableSides[sourceSide] && readableSides[oppositeSide]) {
        const next: PairReadingMode = { view, sourceSide: oppositeSide, singleSource };
        if (!reading) setLocalReading(next);
        onReadingChange?.(next);
        return;
      }
    }
    focusCitation.current = null;
    onReadingChange?.({ view, sourceSide, singleSource });
    const column = verificationSources.current?.querySelector('.pair-source-column[data-selected="true"]');
    const target = column?.querySelector<HTMLElement>('.pair-interpretation h4')
      ?? column?.querySelector<HTMLElement>('[data-pair-citation][open] > summary')
      ?? column?.querySelector<HTMLElement>('.comparison-candidate-name');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }, [view, ready, sourceSide, singleSource, candidates, reading, onReadingChange]);
  useLayoutEffect(() => {
    const button = activatedTab.current;
    activatedTab.current = null;
    if (!button || !window.matchMedia(NARROW_PAIR_VIEW).matches) return;
    const firstLine = button.closest(".pair-workbench-sources")?.querySelector(
      '.pair-source-column[data-selected="true"] .comparison-source:first-child > details[open] .evidence-code-line',
    );
    if (!firstLine) return;
    const headerBottom = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
    const distance = pairSourceScroll(button.getBoundingClientRect().top, firstLine.getBoundingClientRect().bottom, headerBottom, window.innerHeight);
    if (distance) window.scrollBy({ top: distance, behavior: "instant" });
  }, [singleSource, sourceSide]);
  const [secondId,setSecond]=useState(initialIds?.[1]||candidates[1].dimensions[0]?.requirementId||"");
  const setSelectedId=(id:string)=>{setFirst(id);onRequirementChange?.(id,0);};
  const setSecondId=(id:string)=>{setSecond(id);onRequirementChange?.(id,1);};
  const aligned=comparableRadarAxes(...candidates);
  const scale=resolveSupportScale(candidates.flatMap(c=>c.dimensions));
  const axes=candidates[0].dimensions;
  const labels=radarRequirementLabels(axes);
  const current=axes.find(d=>d.requirementId===selectedId)??axes[0];
  // Each side reads its own fixed report item.
  const pairItems = candidates.map((candidate, index) => {
    const requirementId = aligned ? current?.requirementId ?? "" : index === 0 ? selectedId : secondId;
    const item = candidate.report?.items.find(value => value.requirementId === requirementId);
    return { requirementId, item };
  });
  const bothWithoutCitations = pairItems.every(({ item }) => !!item && !item.evidenceList.length);
  const colors = workbench ? ["var(--conclusion-supported)", "var(--ink-primary)"]
    : ["var(--brand-primary)", "var(--radar-supported)"];
  const screening = workbench && aligned && view === "screening";
  const hasRadar = axes.length >= 3 && axes.length <= 8;
  const position = screening ? screeningRadarPosition : radarPosition;
  const halfLabelWidth = screening ? 48 : 60;
  const halfLabelHeight = screening ? 12 : 20;
  const axisLabels = hasRadar ? axes.map((_, index) => {
    if (!screening) return radarLabelPosition(index, axes.length, halfLabelWidth, halfLabelHeight);
    const vertex = position(index, axes.length, 1);
    const shoulder = Math.abs(vertex.x - RADAR_CENTER) / SCREENING_RADAR_RADIUS;
    const labelOffset = 31 + 22 * shoulder;
    return { x: vertex.x, y: vertex.y + (vertex.y <= RADAR_CENTER ? -labelOffset : labelOffset) };
  }) : [];
  let radarViewBox = "-64 -4 528 408";
  if (screening && hasRadar) {
    const labelTop = Math.min(...axisLabels.map(label => label.y)) - halfLabelHeight - 4;
    const labelBottom = Math.max(...axisLabels.map(label => label.y)) + halfLabelHeight + 4;
    radarViewBox = `-6 ${labelTop} 412 ${labelBottom - labelTop}`;
  }
  const rememberScreeningOrigin = (requirementId: string, side: number) => {
    if (typeof window === "undefined") return;
    screeningReturn.current = { requirementId, side, scrollY: window.scrollY };
  };
  useLayoutEffect(() => {
    const origin = screeningReturn.current;
    if (view !== "screening" || !origin || typeof document === "undefined") return;
    screeningReturn.current = null;
    const cell = Array.from(document.querySelectorAll<HTMLElement>(".pair-screening button.pair-judgment"))
      .find(node => node.dataset.pairRequirement === origin.requirementId && node.dataset.pairSide === String(origin.side));
    if (!cell) return;
    cell.focus({ preventScroll: true });
    window.scrollTo?.({ top: origin.scrollY, behavior: "instant" as ScrollBehavior });
  }, [view]);
  const verifyRequirement = (id: string, side?: number) => {
    if (view === "screening") rememberScreeningOrigin(id, side ?? sourceSide);
    setSelectedId(id);
    focusCitation.current = { axisId: side === undefined ? id : undefined };
    updateReading({ view: "verification", sourceSide: side ?? sourceSide, singleSource: true, focusOnCitation: !ready });
    if (!ready) onOpen();
  };
  const selectRadarRequirement = (id: string, side?: number) => {
    if (screening) {
      if (!busy) verifyRequirement(id, side);
      return;
    }
    if (side !== undefined) readCandidate(side);
    setSelectedId(id);
  };
  // A missing or superseded judgment must not leave the old summary point on the radar.
  const judgments = candidates.map(candidate => savedJudgments(candidate, evidenceCounts));
  const reviewByCandidate = judgments.map(values => new Map(
    [...values].filter(([, judgment]) => !judgment.comparable).map(([id, judgment]) => [id, judgment.label]),
  ));
  const scaleDetails = <details className={screening ? "pair-radar-scale" : "mt-2 text-sm text-slate-600"}>
    <summary className="cursor-pointer">指数换算依据</summary>
    <p className="mt-1 leading-6">{screening && !ready && "图中使用投递时保存的报告判断。"}{supportScaleNote(scale)}</p>
  </details>;
  const chart = aligned && scale.mode === "index" && ((screening && hasRadar) || (!workbench && ready)) &&
    <aside className={`comparison-chart min-w-0 pair-workbench-chart${screening ? " pair-screening-radar" : ""}`} aria-label="材料支持度辅助概览">
      <h3 className={screening ? "pair-radar-heading" : "text-sm font-semibold"}>{screening ? "双人材料支持度对照" : scale.label}</h3>
      {!screening && <ul className="mt-2 space-y-1 text-sm" aria-label="候选人图例">
        {candidates.map((candidate, index) => <li key={candidate.id} className="break-words">
          <span className="mr-2 inline-block h-3 w-3 rounded-full" style={{ backgroundColor: colors[index] }} aria-hidden="true"/>
          <IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/> · {index === 0 ? "实线 / 大圆点" : "虚线 / 小圆点"}
        </li>)}
      </ul>}
      {hasRadar && <svg viewBox={radarViewBox}
        className={screening ? "pair-radar-svg" : "mx-auto w-full max-w-[480px]"} aria-label="双人同轴材料支持度雷达">
        {[25, 50, 75, 100].map(value => <g key={value} aria-hidden="true" pointerEvents="none">
          {screening ? <polygon className="radar-grid-ring" data-outer={value === 100} fill="none" strokeWidth="0.9" points={axes.map((_, index) => {
            const { x, y } = position(index, axes.length, value / 100);
            return `${x},${y}`;
          }).join(" ")}/>
            : <circle className="radar-grid-ring" data-outer={value === 100} cx={RADAR_CENTER} cy={RADAR_CENTER} r={RADAR_RADIUS * value / 100} fill="none" strokeWidth="0.9"/>}
        </g>)}
        {axes.map((axis, index) => {
          const id = axis.requirementId;
          const end = position(index, axes.length, 1);
          const start = position(index, axes.length, 0.17);
          const label = axisLabels[index];
          const labelX = label.x - halfLabelWidth;
          const labelY = label.y - halfLabelHeight;
          const reviews = candidates.flatMap((candidate, side) => {
            const status = reviewByCandidate[side].get(id);
            return status ? [identityLabel(candidate.candidateName, candidate.candidateId) + "：" + status] : [];
          });
          const active = current?.requirementId === id;
          const labelText = labels.get(id);
          const axisLabel = labelText?.chart ?? axis.title;
          return <g key={id} className={screening ? "pair-radar-requirement" : undefined}>
            <g className={screening ? "pair-radar-axis-control" : undefined} aria-hidden="true"
              data-disabled={screening && busy || undefined}
              data-requirement-id={screening ? id : undefined}
              onClick={screening ? () => selectRadarRequirement(id) : undefined}>
              <line className="radar-grid-axis" data-selected={active} x1={RADAR_CENTER} y1={RADAR_CENTER} x2={end.x} y2={end.y} strokeWidth={active ? 1.4 : 0.9}/>
              {screening && <line className="pair-radar-axis-hit" x1={start.x} y1={start.y} x2={end.x} y2={end.y}
                stroke="transparent" strokeWidth="18" pointerEvents="stroke"/>}
            </g>
            <g className={`pair-radar-control${screening ? " pair-radar-axis-label" : ""}`} data-requirement-id={screening ? id : undefined}>
              <rect className="radar-label-frame" x={labelX} y={labelY} width={halfLabelWidth * 2} height={halfLabelHeight * 2} rx="8"/>
              {!screening && <text className="radar-label-text" x={label.x} y={label.y + 4} textAnchor="middle" fontSize="14">{labels.get(id)?.chart}</text>}
              <foreignObject x={labelX} y={labelY} width={halfLabelWidth * 2} height={halfLabelHeight * 2}>
                <button type="button" title={axis.title} aria-label={[`对照要求：${axis.title || axisLabel}`, ...reviews].join("；")}
                  aria-pressed={screening ? undefined : active} disabled={screening && busy} onClick={() => selectRadarRequirement(id)}>
                  {screening && <span>{axisLabel}</span>}
                </button>
              </foreignObject>
            </g>
          </g>;
        })}
        {candidates.map((candidate, side) => {
          const dimensions = axes.map(axis => candidate.dimensions.find(value => value.requirementId === axis.requirementId)!);
          const reviews = reviewByCandidate[side];
          const points = dimensions.map((dimension, index) => {
            const measure = supportMeasure(dimension, scale);
            return measure.ratio === null ? null : position(index, axes.length, measure.ratio);
          });
          const edges = radarSegments(dimensions, scale)
            .filter(([from, to]) => !reviews.has(dimensions[from].requirementId) && !reviews.has(dimensions[to].requirementId))
            .map(([from, to]) => ({ from, start: points[from]!, end: points[to]! }));
          const candidateName = identityLabel(candidate.candidateName, candidate.candidateId);
          const color = colors[side];
          return <g key={candidate.id} className="pair-radar-series" data-side={side === 0 ? "A" : "B"} aria-label={`${candidateName}的材料支持度`}>
            {screening && side === 0 && edges.length > 0 && <path className="pair-radar-fill" pointerEvents="none"
              d={edges.map(({ start, end }) => `M 200 200 L ${start.x} ${start.y} L ${end.x} ${end.y} Z`).join(" ")}
              fill={color}/>}
            {edges.map(({ from, start, end }) => <line key={from} className="radar-data-edge" x1={start.x} y1={start.y}
              x2={end.x} y2={end.y} stroke={color} strokeWidth="2.4" strokeLinecap="round" vectorEffect="non-scaling-stroke"
              strokeDasharray={side ? "7 4" : undefined} pointerEvents="none"/>)}
            {dimensions.map((dimension, index) => {
              const id = dimension.requirementId;
              const point = points[index];
              const kind = radarPointKind(dimension, scale);
              if (!point || kind === "none" || reviews.has(id)) return null;
              const measure = supportMeasure(dimension, scale);
              const radius = side ? 5 : 7;
              const firstRatio = supportMeasure(axes[index], scale).ratio;
              const overlapsFirst = side === 1 && firstRatio !== null && !reviewByCandidate[0].has(id)
                && Math.abs(firstRatio - measure.ratio!) * (screening ? SCREENING_RADAR_RADIUS : RADAR_RADIUS) < radius;
              const hitPadding = side === 0 ? 7 : (overlapsFirst ? 0 : 4);
              const hitRadius = radius + (screening ? hitPadding : 0);
              const status = pairJudgment(dimension.verdict).label;
              const pointTitle = `${candidateName} · ${status} · ${scale.label} ${measure.text}`;
              return <g key={id} className="pair-radar-control" data-requirement-id={screening ? id : undefined}>
                <title>{pointTitle}</title>
                <circle className="pair-radar-marker" cx={point.x} cy={point.y} r={radius}
                  data-kind={kind} fill={kind === "claimed" ? "var(--paper-bg)" : color}
                  stroke={color} strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>
                <foreignObject x={point.x - hitRadius} y={point.y - hitRadius} width={hitRadius * 2} height={hitRadius * 2}>
                  <button type="button" title={pointTitle} aria-label={`${candidateName} · ${labels.get(id)?.label ?? dimension.title} · ${dimension.title} · ${status} · ${measure.text}`}
                    disabled={screening && busy} onClick={() => selectRadarRequirement(id, side)}/>
                </foreignObject>
              </g>;
            })}
          </g>;
        })}
      </svg>}
      {screening && <ul className="pair-radar-legend" aria-label="候选人图例">
        {candidates.map((candidate, index) => <li key={candidate.id}>
          <svg className="pair-radar-legend-key" width="24" height="10" viewBox="0 0 24 10" aria-hidden="true">
            <line x1="1" y1="5" x2="23" y2="5" stroke={colors[index]} strokeWidth="1.5" strokeDasharray={index === 0 ? undefined : "4 3"}/>
            <circle cx="12" cy="5" r={index === 0 ? 4 : 2.5} fill={colors[index]}/>
          </svg>
          <IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/>
          <span className="sr-only">{index === 0 ? "A 实线 / 大圆点" : "B 虚线 / 小圆点"}</span>
        </li>)}
      </ul>}
      {screening ? <div className="pair-radar-footer">
        <p className="pair-radar-caption">每轴表示一项岗位要求的证据支持度，不是能力总分</p>
        {scaleDetails}
      </div> : scaleDetails}
    </aside>;
  if (unavailable) return <p role="alert">投递授权或报告版本已变化，请刷新名单后重新选择。</p>;
  return <section className={workbench ? "enterprise-pair-workbench" : "comparison-document workspace-sheet space-y-3"} aria-label="双人证据对照" data-pair-view={workbench ? (screening ? "screening" : "verification") : undefined}>
    <div className="pair-workbench-heading space-y-3">
    {!workbench && <h2 className="section-title">同一要求下的材料证据</h2>}
    {workbench && aligned && <div className="pair-reading-head">
        <h2>{screening ? "岗位要求对照" : "投递时引用的原文"}</h2>
         <PairReadingSwitch view={view} busy={busy} onSelect={nextView => {
          if (nextView === "verification" && view === "screening" && current) rememberScreeningOrigin(current.requirementId, sourceSide);
          updateReading({ view: nextView, sourceSide, singleSource });
          if (nextView === "verification" && !ready) onOpen();
         }}/>
    </div>}
    {!ready&&!screening&&<button type="button" className="btn" disabled={busy} onClick={onOpen}>{busy ? "正在打开授权报告" : "打开两份授权报告"}</button>}
    {ready&&<>
      {!aligned && <p role="status" className="text-sm text-slate-600">{candidates.some(candidate => candidate.fixedRequirementBasisComplete !== true) ? "比较依据不足" : "比较依据不同"}</p>}
      {aligned&&!screening&&<>
        <fieldset className="review-view-nav" aria-label="双人共同岗位要求">{axes.map(d=><button key={d.requirementId} type="button" aria-pressed={current?.requirementId===d.requirementId} onClick={()=>setSelectedId(d.requirementId)}>{labels.get(d.requirementId)?.label}</button>)}</fieldset>
      </>}
      {aligned && current && !workbench && <div className="comparison-current-requirement border-b border-slate-200 pb-3"><h3 className="text-lg font-semibold">{current.title}</h3><p className="mt-1 text-sm text-slate-600">岗位权重 {current.weight} · 投递时固定报告</p></div>}
    </>}
    </div>
    {screening && <div className="pair-screening-layout">
      <ScreeningTable candidates={candidates} judgments={judgments} busy={busy} onSelectRequirement={verifyRequirement}
        onlyDifferences={onlyDifferences} onToggleDifferences={() => setOnlyDifferences(!onlyDifferences)}/>
      {chart}
    </div>}
    {ready&&!screening&&<div className={workbench ? "enterprise-pair-content" : `grid min-w-0 items-start gap-5 ${chart ? "pair-reading-grid" : ""}`}>
        <div ref={verificationSources} className={workbench ? "pair-workbench-sources" : "grid min-w-0 gap-5 md:grid-cols-2 md:gap-0 md:divide-x md:divide-slate-200"} data-reading={singleSource ? "single" : "auto"}>
          {workbench && <div className="pair-source-controls">
            {aligned && current && <div className="pair-current-requirement"><h3 className="text-lg font-semibold">{current.title}</h3></div>}
            <fieldset className="enterprise-source-tabs pair-source-tabs" aria-label="双人证据来源">
              {candidates.map((candidate,index)=>{
                const side = index === 0 ? "A" : "B";
                const name = identityLabel(candidate.candidateName,candidate.candidateId);
                return <button key={candidate.id} type="button" aria-label={`${side} · ${name}`} aria-pressed={singleSource&&sourceSide===index} onClick={event=>readCandidate(index,event.currentTarget)}><span className="pair-candidate-letter" data-side={side}>{side}</span>{name}</button>;
              })}
              <button className="pair-both-sources" type="button" onClick={()=>{
                updateReading({ view: "verification", sourceSide, singleSource: false });
              }}>查看两人</button>
            </fieldset>
          </div>}
          {candidates.map((candidate,index)=>{
            const requirementId = pairItems[index].requirementId;
            return <div className={workbench ? "pair-source-column" : "contents"} data-selected={sourceSide===index} key={candidate.id}>
              <EvidenceColumn candidate={candidate} color={colors[index]}
                requirementId={requirementId} independent={!aligned} side={workbench ? (index === 0 ? "A" : "B") : undefined} onSelect={index===0 ? setSelectedId : setSecondId}
                suppressEmptyCitationNote={bothWithoutCitations}
                onOpenReport={onOpenReport ? ()=>onOpenReport(candidate,requirementId,{view:"verification",sourceSide,singleSource}) : undefined}/>
            </div>;
          })}
          {bothWithoutCitations && <p className="pair-no-citation-note text-sm text-slate-600">两份固定报告在这一项都没有记录引用；判读依据与原报告判断记录仍可核对。</p>}
        </div>
        {chart}
      </div>}
  </section>;
}

function ScreeningTable({ candidates, judgments, busy, onSelectRequirement, onlyDifferences, onToggleDifferences }: {
  candidates: [ApplicationView, ApplicationView];
  judgments: ReturnType<typeof savedJudgments>[];
  busy: boolean;
  onSelectRequirement(requirementId: string, side: number): void;
  onlyDifferences: boolean;
  onToggleDifferences(): void;
}) {
  // Rows keep their authored number; a difference is decided per requirement
  // identity and recorded status, never by the wording shown in the cell.
  const rows = pairScreeningRows(candidates[0].dimensions, judgments);
  const view = pairScreeningView(rows, onlyDifferences ? "differences" : "all");
  return <div className={`pair-screening ${styles.screening}`}>
    <p className="pair-screening-basis">投递时的报告判断 <span aria-hidden="true">·</span>{" "}
      <button type="button" className={styles.differenceCount} aria-pressed={onlyDifferences}
        disabled={busy || view.different === 0}
        onClick={onToggleDifferences}>
        {view.different} / {view.total} 项判断不同{onlyDifferences && "（仅显示差异）"}
      </button>
      {view.pending > 0 && ` · ${view.same} 项相同 · ${view.pending} 项待核实`}
      {view.different > 0 && <span className="pair-screening-sort">已按差异排序</span>}
    </p>
    <p className="pair-screening-guide">点选判断，查看判读依据与原文
      {candidates.some(candidate => !candidate.report && candidate.status === "submitted") && "。核验将打开两份报告并记录企业查看。"}
    </p>
    <table aria-label="两位候选人的岗位要求判断">
      <thead><tr>
        <th scope="col">岗位要求</th>
        {candidates.map((candidate, index) => <th scope="col" key={candidate.id}>
          <span className="pair-candidate-letter" data-side={index === 0 ? "A" : "B"}>{index === 0 ? "A" : "B"}</span>
          <IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/>
        </th>)}
      </tr></thead>
      <tbody>{view.rows.map(({ requirementId, number, title, cells, differs, pending }) =>
        <tr key={requirementId} data-differs={differs}>
          <th scope="row"><div className="pair-requirement-label"><span className="pair-requirement-number">{number}</span><span>{title}{differs && <span className="pair-difference-label">有差异</span>}{pending && <span className="block text-xs font-normal text-slate-600">待核实</span>}</span></div></th>
          {cells.map(({ status, label }, index) => {
            const candidate = candidates[index];
            const name = identityLabel(candidate.candidateName, candidate.candidateId);
            const actionLabel = `${index === 0 ? "A" : "B"} · ${name} · ${title} · ${label} · 判读依据（技术核验）`;
            return <td key={candidate.id}>
              <button type="button" className="pair-judgment" data-status={status} disabled={busy}
                data-pair-requirement={requirementId} data-pair-side={index}
                aria-label={actionLabel} title={actionLabel}
                onClick={() => onSelectRequirement(requirementId, index)}>{label}</button>
            </td>;
          })}
        </tr>,
      )}</tbody>
    </table>
  </div>;
}

export function EvidenceColumn({
  candidate, color, requirementId, independent, onSelect, onOpenReport, side,
  suppressEmptyCitationNote = false,
}: {
  candidate: ApplicationView; color: string; requirementId: string; independent: boolean;
  onSelect(id: string): void; onOpenReport?: () => void; side?: "A" | "B";
  /** The pair states a shared missing citation once instead of in both columns. */
  suppressEmptyCitationNote?: boolean;
}) {
  const compact = side !== undefined;
  const report=candidate.report;
  const item=report?.items.find(d=>d.requirementId===requirementId);
  const review=reviewLabel(item);
  const invalid=item?invalidNarrativeCitations(item):[];
  const adopted = report && item && !invalid.length ? adoptedReportExplanation(report, item) : null;
  const interpretation = adopted && report && item
    ? <ReportNarrative text={adopted} item={item} report={report} sourcePrefix={`pair-${candidate.id}-`}/>
    : item?.explanation;
  const citedMaterials = new Set(compact ? item?.evidenceList.map(source => source.projectVersionId) : []);
  const materials = report?.materials
    .filter(material => material.kind !== "project" || !citedMaterials.has(material.id))
    .map(material => `${displayMaterialTitle(material.title, material.id)} v${material.versionNumber}`)
    .join(" · ");
  const materialNote = materials || (!report?.materials.length ? "材料版本未记录" : "");
  const reportIdentity = report && [reportModeLabel(report), materialNote].filter(Boolean).join(" · ");
  const openReport = onOpenReport && <button type="button" className="btn-secondary" data-pair-report={candidate.id} onClick={onOpenReport}>查看{identityLabel(candidate.candidateName,candidate.candidateId)}的报告与回复</button>;
  const firstReadable = compact && report && item
    ? item.evidenceList.findIndex(source => sourceLimit(report, source)?.readable !== false) : 0;
  const evidenceStatus = item && <div>
    <strong className={`rounded border px-2 py-1 text-sm ${heatmapCellClass(review ? "unsupported" : item.verdict)}`}>{pairJudgment(item.verdict, item).label}</strong>
  </div>;
  return <article className={compact
    ? "comparison-evidence-column pair-evidence-column"
    : "comparison-evidence-column min-w-0 space-y-3 border-t border-slate-200 pt-4 md:border-t-0 md:pt-0 md:first:pr-4 md:last:pl-4"}
    aria-label={`${identityLabel(candidate.candidateName,candidate.candidateId)}的固定证据`}>
    <header className={compact ? "pair-source-identity" : "space-y-3"}>
      <h3 className="comparison-candidate-name break-words font-semibold" tabIndex={compact ? -1 : undefined} style={compact ? undefined : { color }}>
        {side && <span className="pair-candidate-letter" data-side={side}>{side}</span>}
        <IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/>
      </h3>
      {compact ? evidenceStatus : <>{openReport}{report && <p className="break-words text-sm leading-6 text-slate-600">{reportIdentity}</p>}</>}
    </header>
    {independent&&<label className="block text-sm"><IdentityName name={candidate.candidateName} identityId={candidate.candidateId}/>的岗位要求<select className="field mt-1" value={requirementId} onChange={e=>onSelect(e.target.value)}>{Array.from(radarRequirementLabels(candidate.dimensions), ([id, label])=><option key={id} value={id}>{label.fullTitle}</option>)}</select></label>}
    {compact && <section className="pair-interpretation">
      <h4 tabIndex={-1}>判读依据</h4>
      <p>{interpretation || (item ? "这份固定报告未记录判读依据。" : "当前授权报告没有对应要求。")}</p>
    </section>}
    {item?<>
      {independent && <p className="break-words text-base font-medium">{item.requirementTitle || item.skill}</p>}
      {!compact && evidenceStatus}
      {invalid.length>0&&<p className="text-sm text-amber-900">历史AI解释含未对齐引用。</p>}
      {item.evidenceList.length ? <ul className="space-y-2">
        {item.evidenceList.map((source, index) => {
          const limit = report ? sourceLimit(report, source) : null;
          const identity = compactSourceLabel(source, report?.materials);
          const lines = source.lineStart > 0 && source.lineEnd >= source.lineStart
            ? `第${source.lineStart}–${source.lineEnd}行` : "行号未记录";
          const restriction = limit ? ` · ${limit.label}` : "";
          const quotedExplanation = source.citationId && item.aiCitationIds?.length === 1 && item.aiCitationIds[0] === source.citationId
            ? adopted : null;
          return <li key={`${source.citationId}:${index}`} className="comparison-source min-w-0 border-t border-slate-100 pt-2">
            <details id={`pair-${candidate.id}-citation-${source.citationId ?? index}`} open={index === Math.max(firstReadable, 0)} className="text-sm" data-pair-citation={compact || undefined}>
              <summary className="cursor-pointer py-2 text-brand-hover">
                {compact ? <span className="pair-source-label">
                  <strong>{identity.material}</strong>
                  <span className="pair-source-location">{sourceRelativePath(source)} · {lines}{restriction}</span>
                </span> : `${identity.fileName} · ${lines}${restriction}`}
              </summary>
              {limit && <p className="text-sm leading-6 text-amber-900">{limit.detail}</p>}
              {limit?.readable !== false && <EvidenceSnippet evidence={source} materials={report?.materials}
                showContextNote={false} theme={compact ? "dark" : "light"}
                focusLines={compact ? evidenceFocusLines(source, quotedExplanation) : undefined}
                onExpand={compact ? revealExpandedPairSource : undefined}/>}
              {!compact && <SourceIdentityDetails source={source}/>}
            </details>
            {source.provenance === "reference" && <p className="text-sm text-amber-900">第三方参考，不作为本人实践证明。</p>}
          </li>;
        })}
      </ul> : suppressEmptyCitationNote ? null : <p className="text-sm text-slate-600">当前授权报告没有对应引用。</p>}
      {compact && <div className="pair-source-followup">{openReport}</div>}
      <details className="text-sm"><summary className="disclosure">原报告判断记录</summary>
        {review && <p>原判断：{pairJudgment(item.verdict).label}</p>}
        <SupportMeasureDetails raw={item.finalScore} formulaVersion={item.formulaVersion}/>
        {compact && reportIdentity && <p className="mt-2 break-words text-slate-600">{reportIdentity}</p>}
        {!compact && interpretation && <p className="mt-2 break-words leading-6">{interpretation}</p>}
      </details>
    </>:<>{!compact && <p className="text-sm text-slate-600">当前授权报告没有对应要求。</p>}{compact && openReport}</>}
  </article>;
}
