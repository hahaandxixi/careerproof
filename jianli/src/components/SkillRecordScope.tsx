import type { PanoramaSkill } from "@/lib/skill-panorama";
import styles from "./SkillPanorama.module.css";

export default function SkillRecordScope({ skill }: { skill?: PanoramaSkill }) {
  const counts = skill?.jobMeasure;
  return <details className={styles.recordScope}>
    <summary>统计范围{skill && counts && <>
      {" · "}{skill.name}
      {counts.jobs > 0 && ` · 当前 ${counts.jobs} 个岗位`}
      {counts.total > 0 && ` · ${counts.total} 项要求 · 项目里有依据 ${counts.supported} 项`}
      {counts.unassessed > 0 && ` · 未识别或未核对 ${counts.unassessed} 条`}
      {counts.review > 0 && ` · 需复核 ${counts.review} 条`}
      {counts.omitted > 0 && ` · 旧报告另有 ${counts.omitted} 条`}
    </>}</summary>
    <p>当前记录优先看标为“最新”的报告。没有标记时，取每个岗位已加载的最新一份。同名岗位分开统计。</p>
    <p>下方各状态条数包含已加载的旧报告，每份报告的同一项要求只算一次。筛选只改变显示的技能和依据，不改变原始条数，也不给你的能力打分。</p>
  </details>;
}
