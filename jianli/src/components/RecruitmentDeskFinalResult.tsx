import { useEffect, useId, useState } from "react";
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
  const { kind, at, message } = entry.finalResult;
  return (
    <div className={styles.notice} aria-label="已确认的最终结果">
      <strong>最终结果 · {finalResultLabels[kind]}</strong>
      <p>
        已通知求职者{Number.isFinite(Date.parse(at)) && <> · <time dateTime={at}>{dateFormat.format(new Date(at))}</time></>}
      </p>
      {message?.trim() && <p className={styles.sentMessage}>留言　{message}</p>}
    </div>
  );
}

type Props = {
  entry: RecruitmentEntry;
  busy: boolean;
  act: (action: RecruitmentAction) => Promise<void>;
};

function DepartmentOpinion({ jobId }: { jobId: string }) {
  const [name, setName] = useState("");
  useEffect(() => {
    let active = true;
    void import("@/lib/scheduling").then(({ workspaceJobs }) => workspaceJobs()).then(jobs => {
      if (active) setName(jobs.find(job => job.jobId === jobId)?.departmentName?.trim() || "");
    }).catch(() => { if (active) setName(""); });
    return () => { active = false; };
  }, [jobId]);
  return <>{name || "用人部门"}意见</>;
}

function ResultChoice({ entry, busy, act }: Props) {
  const group = useId();
  const [selected, setSelected] = useState<FinalResultKind | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [draft, setDraft] = useState("");
  const message = draft.trim();
  const length = [...message].length;
  const options = finalResultOptions(entry);
  if (entry.awaitingInterviewStart) return (
    <p className={styles.muted}>已评分的面试未到开始时间。面试后请刷新名单，再确认结果。</p>
  );
  if (!options.length) {
    const next = archiveStep(entry);
    if (next === "score") {
      const hrDone = entry.rounds.at(-1)?.ratings?.hr.status === "submitted";
      return hrDone ? <p className={styles.muted}>已提交 HR 评分，等待技术部评分。</p>
        : <p className={styles.muted}>请先<a className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#score`}>提交待处理的面试评分</a>。</p>;
    }
    if (entry.teamReview && next === "schedule") return <p className={styles.muted}>等待技术部核验材料并提交意见或发起约面。</p>;
    if (entry.teamReview && next === "feedback" && !entry.reviewDecision) {
      return <p className={styles.muted}>等待技术部提交面试意见后，再向求职者发送结果。</p>;
    }
    return <p role="alert" className={styles.warning}>面试记录异常，暂时无法确认结果。请刷新后核对。</p>;
  }
  const fixed = entry.teamReview && options.length === 1;
  const choice = fixed ? options[0] : selected && options.includes(selected) ? selected : null;
  const ready = !busy && length <= 500 && (fixed || confirmed);
  return (
    <>
      {entry.teamReview && <p className={styles.notice}>
        {entry.reviewDecision ? <DepartmentOpinion jobId={entry.jobId} /> : "面试已取消"} · <strong>{finalResultLabels[entry.reviewDecision ?? options[0]]}</strong>
      </p>}
      {!fixed && <fieldset disabled={busy}>
        <legend className={styles.muted}>
          {options.includes("closed_without_interview")
            ? "未安排面试或已全部取消，可结束招聘。"
            : "选择最终结果"}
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
      </fieldset>}
      {choice && (
        <div className={styles.resultEditor}>
          <label>给求职者的留言（选填）
            <textarea className="field" rows={3} value={draft} disabled={busy} aria-invalid={length > 500}
              aria-describedby={group + "-limit"} placeholder="可写后续安排或建议，请勿填写联系方式或内部评价"
              onChange={event => { setDraft(event.target.value); setConfirmed(false); }} />
          </label>
          <div className={styles.messageLimit} id={group + "-limit"}>
            <span>只发送结果和留言，发出后无法修改。</span>
            {length > 500 ? <strong role="alert">请删减 {length - 500} 字</strong> : <span>{length} / 500</span>}
          </div>
          {!fixed && <label className={styles.check}>
            <input type="checkbox" checked={confirmed} disabled={busy}
              onChange={event => setConfirmed(event.target.checked)} />
            已核对 {entry.name} · {entry.jobTitle} · {finalResultLabels[choice]}
          </label>}
          <button type="button" className="btn" disabled={!ready}
            onClick={() => {
              if (!ready) return;
              const preview = [`确认向【${entry.name}】发送招聘结果？`, entry.jobTitle + " · " + finalResultLabels[choice],
                message ? "留言\n" + message : "无附加留言", "发出后无法更改。内部评分不会发送。"].join("\n\n");
              if (!window.confirm(preview)) return;
              setConfirmed(false);
              void act({ kind: "result", resultKind: choice, confirmed: true, ...(message ? { message } : {}) });
            }}>
            预览并发送结果
          </button>
        </div>
      )}
    </>
  );
}

export default function RecruitmentDeskFinalResult(props: Props) {
  const { entry } = props;
  if (entry.managedByAnotherHr || entry.awaitingHrClaim) return null;
  if (entry.finalResult) return <FinalResultRecord entry={entry} />;
  if (entry.archived) return <p className={styles.muted}>本次投递已归档，未单独确认最终结果。</p>;
  return (
    <>
      <ResultChoice key={`${entry.applicationId}:${entry.jobId}:${entry.version}:${entry.reviewDecision ?? ""}`} {...props} />
    </>
  );
}
