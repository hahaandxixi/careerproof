import { useEffect, useRef, useState } from "react";
import InterviewComparison from "@/components/InterviewComparison";
import { comparisonRows, type RecruitmentEntry } from "@/lib/recruitment";
import { RoundPicker } from "./RecruitmentDeskPanels";
import styles from "./RecruitmentDesk.module.css";

export default function RecruitmentDeskResults({ entries, checking }: {
  entries: RecruitmentEntry[];
  checking: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const rounds = [...new Set([1, ...entries.flatMap(entry => entry.rounds.map(round => round.roundNumber))])].sort((a, b) => a - b);
  const [round, setRound] = useState(1);
  const roundNumber = rounds.includes(round) ? round : 1;
  const [selected, setSelected] = useState(() => new Set(entries.map(entry => entry.applicationId)));
  const rows = comparisonRows(entries, selected, roundNumber);
  const all = rows.length === entries.length;
  const [presenting, setPresenting] = useState(false);

  useEffect(() => {
    if (checking) setPresenting(false);
    if (presenting && !checking) dialog.current?.showModal();
    else dialog.current?.close();
  }, [presenting, checking]);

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
      <div className={styles.resultTools}>
        <div className={styles.line}>
          <RoundPicker rounds={rounds} value={roundNumber} onChange={setRound} />
          <button type="button" className="btn btn-compact" disabled={!rows.length} onClick={() => setPresenting(true)}>
            深色演示
          </button>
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
      </div>
      <div className={styles.comparison}><InterviewComparison entries={rows} roundNumber={roundNumber} /></div>
      <dialog ref={dialog} aria-label="面试结果演示" className={styles.presentation} onClose={() => setPresenting(false)}>
        {presenting && !checking && (
          <>
            <header className={styles.line}>
              <strong>面试结果</strong>
              <button className="btn-secondary btn-compact" type="button" onClick={() => setPresenting(false)}>退出演示</button>
            </header>
            <InterviewComparison entries={rows} roundNumber={roundNumber} />
          </>
        )}
      </dialog>
    </div>
  );
}
