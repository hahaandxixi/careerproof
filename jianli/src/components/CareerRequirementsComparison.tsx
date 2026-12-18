"use client";

import { Fragment, useId, useState, type ReactNode, type Ref } from "react";
import type { JobRecommendation } from "@/lib/api/domain";
import { careerMissingRequirementLabel, careerRequirementRows } from "@/lib/career-plan-display";
import { verdictLabel } from "@/lib/verdict-display.js";
import styles from "./RecommendationResults.module.css";

function jobLabel(job: JobRecommendation) {
  return [job.companyName, job.jobTitle].filter(Boolean).join(" · ");
}

// Count only the first five ordered requirements, matching the overview.
// Legacy supportedCount may combine full and partial support.
export function supportSummary(job: JobRecommendation) {
  const core = job.requirements?.slice(0, 5);
  if (!core?.length) return job.assessedCount ? `已核对 ${job.assessedCount}/${job.requirementCount} 项要求` : "尚未核对";
  const supported = core.filter(item => item.ruleVerdict === "supported").length;
  return `项目里有依据 ${supported}/${core.length} 项${job.requirementCount > core.length ? "核心要求" : ""}`;
}

type Requirement = NonNullable<JobRecommendation["requirements"]>[number];

function Verdict({ item }: { item: Requirement }) {
  return <div className={styles.verdict} data-verdict={item.ruleVerdict}>
    {verdictLabel(item.ruleVerdict)}{!item.isRequired && <small>非必需</small>}
  </div>;
}

export function RecommendationRequirements({ job }: { job: JobRecommendation }) {
  const requirements = job.requirements ?? [];
  return <section className={styles.paper} aria-label="岗位要求">
    {requirements.map((item, index) => <div key={index} className={styles.requirementRow}>
      <strong>{item.skill}</strong><p>{item.text}</p><Verdict item={item} />
    </div>)}
    {!requirements.length ? <p className={styles.feedback}>本次推荐未提供岗位要求明细，可查看岗位原文。</p>
      : (job.requirementsTruncated || requirements.length < job.requirementCount)
        && <p className={styles.feedback}>本次推荐列出了 {job.requirementCount} 项要求中的 {requirements.length} 项。</p>}
  </section>;
}

export function RecommendationComparison({ jobs, citations, heading }: {
  jobs: JobRecommendation[]; citations: (job: JobRecommendation) => ReactNode; heading: Ref<HTMLHeadingElement>;
}) {
  const [filter, setFilter] = useState("全部");
  const rows = careerRequirementRows(jobs);
  // Shared skills can have different wording and verdicts. Keep all rows
  // for a skill in their original job column, including repeated requirements.
  const common = (row: typeof rows[number]) => jobs.every(job =>
    row.requirements.get(job.jobId)?.some(item => !!item.skill.trim()));
  const needsMaterial = (item: Requirement) => ["partial", "gap"].includes(item.ruleVerdict);
  const incomplete = rows.filter(row => [...row.requirements.values()].some(items => items.some(needsMaterial)));
  const shared = rows.filter(common);
  const visible = filter === "共有技能" ? shared : filter === "还需说明" ? incomplete : rows;
  return <>
    <header className={styles.heading}>
      <div>
        <h1 ref={heading} tabIndex={-1}>{jobs[0].jobTitle}</h1>
        <p className={styles.meta}>{jobs.length} 个同名岗位 · {shared.length} 项共有技能</p>
      </div>
      <div className={styles.filters} role="group" aria-label="筛选要求">
        {[["全部", rows.length], ["共有技能", shared.length], ["还需说明", incomplete.length]].map(([label, count]) =>
          <button type="button" key={label} aria-pressed={label === filter} onClick={() => setFilter(String(label))}>{label} {count}</button>)}
      </div>
    </header>
    <div className={styles.paper} role="region" aria-label="同名岗位要求对比" tabIndex={0}>
      <table className={styles.matrix} style={{ minWidth: 142 + jobs.length * 290 }}>
        <thead><tr><th scope="col">岗位要求</th>{jobs.map(job =>
          <th key={job.jobId} scope="col" data-job-id={job.jobId}>
            <div className={styles.employer}>
              <div><strong>{job.companyName || job.jobTitle}</strong><p className={styles.meta}>{supportSummary(job)}</p></div>
              {citations(job)}
            </div>
          </th>)}</tr></thead>
        <tbody>{visible.map(row =>
          <tr key={row.key} data-different={!common(row)}>
            <th scope="row">{row.label}</th>
            {jobs.map(job => {
              const items = row.requirements.get(job.jobId);
              const shown = filter === "还需说明" ? items?.filter(needsMaterial) : items;
              return <td key={job.jobId}>{shown?.length ? shown.map((item, index) =>
                <div key={index} className={styles.judgment}>
                  <Verdict item={item} /><p>{item.text}</p>
                </div>) : <span className={styles.meta}>{items ? "—" : careerMissingRequirementLabel(job)}</span>}</td>;
            })}
          </tr>)}
        </tbody>
      </table>
      {!visible.length && <p className={styles.feedback} role="status">本次推荐中没有符合筛选条件的要求。</p>}
    </div>
    <p className={styles.meta}>{filter === "还需说明" && "「—」表示已筛去其他判断。"}「明细未列」表示本次推荐里没有这项记录。</p>
  </>;
}

