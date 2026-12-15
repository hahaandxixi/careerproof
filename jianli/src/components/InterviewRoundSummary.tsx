import { scoreLabels, scoreValid } from "@/lib/recruitment";
import styles from "./InterviewRoundSummary.module.css";

export interface InterviewRoundSummaryProps {
  ratings: readonly (readonly number[])[];
  labels: readonly string[];
  roundNumber: number;
}

type ScoreRow = readonly [number, number, number, number];

export function isScoreRow(row: unknown): row is ScoreRow {
  // Read each required index. Array.every on a sparse score array skips missing values.
  return Array.isArray(row) && row.length === scoreLabels.length &&
    scoreLabels.every((_, index) => scoreValid(row[index]));
}

export default function InterviewRoundSummary({
  ratings,
  labels,
  roundNumber,
}: InterviewRoundSummaryProps) {
  const rows = ratings.filter(isScoreRow);
  const count = rows.length;

  return (
    <section className={styles.summary} aria-label={`第 ${roundNumber} 轮面试评分总览`}>
      <div className={styles.scope}>
        <p>
          {count === 0 ? "本轮暂无完整提交的评分。" : `${count} 份投递已提交完整评分。`}
          零分有效，未评分不计入统计。
        </p>
        {count > 1 && (
          <div className={styles.legend} aria-hidden="true">
            <span>均分</span><span>最低分至最高分</span>
          </div>
        )}
      </div>
      {count > 1 && (
        <dl className={styles.grid}>
          {scoreLabels.map((fallback, index) => {
            let sum = 0, min = 100, max = 0;
            for (const row of rows) {
              const score = row[index];
              sum += score;
              min = Math.min(min, score);
              max = Math.max(max, score);
            }
            const mean = sum / count;
            const meanText = (Math.round(sum * 10 / count) / 10).toFixed(1);

            return (
              <div className={styles.item} key={fallback}>
                <dt>{labels[index] ?? fallback}</dt>
                <dd>
                  <span className={styles.values}>
                    <strong><span className="sr-only">均分 </span>{meanText}</strong>
                    <span><span className="sr-only">最低分至最高分 </span>{min}–{max}</span>
                  </span>
                  <span className={styles.axis} aria-hidden="true">
                    <span className={styles.rangeBar} style={{ left: `${min}%`, width: `${max - min}%` }} />
                    <span className={styles.dot} style={{ left: `${mean}%` }} />
                  </span>
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}
