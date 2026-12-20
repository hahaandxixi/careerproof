"use client";

import { useState, type FormEvent } from "react";
import { actRequest, createRequest, type MeetingRequest, type RequestForm } from "@/lib/scheduling";
import { errorMessage, type ApplicationView } from "@/lib/api/client";
import { interviewName, ratingStage } from "@/lib/interview-rounds";
import styles from "./TechnicalReview.module.css";

const modes = { video: "视频面试", onsite: "现场面试", phone: "电话面试" } as const;
const when = (value: string) => Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short", hour12: false }) : value;

function InterviewProgress({ row, scoring }: { row: MeetingRequest; scoring: boolean }) {
  const status = scoring ? ratingStage(row.ratings) : {
    queued: "已转交，等待 HR 认领", claimed: "已转交 HR，等待发送邀请", needs_update: "HR 请你补充时间",
    invited: "已邀请", confirmed: "求职者已确认", reschedule: "等待 HR 改期",
    completed: "已评分", cancelled: "已取消", revoked: "已撤回",
  }[row.status];
  return <div className={styles.progress}>
    <strong>{interviewName(row.roundNumber)} · {status}</strong>
    <span>{modes[row.format]} · {row.durationMin} 分钟{row.assigneeName && ` · HR ${row.assigneeName}`}</span>
    {row.startsAt && <p>{when(row.startsAt)} · {row.location}</p>}
    {!row.startsAt && !!row.preferredSlots?.length && <p>建议时间　{row.preferredSlots.map(when).join("、")}</p>}
    {row.feedback && row.status === "needs_update" && <p>{row.feedback}</p>}
    {row.internalNote && <details><summary>技术核验意见</summary><p>{row.internalNote}</p></details>}
  </div>;
}

type Props = {
  application: ApplicationView;
  current?: MeetingRequest;
  scoring: boolean;
  nextRound: number;
  disabled: boolean;
  onChange: () => void;
};

export default function TechnicalHandoff({ application, current, nextRound, scoring, disabled, onChange }: Props) {
  const [note, setNote] = useState("");
  const [format, setFormat] = useState<RequestForm["format"]>("video");
  const [duration, setDuration] = useState(45);
  const [times, setTimes] = useState([""]);
  const [focus, setFocus] = useState<string[]>([]);
  const [urgent, setUrgent] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [cancel, setCancel] = useState(false);
  const needsTime = current?.status === "needs_update";
  const invited = current && ["invited", "confirmed"].includes(current.status);
  const locked = disabled || saving;
  const submitted = current?.ratings?.technical.status === "submitted" || current?.ratings?.hr.status === "submitted";
  const version = application.workflowVersion;

  async function send(event: FormEvent, cancelling = false) {
    event.preventDefault();
    if (locked || !version) return;
    setError("");
    const slots = times.filter(Boolean).map(value => new Date(value));
    if (!cancelling && slots.some(date => !Number.isFinite(date.getTime()) || date.getTime() <= Date.now())) {
      setError("请选择晚于现在的建议时间。");
      return;
    }
    if (!cancelling && current && !slots.length) {
      setError("请补充至少一个可约时间。");
      return;
    }
    const preferredSlots = Array.from(new Set(slots.map(date => date.toISOString()))).sort();
    setSaving(true);
    try {
      if (current) {
        await actRequest(current.id, cancelling ? { version, action: "cancel" } :
          { version, action: needsTime ? "update" : "reschedule", preferredSlots });
      } else {
        await createRequest(application.id, {
          version, format, durationMin: duration, preferredSlots, urgent, roundNumber: nextRound,
          focusEvidenceIds: focus, internalNote: note.trim(),
        });
      }
      onChange();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally { setSaving(false); }
  }

  const slots = <div className={styles.slots}>
    {times.map((time, i) => <label key={i}>可约时间 {i + 1}
      <input type="datetime-local" value={time} disabled={locked}
        onChange={e => setTimes(times.map((value, j) => i === j ? e.target.value : value))}/>
    </label>)}
    {times.length < 20 && <button type="button" className="action-link" disabled={locked}
      onClick={() => setTimes([...times, ""])}>＋ 添加时间</button>}
  </div>;
  if (current) return <div className={styles.handoff}>
    <InterviewProgress row={current} scoring={scoring} />
    {!submitted && <details open={needsTime || undefined}>
      <summary>{needsTime ? "补充时间" : invited ? "改期或取消" : "取消约面"}</summary>
      {(needsTime || invited) && <form onSubmit={send}>
        {slots}
        <button type="submit" className="btn-secondary" disabled={locked}>{needsTime ? "把时间发给 HR" : "请 HR 改期"}</button>
      </form>}
      {cancel ? <div className={styles.actionLine}>
        <span>取消本轮{invited ? "并通知求职者" : ""}？</span>
        <button className="btn-ghost" disabled={locked} onClick={() => setCancel(false)}>保留</button>
        <button className="btn-secondary" disabled={locked} onClick={e => void send(e, true)}>确认取消</button>
      </div> : <button className="btn-ghost btn-ghost-danger" disabled={locked} onClick={() => setCancel(true)}>取消本轮约面</button>}
    </details>}
    {error && <p role="alert">{error}</p>}
  </div>;

  return <form className={styles.handoff} onSubmit={send}>
    <label>技术核验意见 <span>供 HR 参考</span>
      <textarea rows={3} maxLength={4000} disabled={locked} value={note} onChange={e => setNote(e.target.value)}
        placeholder="记录已核对的实现，以及面试时需要追问的地方" />
    </label>
    <details>
      <summary>建议面试时间　<span>{times.filter(Boolean).length ? `已选 ${times.filter(Boolean).length} 个时段 · ` : ""}{modes[format]} · {duration} 分钟</span></summary>
      {slots}
      <div className={styles.slots}>
        <label>面试方式
          <select disabled={locked} value={format} onChange={e => setFormat(e.target.value as RequestForm["format"])}>
            {Object.entries(modes).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label>时长（分钟）
          <input type="number" required min={15} max={180} disabled={locked} value={duration || ""} onChange={e => setDuration(Number(e.target.value))} />
        </label>
        <label><input type="checkbox" disabled={locked} checked={urgent} onChange={e => setUrgent(e.target.checked)} /> 优先安排</label>
      </div>
      {!!application.report?.items.length && <fieldset className={styles.checks}>
        <legend>面试重点（选填）</legend>
        {application.report.items.map(row => <label key={row.requirementId}>
          <input type="checkbox" disabled={locked} checked={focus.includes(row.requirementId)}
            onChange={e => setFocus(e.target.checked ? [...focus, row.requirementId] : focus.filter(id => id !== row.requirementId))} />
          {row.skill || row.requirementTitle}
        </label>)}
      </fieldset>}
    </details>
    {error && <p role="alert">{error}</p>}
    <div className={styles.actionLine}>
      <span>HR 已可查看授权材料，转交后可安排{interviewName(nextRound)}。</span>
      <button type="submit" className="btn" disabled={locked || !version}>{saving ? "正在转交…" : "转交 HR →"}</button>
    </div>
  </form>;
}
