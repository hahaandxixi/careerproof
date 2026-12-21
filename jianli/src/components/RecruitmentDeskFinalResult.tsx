import { useId, useState } from "react";
import {
  archiveStep, finalResultLabels, finalResultOptions,
  type FinalResultKind, type RecruitmentEntry,
} from "@/lib/recruitment";
import type { RecruitmentAction } from "@/lib/recruitment-api";
import styles from "./RecruitmentDesk.module.css";

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium", timeStyle: "short", hour12: false,
});

export function FinalResultRecord({ entry }: { entry: RecruitmentEntry }) {
  if (!entry.finalResult) return null;
  const { kind, at } = entry.finalResult;
  return (
    <div className={styles.notice} aria-label="已确认的最终结果">
      <strong>最终结果 · {finalResultLabels[kind]}</strong>
      <p>
        已在站内确认{Number.isFinite(Date.parse(at)) && <> · <time dateTime={at}>{dateFormat.format(new Date(at))}</time></>}
        {" · "}求职者可在站内查看，内部评分和评语不会发送。
      </p>
    </div>
  );
}

type Props = {
  entry: RecruitmentEntry;
  busy: boolean;
  act: (action: RecruitmentAction) => Promise<void>;
};

function ResultChoice({ entry, busy, act }: Props) {
  const group = useId();
  const [selected, setSelected] = useState<FinalResultKind | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const options = finalResultOptions(entry);
  if (entry.awaitingInterviewStart) return (
    <p className={styles.muted}>尚有已评分的面试未到开始时间。请在面试后刷新名单，再确认最终结果。</p>
  );
  if (!options.length) return archiveStep(entry) === "score"
    ? <p className={styles.muted}>请先<a className="action-link" href="#score">提交待处理的面试评分</a>，再确认最终结果。</p>
    : <p role="alert" className={styles.warning}>面试记录异常，暂时无法确认结果。请刷新后核对。</p>;
  const choice = selected && options.includes(selected) ? selected : null;
  return (
    <>
      <p className={styles.warning} role="note">
        确认后会通知求职者，无法更改结果、调整面试或追加回复。
      </p>
      <fieldset disabled={busy}>
        <legend className={styles.muted}>
          {options.includes("closed_without_interview")
            ? "没有面试轮次或全部轮次已取消，可在此结束流程。"
            : "请选择本次面试的最终结果。"}
        </legend>
        <div className={styles.line}>
          {options.map(kind => (
            <label className={styles.check} key={kind}>
              <input type="radio" name={group} value={kind} checked={choice === kind} onChange={() => {
                setSelected(kind);
                setConfirmed(false);
              }} />
              {finalResultLabels[kind]}
            </label>
          ))}
        </div>
      </fieldset>
      {choice && (
        <div className={styles.notice}>
          <p>{entry.name} · {entry.jobTitle}</p>
          <strong>最终结果 · {finalResultLabels[choice]}</strong>
          <p>确认后无法更改结果、调整面试或追加回复。求职者仅收到站内通知，内部评分不会发送。</p>
          <label className={styles.check}>
            <input type="checkbox" checked={confirmed} disabled={busy}
              onChange={event => setConfirmed(event.target.checked)} />
            我已核对候选人、岗位和结果
          </label>
          <button type="button" className="btn" disabled={!confirmed || busy}
            onClick={() => {
              if (!confirmed || busy) return;
              if (!window.confirm(`确认向【${entry.name}】发送最终结果？\n${entry.jobTitle} · ${finalResultLabels[choice]}\n发出后无法更改。内部评分不会发送。`)) return;
              setConfirmed(false);
              void act({ kind: "result", resultKind: choice, confirmed: true });
            }}>
            确认并发送站内结果
          </button>
        </div>
      )}
    </>
  );
}

export default function RecruitmentDeskFinalResult(props: Props) {
  const { entry } = props;
  if (entry.finalResult) return <FinalResultRecord entry={entry} />;
  if (entry.archived) return <p className={styles.muted}>本次投递已归档，未单独确认最终结果。</p>;
  return (
    <>
      <h3>确认最终结果</h3>
      <ResultChoice key={`${entry.applicationId}:${entry.version}`} {...props} />
    </>
  );
}
