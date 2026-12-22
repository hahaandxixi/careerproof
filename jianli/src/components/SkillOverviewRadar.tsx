"use client";
import { useEffect, useState } from "react";
import { skillJobCount, skillRecordMeasure, type PanoramaSkill, type SkillJobMeasure } from "@/lib/skill-panorama";
import styles from "./SkillPanorama.module.css";

const RING_LEVELS = [25, 50, 75, 100];
const PLOT_SCALE = 1.58;
const AXES_PER_PAGE = 10;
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

/** Panorama objects carry the per-job measure; a hand-built skill still falls back
 * to the record measure so the overview never crashes on an incomplete object. */
const measureOf = (skill: PanoramaSkill) => skill.jobMeasure
  ?? { ...skillRecordMeasure(skill), jobs: skillJobCount(skill.contexts), omitted: 0 };

function scopeText({ total, supported }: SkillJobMeasure) {
  return supported
    ? `${total} 项要求中，有 ${supported} 项能从项目材料里看出来`
    : `${total} 项要求还需要对照项目材料看看`;
}

function pendingText({ unassessed, review }: SkillJobMeasure, separator: string) {
  return (unassessed ? `${separator}另有 ${unassessed} 项还没识别或核对` : "")
    + (review ? `${separator}需复核 ${review} 条` : "");
}

function historyText({ omitted }: SkillJobMeasure, separator: string) {
  return omitted ? `${separator}旧报告另有 ${omitted} 条，不计入占比` : "";
}

export function SkillRecordScope({ skill }: { skill?: PanoramaSkill }) {
  const measure = skill && measureOf(skill);
  return <details className={styles.radarHelp}>
    <summary style={{ overflowWrap: "anywhere" }}>统计范围 · {skill && measure && measure.ratio !== null
      ? `${skill.name} · ${measure.jobs} 个岗位 · ${scopeText(measure)}${pendingText(measure, " · ")}${historyText(measure, " · ")}`
      : "项目材料能说明哪些岗位要求？"}</summary>
    <p>这个比例只看项目材料能说明多少项岗位要求，不给你的能力打分。还没识别或核对的要求不算在内。切换筛选不会改变占比。</p>
    <p>每个岗位优先看标为“最新”的报告。没有标记，就看已加载的最新一份。旧报告可以在「查看依据」里找到。</p>
    <p>同名岗位分开算。同一项要求只算一次，同一技能有多项要求就分别算。技能名只合并已知别名和大小写、全半角、空格上的差别。</p>
  </details>;
}

