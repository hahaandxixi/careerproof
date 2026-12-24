import { useEffect, useRef, useState } from "react";
import { listRequests, type MeetingRequest } from "@/lib/scheduling";
import InterviewRatings, { HrRatingFields, HrReviewResult, RatingResults, useMeetings, type RatingBuffer } from "./InterviewRatings";
import { completedCount, completedLabel, interviewLocked, interviewName, outdatedScoreLink, roundLabel } from "@/lib/interview-rounds";
import type { ApplicationView } from "@/lib/api/client";
import { APPLICATION_REPLY_TEXT, applicationReplyText } from "@/lib/application-display";
import {
  archiveStep, canExportScores, editableRound, finalResultLabels, localDateTime, readAppointment, readyToArchive,
  hrLabels, scoreLabels, submittedHrReview, submittedScores, type HrLevel,
  type InterviewRound, type RecruitmentEntry, type RecruitmentStep,
} from "@/lib/recruitment";
import type { RecruitmentAction } from "@/lib/recruitment-api";
import { archiveReview, scoreReview } from "@/lib/recruitment-review";
import { CompleteFixedRequirements, FixedReportOverview, frozenReport } from "./ApplicationFixedReport";
import profileStyles from "./TechnicalReview.module.css";
import ResumePortrait from "./ResumePortrait";
import ApplicationReply from "./ApplicationReply";
import RoundReport from "./RoundReport";
import RecruitmentDeskFinalResult from "./RecruitmentDeskFinalResult";
import styles from "./RecruitmentDesk.module.css";

type PanelProps = {
  entry: RecruitmentEntry;
  application: ApplicationView | null;
  step: Exclude<RecruitmentStep, "results">;
  busy: boolean;
  act: (action: RecruitmentAction) => Promise<void>;
  buffer: RatingBuffer;
  onUpdated?: () => void;
  resultShown?: boolean;
};

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium", timeStyle: "short", hour12: false,
});

function AppointmentInfo({ round }: { round: InterviewRound }) {
  if (round.status === "cancelled") return null;
  return (
    <p className={styles.muted}>
      <time dateTime={round.startsAt}>{dateFormat.format(new Date(round.startsAt))}</time>
      {" · "}{round.location}
    </p>
  );
}

function RatingList({ scores }: { scores: number[] }) {
  return (
    <dl className={styles.ratings}>
      {scoreLabels.map((label, index) => <div key={label}><dt>{label}</dt><dd>{scores[index]} 分</dd></div>)}
    </dl>
  );
}

export function RoundHistory({ entry, showScores = false, detailsOnly = false, now = Date.now(), showOutcome = true }: {
  entry: RecruitmentEntry; showScores?: boolean; detailsOnly?: boolean; now?: number; showOutcome?: boolean;
}) {
  if (entry.managedByAnotherHr) return null;
  const resultLabel = entry.finalResult ? finalResultLabels[entry.finalResult.kind] : null;
  if (!entry.rounds.length) {
    if (!resultLabel) return <p className={styles.muted}>{entry.finalResult ? "未安排面试" : "尚未预约面试"}</p>;
    return (
      <div className={styles.line}>
        <span className={styles.muted}>未安排面试</span>
        <strong>人工确认结果 · {resultLabel}</strong>
      </div>
    );
  }
  const summary = completedLabel(completedCount(entry.rounds));
  const history = (
    <ol className={styles.history} aria-label="历轮面试">
      {entry.rounds.map(round => {
        const scores = showScores && submittedScores(round);
        const hr = showScores && submittedHrReview(round);
        return (
          <li key={round.roundNumber}>
            <div className={styles.line}>
              <strong>{interviewName(round.roundNumber)} · {roundLabel(round, now, entry.teamReview, entry.departmentName)}</strong>
              <AppointmentInfo round={round} />
            </div>
            {scores && <RatingList scores={scores} />}
            {hr && <HrReviewResult review={hr} />}
            {showScores && round.ratings && round.status === "submitted" &&
              <RatingResults ratings={round.ratings} previous={entry.rounds.find(r => r.roundNumber === round.roundNumber - 1)?.ratings} />}
          </li>
        );
      })}
    </ol>
  );
  return (
    <>
      {!detailsOnly && (summary || (showOutcome && (resultLabel || showScores))) && <div className={styles.line}>
        {summary && <h3>{summary}</h3>}
        {showOutcome && (resultLabel
          ? <strong>人工确认结果 · {resultLabel}</strong>
          : showScores && <span className={styles.muted}>尚未确认最终结果</span>)}
      </div>}
      {showScores ? (
        <details className={styles.choose}>
          <summary>查看各轮明细（{entry.rounds.length} 轮）</summary>
          {history}
        </details>
      ) : history}
    </>
  );
}

