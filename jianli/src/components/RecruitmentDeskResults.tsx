import { useState, type ReactNode } from "react";
import InterviewComparison from "@/components/InterviewComparison";
import { comparisonRows, type RecruitmentEntry } from "@/lib/recruitment";
import { RoundPicker } from "./RecruitmentDeskPanels";
import styles from "./RecruitmentDesk.module.css";
import ux from "./RecruitmentDeskUx.module.css";

type ResultsProps = {
  entries: RecruitmentEntry[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  renderFollowup?: (entry: RecruitmentEntry) => ReactNode;
  busy?: boolean;
};

export default function RecruitmentDeskResults({ entries: roster, selectedId, onSelect, renderFollowup, busy }: ResultsProps) {
  const entries = roster.filter(entry => !entry.managedByAnotherHr && !entry.awaitingHrClaim);
  const [round, setRound] = useState(1);
  const primary = entries.find(entry => entry.applicationId === selectedId) ?? entries[0];
  const primaryId = primary?.applicationId ?? "";
  const [comparing, setComparing] = useState(false);
  const [others, setOthers] = useState<Set<string>>(() => new Set());
  const otherEntries = entries.filter(entry => entry.applicationId !== primaryId);
  const selectedOthers = new Set([...others].filter(id => otherEntries.some(entry => entry.applicationId === id)));
  const shown = entries.filter(entry => entry.applicationId === primaryId || (comparing && selectedOthers.has(entry.applicationId)));
  const rounds = [...new Set(shown.flatMap(entry => entry.rounds.map(item => item.roundNumber)))].sort((a, b) => a - b);
  const roundNumber = rounds.includes(round) ? round : (rounds[0] ?? 1);
  const singleRows = comparisonRows(entries, new Set(primaryId ? [primaryId] : []), roundNumber);
  const compareRows = comparisonRows(entries, new Set(primaryId ? [primaryId, ...selectedOthers] : [...selectedOthers]), roundNumber);

  if (!primary) return <p className={styles.empty} role="status">
    本页没有你可查看的面试结果。<a href="/recruitment?team=1#preview" className="action-link">查看团队进度</a>
  </p>;

  function toggle(id: string) {
    setOthers(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function startCompare() {
    setOthers(new Set());
    setComparing(true);
  }

  function exitCompare() {
    setOthers(new Set());
    setComparing(false);
  }

  return (
    <div className={styles.stack}>
      <div className={styles.line}>
        {entries.length > 1 && onSelect && <label>
          <span className="sr-only">查看候选人结果</span>
          <select className="field" disabled={busy} value={primaryId} onChange={event => {
            exitCompare();
            onSelect(event.target.value);
          }}>
            {entries.map(item => <option key={item.applicationId} value={item.applicationId}>
              {item.name} · {item.jobTitle}
            </option>)}
          </select>
        </label>}
        {rounds.length > 1 && <RoundPicker rounds={rounds} value={roundNumber} onChange={setRound} />}
        {entries.length > 1 && !comparing && (
          <button type="button" className="btn-secondary" disabled={busy} onClick={startCompare}>对比其他投递</button>
        )}
      </div>
      {comparing ? (
        <>
          <section className={ux.comparePanel} aria-label="选择对比投递">
            <div className={ux.compareHead}>
              <h2 className={ux.compareTitle}>候选人对比</h2>
              <button type="button" className="btn-ghost" onClick={exitCompare}>返回单人结果</button>
            </div>
            <p className={ux.hint} role="status">
              已选 {compareRows.length} / {entries.length}{compareRows.length === 1 && " · 请选择另一位候选人"}
            </p>
            {primary && (
              <div className={ux.primaryRow}>
                <div className={ux.itemText}>
                  <strong>{primary.name} · {primary.jobTitle}</strong>
                  <span className={ux.currentBadge}>当前候选人</span>
                </div>
              </div>
            )}
            <fieldset className={ux.list}>
              <legend className="sr-only">选择其他对比投递</legend>
              {otherEntries.map(item => {
                const checked = selectedOthers.has(item.applicationId);
                return (
                  <label className={ux.item} data-selected={checked} key={item.applicationId}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(item.applicationId)} />
                    <span className={ux.itemText}>
                      <strong>{item.name}</strong>
                      <span>{item.jobTitle}</span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
          </section>
          {compareRows.length > 1 && (
            <div className={styles.comparison}><InterviewComparison entries={compareRows} roundNumber={roundNumber} /></div>
          )}
        </>
      ) : (
        <>
          {primary.rounds.length > 0 && <details key={`${primaryId}-${roundNumber}`}
            className={`${styles.comparison} ${styles.choose}`} aria-label="单人面试结果">
            <summary>内部评估 · 仅企业可见</summary>
            <InterviewComparison entries={singleRows} roundNumber={roundNumber} single />
          </details>}
          {renderFollowup?.(primary)}
        </>
      )}
    </div>
  );
}
