"use client";

import { useState } from "react";
import { actRequest, createRequest, type MeetingRequest, type RequestForm } from "@/lib/scheduling";
import { api, errorMessage, type ApplicationView } from "@/lib/api/client";
import { interviewLocked, interviewName } from "@/lib/interview-rounds";
import styles from "./TechnicalReview.module.css";

const modes = { video: "视频面试", onsite: "现场面试", phone: "电话面试" } as const;
const when = (value: string) => Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short", hour12: false }) : value;
const activeStatuses = ["queued", "claimed", "needs_update", "invited", "confirmed", "reschedule"];
type Decision = NonNullable<ApplicationView["reviewDecision"]>;
const decisions = {
  closed_without_interview: "暂不匹配",
  passed: "建议通过",
  declined: "建议未通过",
} satisfies Record<Decision, string>;

function InterviewProgress({ row, scoring }: { row: MeetingRequest; scoring: boolean }) {
  const status = {
    queued: "待 HR 认领", claimed: "待 HR 发邀请", needs_update: "HR 需要更多时段",
    invited: "已邀请，求职者未回复", confirmed: "求职者已确认", reschedule: "原时间已暂停，等待 HR 改期",
    completed: "已评分", cancelled: "已取消", revoked: "已撤回",
  }[row.status];
  return <div className={styles.progress}>
    {!scoring && <strong>{interviewName(row.roundNumber)} · {status}</strong>}
    <span>{modes[row.format]} · {row.durationMin} 分钟{row.assigneeName && ` · HR ${row.assigneeName}`}</span>
    {row.startsAt && <p>{when(row.startsAt)} · {row.location}</p>}
    {(!row.startsAt || row.status === "needs_update") && !!row.preferredSlots?.length &&
      <p>{row.status === "needs_update" ? "原可约时间（保留）" : "建议时间"}　{row.preferredSlots.map(when).join("、")}</p>}
    {!!row.focusLabels?.length && <p>面试重点　{row.focusLabels.join("、")}</p>}
    {row.feedback && row.status === "needs_update" && <p>{row.feedback}</p>}
    {row.internalNote && <details><summary>技术核验意见</summary><p>{row.internalNote}</p></details>}
  </div>;
}

type Props = {
  application: ApplicationView;
  current?: MeetingRequest;
  scoring: boolean;
  started: boolean;
  nextRound: number;
  disabled: boolean;
  onChange: (message?: string) => void;
};

