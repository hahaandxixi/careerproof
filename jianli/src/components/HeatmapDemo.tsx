"use client";
import { useState } from "react";
import { EVIDENCE_FILTERS } from "@/lib/verdict-display.js";
import { filterApplications } from "@/lib/application-comparison";
import { HEATMAP_DEMO, DEMO_REQUIREMENTS, DEMO_LABELS, demoCellClass } from "@/lib/heatmap-demo";
import SkillRadar from "./SkillRadar";
import { DEMO_SUPPORT_SCALE, resolveSupportScale, supportMeasure } from "@/lib/support-index.js";
import type { ApplicationView } from "@/lib/api/client";

function demoSupportText(dimension: ApplicationView["dimensions"][number], dimensions: ApplicationView["dimensions"]) {
  const scale = resolveSupportScale(dimensions, DEMO_SUPPORT_SCALE);
  const measure = supportMeasure(dimension, scale);
  const label = DEMO_LABELS[dimension.verdict];
  if (dimension.verdict === "gap") return label;
  if (dimension.verdict === "unsupported") return `${label} · —`;
  if (measure.ratio != null) return `${label} · ${scale.mode === "raw" ? "原值（未换算） " : ""}${measure.text}`;
  return `${label} · ${measure.issue || "不可评"}`;
}

export function DemoSupportValue({dimension, dimensions}:{dimension:ApplicationView["dimensions"][number];dimensions:ApplicationView["dimensions"]}) {
  return <>{demoSupportText(dimension, dimensions)}</>;
}

type Dimension = ApplicationView["dimensions"][number];
const MATRIX_ORIGIN = "预设数据，不含个人原文";
const initialChoice = { query: "", focus: "", verdict: "", candidateId: "", requirementId: "" };
export type DemoChoice = typeof initialChoice;

// The shared list filter accepts a match on any axis. For the selected detail,
// the keyword and verdict must describe the same axis of the same candidate.
function matchesCell(row: ApplicationView, dimension: Dimension, query: string, verdict: string) {
  return filterApplications([{ ...row, dimensions: [dimension] }], query, "", verdict).length > 0;
}

export default function HeatmapDemo({initial = initialChoice, onChange}: {initial?: DemoChoice; onChange?: (value: DemoChoice) => void} = {}) {
  const [choice, setChoice] = useState(initial);
  const { query, focus, verdict } = choice;
  const rows = filterApplications(HEATMAP_DEMO, query, focus, verdict)
    .map(row => ({
      row,
      matches: row.dimensions.filter(d => (!focus || d.requirementId === focus)
        && matchesCell(row, d, query, verdict)),
    }))
    .filter(entry => entry.matches.length);
  const current = rows.find(entry => entry.row.id === choice.candidateId) ?? rows[0];
  const selected = current?.row;
  const selectedDimension = current?.matches.find(d => d.requirementId === choice.requirementId) ?? current?.matches[0];
  const selectedRequirement = selectedDimension?.requirementId ?? "";

  function select(next: DemoChoice) {
    setChoice(next);
    onChange?.(next);
  }

  function update(change: Partial<DemoChoice>) {
    select({ query, focus, verdict, candidateId: selected?.id ?? "", requirementId: selectedRequirement, ...change });
  }

  function selectCell(row: ApplicationView, dimension: Dimension) {
    update({
      candidateId: row.id,
      requirementId: dimension.requirementId,
      focus: focus ? dimension.requirementId : "",
      query: matchesCell(row, dimension, query, "") ? query : "",
      verdict: matchesCell(row, dimension, "", verdict) ? verdict : "",
    });
  }

  return <div className="space-y-5">
    <div className="page-card demo-filters grid gap-4 sm:grid-cols-3">
      <label>关键词<input className="field mt-2" value={query} onChange={e => update({ query: e.target.value })} placeholder="候选人或技能" /></label>
      <label>聚焦岗位要求
        <select className="field mt-2" value={focus} onChange={e => update({ focus: e.target.value })}>
          <option value="">全部要求</option>
          {DEMO_REQUIREMENTS.map(r => <option key={r.id} value={r.id}>{r.title}</option>)}
        </select>
      </label>
      <label>证据状态筛选
        <select className="field mt-2" value={verdict} onChange={e => update({ verdict: e.target.value })}>
          <option value="">全部状态</option>
          {EVIDENCE_FILTERS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
    </div>
    <div className="page-card space-y-4">
      <p className="text-sm text-slate-600" role="status" aria-atomic="true">
        显示 {rows.length} 位候选人
        {selected && selectedDimension && <>
          {" · 当前选中 "}
          <strong className="text-brand-ink">
            {selected.candidateName} · {selectedDimension.title} · {demoSupportText(selectedDimension, selected.dimensions)}
          </strong>
          <span className="sr-only">，{MATRIX_ORIGIN}</span>
        </>}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[650px] text-left text-sm">
          <caption className="mb-3 text-left font-semibold">岗位要求 × 候选人 · 材料支持度指数
            <span className="ml-3 text-sm font-normal text-slate-600">三人对照使用{MATRIX_ORIGIN}</span>
          </caption>
          <thead><tr>
            <th scope="col" className="p-3">候选人</th>
            {DEMO_REQUIREMENTS.map(r => <th scope="col" key={r.id} className="p-3">{r.title}</th>)}
          </tr></thead>
          <tbody>{rows.map(({ row }) => <tr key={row.id} className={`border-t border-slate-200 ${selected?.id === row.id ? "bg-brand-surface/70" : "hover:bg-slate-50"}`}>
            <th scope="row" className="p-3">
              <button type="button" className="candidate-select" aria-pressed={selected?.id === row.id}
                onClick={() => update({ candidateId: row.id })}>
                {row.candidateName}{selected?.id === row.id && <span className="mt-1 block text-xs">当前候选人</span>}
              </button>
            </th>
            {row.dimensions.map(d => {
              const active = selected?.id === row.id && selectedRequirement === d.requirementId;
              return <td key={d.requirementId} className="p-2">
                <button type="button" aria-label={`${row.candidateName}，${d.title}，${demoSupportText(d, row.dimensions)}，${MATRIX_ORIGIN}，查看证据`}
                  aria-pressed={active} onClick={() => selectCell(row, d)}
                  className={`block w-full rounded-lg border border-slate-200 px-3 py-3 text-left ${demoCellClass(d.verdict)}`}>
                  <DemoSupportValue dimension={d} dimensions={row.dimensions} />
                  {active && <span className="block text-xs font-semibold text-brand-ink" aria-hidden="true">已选 · 无个人原文</span>}
                </button>
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      {!rows.length && <p>没有符合当前筛选的示例。
        <button className="btn-secondary btn-compact ml-2" onClick={() => select(initialChoice)}>清除筛选</button>
      </p>}
    </div>
    {selected && <section className="page-card space-y-4" aria-label="候选人证据对照">
      <h2 className="page-card-header section-title">{selected.candidateName}</h2>
      <SkillRadar key={selected.id} dimensions={selected.dimensions} initialRequirementId={selectedRequirement}
        selectedRequirementId={selectedRequirement} synthetic sampleScale={DEMO_SUPPORT_SCALE}
        onRequirementChange={id => {
          const dimension = selected.dimensions.find(d => d.requirementId === id);
          if (dimension) selectCell(selected, dimension);
        }} />
    </section>}
  </div>;
}