export function RoundPicker({ rounds, value, onChange, disabled }: {
  rounds: number[];
  value: number;
  onChange: (round: number) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className={styles.rounds} disabled={disabled}>
      <legend className="sr-only">面试轮次</legend>
      {rounds.map(number => (
        <button type="button" key={number} aria-pressed={value === number} onClick={() => onChange(number)}>
          第 {number} 轮
        </button>
      ))}
    </fieldset>
  );
}

// A new request can follow an already scored round. A round in the roster
// alone does not mean that HR has a request to process.
export function scheduleAction(entry: RecruitmentEntry, requests: MeetingRequest[] = [], now = Date.now()) {
  if (entry.archived || entry.finalResult || entry.managedByAnotherHr) return null;
  const last = entry.rounds.at(-1);
  if (entry.teamReview) {
    const active = requests.find(request =>
      request.applicationId === entry.applicationId && request.jobId === entry.jobId &&
      (!last || request.roundNumber > last.roundNumber ||
        (request.roundNumber === last.roundNumber && (last.status === "cancelled" ||
          (request.status === "reschedule" && last.status === "pending")))) &&
      ["queued", "claimed", "reschedule"].includes(request.status));
    if (active) return active.status === "reschedule" ? "处理改期" : "处理约面";
    return last?.status === "pending" && Date.parse(last.startsAt) > now ? "查看面试安排" : null;
  }
  if (!last || last.status === "cancelled") return "面试预约";
  if (last.status === "submitted") return "预约下一轮";
  return last.status === "pending" && Date.parse(last.startsAt) > now ? "调整面试安排" : null;
}

function ScheduleLink({ entry, now }: { entry: RecruitmentEntry; now?: number }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; rows: MeetingRequest[] | null }>();
  const enabled = entry.teamReview && !entry.archived && !entry.finalResult && !entry.managedByAnotherHr;
  const key = `${entry.applicationId}:${entry.version}:${attempt}`;
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    listRequests(entry.applicationId).then(rows => {
      if (current) setResult({ key, rows });
    }).catch(() => {
      if (current) setResult({ key, rows: null });
    });
    return () => { current = false; };
  }, [entry.applicationId, enabled, key]);
  const requests = enabled && result?.key === key ? result.rows : [];
  if (!requests) return <span role="alert">约面记录读取失败
    <button type="button" className="action-link" onClick={() => setAttempt(n => n + 1)}>重新读取</button>
  </span>;
  const label = scheduleAction(entry, requests, now);
  if (entry.teamReview && !entry.archived && !entry.finalResult) {
    const active = requests?.find(row => row.applicationId === entry.applicationId &&
      ["invited", "confirmed"].includes(row.status) && row.ratings &&
      row.startsAt && Date.parse(row.startsAt) <= (now ?? Date.now()));
    if (active?.ratings) {
      return active.ratings.hr.status === "submitted"
        ? <span className={styles.muted}>已提交，等待{active.departmentName || "用人部门"}评分</span>
        : <a className="btn" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#score`}>
            {interviewLocked(active.ratings) ? "填写 HR 评分" : "查看面试"}
          </a>;
    }
  }
  if (!label) return null;
  const href = entry.teamReview ? `/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#schedule` : "#schedule";
  return <a className="btn-secondary" href={href}>{label}</a>;
}

