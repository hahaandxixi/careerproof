"use client";
import { useEffect, useState } from "react";
import { skillJobCount, skillRecordMeasure, type PanoramaSkill } from "@/lib/skill-panorama";
import styles from "./SkillPanorama.module.css";

const RING_LEVELS = [25, 50, 75, 100];
const PLOT_SCALE = 1.34;
const SKILLS_PER_GROUP = 10;
const CAPTION_WIDTH_LIMIT = 6;
const ELLIPSIS = "…";

function characterWidth(character: string) {
  if (/^\p{Mark}$/u.test(character)) return 0;
  return /^[\x20-\x7e\p{Script=Latin}]$/u.test(character) ? 0.55 : 1;
}

function visualWidth(text: string) {
  return Array.from(text).reduce((width, character) => width + characterWidth(character), 0);
}

function radarCaption(name: string) {
  if (visualWidth(name) <= CAPTION_WIDTH_LIMIT) return name;

  let caption = "";
  let width = characterWidth(ELLIPSIS);
  for (const character of name) {
    width += characterWidth(character);
    if (width > CAPTION_WIDTH_LIMIT) break;
    caption += character;
  }
  return caption + ELLIPSIS;
}

export function SkillRecordScope({ skill }: { skill?: PanoramaSkill }) {
  const measure = skill && skillRecordMeasure(skill);
  return <details className={styles.radarHelp}>
    <summary>统计范围</summary>
    <p style={{ overflowWrap: "anywhere" }}>{skill && measure && measure.ratio !== null
      ? <>{skill.name} 涉及 {skillJobCount(skill.contexts)} 个岗位，{measure.supported}/{measure.total} 条岗位要求记录有证据支持
        {measure.unassessed > 0 && ` · 未评估 ${measure.unassessed} 条`}</>
      : "有证据支持的记录数 / 该技能的岗位要求记录总数"}</p>
    <p>同一份报告中的同一要求只计一次。同一岗位有多份报告时，各份报告的要求分别计数，岗位只算一个。分母包含该技能的未评估记录，筛选不改变分母。全部未评估时不显示占比。本人标记需复核的记录另行提示。</p>
  </details>;
}