export default function TechnicalHandoff({ application, current, nextRound, scoring, started, disabled, onChange }: Props) {
  const initialScreen = application.screening === "pending";
  const [note, setNote] = useState("");
  const [format, setFormat] = useState<RequestForm["format"]>("video");
  const [duration, setDuration] = useState(45);
  const [times, setTimes] = useState([""]);
  const [focus, setFocus] = useState<string[]>([]);
  const [urgent, setUrgent] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [ending, setEnding] = useState<"cancel" | "no_show" | null>(null);
  const [choice, setChoice] = useState<Decision | null>(null);
  const [sent, setSent] = useState<Decision | null>(null);
  const needsTime = current?.status === "needs_update";
  const invited = !!current && ["invited", "confirmed"].includes(current.status);
  const locked = disabled || saving;
  const scheduleLocked = interviewLocked(current?.ratings);
  const version = current?.version ?? application.workflowVersion;

  async function recommend() {
    if (!choice || !version || locked) return;
    setSaving(true);
    setError("");
    try {
      const updated = await api.submitReviewDecision(application.id, version, choice);
      if (updated.id !== application.id || updated.reviewDecision !== choice) {
        throw new Error("未能核对已提交的意见，请刷新查看。");
      }
      setSent(choice);
      onChange(initialScreen ? "初筛结果已通知求职者。" : "意见已交给 HR，尚未通知求职者。");
    } catch (reason) {
      setError(errorMessage(reason) + " 请刷新核对后再操作。");
    } finally { setSaving(false); }
  }

  async function send(event: { preventDefault(): void }, cancelling = false) {
    event.preventDefault();
    if (locked || !version || scheduleLocked) return;
    setError("");
    const entered = times.filter(Boolean).map(value => new Date(value));
    if (!cancelling && entered.some(date => !Number.isFinite(date.getTime()) || date.getTime() <= Date.now())) {
      setError("请选择晚于现在的建议时间。");
      return;
    }
    if (!cancelling && current && !entered.length) {
      setError(needsTime ? "请补充至少一个可约时间。" : "请先添加至少一个可约时间。");
      return;
    }
    const existing = needsTime ? (current?.preferredSlots ?? []) : [];
    const combined = [...existing.map(value => new Date(value)), ...entered];
    const preferredSlots = Array.from(new Set(combined.filter(date => date.getTime() > Date.now())
      .map(date => date.toISOString()))).sort();
    if (!cancelling && preferredSlots.length > 20) {
      setError("本轮最多可保留 20 个可约时间。");
      return;
    }
    setSaving(true);
    try {
      if (current) {
        if (cancelling && ending) {
          await actRequest(current.id, { version, action: ending });
          setEnding(null);
          if (ending === "no_show") onChange("已标记未出席，已通知 HR 和求职者。");
          else onChange("本轮约面已取消。");
        } else if (needsTime) {
          await actRequest(current.id, { version, action: "update", preferredSlots });
          onChange("已补充可约时间并通知 HR 继续安排。");
        } else if (invited) {
          await actRequest(current.id, { version, action: "reschedule", preferredSlots });
          onChange("已提交改期时间，等待 HR 重新发出邀请。");
        } else {
          setError("当前安排状态不可调整面试时间。");
        }
      } else {
        await createRequest(application.id, {
          version, format, durationMin: duration, preferredSlots,
          urgent, roundNumber: nextRound, focusEvidenceIds: focus, internalNote: note.trim(),
        });
      onChange("已通知 HR 约面。");
      }
    } catch (reason) {
      setError(errorMessage(reason) || "操作未完成，请刷新后核对。");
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

  if (current) {
    const existingSlots = current.preferredSlots ?? [];
    const canCancel = activeStatuses.includes(current.status) && !scheduleLocked;
    const canMarkAbsent = invited && started;
    const summary = needsTime ? "补充时间" : canMarkAbsent ? "未出席或取消本轮" : invited ? "改期或取消" : "取消约面";
    return <div className={styles.handoff}>
      <InterviewProgress row={current} scoring={scoring} />
      {canCancel && <details className={styles.schedule} open={needsTime || !!ending || undefined}>
        <summary>{summary}</summary>
        {needsTime && <form className={styles.timeForm} onSubmit={send} aria-label="补充可约时间">
          {slots}
          <button type="submit" className="btn-secondary" disabled={locked}>{saving ? "正在发送…" : "把时间发给 HR"}</button>
        </form>}
        {invited && !started && <form className={styles.timeForm} onSubmit={send} aria-label="申请改期">
          <p className={styles.hint}>提交后原时间暂停，由 HR 重发邀请。</p>
          {current.startsAt && !!existingSlots.length && <p className={styles.existing}>已登记时间　{existingSlots.map(when).join("、")}</p>}
          {slots}
          <button type="submit" className="btn-secondary" disabled={locked}>{saving ? "正在提交…" : "请 HR 改期"}</button>
        </form>}
        {current.status === "reschedule" && <p className={styles.hint}>{current.suggestedAt ? "求职者" : ""}已提交改期时间，等待 HR 重新发出邀请。</p>}
        {ending ? <div className={styles.actionLine} role="group" aria-label="确认结束本轮面试">
          <span>{ending === "no_show" ? "确认候选人未出席" : "确认取消"}{interviewName(current.roundNumber)}？
            本轮草稿将清除，保留以往评分。{current.invitedAt ? "求职者将收到通知。" : ""}</span>
          <button type="button" className="btn-ghost" disabled={locked} onClick={() => setEnding(null)}>返回</button>
          <button type="button" className="btn-secondary" disabled={locked} onClick={e => void send(e, true)}>
            {ending === "no_show" ? "确认未出席" : "确认取消"}
          </button>
        </div> : <div className={styles.actionLine}>
          {canMarkAbsent && <button type="button" className="btn-secondary" disabled={locked}
            onClick={() => setEnding("no_show")}>标记未出席</button>}
          <button type="button" className="btn-ghost btn-ghost-danger" disabled={locked} onClick={() => setEnding("cancel")}>取消本轮约面</button>
        </div>}
      </details>}
      {error && <p role="alert">{error}</p>}
    </div>;
  }

  const recorded = application.reviewDecision ?? sent;
  if (recorded && (initialScreen || application.screening === "declined")) return <p role="status">初筛未通过</p>;
  if (recorded) return <div className={styles.handoff} role="status">
    <strong>{decisions[recorded]} · 已交 HR</strong>
    <p className={styles.hint}>HR 核对后发送结果，求职者看不到内部意见。</p>
  </div>;
  if (application.canRecommend === false) return null;

  if (choice) return <div className={styles.handoff} role="group" aria-label="核对提交给 HR 的意见">
    <strong>{application.candidateName} · {application.jobTitle}</strong>
    {initialScreen ? <p>确认初筛未通过？这将结束申请并通知求职者。</p> : <p>将「{decisions[choice]}」交给 HR？
      {choice === "closed_without_interview" ? "本次不安排面试。" : "提交后本次不再安排复试。"}
      HR 确认后才会通知求职者。</p>}
    {error && <p role="alert">{error}</p>}
    <div className={styles.actionLine}>
      <button className="btn-ghost" type="button" disabled={locked}
        onClick={() => { setChoice(null); setError(""); }}>返回核对</button>
      <button className="btn" type="button" disabled={locked || !version}
        onClick={() => void recommend()}>{saving ? "正在提交…" : initialScreen ? "确认未通过" : "确认交给 HR"}</button>
    </div>
  </div>;

  const invite = <form className={styles.handoff} onSubmit={send}>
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
    <label>技术核验意见 <span>供 HR 参考</span>
      <textarea rows={3} maxLength={4000} disabled={locked} value={note} onChange={e => setNote(e.target.value)}
        placeholder="已核实的内容、面试要追问的问题" />
    </label>
    {error && <p role="alert">{error}</p>}
    <div className={styles.actionLine}>
      <span>由负责的 HR 发送正式邀请。</span>
      <div className={styles.actions}>
        {nextRound === 1 && application.canRecommend && <button type="button" className="btn-secondary"
          disabled={locked || !version} onClick={() => { setError(""); setChoice("closed_without_interview"); }}>
          {initialScreen ? "初筛未通过" : "暂不匹配，交 HR 婉拒"}
        </button>}
        <button type="submit" className="btn" disabled={locked || !version}>{saving ? "正在通知…" : initialScreen ? "初筛通过，通知 HR 约面" : "通知 HR 约面"}</button>
      </div>
    </div>
  </form>;
  if (nextRound === 1) return invite;
  return <div className={styles.handoff}>
    {application.canRecommend && <>
      <strong>双方已评分，请提交本轮意见</strong>
      <div className={styles.actions}>
        {(["passed", "declined"] as const).map(kind => <button type="button" className="btn-secondary"
          key={kind} disabled={locked || !version} onClick={() => { setError(""); setChoice(kind); }}>
          {decisions[kind]}
        </button>)}
      </div>
      <p className={styles.hint}>意见只发给 HR。也可先安排复试。</p>
    </>}
    <details className={styles.schedule}>
      <summary>发起复试 · 请 HR 安排{interviewName(nextRound)}</summary>{invite}
    </details>
  </div>;
}
