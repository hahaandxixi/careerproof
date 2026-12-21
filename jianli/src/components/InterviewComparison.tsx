import type { TeamRatings } from "@/lib/scheduling";
import { HrReviewResult, RatingResults } from "./InterviewRatings";
import { scoreLabels, type HrReview } from "@/lib/recruitment";
import styles from "./InterviewComparison.module.css";
import InterviewRoundSummary, { isScoreRow } from "./InterviewRoundSummary";

export type InterviewComparisonEntry = {
  applicationId: string;
  name: string;
  jobTitle: string;
  status: "not_scheduled" | "pending" | "draft" | "submitted" | "cancelled";
  stage: string;
  scores: number[] | null;
  ratings?: TeamRatings | null;
  hrReview?: HrReview;
};

type InterviewComparisonProps = {
  entries: InterviewComparisonEntry[];
  roundNumber: number;
  single?: boolean;
};

function ScoreCell({ entry, single }: { entry: InterviewComparisonEntry; single?: boolean }) {
  switch (entry.status) {
    case "not_scheduled":
      return <p className={styles.stateNote}>尚未安排面试，暂无评分。</p>;
    case "pending":
      return <p className={styles.stateNote}>暂无已提交的评分。</p>;
    case "draft":
      return (
        <p className={styles.stateNote} data-tone="draft">
          {single ? "评分尚未完成。" : "评分尚未完成，暂不计入对比。"}
        </p>
      );
    case "cancelled":
      return (
        <p className={styles.stateNote} data-tone="cancelled">
          {single ? "面试已取消。" : "面试已取消，评分不参与本轮对比。"}
        </p>
      );
    case "submitted":
      break;
    default:
      return null;
  }

  if (entry.ratings) return <RatingResults ratings={entry.ratings} compact={!single} />;
  if (entry.hrReview) return <HrReviewResult review={entry.hrReview} compact={!single} />;
  const scores = entry.scores;
  if (!isScoreRow(scores)) {
    return (
      <p className={styles.stateNote} data-tone="missing">
        {entry.scores === null
          ? "已提交，但缺少评分数据，不显示任何数值。"
          : "已提交，但评分不完整（需 4 项 0–100 的有效分数），不显示任何数值。"}
      </p>
    );
  }

  return (
    <ul className={styles.bars}>
      {scoreLabels.map((axis, index) => {
        const value = scores[index];
        return (
          <li className={styles.barRow} key={axis}>
            <span className={styles.barLabel}>{axis}</span>
            <span className={styles.barTrack} aria-hidden="true">
              <span
                className={styles.barFill}
                data-axis={index + 1}
                style={{ width: `${value}%` }}
              />
            </span>
            <span className={styles.barValue}>{value}</span>
          </li>
        );
      })}
    </ul>
  );
}

export default function InterviewComparison({
  entries,
  roundNumber,
  single = false,
}: InterviewComparisonProps) {
  const count = entries.length;
  const ratings = entries.flatMap(({ status, scores }) =>
    status === "submitted" && isScoreRow(scores) ? [scores] : [],
  );

  return (
    <section
      className={styles.panel}
      aria-label={single ? "个人面试评价" : `第 ${roundNumber} 轮面试候选人对比`}
    >
      <div className={styles.head}>
        <h2 className={styles.title}>
          {single ? `第 ${roundNumber} 轮 · 面试结果` : `第 ${roundNumber} 轮 · 已选 ${count} 份投递`}
        </h2>
        {!single && count > 0 && !entries.some(entry => entry.ratings || entry.hrReview) && <InterviewRoundSummary ratings={ratings} labels={scoreLabels} roundNumber={roundNumber} />}
      </div>

      {count === 0 ? (
        <div className={styles.empty}>
          <p className={styles.emptyTitle}>本轮尚未选择投递</p>
          <p className={styles.emptyBody}>
            选择投递后，可查看对应岗位、面试状态和已提交的各项评分。
          </p>
        </div>
      ) : (
        <>
          <p className={styles.scrollHint}>小屏可横向滑动查看完整评分。</p>
          <div
            className={styles.scroller}
            role="region"
            aria-label={`第 ${roundNumber} 轮评分表`}
            tabIndex={0}
          >
            <table className={styles.table}>
              {!single && <caption className={styles.caption}>
                第 {roundNumber} 轮共 {count} 份投递，按岗位分别展示完整评分。
              </caption>}
              <thead>
                <tr>
                  <th scope="col">候选人</th>
                  <th scope="col">岗位与状态</th>
                  <th scope="col">面试评价</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr
                    className={styles.row}
                    data-status={entry.status}
                    key={entry.applicationId}
                  >
                    <th scope="row" className={styles.nameCell}>
                      <span className={styles.name}>{entry.name}</span>
                    </th>
                    <td className={styles.jobCell}>
                      <span className={styles.jobTitle}>{entry.jobTitle}</span>
                      <span className={styles.chip} data-status={entry.status}>
                        {entry.stage}
                      </span>
                    </td>
                    <td className={styles.scoreCell}>
                      <ScoreCell entry={entry} single={single} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