export default function SkillOverviewRadar({ skills, selected, chart = "radar", onSelect, onBrowseGroup }: {
  skills: PanoramaSkill[]; selected: string | null; onSelect(key: string): void; chart?: "radar" | "bars"; onBrowseGroup?(): void;
}) {
  const [page, setPage] = useState(0);
  const assessed = skills.flatMap(skill => {
    const measure = skillRecordMeasure(skill);
    return measure.ratio === null ? [] : [{ skill, measure, ratio: measure.ratio }];
  });
  const pages = Math.ceil(assessed.length / SKILLS_PER_GROUP);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const selectedPage = Math.floor(assessed.findIndex(({ skill }) => skill.key === selected) / SKILLS_PER_GROUP);
  useEffect(() => {
    if (selectedPage >= 0) setPage(selectedPage);
  }, [selected, selectedPage]);
  const browseGroup = (next: number) => { setPage(next); onBrowseGroup?.(); onSelect(assessed[next * SKILLS_PER_GROUP].skill.key); };
  const slice = assessed.slice(currentPage * SKILLS_PER_GROUP, (currentPage + 1) * SKILLS_PER_GROUP);
  const visible = chart === "radar" && slice.length >= 3 ? slice : [];
  const radialPoint = (angle: number, ratio: number) => ({
    x: 250 + Math.cos(angle) * 112 * ratio,
    y: 225 + Math.sin(angle) * 112 * ratio,
  });
  const point = (index: number, ratio: number) => radialPoint(-Math.PI / 2 + index * 2 * Math.PI / visible.length, ratio);
  const area = visible.map(({ ratio }, index) => {
    const { x, y } = point(index, ratio);
    return `${x},${y}`;
  }).join(" ");
  const axes = visible.map(({ skill, measure, ratio }, index) => {
    const vertex = point(index, PLOT_SCALE);
    const y = point(index, 1.77).y;
    const side = Math.abs(vertex.x - 250) < 1 ? 0 : Math.sign(vertex.x - 250);
    const x = vertex.x + side * (Math.abs(vertex.y - 225) > 110 ? 16 : 23);
    const anchor: "end" | "start" | "middle" = side < 0 ? "end" : side > 0 ? "start" : "middle";
    const caption = radarCaption(skill.name);
    const percentage = `${Math.round(ratio * 100)}%`;
    const value = `${measure.supported} / ${measure.total}`;
    const textWidth = Math.max(visualWidth(caption) * 16, visualWidth(value) * 13);
    const textLeft = x - (side < 0 ? textWidth : side === 0 ? textWidth / 2 : 0);
    const left = textLeft - 10;
    const right = textLeft + textWidth + (measure.review > 0 ? 22 : 10);
    return { skill, measure, ratio, x, y, anchor, caption, percentage, value, left, right, vertex, mark: point(index, ratio * PLOT_SCALE) };
  });
  const padding = Math.ceil(Math.max(8, ...axes.map(({ left, right }) => Math.max(4 - left, right - 496))));
  return <section className={styles.radar} aria-label="技能记录概览">
    <div className={styles.radarHeading}><h2>材料支持分布</h2>
      {pages <= 1 && <span>{slice.length} 项技能 · 有证据支持 / 全部记录</span>}
      {pages > 1 && <div className={styles.radarPages}><button type="button" className="btn-secondary btn-compact" disabled={currentPage === 0} onClick={() => browseGroup(currentPage - 1)}>上一组</button><span>{currentPage + 1} / {pages} 组</span><button type="button" className="btn-secondary btn-compact" disabled={currentPage + 1 >= pages} onClick={() => browseGroup(currentPage + 1)}>下一组</button></div>}
    </div>

    {visible.length ? <svg className={styles.radarSvg} viewBox={`${-padding} -6 ${500 + 2 * padding} ${visible.length === 3 ? 365 : 462}`} role="group" aria-label="已加载的岗位要求记录中有证据支持的占比，选择技能">
      <g transform={`translate(250 225) scale(${PLOT_SCALE}) translate(-250 -225)`} aria-hidden="true">
        {RING_LEVELS.map(value => <circle key={value} cx="250" cy="225" r={112 * value / 100} fill="none" className={styles.radarRing} />)}
        {RING_LEVELS.map(value => {
          const vertices = visible.map((_, index) => {
            const { x, y } = point(index, value / 100);
            return `${x} ${y}`;
          });
          return <path key={value} d={`M ${vertices.join(" L ")} Z`} className={styles.radarGridPoly} vectorEffect="non-scaling-stroke" />;
        })}
        {visible.map(({ skill }, index) => {
          const end = point(index, 1);
          return <line key={skill.key} x1="250" y1="225" x2={end.x} y2={end.y} stroke="var(--border-subtle)" vectorEffect="non-scaling-stroke" />;
        })}
        <polygon points={area} fill="var(--radar-data)" fillOpacity={0.16} stroke="var(--radar-data)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </g>
      {axes.map(({ skill, measure: m, ratio, x, y, anchor, caption, percentage, value, left, right, vertex, mark }) => {
        const active = skill.key === selected;
        const support = `有证据支持 ${m.supported}/${m.total} 条`;
        return <g key={skill.key}>
          <g role="button" tabIndex={0} aria-pressed={active} aria-label={`${skill.name}，${support}，未评估 ${m.unassessed} 条，需复核 ${m.review} 条，按岗位要求记录统计，选择技能`} onClick={() => onSelect(skill.key)} onKeyDown={event => { if(event.key==="Enter" || event.key===" "){event.preventDefault();onSelect(skill.key);} }} className={styles.radarAxis}>
            <line x1={250 + (vertex.x - 250) * 0.1} y1={225 + (vertex.y - 225) * 0.1} x2={vertex.x} y2={vertex.y} stroke="transparent" strokeWidth={24} />
            {active && <line x1={250} y1={225} x2={vertex.x} y2={vertex.y} className={styles.activeAxis} />}
            <circle cx={mark.x} cy={mark.y} r={active ? 6.5 : 4.5} className={ratio === 0 ? styles.radarZeroPoint : styles.radarPoint}/>
            <title>{`${skill.name} · ${percentage} · ${m.supported}/${m.total} 条岗位要求记录有证据支持，未评估 ${m.unassessed} 条，需复核 ${m.review} 条`}</title>
            <rect x={left} y={y-24} width={right-left} height="48" rx="6" className={styles.radarAxisFrame}/>
            <rect x={left-2} y={y-26} width={right-left+4} height="52" rx="8" className={styles.radarAxisFocus} aria-hidden="true"/>
            <text x={x} y={y-4} textAnchor={anchor} className={styles.radarLabel}>{caption}</text>
            <text x={x} y={y+13} textAnchor={anchor} className={styles.radarValue}>{value}</text>
            {m.review > 0 && <text x={right-7} y={y-9} textAnchor="middle" className={styles.radarReview}>!</text>}
          </g>
        </g>;
      })}
    </svg> : slice.length > 0 && <ul className={styles.barRows}>
      {slice.map(({ skill, measure, ratio }) => <li key={skill.key}>
        <button type="button" className={styles.barRow}
          aria-pressed={skill.key === selected} onClick={() => onSelect(skill.key)}>
          <span className={styles.barName}>{skill.name}</span>
          <span aria-hidden="true" className={styles.barTrack}><i style={{ width: `${ratio * 100}%` }} /></span>
          <span className={styles.barValue}>{measure.supported} / {measure.total} <strong>{Math.round(ratio * 100)}%</strong></span>
          {(measure.unassessed > 0 || measure.review > 0) && <small>{measure.unassessed > 0 && `未评估 ${measure.unassessed} 条 `}{measure.review > 0 && `需复核 ${measure.review} 条`}</small>}
        </button>
      </li>)}
    </ul>}
    <div className={styles.chartFooter}>
      <p>{visible.length ? "选择技能查看依据。" : "按技能查看记录。"}图中比例反映材料覆盖情况，不代表熟练度。</p>
      <SkillRecordScope skill={slice.find(({ skill }) => skill.key === selected)?.skill} />
    </div>
  </section>;
}
