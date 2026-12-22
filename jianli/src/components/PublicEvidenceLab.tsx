"use client";

import { useId, useState } from "react";
import {
  LAB_MODE_META,
  PUBLIC_GUARD_DRILLS,
  PUBLIC_LAB_DIMENSIONS,
  type LabDimensionSpec,
  type LabRetrievalMode,
} from "@/lib/public-evidence-lab";

const MODES = ["lexical", "hybrid"] as const;
const RADAR_CENTER = { x: 84, y: 76 };
const RADAR_AXES = [
  { dx: 0, dy: -46, labelX: 84, labelY: 17, anchor: "middle" },
  { dx: 46, dy: 0, labelX: 185, labelY: 64, anchor: "end" },
  { dx: 0, dy: 46, labelX: 84, labelY: 147, anchor: "middle" },
  { dx: -46, dy: 0, labelX: -17, labelY: 64, anchor: "start" },
] as const;

function radarPoint(index: number, fraction: number) {
  const { dx, dy } = RADAR_AXES[index];
  return { x: RADAR_CENTER.x + dx * fraction, y: RADAR_CENTER.y + dy * fraction };
}

function radarPolygon(fractions: readonly number[]) {
  return fractions.map((fraction, index) => {
    const { x, y } = radarPoint(index, fraction);
    return `${x},${y}`;
  }).join(" ");
}

export type PublicLabChoice = { mode: LabRetrievalMode; dimensionId: string; drillId: string };