function Preview({ entry, application, busy, act }: PanelProps) {
  const report = application && frozenReport(application);
  const feedback = !entry.archived && entry.stage === "feedback";
  const reportPrimary = !feedback && entry.stage !== "rate";
  // No roster change is emitted when the scheduled start time passes.
  const last = entry.rounds.at(-1);
  const startsAt = last?.status === "pending" ? Date.parse(last.startsAt) : 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!(startsAt > now)) return;
    const delay = Math.min(startsAt - Date.now(), 2_147_483_647);
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [startsAt, now]);
  return (
    <>
      <RoundHistory entry={entry} now={now} />
      <div className={styles.actions}>
        {!report && <button type="button" className={reportPrimary ? "btn" : "btn-secondary"} disabled={busy} onClick={() => void act({ kind: "view" })}>
          查看授权材料
        </button>}
        {feedback && (entry.finalResult
          ? <a className="btn" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#archive`}>核对归档</a>
          : <a className="btn" href="#feedback">{entry.replyKind ? "确认最终结果" : "处理反馈"}</a>)}
        <ScheduleLink entry={entry} now={now} />
        {!feedback && entry.rounds.some(round => round.status === "submitted") && <a className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#results`}>面试结果</a>}
      </div>
      {application?.directResume && report ? <div className={`${profileStyles.review} ${profileStyles.hrPortrait}`}><div className={profileStyles.main}><ResumePortrait application={application} report={report}
        state={entry.rounds.some(r => r.status === "submitted") ? "已完成评分" : "待面试评价"} /></div></div> : application && report ? (
        <>
          <FixedReportOverview application={application} />
          <details><summary className="action-link">查看岗位要求与代码证据</summary>
            <CompleteFixedRequirements report={report} />
          </details>
          <ApplicationReply application={application} sent />
        </>
      ) : (
        <p className={styles.muted}>{application?.report === undefined && application?.status !== "replied" && application
          ? "投递时的报告暂时无法查看。"
          : "仅显示本次投递授权的材料，打开报告会留下查看记录。"}</p>
      )}
    </>
  );
}

function Schedule({ entry, busy, act }: PanelProps) {
  const number = editableRound(entry);
  const current = entry.rounds.find(round => round.roundNumber === number);
  const existing = current && current.status !== "cancelled" ? current : null;
  const [date, time] = existing ? localDateTime(new Date(existing.startsAt)).split("T") : ["", ""];
  const [error, setError] = useState("");
  if (!number) return <RoundHistory entry={entry} />;
  return (
    <>
      <h3>第 {number} 轮面试</h3>
      <form className={styles.stack} aria-label="面试预约" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const result = readAppointment(String(data.get("date")), String(data.get("time")), String(data.get("location")));
        if (result.error !== undefined) { setError(result.error); return; }
        setError("");
        void act({ kind: "schedule", roundNumber: number, ...result });
      }}>
        <fieldset className={styles.schedule} disabled={busy} onChange={() => setError("")}>
          <label>面试日期<input className="field" name="date" type="date" required defaultValue={date}
            min={localDateTime(new Date()).slice(0, 10)} /></label>
          <label>开始时间<input className="field" name="time" type="time" required defaultValue={time} /></label>
          <label>面试地点<input className="field" name="location" maxLength={120} required defaultValue={existing?.location ?? ""}
            placeholder="填写会议室或线上会议地点" /></label>
        </fieldset>
        <p className={styles.muted}>按本地时间预约，每轮 1 小时。提交本轮评分后可预约下一轮。</p>
        {error && <p role="alert" className={styles.warning}>{error}</p>}
        <div className={styles.actions}>
          <button className="btn" type="submit" disabled={busy}>{existing ? "更新预约" : "保存预约"}</button>
          {existing && <a href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#score`} className="btn-secondary">填写评分</a>}
        </div>
      </form>
      {!!entry.rounds.length && <RoundHistory entry={entry} />}
    </>
  );
}

function focusScoreReview(node: HTMLElement | null) {
  node?.focus();
}

function useReviewConfirmation(key: string | undefined) {
  const [approved, setApproved] = useState<string | null>(null);
  const confirmed = approved !== null && approved === key;
  // A refresh can change the start flag without advancing the application version.
  // Discard the old approval even if a later refresh restores the same facts.
  if (approved !== null && !confirmed) setApproved(null);
  return [confirmed, (checked: boolean) => setApproved(checked && key ? key : null)] as const;
}

