"use client";

import { useId, type CSSProperties, type MouseEvent } from "react";
import type { ReportItem } from "@/lib/api/domain";
import { effectiveReportStatus, reportStatusTone } from "@/lib/evidence-workspace";
import { workspaceRequirements, type WorkspaceFilter } from "@/lib/report-workspace";
import { applicantStatusLabel } from "./ReportRequirementReader";
import { radarLabelPosition, radarPointKind, reportRequirementLabels } from "@/lib/skill-radar";
import { resolveSupportScale, supportMeasure } from "@/lib/support-index.js";

const CENTER_X = 208;
const DEFAULT_RADAR = { centerY: 136, radius: 82, height: 272 };
const DENSE_RADAR = { centerY: 176, radius: 92, height: 352 };
// Side captions sit above the sloped edges, leaving the full rail width for the grid.
const PENTAGON_RADAR = { centerY: 190, radius: 154, height: 360, labelOffsets: [-24, -54, 25, 25, -54] };

/** Read the saved support measure; unassessed and reviewed axes have no vertex. */
export default function ReportRequirementHeatmap({ items, filter = "all", selectedRequirementId, onRequirementChange, highlight, onHighlight }: {
  items: ReportItem[];
  filter?: WorkspaceFilter;
  selectedRequirementId?: string | null;
  onRequirementChange?: (id: string) => void;
  highlight?: string | null;
  onHighlight?: (id: string | null) => void;
}) {
  const fillId = useId();
  if (!items.length) return null;
  const pentagon = items.length === 5;
  const dense = items.length > 8;
  const { centerY, radius, height } = pentagon ? PENTAGON_RADAR : dense ? DENSE_RADAR : DEFAULT_RADAR;
  const fill = `url(#${fillId})`;
  const labels = reportRequirementLabels(items);
  const dimensions = items.map(item => ({
    ...item, score: item.finalScore, title: item.requirementTitle,
    evidenceLevel: item.evidenceLevel ?? null,
    evidenceLevelSource: item.evidenceLevelSource ?? null,
    evidenceLevelVersion: item.evidenceLevelVersion ?? null,
  }));
  const scale = resolveSupportScale(dimensions);
  const point = (index: number, ratio: number) => {
    const angle = index * 2 * Math.PI / items.length - Math.PI / 2;
    return { x: CENTER_X + radius * ratio * Math.cos(angle), y: centerY + radius * ratio * Math.sin(angle) };
  };
  const labelPosition = (index: number, end: { x: number; y: number }) => {
    if (pentagon) return { x: end.x, y: end.y + PENTAGON_RADAR.labelOffsets[index] };
    if (!dense) return radarLabelPosition(index, items.length, 48, 10, 104, CENTER_X, centerY);
    // Keep the two lowest labels apart on odd-sided charts and reserve space
    // at the left and right edges for the same captions used on shorter reports.
    const outer = point(index, (centerY - 20) / radius);
    const dx = outer.x - CENTER_X;
    const offset = Math.abs(dx) < 1 ? 0 : Math.sign(dx) * Math.min(146, Math.max(60, Math.abs(dx)));
    return { x: CENTER_X + offset, y: outer.y };
  };
  const axes = dimensions.map((dimension, index) => {
    const item = items[index];
    const status = effectiveReportStatus(item);
    const measure = supportMeasure(dimension, scale);
    const kind = status === "rejected" || status === "corrected" ? "none"
      : status === "gap" && dimension.score === 0 ? "gap" : radarPointKind(dimension, scale);
    const ratio = kind === "gap" ? 0 : measure.ratio;
    const end = point(index, 1);
    const label = labelPosition(index, end);
    return {
      item, measure, kind, end, label, status,
      positive: kind !== "none" && ratio != null && ratio > 0,
      vertex: kind === "none" || ratio == null ? null : point(index, ratio),
    };
  });
  const vertices = axes.map(axis => axis.vertex);
  // A missing point or a recorded zero cannot form a sector with its neighbour.
  const sectors = axes.map((axis, index) => axis.positive && axes[(index + 1) % axes.length].positive);
  const closedShape = sectors.some(Boolean) && vertices.every(vertex => vertex !== null)
    ? vertices.map(vertex => `${vertex.x},${vertex.y}`).join(" ") : null;
  const edges = vertices.flatMap((start, index) => {
    const end = vertices[(index + 1) % vertices.length];
    return start && end && sectors[index] ? [{ index, start, end }] : [];
  });
  const visible = workspaceRequirements(items, filter);
  const showRadar = items.length >= 3 && items.length <= 12;
  const selectRequirement = (event: MouseEvent<SVGAElement | HTMLAnchorElement>, id: string) => {
    if (!onRequirementChange || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onRequirementChange(id);
  };
  return <section className="report-radar-side report-rail-card" aria-labelledby="report-radar-heading">
    <header className="report-rail-header"><h2 id="report-radar-heading">证据概览</h2></header>
    {showRadar && <>
      <svg className="report-radar-chart" data-pentagon={pentagon || undefined} viewBox={`0 0 416 ${height}`} aria-label={`${scale.label}，点选轴标签查看对应要求与证据`}>
      <defs>
        <radialGradient id={fillId} gradientUnits="userSpaceOnUse" cx={CENTER_X} cy={centerY} r={radius}>
          <stop offset="0%" stopColor="var(--sem-verified-fg)" stopOpacity="0.14" />
          <stop offset="68%" stopColor="var(--sem-verified-fg)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--sem-verified-fg)" stopOpacity="0.44" />
        </radialGradient>
      </defs>
      {[.25, .5, .75, 1].map(ratio => <polygon key={ratio} className="report-radar-ring" points={items.map((_, index) => {
        const { x, y } = point(index, ratio);
        return `${x},${y}`;
      }).join(" ")} />)}
      {closedShape ? <polygon className="report-radar-shape" points={closedShape} fill={fill} /> : <>
        {edges.map(({ index, start, end }) => <path key={index} className="report-radar-fill" d={`M ${CENTER_X} ${centerY} L ${start.x} ${start.y} L ${end.x} ${end.y} Z`} fill={fill} />)}
        {edges.map(({ index, start, end }) => <line key={index} className="report-radar-edge" x1={start.x} y1={start.y} x2={end.x} y2={end.y} />)}
      </>}
      {axes.map(({ item, measure, kind, label, vertex, end, positive, status }, index) => {
        const id = item.requirementId;
        const enabled = visible.includes(item);
        const active = enabled && id === selectedRequirementId;
        const caption = labels.get(id)?.chart ?? item.skill;
        const isolated = status === "supported" && positive && !sectors[index] && !sectors[(index + axes.length - 1) % axes.length];
        const verdict = applicantStatusLabel(item);
        const text = vertex ? `${verdict} · ${scale.label} ${kind === "gap" ? "0" : measure.text}` : verdict;
        const hitStart = point(index, .2);
        // Partial scores also have a vertex, but do not indicate full support.
        const tone = status === "partial" ? { "--sem-verified-fg": "var(--conclusion-attention)" } as CSSProperties : undefined;
        const axis = <>
          <title>{`${item.requirementTitle} · ${text}`}</title>
          <line className="report-radar-axis" x1={CENTER_X} y1={centerY} x2={end.x} y2={end.y} />
          {isolated && vertex && <g className="report-radar-isolated" aria-hidden="true" pointerEvents="none">
            <line x1={CENTER_X} y1={centerY} x2={vertex.x} y2={vertex.y} stroke="var(--sem-verified-fg)" strokeWidth={3.5} strokeLinecap="round" />
            <circle cx={vertex.x} cy={vertex.y} r={active ? 13 : 11} fill="var(--sem-verified-fg)" fillOpacity={0.16} />
          </g>}
          <line x1={hitStart.x} y1={hitStart.y} x2={label.x} y2={label.y} stroke="transparent"
            strokeWidth={22} pointerEvents="stroke" aria-hidden="true" />
          <line className="report-radar-axis-hit" x1={hitStart.x} y1={hitStart.y} x2={end.x} y2={end.y} aria-hidden="true" />
          {vertex && <circle className="report-radar-vertex" data-kind={kind} cx={vertex.x} cy={vertex.y} r={isolated ? active ? 7 : 6 : active ? 5.5 : 4.25} />}
          <rect x={label.x - 30} y={label.y - 15} width={60} height={30} fill="transparent" aria-hidden="true" />
          <text className="report-radar-label" x={label.x} y={label.y} dy=".32em" textAnchor="middle" style={isolated ? { fill: "var(--sem-verified-fg)" } : undefined}>{caption}</text>
        </>;
        // Keep the saved geometry stable while removing filtered axes from navigation.
        if (!enabled) return <g key={id} className="report-radar-muted" aria-hidden="true" style={tone}>{axis}</g>;
        return <a key={id} className="report-radar-link" href={`#requirement-${id}`} style={tone}
          data-highlight={highlight === id || undefined}
          onPointerEnter={() => onHighlight?.(id)} onPointerLeave={() => onHighlight?.(null)}
          onFocus={() => onHighlight?.(id)} onBlur={() => onHighlight?.(null)}
          aria-current={active ? "true" : undefined} aria-label={`${item.requirementTitle || caption}，${text}`} onClick={event => selectRequirement(event, id)}>
          {axis}
        </a>;
      })}
      </svg>
      <p className="report-radar-caption">{filter !== "all" ? "全部要求 · 灰色项不在筛选范围内" : onHighlight ? "材料支持度 · 点击技能查看依据" : "点选技能查看依据。图中仅表示材料支持度。"}</p>
    </>}
    <details className="report-requirement-facts" open={!showRadar && !onHighlight}>
      <summary>逐项明细</summary>
      {scale.mode === "raw" && <p className="report-radar-scale">这份报告的部分分值无法直接比较，请逐项查看材料。</p>}
      {visible.length > 0 ? <div className="report-radar-facts-scroll"><table className="report-radar-facts-table">
        <thead><tr><th scope="col">岗位要求</th><th scope="col">简历声明</th><th scope="col">可定位来源</th><th scope="col">当前判断</th></tr></thead>
        <tbody>{visible.map(item => <tr key={item.requirementId} data-tone={reportStatusTone(item)}>
          <th scope="row"><a className="report-radar-facts-link" href={`#requirement-${item.requirementId}`} onClick={event => selectRequirement(event, item.requirementId)}>{labels.get(item.requirementId)?.fullTitle}</a></th>
          <td>{item.claimed ? "有声明" : "未识别"}</td>
          <td>{item.evidenceList.length ? `${item.evidenceList.length} 处` : "无引用"}</td>
          <td>{applicantStatusLabel(item)}</td>
        </tr>)}</tbody>
      </table></div> : <p className="report-radar-scale">当前筛选没有可显示的要求。</p>}
    </details>
  </section>;
}