export default function CareerRequirementsComparison({ jobs }: { jobs: JobRecommendation[] }) {
  const [selected, setSelected] = useState<{ row: string; jobId: string } | null>(null);
  const id = useId();
  const rows = careerRequirementRows(jobs);
  if (!rows.length) return <p className="career-comparison-note">这份规划没有可对照的岗位要求明细。</p>;

  const groups = [
    { title: "各岗位明细", rows: rows.filter(row => !row.shared) },
    { title: "相同要求与判断", rows: rows.filter(row => row.shared) },
  ].filter(group => group.rows.length > 0);
  return <div className="career-matrix-scroll" style={{ containerType: "inline-size" }} role="region" aria-label="岗位要求对照表" tabIndex={0}>
    <table className="career-matrix" style={{ minWidth: 148 + jobs.length * 164 }}>
      <caption className="sr-only">按技能查看各岗位保存的要求与规则判断</caption>
      <thead><tr><th scope="col">技能</th>{jobs.map(job => <th scope="col" key={job.jobId}>{jobLabel(job)}</th>)}</tr></thead>
      {groups.map(group => <tbody key={group.title}>
        {groups.length > 1 && <tr className="career-matrix-group"><th scope="rowgroup" colSpan={jobs.length + 1}>{group.title}</th></tr>}
        {group.rows.map((row, index) => {
          const active = selected?.row === row.key ? jobs.find(job => job.jobId === selected.jobId) : undefined;
          const activeItems = active && row.requirements.get(active.jobId);
          const detailId = `${id}-${row.shared ? "common" : "different"}-${index}`;
          return <Fragment key={row.key}>
            <tr><th scope="row">{row.label}{row.sameJudgments && <small className="career-matrix-note">要求不同</small>}</th>{jobs.map(job => {
              const items = row.requirements.get(job.jobId);
              if (!items) return <td className="career-matrix-empty" key={job.jobId}>{careerMissingRequirementLabel(job)}</td>;
              const labels = Array.from(new Set(items.map(item => verdictLabel(item.ruleVerdict))));
              const verdict = items.every(item => item.ruleVerdict === items[0].ruleVerdict) ? items[0].ruleVerdict : undefined;
              const open = active?.jobId === job.jobId;
              return <td key={job.jobId}><button type="button" className="career-matrix-cell" data-verdict={verdict} aria-expanded={open}
                aria-controls={open ? detailId : undefined}
                aria-label={`${jobLabel(job)} · ${row.label} · ${items.length} 项，${labels.join("、")}`}
                onClick={() => setSelected(open ? null : { row: row.key, jobId: job.jobId })}>
                <span>{labels.join("、")}</span>
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                {items.length > 1 && <small>{items.length} 项要求</small>}
              </button></td>;
            })}</tr>
            {active && activeItems && <tr className="career-matrix-detail"><td colSpan={jobs.length + 1}>
              <section id={detailId} style={{ position: "sticky", insetInlineStart: 12, inlineSize: "min(100%, calc(100cqw - 24px))", overflowWrap: "anywhere" }}
                aria-label={`${jobLabel(active)} · ${row.label}要求明细`}>
                <h4>{jobLabel(active)} · {row.label}</h4>
                <ol>{activeItems.map((item, itemIndex) => <li key={itemIndex}>
                  <p>{item.text}</p>
                  <small>{verdictLabel(item.ruleVerdict)} · 权重 {item.weight} · {item.isRequired ? "必需" : "非必需"}</small>
                </li>)}</ol>
              </section>
            </td></tr>}
          </Fragment>;
        })}
      </tbody>)}
    </table>
  </div>;
}
