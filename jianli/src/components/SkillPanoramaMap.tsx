import Link from "next/link";
import { useState } from "react";
import { reportVersionHref, skillEvidenceReturnHref } from "@/lib/report-navigation";
import { applicantRequirementLabel } from "@/lib/report-workspace";
import { effectiveReportStatus } from "@/lib/evidence-workspace";
import { skillEvidence } from "@/lib/skill-evidence";
import { sourceRelativePath } from "@/lib/source-label";
import {
  type compareJobSkills, type PanoramaState, type SkillContext,
} from "@/lib/skill-panorama";
import styles from "./SkillPanoramaMap.module.css";

type Job = PanoramaState["reports"][number];
type Comparison = ReturnType<typeof compareJobSkills>;
type Props = Comparison & {
  left: Job; right?: Job; labels: Map<string, string>; restore: URLSearchParams; pages: number; missing: number;
};
const pageSize = 6;
const drawings: Record<string, string> = {
  "编程语言": "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  "数据与存储": "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0",
  "框架与应用": "m14 2-11 12h8l-1 8 11-13h-8z",
  "工程与协作": "M4 4h16v16H4zM8 12l3 3 5-6",
  chart: "M3 21V10h4v11zm7 0V3h4v18zm7 0V7h4v14z",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
};

function Icon({ name }: { name: string }) {
  return <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={drawings[name] ?? drawings.layers} /></svg>;
}

function Evidence({ context }: { context: SkillContext }) {
  const { first, rows, unavailable } = skillEvidence(context);
  const { item } = context;
  const status = effectiveReportStatus(item);
  return <div className={styles.evidence}>
    <span className={styles.tag} data-status={status}>{applicantRequirementLabel(item)}</span>
    {item.requirementTitle && item.requirementTitle !== item.skill && <p>{item.requirementTitle}</p>}
    <h3>材料依据</h3>
    {first ? <>
      <p>{first.reference && "参考材料 · "}{sourceRelativePath(first.source)} · 第 {first.source.lineStart}
        {first.source.lineEnd !== first.source.lineStart && "–" + first.source.lineEnd} 行</p>
      {first.partial && <small>原文不完整，查看原报告核对。</small>}
      {rows.length > 1 && <small>共 {rows.length} 处，详见报告。</small>}
    </> : <p>{[...unavailable.keys()].join("、") || (status === "claimed_only" ? "简历提过，项目里还缺少例子。" : "报告未列出可查看的原文。")}</p>}
  </div>;
}