function ScoreEditor({ entry, round, busy, act }: Pick<PanelProps, "entry" | "busy" | "act"> & { round: InterviewRound }) {
  const [values, setValues] = useState<(HrLevel | null)[]>(() => round.hrReview?.levels ?? hrLabels.map(() => null));
  const [note, setNote] = useState(round.hrReview?.note ?? "");
  const [error, setError] = useState("");
  const fields = useRef<HTMLDivElement>(null);
  const review = scoreReview(entry, round.roundNumber, values, note);
  const [reviewed, setReviewed] = useReviewConfirmation(review?.key);
  const missing = values.filter(value => value === null).length;

  function prepare(submit: boolean) {
    if (busy) return;
    if (submit && missing) { setError("请先选完四项评价。"); return; }
    setError("");
    if (submit) {
      if (!review) { setError("面试记录已变更，请刷新名单后重新核对。"); return; }
      setReviewed(true);
      return;
    }
    setReviewed(false);
    void act({ kind: "score", roundNumber: round.roundNumber, levels: values, ratingNote: note.trim(), submit: false });
  }

  function submitReviewed() {
    if (busy || !review || !reviewed) return;
    setReviewed(false);
    void act({ kind: "score", roundNumber: round.roundNumber, levels: review.levels, ratingNote: note.trim(), submit: true });
  }

  return (
    <>
      <div ref={fields}>
        <h3>HR 评分 · <span aria-live="polite">{missing ? `待选 ${missing} 项` : "已选齐"}</span></h3>
        <HrRatingFields group={"hr-" + entry.applicationId + "-" + round.roundNumber}
          target={{ applicationId: entry.applicationId, roundNumber: round.roundNumber, version: entry.version }}
          values={values} oldScores={round.scores} disabled={busy} note={note}
          onNote={text => { setNote(text); setReviewed(false); }}
          onChange={next => { setValues(next); setReviewed(false); setError(""); }} />
      </div>
      {error && <p role="alert" className={styles.warning}>{error}</p>}
      <p className={styles.muted}>面试前建议先保存草稿，不计入结果。提交后不能改分或改约。</p>
      {review && reviewed ? (
        <section className={styles.notice} aria-label="核对本轮评分" tabIndex={-1} ref={focusScoreReview}>
          <strong>{entry.name} · {entry.jobTitle} · 第 {round.roundNumber} 轮</strong>
          <AppointmentInfo round={round} />
          <HrReviewResult review={{ levels: review.levels, note }} />
          <div className={styles.actions}>
            <button className="btn-secondary" type="button" disabled={busy} onClick={() => {
              setReviewed(false);
              fields.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
            }}>返回修改</button>
            <button className="btn" type="button" disabled={busy} onClick={submitReviewed}>确认提交评分</button>
          </div>
        </section>
      ) : (
        <div className={styles.actions}>
          <button className="btn-secondary" type="button" disabled={busy} onClick={() => prepare(false)}>保存草稿</button>
          <button className="btn" type="button" disabled={busy || missing > 0} onClick={() => prepare(true)}>核对评分</button>
        </div>
      )}
    </>
  );
}

function Score({ entry, busy, act }: PanelProps) {
  const [number, setNumber] = useState(entry.rounds.at(-1)?.roundNumber);
  const round = entry.rounds.find(item => item.roundNumber === number);
  if (!round && (entry.finalResult || entry.archived)) return <p className={styles.muted}>本次没有面试评分。</p>;
  if (!round) return (
    <div className={styles.line}>
      <span>尚未预约面试。</span><a href="#schedule" className="btn">预约第一轮</a>
    </div>
  );
  const scores = submittedScores(round);
  const hr = submittedHrReview(round);
  return (
    <>
      <RoundPicker rounds={entry.rounds.map(item => item.roundNumber)} value={round.roundNumber} onChange={setNumber} disabled={busy} />
      <div className={styles.line}>
        <AppointmentInfo round={round} />
        <span className="status-chip">{roundLabel(round, Date.now(), entry.teamReview, entry.departmentName)}</span>
      </div>
      {(round.status === "pending" || round.status === "draft") && !entry.archived && !entry.finalResult
        ? <ScoreEditor key={round.roundNumber} entry={entry} round={round} busy={busy} act={act} />
        : hr ? <HrReviewResult review={hr} /> : scores ? <RatingList scores={scores} /> : <p className={styles.muted}>本轮暂无完整评分。</p>}
      {round.status === "submitted" && (
        <div className={styles.actions}>
          <a className="btn" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#results`}>查看面试结果</a>
          <ScheduleLink entry={entry} />
        </div>
      )}
    </>
  );
}