export default function SkillOverviewRadar({ skills, selected, onSelect, onBrowseGroup }: {
  skills: PanoramaSkill[]; selected: string | null; onSelect(key: string): void; onBrowseGroup(): void;
}) {
  const [page, setPage] = useState(0);
  const assessed = skills.flatMap(skill => {
    const measure = measureOf(skill);
    return measure.ratio === null ? [] : [{ skill, measure, ratio: measure.ratio }];
  });
  const pages = Math.ceil(assessed.length / AXES_PER_PAGE);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const selectedPage = Math.floor(assessed.findIndex(({ skill }) => skill.key === selected) / AXES_PER_PAGE);
  useEffect(() => {
    if (selectedPage >= 0) setPage(selectedPage);
  }, [selected, selectedPage]);
  const browseGroup = (next: number) => { setPage(next); onBrowseGroup(); };
  const slice = assessed.slice(currentPage * AXES_PER_PAGE, (currentPage + 1) * AXES_PER_PAGE);
  const visible = slice.length >= 3 ? slice : [];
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
    const y = point(index, 1.91).y;
    const side = Math.abs(vertex.x - 250) < 1 ? 0 : Math.sign(vertex.x - 250);
    const x = vertex.x + side * 16;
    const anchor: "end" | "start" | "middle" = side < 0 ? "end" : side > 0 ? "start" : "middle";
    const caption = radarCaption(skill.name);
    const percentage = ratio === 0 ? "暂无充分依据" : `${Math.round(ratio * 100)}%`;
    const value = `${percentage} · ${measure.supported}/${measure.total}${measure.unassessed > 0 ? " · 另有未计入" : ""}`;
    const textWidth = Math.max(visualWidth(caption) * 14, visualWidth(value) * 11);
    const textLeft = x - (side < 0 ? textWidth : side === 0 ? textWidth / 2 : 0);
    const left = textLeft - 6;
    const right = textLeft + textWidth + (measure.review > 0 ? 16 : 6);
    return { skill, measure, ratio, x, y, anchor, caption, percentage, value, left, right, mark: point(index, ratio * PLOT_SCALE) };
  });
  const padding = Math.ceil(Math.max(8, ...axes.map(({ left, right }) => Math.max(4 - left, right - 496))));
  return <section className={styles.radar} aria-label="技能记录概览">
    <div className={styles.radarHeading}><h2>技能概览</h2>
      {pages > 1 && <div className={styles.radarPages}><button type="button" className="btn-secondary btn-compact" disabled={currentPage === 0} onClick={() => browseGroup(currentPage - 1)}>上一组</button><span>{currentPage + 1} / {pages} 组</span><button type="button" className="btn-secondary btn-compact" disabled={currentPage + 1 >= pages} onClick={() => browseGroup(currentPage + 1)}>下一组</button></div>}
    </div>
    <SkillRecordScope skill={slice.find(({ skill }) => skill.key === selected)?.skill} />
    {visible.length > 0 && <svg className={styles.radarSvg} viewBox={`${-padding} -12 ${500 + 2 * padding} ${visible.length === 3 ? 380 : 474}`} role="group" aria-label="已加载岗位当前报告要求中，项目里有依据的占比，选择技能">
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
      {axes.map(({ skill, measure: m, ratio, x, y, anchor, caption, percentage, value, left, right, mark }) => {
        const active = skill.key === selected;
        const support = `项目里有依据 ${m.supported}/${m.total} 条`;
        const pending = pendingText(m, "，");
        const history = historyText(m, "，");
        return <g key={skill.key}>
          <g role="button" tabIndex={0} aria-pressed={active} aria-label={`${skill.name}，${support}${pending}，按各岗位当前报告统计${history}，选择技能`} onClick={() => onSelect(skill.key)} onKeyDown={event => { if(event.key==="Enter" || event.key===" "){event.preventDefault();onSelect(skill.key);} }} className={styles.radarAxis}>
            <circle cx={mark.x} cy={mark.y} r={active ? 6.5 : 4.5} className={ratio === 0 ? styles.radarZeroPoint : styles.radarPoint}/>
            <title>{`${skill.name} · ${percentage} · ${scopeText(m)}${pending}${history}`}</title>
            <rect x={left} y={y-18} width={right-left} height="39" rx="6" className={styles.radarAxisFrame}/>
            <rect x={left-2} y={y-20} width={right-left+4} height="43" rx="8" className={styles.radarAxisFocus} aria-hidden="true"/>
            <text x={x} y={y-4} textAnchor={anchor} className={styles.radarLabel}>{caption}</text>
            <text x={x} y={y+13} textAnchor={anchor} className={styles.radarValue}>{value}</text>
            {m.review > 0 && <text x={right-7} y={y-9} textAnchor="middle" className={styles.radarReview}>!</text>}
          </g>
        </g>;
      })}
    </svg>}
    {slice.length > 0 && <ul aria-label="本组技能记录占比" className={visible.length ? `${styles.axisList} ${styles.withRadar}` : styles.axisList}>
      {slice.map(({ skill, measure, ratio }) => <li key={skill.key}>
        <button type="button" className="selection-toggle flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 text-left"
          aria-pressed={skill.key === selected} onClick={() => onSelect(skill.key)}>
          <span className={styles.skillName}>{skill.name}</span>
          <span className="text-sm tabular-nums">{ratio === 0 ? "暂无充分依据" : `${Math.round(ratio * 100)}%`} · 项目里有依据 {measure.supported}/{measure.total} 条
            {pendingText(measure, " · ")}{historyText(measure, " · ")}
          </span>
        </button>
      </li>)}
    </ul>}
  </section>;
}