export default function SkillPanoramaMap({ left, right, labels, shared, onlyA, onlyB, restore, pages, missing }: Props) {
  const [choice, setChoice] = useState<string>();
  const [hover, setHover] = useState<string>();
  const rows = [...shared, ...onlyA, ...onlyB];
  if (!rows.length) return null;
  // A saved requirement belongs to exactly one report. Skill names alone can be ambiguous.
  const matches = (context: SkillContext) => choice !== undefined ? choice === context.key
    : context.reportId === restore.get("report") && context.item.requirementId === restore.get("requirement");
  const index = rows.findIndex(row => row.a.some(matches) || row.b.some(matches));
  const center = Math.floor((Math.min(pageSize, rows.length) - 1) / 2);
  const active = index < 0 ? Math.min(center, (shared.length || rows.length) - 1) : index;
  const start = Math.floor(active / pageSize) * pageSize;
  const visible = rows.slice(start, start + pageSize);
  const { skill, a, b } = rows[active];
  const contexts = [...a, ...b];
  const context = contexts.find(matches) ?? contexts[0];
  const select = (n: number) => setChoice((rows[n].a[0] ?? rows[n].b[0]).key);
  const origin = skillEvidenceReturnHref(new URLSearchParams({ action: "map", left: left.id, right: right?.id ?? "",
    report: context.reportId, requirement: context.item.requirementId, pages: String(pages) }));
  const reportLink = (id: string, req?: string) => ({
    href: reportVersionHref(encodeURIComponent(id), origin, req ? "#requirement-" + encodeURIComponent(req) : ""),
    onNavigate: () => { if (origin) window.history.replaceState(window.history.state, "", origin); },
  });
  const exclusive = onlyA.length + onlyB.length;
  const job = (report: Job, side: "left" | "right", count: number) =>
    <Link className={styles.job} data-side={side} {...reportLink(report.id)} title={labels.get(report.jobId)}>
      <Icon name={side === "left" ? "chart" : "layers"} />
      <strong>{labels.get(report.jobId)}</strong><span>{count} 项技能</span>
    </Link>;
  return <section className={styles.map} aria-label="岗位与技能">
    <div className={styles.main}>
      <header><h2>{right ? `两岗有 ${shared.length} 项共同技能` : `报告列出 ${rows.length} 项技能`}</h2>
        {right && exclusive > 0 && <span>{exclusive === 1
          ? `${(onlyA[0] ?? onlyB[0]).skill.name} 仅见于 ${labels.get(onlyA.length ? left.jobId : right.jobId)}`
          : `另有 ${exclusive} 项仅见于其中一岗`}</span>}
      </header>
      <div className={styles.graph} data-single={!right || undefined}>
        <svg className={styles.lines} aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
          {visible.map((row, i) => {
            const y = 100 * (i + .5) / visible.length;
            return <g key={row.skill.key} data-active={(hover ?? skill.key) === row.skill.key}>
              {!!row.a.length && <path stroke="var(--status-success)" vectorEffect="non-scaling-stroke" d={`M13 50 C30 50 26 ${y} ${right ? 50 : 68} ${y}`} />}
              {!!row.b.length && <path stroke="var(--tone-blue-edge)" vectorEffect="non-scaling-stroke" d={`M87 50 C70 50 74 ${y} 50 ${y}`} />}
            </g>;
          })}
        </svg>
        {job(left, "left", shared.length + onlyA.length)}
        <div className={styles.nodes} role="group" aria-label="选择技能" onMouseLeave={() => setHover(undefined)}>
          {visible.map((row, i) => <button key={row.skill.key} type="button" aria-pressed={row.skill.key === skill.key}
            onMouseEnter={() => setHover(row.skill.key)} onMouseLeave={() => setHover(undefined)}
            onClick={() => select(start + i)} onKeyDown={event => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const list = event.currentTarget.parentElement!;
              const next = (start + i + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
              setHover(undefined);
              select(next);
              requestAnimationFrame(() => list.querySelectorAll("button")[next % pageSize]?.focus());
            }}><Icon name={row.skill.category} /><span title={row.skill.name}>{row.skill.name}</span></button>)}
        </div>
        {right && job(right, "right", shared.length + onlyB.length)}
      </div>
      {rows.length > pageSize && <div className={styles.pager}>
        <button type="button" disabled={!start} onClick={() => select(start - pageSize)}>上一组</button>
        <span>{start + 1}–{start + visible.length} 项 / 共 {rows.length} 项</span>
        <button type="button" disabled={start + pageSize >= rows.length} onClick={() => select(start + pageSize)}>下一组</button>
      </div>}
      <p>点技能看依据，点岗位看报告。{missing > 0 && `另有 ${missing} 条要求未标注技能。`}</p>
    </div>
    <aside aria-live="polite" className={styles.detail}>
      <h2><Icon name={skill.category} />{skill.name}</h2>
      {contexts.length > 1 && <div className={styles.switcher} role="group" aria-label="按岗位查看依据">
        {contexts.map(entry => {
          const group = entry.jobId === left.jobId ? a : b;
          return <button type="button" key={entry.key} aria-pressed={entry.key === context.key} onClick={() => setChoice(entry.key)}>
            {labels.get(entry.jobId)}{group.length > 1 && ` · 第 ${group.indexOf(entry) + 1} 条`}</button>;
        })}
      </div>}
      <Evidence context={context} />
      <h3>查看对应报告</h3>
      {[a, b].map(group => {
        if (!group.length) return null;
        const entry = group.find(record => record.key === context.key) ?? group[0];
        return <Link key={entry.reportId} {...reportLink(entry.reportId, entry.item.requirementId)}>
          {labels.get(entry.jobId)}<span aria-hidden="true">↗</span></Link>;
      })}
    </aside>
  </section>;
}