function Reply({ entry, application, busy, act }: PanelProps) {
  const [kind, setKind] = useState("");
  const [text, setText] = useState("");
  const [preview, setPreview] = useState(false);
  if (entry.replyKind) {
    if (application?.replyText && !application.finalResult && application.replyText === entry.replyText) return <ApplicationReply application={application} sent />;
    return (
      <blockquote className={styles.message}>
        <strong>已发送 · {applicationReplyText(entry.replyKind)}</strong>
        <p>{entry.replyText}</p>
      </blockquote>
    );
  }
  if (entry.teamReview || entry.archived || entry.finalResult) return null;
  if (!entry.reviewed) return <a className="action-link" href="#preview">请先查看授权报告</a>;
  const risk = (
    <p className={styles.warning} role="note">
      每份投递只能回复一次，发出后不能修改。归档后将无法补发最终结果。
    </p>
  );
  if (preview) return (
    <>
      <p className={styles.muted}>求职者会看到以下内容。</p>
      <div className={styles.message} aria-label="求职者可见回复预览">
        <strong>收件人 · {entry.name} · {entry.jobTitle}</strong>
        <h4>{applicationReplyText(kind)}</h4><p>{text.trim()}</p>
      </div>
      {risk}
      <div className={styles.actions}>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => setPreview(false)}>继续编辑</button>
        <button type="button" className="btn" disabled={busy} onClick={() => {
          if (busy || !window.confirm(`确认向【${entry.name}】发送站内回复？\n${entry.jobTitle} · ${applicationReplyText(kind)}\n发出后无法修改。\n\n${text.trim()}`)) return;
          setPreview(false);
          void act({ kind: "reply", replyKind: kind, text: text.trim() });
        }}>确认发送站内回复</button>
      </div>
    </>
  );
  return (
    <>
      {risk}
      <fieldset className={styles.stack} disabled={busy}>
        <label>回复类型
          <select className="field" name="replyKind" value={kind} onChange={event => setKind(event.target.value)}>
            <option value="">请选择</option>
            {Object.entries(APPLICATION_REPLY_TEXT).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>给求职者的回复正文<textarea className="field" name="replyText" rows={4} maxLength={2000} value={text}
          placeholder="写给求职者的建议或下一步安排"
          onChange={event => setText(event.target.value)} /></label>
      </fieldset>
      <div className={styles.actions}>
        <button type="button" className="btn" disabled={busy || !kind || !text.trim()} onClick={() => setPreview(true)}>预览回复</button>
      </div>
    </>
  );
}

