import { useState } from "react";
import InterviewComparison from "@/components/InterviewComparison";
import { comparisonRows, type RecruitmentEntry } from "@/lib/recruitment";
import { RoundPicker } from "./RecruitmentDeskPanels";
import styles from "./RecruitmentDesk.module.css";

export default function RecruitmentDeskResults({ entries }: { entries: RecruitmentEntry[] }) {
  const rounds = [...new Set([1, ...entries.flatMap(entry => entry.rounds.map(round => round.roundNumber))])].sort((a, b) => a - b);
  const [round, setRound] = useState(1);
  const roundNumber = rounds.includes(round) ? round : 1;
  const [selected, setSelected] = useState(() => new Set(entries.map(entry => entry.applicationId)));
  const rows = comparisonRows(entries, selected, roundNumber);
  const all = rows.length === entries.length;

  function toggle(id: string) {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className={styles.stack}>
      <div className={styles.line}>
        <RoundPicker rounds={rounds} value={roundNumber} onChange={setRound} />
      </div>
      <details className={styles.choose}>
        <summary>选择对比投递（已选 {rows.length} / {entries.length}）</summary>
        <button type="button" className="btn-ghost" onClick={() =>
          setSelected(new Set(all ? [] : entries.map(entry => entry.applicationId)))}>
          {all ? "清空选择" : "全选当前名单"}
        </button>
        <fieldset className={styles.checklist}>
          <legend className="sr-only">选择对比投递</legend>
          {entries.map(item =>
            <label className={styles.check} key={item.applicationId}>
              <input type="checkbox" checked={selected.has(item.applicationId)} onChange={() => toggle(item.applicationId)} />
              <span><strong>{item.name}</strong> · {item.jobTitle}</span>
            </label>,
          )}
        </fieldset>
      </details>
      <div className={styles.comparison}><InterviewComparison entries={rows} roundNumber={roundNumber} /></div>
    </div>
  );
}
