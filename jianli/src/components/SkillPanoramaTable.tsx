import Link from "next/link";
import { applicantRequirementLabel } from "@/lib/report-workspace";
import { plainRequirementTitle } from "@/lib/applicant-brief";
import { SKILL_MATERIAL_LABELS, type skillMaterialRows, type SkillContext } from "@/lib/skill-panorama";
import styles from "./SkillPanorama.module.css";

type Summary = ReturnType<typeof skillMaterialRows>;
type Row = Summary["rows"][number];
const indicators = ["missing", "partial", "supported"] as const;
const symbols = { missing: "✕", partial: "△", supported: "✓", review: "?" };
const icons: Record<string, string> = {
  "编程语言": "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
  "数据与存储": "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0",
  "框架与应用": "m14 2-11 12h8l-1 8 11-13h-8z",
  "工程与协作": "M4 4h16v16H4zM8 12l3 3 5-6",
  other: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
};

function diagnosis({ contexts, status, pending, review }: Row) {
  const { item } = contexts[0];
  if (status === "review") return applicantRequirementLabel(item, false);
  if (pending.length) {
    const gap = item.evidenceLevelGap?.trim();
    if (gap && gap.length <= 32) return gap;
    if (item.verdict === "claimed_only") return "简历提过，项目里还需补充例子";
    return applicantRequirementLabel(item) + " · " + plainRequirementTitle(item.requirementTitle);
  }
  return contexts.length - review > 1 ? contexts.length + " 条要求均有材料依据" : "材料支持 · " + plainRequirementTitle(item.requirementTitle);
}

function SupportBar({ row }: { row: Row }) {
  const { status, score, unrecorded, review } = row;
  const percent = score === null ? null : Number(score.toFixed(1)) + "%";
  return <div className={styles.barCell}>
    <div className={styles.barTrack} data-empty={percent === null || undefined} data-zero={score === 0 || undefined}>
      {percent && <span className={styles.barFill} style={{ width: percent }} />}
      <span className={styles.barValue} data-inside={score !== null && score >= 40 || undefined}
        style={score !== null && score >= 40 ? { width: percent! } : undefined}>{percent ?? "未记录"}</span>
    </div>
    <span className={styles.barStatus}>{SKILL_MATERIAL_LABELS[status]}</span>
    {percent && (unrecorded > 0 || review > 0) && <small>
      {[unrecorded > 0 && unrecorded + " 条未记录", review > 0 && review + " 条待核对"].filter(Boolean).join(" · ")}，未计入
    </small>}
  </div>;
}

type TableProps = {
  summary: Summary;
  labels: Map<string, string>;
  onEvidence(key: string): void;
  supplementLink(context: SkillContext): { href: string; onNavigate(): void };
};

export default function SkillPanoramaTable({ summary, labels, onEvidence, supplementLink }: TableProps) {
  const { rows, priority, rawReports } = summary;
  const reviews = rows.filter(row => row.status === "review").length;
  if (!rows.length) return <p className={styles.noRecords}>当前报告没有标注技能。可以在下方查看已保存的要求。</p>;
  const priorityHint = priority && <>
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <circle cx="11" cy="13" r="9"/><circle cx="11" cy="13" r="5"/><path d="M11 13 21 3m-1 0h-4v4h4z"/>
    </svg>
    <span>优先补充 <b>{priority.skill.name}</b> · {priority.pendingJobs} 个岗位的 {priority.pending.length} 条要求待完善</span>
  </>;
  return <section aria-labelledby="skill-material-heading" className={styles.materialSummary}>
    <h2 id="skill-material-heading">技能体检总览</h2>
    <div className={styles.materialOverview}>
      <div className={styles.indicators}>
        {indicators.map(status => <span key={status} data-tone={status}>{SKILL_MATERIAL_LABELS[status]}
          <b>{rows.filter(row => row.status === status).length} 项</b>
        </span>)}
        {reviews > 0 && <small>另有 {reviews} 项待核对</small>}
      </div>
      {priority && (priority.pending.length === 1
        ? <Link className={styles.priority} {...supplementLink(priority.pending[0])}>{priorityHint}</Link>
        : <button type="button" className={styles.priority} onClick={() => onEvidence(priority.skill.key)}
          aria-haspopup="dialog" aria-controls="skill-evidence-drawer">{priorityHint}</button>)}
    </div>
    <table className={styles.materialTable} aria-label="各岗位最新报告的技能与材料" aria-describedby="support-scope">
      <thead><tr>
        <th scope="col">技能 / 关联岗位</th>
        <th scope="col">证据支持度（0% – 100%）
          <span aria-hidden="true" className={styles.scale}>{[0, 25, 50, 75, 100].map(value => <span key={value}>{value}%</span>)}</span>
        </th>
        <th scope="col">材料诊断</th>
        <th scope="col">行动建议</th>
      </tr></thead>
      <tbody>{rows.map(row => {
        const { skill, jobs, pending, status } = row;
        const direct = pending.length === 1 ? supplementLink(pending[0]) : null;
        const titles = jobs.map(job => labels.get(job.jobId)).join("、");
        const scope = jobs.length === 1 ? titles : jobs.length + " 岗共同";
        return <tr key={skill.key} data-tone={status}>
          <th scope="row">
            <div className={styles.rowAction}>
              <button type="button" className={styles.rowEvidence} id={"skill-table-" + encodeURIComponent(skill.key)}
                aria-label={skill.name + "，" + titles + "，查看材料依据"} onClick={() => onEvidence(skill.key)}
                aria-haspopup="dialog" aria-controls="skill-evidence-drawer">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={icons[skill.category] ?? icons.other} /></svg>
              </button>
              {direct ? <Link {...direct} className={styles.skillJump} aria-label={skill.name + "，去补充材料"}>
                <strong>{skill.name}</strong>
              </Link> : <strong>{skill.name}</strong>}
              <small title={titles}>{scope}</small>
            </div>
          </th>
          <td><SupportBar row={row} /></td>
          <td><div className={styles.diagnosis}><b aria-hidden="true">{symbols[status]}</b><span>{diagnosis(row)}</span></div></td>
          <td>{direct ? <Link className={styles.rowSupplement} aria-label={"补充 " + skill.name + " 材料"}
              {...direct}>＋ 补充材料</Link>
            : pending.length > 1 ? <button type="button" className={styles.rowSupplement}
              aria-label={"选择要补充的 " + skill.name + " 要求"} onClick={() => onEvidence(skill.key)}
              aria-haspopup="dialog" aria-controls="skill-evidence-drawer">＋ 选择{row.pendingJobs > 1 ? "岗位" : "要求"}</button>
            : <span className={styles.showSources}>{status === "review" ? "核对原文" : "查看依据"}</span>}</td>
        </tr>;
      })}</tbody>
    </table>
    <div className={styles.supportScope}>
      <p id="support-scope">百分比只反映材料提供了多少依据。点整行看出处。</p>
      <details>
        <summary>怎么算的？</summary>
        <p>取各岗位最新报告，先在岗位内平均，再按岗位平均。未记录或待核对的要求不计入。</p>
        {rawReports > 0 && <p>其中 {rawReports} 份报告未确认换算上限，沿用原始分值。</p>}
      </details>
    </div>
  </section>;
}