function Archive(props: PanelProps) {
  const { entry, busy, act } = props;
  const step = archiveStep(entry);
  const review = archiveReview(entry);
  const [confirmed, setConfirmed] = useReviewConfirmation(review?.key);
  const roundCount = completedLabel(completedCount(entry.rounds));
  const resultText = entry.finalResult
    ? finalResultLabels[entry.finalResult.kind]
    : entry.archived ? "未单独确认最终结果" : "尚未确认最终结果";
  const replyText = entry.replyKind ? applicationReplyText(entry.replyKind) : "未发送";
  return (
    <>
      <h3>归档清单</h3>
      <ul className={styles.history} aria-label="归档核对清单">
        <li><strong>最终结果</strong>：{resultText}
          {entry.finalResult && Number.isFinite(Date.parse(entry.finalResult.at)) &&
            <time className={styles.muted} dateTime={entry.finalResult.at}> · {dateFormat.format(new Date(entry.finalResult.at))}</time>}
        </li>
        {entry.finalResult?.message && <li className={styles.sentMessage}><strong>结果留言</strong>　{entry.finalResult.message}</li>}
        {(!entry.teamReview || entry.replyKind) && <li><strong>此前回复</strong>：{replyText}</li>}
        <li><strong>面试轮次</strong>：{roundCount ?? (entry.rounds.length ? `已安排 ${entry.rounds.length} 轮` : "未安排面试")}{roundCount && entry.rounds.length ? `（共 ${entry.rounds.length} 轮安排）` : ""}</li>
      </ul>
      {entry.rounds.length > 0 && !props.resultShown && <RoundHistory entry={entry} showScores detailsOnly />}
      {step === "archived" ? canExportScores(entry) ? <>
        <p className={styles.notice}>该投递已归档。导出包括姓名、岗位、轮次、已提交的评分和归档时间。</p>
        <div className={styles.actions}>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => void act({ kind: "export" })}>导出本次评分 CSV</button>
        </div>
      </> : <p className={styles.notice}>该投递已归档，没有可导出的正式面试评分。</p>
        : review ? (
          <>
            <p className={styles.muted}>{entry.name} · {entry.jobTitle}</p>
            {review.kind !== "final" && (review.kind === "reply_waiting" ? (
              <p className={styles.warning} role="status">
                有已评分的面试尚未开始，暂时不能确认最终结果。现在归档将无法补发结果，建议等面试开始后刷新再处理。
              </p>
            ) : (
              <p className={styles.warning} role="note">
                本次已有站内回复，归档后无法再确认最终结果。
                <a className="action-link" href="#feedback">先确认最终结果</a>
              </p>
            ))}
            {review.kind === "final" && <p className={styles.warning}>归档后无法更改最终结果或追加站内回复。</p>}
            <label className={styles.check}>
              <input type="checkbox" checked={confirmed} disabled={busy}
                onChange={event => setConfirmed(!busy && event.target.checked)} />
              {review.kind === "final"
                ? "已核对该岗位的招聘记录，确认归档"
                : "我确认不发送最终结果并归档，归档后无法补发。"}
            </label>
            <div className={styles.actions}>
              <button className="btn" type="button" disabled={busy || !confirmed} onClick={() => {
                if (busy || !confirmed) return;
                const impact = review.kind === "final" ? "归档后无法更改结果或追加回复。" : "本次不发送最终结果，归档后无法补发。";
                if (!window.confirm(`确认归档【${entry.name}】的投递？\n${entry.jobTitle} · ${resultText}\n${impact}`)) return;
                setConfirmed(false);
                void act({ kind: "archive" });
              }}>确认归档</button>
            </div>
          </>
        ) : (
          <div className={styles.line}>
            {step === "invalid" && <p role="alert">面试记录异常，暂时无法归档。请刷新后重新核对。</p>}
            {step === "schedule" && entry.teamReview && <p className={styles.muted}>请等待{entry.departmentName || "用人部门"}提交核验意见或发起约面。</p>}
            {step === "schedule" && !entry.teamReview && <>
              <p className={styles.muted}>尚无已提交的面试评分。若不再安排面试，确认招聘结果后即可归档。</p>
              <a href="#schedule" className="action-link">面试预约</a>
              <a href="#feedback" className="action-link">确认不再安排面试</a>
            </>}
            {step === "score" && <>
              <p className={styles.muted}>还有面试评分未提交，请先核对。</p>
              <a href="#score" className="action-link">核对评分</a>
            </>}
            {step === "feedback" && <>
              <p className={styles.muted}>{entry.teamReview ? "请先向求职者发送招聘结果。" : "评分已提交，确认最终结果或发送站内回复后即可归档。"}</p>
              <a href="#feedback" className="action-link">前往结果与反馈</a>
            </>}
          </div>
        )}
    </>
  );
}