export default function PublicEvidenceLab({initial, onChange}: {initial?: PublicLabChoice; onChange?: (value: PublicLabChoice) => void} = {}) {
  const id = useId();
  const [mode, setMode] = useState<LabRetrievalMode>(initial?.mode ?? "hybrid");
  const [dimension, setDimension] = useState<LabDimensionSpec>(PUBLIC_LAB_DIMENSIONS.find(item => item.id === initial?.dimensionId) ?? PUBLIC_LAB_DIMENSIONS[0]);
  const [drill, setDrill] = useState(PUBLIC_GUARD_DRILLS.find(item => item.id === initial?.drillId) ?? PUBLIC_GUARD_DRILLS[0]);
  const source = dimension[mode];
  const originId = `${id}-origin`;
  const sourceId = `${id}-source`;
  const diffId = `${id}-diff`;

  function chooseDimension(item: LabDimensionSpec) {
    setDimension(item);
    onChange?.({mode, dimensionId: item.id, drillId: drill.id});
  }

  return <section className="public-evidence-lab" aria-labelledby={`${id}-title`}>
    <header className="public-lab-heading">
      <h2 id={`${id}-title`}>公开证据实验台</h2>
      <p id={originId}>Python 后端 · 订单示例代码只用于检索方式对比实验，不等同于完整报告示例里的材料判定</p>
    </header>
    <div className="public-lab-grid" data-lab-layout="42-58">
      <div className="public-lab-controls">
        <div className="page-card">
          <div role="group" aria-label="检索方式" className="lab-rag-switch">
            {MODES.map(key => <button key={key} type="button" aria-pressed={mode === key} aria-controls={sourceId} onClick={() => {
              setMode(key);
              onChange?.({mode: key, dimensionId: dimension.id, drillId: drill.id});
            }}>
              <span>{LAB_MODE_META[key].title}</span>
              <span className="lab-metric-chip">{LAB_MODE_META[key].metric}</span>
            </button>)}
          </div>
          <p className="lab-mode-note" aria-live="polite">{LAB_MODE_META[mode].note}</p>

          <div className="lab-dimensions" role="group" aria-label="岗位要求" aria-describedby={originId}>
            {PUBLIC_LAB_DIMENSIONS.map(item => {
              const select = () => chooseDimension(item);
              return <button key={item.id} type="button" className="lab-dimension-btn" aria-pressed={dimension.id === item.id}
                aria-controls={sourceId} onClick={select}>
                <span>{item.title}</span>
                <span className="lab-verdict" data-verdict={mode === "lexical" ? "lexical" : item.verdict}>{item[mode].verdictLabel}</span>
              </button>;
            })}
          </div>

        </div>
        <section className="public-lab-guard page-card" aria-labelledby={`${id}-guard-title`}>
          <h3 id={`${id}-guard-title`}>守卫 Diff 演练</h3>
          <div className="lab-guard-select" role="group" aria-label="守卫案例">
            {PUBLIC_GUARD_DRILLS.map(item => <button key={item.id} type="button" aria-pressed={drill.id === item.id}
                aria-controls={diffId} onClick={() => {
                  setDrill(item);
                  onChange?.({mode, dimensionId: dimension.id, drillId: item.id});
                }}>{item.ruleShort}</button>)}
          </div>
          <div id={diffId} className="lab-guard-diff" data-reason-code={drill.reasonCode} aria-live="polite">
            <div data-guard-tone="warn">
              <strong>守卫拦截 · {drill.ruleShort}</strong>
              <code>{drill.reasonCode}</code>
              <p>{drill.interceptedClaim}</p>
            </div>
            <div data-guard-tone="ok">
              <strong>已核验 · {drill.disposition}</strong>
              <p>{drill.verifiedNote}</p>
              <code>{drill.citationChip}</code>
            </div>
          </div>
        </section>
      </div>

      <div className="public-lab-reading page-card">
        <div className="public-lab-reading-head page-card-header" aria-live="polite">
          <h3>{dimension.title}</h3>
          <p>{source.summary}</p>
        </div>
        <div className="public-lab-reading-split">
          <div id={sourceId} role="region" aria-label={`订单示例代码，${dimension.title}，${source.verdictLabel}`}
            aria-describedby={originId} className="lab-code-pane">
            <div className="lab-code-heading"><code>{source.filePath}</code><span>{source.targetRange}</span></div>
            <ol className="lab-code-lines">
              {source.lines.map(({ line, text, highlight }, index) => <li key={index} value={line} data-line-active={highlight === true}>
                <span className="sr-only">{highlight ? `命中，第 ${line} 行：` : `第 ${line} 行：`}</span>
                <span className="lab-line-number" aria-hidden="true">{line}</span><code>{text}</code>
              </li>)}
            </ol>
            <p className="lab-code-badge">订单示例 · {source.badge}</p>
          </div>
          {mode === "hybrid" && <figure className="lab-radar">
            <figcaption>预设示例 · 材料支持度指数</figcaption>
            <svg viewBox="-24 0 216 152" role="group" aria-label="预设示例的四项技能雷达">
              <g aria-hidden="true">
                {[0.33, 0.66, 1].map(level => <polygon key={level} className="lab-radar-grid" data-outer={level === 1}
                  points={radarPolygon(RADAR_AXES.map(() => level))} />)}
                {RADAR_AXES.map(({ dx, dy }, index) => <line className="lab-radar-axis" key={index}
                  x1={RADAR_CENTER.x} y1={RADAR_CENTER.y} x2={RADAR_CENTER.x + dx} y2={RADAR_CENTER.y + dy} />)}
                <polygon className="lab-radar-data" points={radarPolygon(PUBLIC_LAB_DIMENSIONS.map(item => item.scoreIndex / 100))} />
              </g>
              {PUBLIC_LAB_DIMENSIONS.map((item, index) => {
                const point = radarPoint(index, item.scoreIndex / 100);
                const { labelX, labelY, anchor } = RADAR_AXES[index];
                const select = () => chooseDimension(item);
                return <g key={item.id} className="lab-radar-vertex" role="button" tabIndex={0}
                  aria-label={`${item.skill}：示例材料支持度指数 ${item.scoreIndex}`}
                  aria-pressed={dimension.id === item.id} aria-controls={sourceId}
                  onClick={select} onKeyDown={event => {
                    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); }
                  }}>
                  <circle className="lab-radar-hit" cx={point.x} cy={point.y} r="13" />
                  <circle className="lab-radar-dot" cx={point.x} cy={point.y} r="4" />
                  <text x={labelX} y={labelY} textAnchor={anchor} aria-hidden="true">{item.skill}</text>
                </g>;
              })}
            </svg>
          </figure>}
        </div>
      </div>
    </div>
  </section>;
}