function HrScores({ entry, busy, onUpdated, buffer }: PanelProps) {
  const { rows, current, error, refresh } = useMeetings(entry.applicationId, entry.version, true, buffer);
  if (error) return <p role="alert">{error} <button className="action-link" onClick={refresh}>刷新</button></p>;
  if (!rows) return <p role="status">正在读取面试评分…</p>;
  if (current && outdatedScoreLink(entry.applicationId, current.roundNumber)) {
    return <p role="status">此轮评分提醒已失效。 <a className="action-link" href="/recruitment#score">查看待评分面试</a></p>;
  }
  const scheduled = current && ["invited", "confirmed"].includes(current.status);
  const noShow = scheduled && current.startsAt && Date.parse(current.startsAt) <= Date.now() &&
    !interviewLocked(current.ratings) &&
    !entry.finalResult && !entry.archived;
  const past = { ...entry, rounds: entry.rounds.filter(r => r.status === "submitted" || r.status === "cancelled") };
  return <>
    {noShow && <a className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#schedule`}>
      候选人未出席？返回本次约面标记
    </a>}
    {scheduled && current.ratings && !entry.finalResult && !entry.archived
      ? <InterviewRatings key={current.id} meeting={current} side="hr" busy={busy} buffer={buffer}
          onRecheck={lost => { refresh(); if (lost) onUpdated?.(); }}
          onSaved={() => { refresh(); onUpdated?.(); }} />
      : current ? <p className={styles.muted}>{scheduled ? "本轮沿用历史评分记录。" : "面试结束后可评分。"}
          {!scheduled && <a className="action-link" href={`/recruitment?applicationId=${entry.applicationId}#schedule`}>查看安排</a>}
        </p>
        : !past.rounds.length && <p className={styles.muted}>尚无面试安排，请等待{entry.departmentName || "用人部门"}转交。</p>}
    {past.rounds.length > 0 && <RoundHistory entry={past} showScores />}
    {!current && completedCount(past.rounds) > 0 && <div className={styles.actions}>
      <a className="btn-secondary" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#results`}>查看结果与反馈</a>
    </div>}
  </>;
}

export default function RecruitmentDeskPanels(props: PanelProps) {
  if (props.entry.managedByAnotherHr || props.entry.awaitingHrClaim) return null;
  switch (props.step) {
    case "preview": return <Preview {...props} />;
    case "schedule": return props.entry.teamReview
      ? <p>用人部门发起约面后，请在上方处理请求。</p> : <Schedule {...props} />;
    case "score": return props.entry.teamReview
      ? <HrScores {...props} />
      : <Score {...props} />;
    case "feedback": return (
      <>
        {!props.resultShown && props.entry.rounds.length > 0 && <section aria-label="内部评估">
          <h3>内部评估 · 仅企业可见</h3>
          <RoundHistory entry={props.entry} showScores showOutcome={false} />
        </section>}
        {props.entry.teamReview && <RoundReport {...props} />}
        <section className={styles.feedback} aria-label="给求职者的反馈">
          <h3>给求职者的反馈</h3>
          {!props.entry.teamReview && !props.entry.finalResult && <Reply {...props} />}
          {props.entry.teamReview && !props.entry.finalResult && props.entry.rounds.some(
            r => r.status === "submitted" && !r.interviewReport?.confirmedAt)
            ? <>{!props.entry.reviewDecision && <p className={styles.muted}>等待{props.entry.departmentName || "用人部门"}提交面试意见。</p>}
                <button type="button" className="btn" disabled>预览并发送结果</button></> : <RecruitmentDeskFinalResult {...props} />}
          {(props.entry.finalResult || props.entry.teamReview) && props.entry.replyKind && (
            <details className={styles.choose}>
              <summary>查看此前发送的站内回复</summary>
              <Reply {...props} />
            </details>
          )}
        </section>
        {props.entry.archived || readyToArchive(props.entry) ? (
          <details className={styles.choose}>
            <summary className={props.entry.archived ? undefined : styles.archiveAction}>
              {props.entry.archived ? "已归档 · 查看记录" : "下一步 · 核对归档清单"}
            </summary>
            <div className={styles.stack}><Archive {...props} /></div>
          </details>
        ) : !props.entry.teamReview && <p className={styles.muted}>确认结果或回复后可归档。</p>}
      </>
    );
    case "archive": return <>{props.entry.teamReview && <RoundReport {...props} />}<Archive {...props} /></>;
  }
}
