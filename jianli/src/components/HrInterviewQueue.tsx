"use client";

import { ScoreReminder, useStarted } from "./InterviewRatings";
import { appointmentRange, appointmentTime, interviewLocked, interviewName, ratingStage } from "@/lib/interview-rounds";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  actRequest,
  listRequests,
  requestStats,
  staff,
  type MeetingRequest,
  type RequestAction,
  type RequestState,
  type StaffMember,
  type Stats,
} from "@/lib/scheduling";
import styles from "./HrInterviewQueue.module.css";

const POLL_INTERVAL_MS = 15_000;

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
  hour12: false,
});

const STATUS_LABELS: Record<RequestState, string> = {
  queued: "待认领",
  claimed: "待约面",
  needs_update: "待用人部门补充时间",
  invited: "已邀请",
  confirmed: "已确认参加",
  reschedule: "待改期",
  cancelled: "已取消",
  revoked: "已撤销",
  completed: "已评分",
};

const FORMAT_LABELS: Record<MeetingRequest["format"], string> = {
  video: "视频面试",
  onsite: "现场面试",
  phone: "电话面试",
};

function isEnded(request: MeetingRequest) {
  return request.historyClaim || request.status === "cancelled" || request.status === "revoked" || request.status === "completed";
}

function formatLabel(format: MeetingRequest["format"]) {
  return FORMAT_LABELS[format] ?? "面试";
}

function statusLabel(request: MeetingRequest, started: boolean) {
  if (request.status === "cancelled") {
    if (request.cancellationReason === "decline") return "候选人已放弃本轮";
    if (request.cancellationReason === "no_show") return "未出席";
  }
  if (request.status === "needs_update" && request.departmentName) return `待${request.departmentName}补充时间`;
  if (request.status === "reschedule" && request.suggestedAt) return "候选人申请改期";
  if (started && (request.status === "invited" || request.status === "confirmed") && request.ratings) {
    if (!interviewLocked(request.ratings)) return "待确认结束";
    return ratingStage(request.ratings, request.departmentName);
  }
  return STATUS_LABELS[request.status] ?? request.status;
}

function localDateTimeInput(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

// Department suggestions can also be free text. Only a complete, valid
// timestamp can populate a datetime-local control.
function suggestedTime(value?: string | null) {
  const text = value?.trim() ?? "";
  if (!text || !/^\d{4}-\d\d-\d\d[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$/.test(text)) return { label: text, value: "" };
  const day = new Date(text.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== text.slice(0, 10)) return { label: text, value: "" };
  const date = new Date(text.replace(" ", "T"));
  if (!Number.isFinite(date.getTime())) return { label: text, value: "" };
  const local = localDateTimeInput(date);
  return { label: dateFormat.format(date), value: parseStartsAtInput(local).error === undefined ? local : "" };
}

function formatTime(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateFormat.format(date) : value;
}

function trimNumber(value: number) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function neutralMetric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? trimNumber(value) : "—";
}

function minuteMetric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? `${trimNumber(value)} 分钟` : "—";
}

function readRequestIdFromUrl() {
  if (typeof window === "undefined" || !window.location) return "";
  try {
    return new URLSearchParams(window.location.search ?? "").get("requestId")?.trim() ?? "";
  } catch {
    return "";
  }
}

function updateRequestIdInUrl(id: string) {
  if (typeof window === "undefined" || !window.history || !window.location) return;
  try {
    if (!window.location.href) return;
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("requestId", id);
    else url.searchParams.delete("requestId");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  } catch {
    // URL hints are helpful but never required for queue actions.
  }
}

function errorStatus(reason: unknown) {
  if (!reason || typeof reason !== "object") return 0;
  const status = (reason as { status?: unknown }).status;
  return typeof status === "number" ? status : 0;
}

function isAuthorizationFailure(reason: unknown) {
  return [401, 403, 404, 410].includes(errorStatus(reason));
}

function conflictMessage(reason: unknown) {
  if (!reason || typeof reason !== "object") return "";
  const message = (reason as { message?: unknown }).message;
  if (typeof message !== "string") return "";
  const summary = message.trim();
  return /^(?:该候选人已由 HR [^\r\n]{1,101}认领|你已认领该候选人|该候选人的负责人已变更)。请刷新待办。$/.test(summary) ? summary : "";
}

function bookingConflict(reason: unknown) {
  if (errorStatus(reason) !== 409) return "";
  const { code, message } = reason as { code?: number; message?: string };
  return code === 4098 && message && [
    "面试官该时段已有安排", "候选人该时段已有安排，请换一个时间", "该场地在此时段已有面试",
  ].includes(message) ? message : "";
}

function failureText(reason: unknown) {
  const status = errorStatus(reason);
  if (status === 409) return conflictMessage(reason) || "记录已更新，请刷新后核对。";
  if (status === 422) return "提交内容未通过校验，请核对填写项。";
  return "未能确认操作结果，请刷新核对后再继续。";
}

function parseStartsAtInput(value: string) {
  const text = value.trim();
  if (!text) return { error: "请选择面试时间。" } as const;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return { error: "请选择有效的面试时间。" } as const;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) && localDateTimeInput(date) !== text) {
    return { error: "请选择有效的面试时间。" } as const;
  }
  if (date.getTime() <= Date.now()) return { error: "请选择晚于当前时间的面试时间。" } as const;
  return { iso: date.toISOString() } as const;
}

export type QueueWorkspace = {
  id: string;
  role: string;
  name?: string;
  code?: string;
} | null;

export type ClaimConflict = {
  enterpriseId: string;
  applicationId: string;
  version: number;
  text: string;
};

type QueueProps = {
  userId: string;
  workspace: QueueWorkspace;
  applicationId?: string;
  onClaimConflict?: (issue: ClaimConflict) => void;
  onRefreshRoster?: () => void;
  onScheduledRounds?: (keys: Set<string>) => void;
  hasDirectAppointments?: boolean;
  renderHeader?: (actions: ReactNode) => ReactNode;
};

type Notice = { id: string; text: string };

type DetailProps = {
  request: MeetingRequest;
  userId: string;
  hrStaff: StaffMember[];
  busy: boolean;
  onAct: (payload: Omit<RequestAction, "version">, successText: string) => Promise<boolean>;
};

function ActionNotice({ notice, error }: { notice: Notice | null; error: string }) {
  if (error) return <p role="alert" className={styles.warning}>{error}</p>;
  if (notice) return <p role="status" className={styles.notice}>{notice.text}</p>;
  return null;
}

function RequestDetail({ request, userId, hrStaff, busy, onAct }: DetailProps) {
  const preferredSlots = (Array.isArray(request.preferredSlots) ? request.preferredSlots : [])
    .filter(slot => typeof slot === "string" && slot.trim())
    .map(suggestedTime);
  const [startsAt, setStartsAt] = useState(() =>
    suggestedTime(request.startsAt).value || preferredSlots.find(slot => slot.value)?.value || "");
  const [location, setLocation] = useState(request.location ?? "");
  const [candidateMessage, setCandidateMessage] = useState(request.candidateMessage ?? "");
  const [feedback, setFeedback] = useState("请补充候选人可面试时间。");
  const [targetHr, setTargetHr] = useState("");
  const [formError, setFormError] = useState("");

  const otherHrs = hrStaff.filter(member => Boolean(member?.userId) && member.userId !== userId);
  const chosenTarget = otherHrs.some(member => member.userId === targetHr)
    ? targetHr
    : otherHrs[0]?.userId ?? "";
  const queued = request.status === "queued";
  const activeStatus = ["claimed", "needs_update", "invited", "confirmed", "reschedule"].includes(request.status);
  const mine = !queued && activeStatus && request.assigneeHrId === userId;
  const canInvite = mine && (request.status === "claimed" || request.status === "reschedule");
  const canAsk = mine && request.status === "claimed";
  const canRelease = mine && request.status === "claimed" && otherHrs.length > 0;
  const canReassign = mine && ["claimed", "needs_update"].includes(request.status) && otherHrs.length > 0;
  const started = useStarted(request.startsAt);
  const canCancel = mine && !interviewLocked(request.ratings);
  const canMarkAbsent = canCancel && started && (request.status === "invited" || request.status === "confirmed");
  const focusLabels = Array.isArray(request.focusLabels)
    ? request.focusLabels.filter((label): label is string => typeof label === "string" && label.trim().length > 0)
    : [];
  const internalNote = typeof request.internalNote === "string" ? request.internalNote.trim() : "";
  const displayName = request.candidateName?.trim() || "候选人";

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return undefined;
    const starts = parseStartsAtInput(startsAt);
    if (starts.error !== undefined) {
      setFormError(starts.error);
      return undefined;
    }
    const place = location.trim();
    if (!place || place.length > 120) {
      setFormError("请填写 1 至 120 个字的面试地点。");
      return undefined;
    }
    const message = candidateMessage.trim();
    const payload: Omit<RequestAction, "version"> = {
      action: "invite", startsAt: starts.iso, location: place,
    };
    if (message) payload.candidateMessage = message;
    const resending = request.status === "reschedule";
    const duration = typeof request.durationMin === "number" && Number.isFinite(request.durationMin)
      ? `${trimNumber(request.durationMin)} 分钟`
      : "未设置";
    const summary = [
      resending ? "确认重新发送面试邀请？" : "确认发送面试邀请？",
      `候选人：${displayName}`,
      `岗位：${request.jobTitle}`,
      `轮次：${interviewName(request.roundNumber)}`,
      `时间：${formatTime(starts.iso)}`,
      `时长：${duration}`,
      `地点：${place}`,
      ...(message ? [`给候选人的留言：${message}`] : []),
      resending ? "确认后将重新通知求职者。" : "确认后将通知求职者。",
    ].join("\n");
    if (typeof window === "undefined" || typeof window.confirm !== "function" || !window.confirm(summary)) {
      return undefined;
    }
    setFormError("");
    return onAct(
      payload,
      resending
        ? "已重新发送面试邀请。"
        : "面试邀请已发送。",
    );
  }

  function askUpdate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return undefined;
    setFormError("");
    return onAct(
      { action: "ask_update", feedback: feedback.trim() },
      "已请用人部门补充时间，更新后会回到这里。",
    );
  }

  function reassign() {
    if (busy) return undefined;
    if (!chosenTarget) {
      setFormError("请选择要转交的 HR。");
      return undefined;
    }
    setFormError("");
    const targetName = otherHrs.find(member => member.userId === chosenTarget)?.displayName?.trim() || "其他 HR";
    return onAct({ action: "reassign", hrId: chosenTarget }, `已转交给 ${targetName}。`);
  }

  function closeRound(action: "cancel" | "no_show") {
    const absent = action === "no_show";
    if (busy || !canCancel || (absent && !canMarkAbsent)) return undefined;
    const summary = [
      absent ? "确认候选人未出席本轮面试？" : "确认取消这次面试安排？",
      `候选人：${displayName}`,
      `岗位：${request.jobTitle}`,
      `轮次：${interviewName(request.roundNumber)}`,
      ...(request.startsAt ? ["时间：" + formatTime(request.startsAt)] : []),
      "仅结束本轮，清除本轮草稿，保留以往评分和投递授权。",
      absent ? "求职者和用人部门会收到未出席通知。"
        : request.invitedAt ? "求职者会收到取消通知。" : "还未发送邀请，求职者不会收到通知。",
    ].join("\n");
    if (typeof window === "undefined" || typeof window.confirm !== "function" || !window.confirm(summary)) {
      return undefined;
    }
    return onAct({ action }, absent ? "已标记未出席，求职者和用人部门已收到通知。" : "面试请求已取消。");
  }

  if (queued) {
    return (
      <>
        <header className={styles.person}>
          <div>
            <h3>{request.teamReview ? request.candidateName || "候选人" : "候选人信息待认领"}</h3>
            <p>{request.jobTitle} · {interviewName(request.roundNumber)}</p>
          </div>
        </header>
        <p className={styles.muted}>{request.teamReview ? "认领后可查看候选人材料和内部记录。" : "认领后才能查看候选人资料、时间偏好和内部备注。"}</p>
        <div className={styles.actions}>
          <button className="btn" type="button" disabled={busy}
            onClick={() => { setFormError(""); return onAct({ action: "claim" }, "已认领面试请求。"); }}>
            认领
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <header className={styles.person}>
        <div>
          <h3>{displayName}</h3>
          <p>{request.jobTitle} · {interviewName(request.roundNumber)}</p>
        </div>
        {started && request.ratings && appointmentTime(request) !== null &&
          <span className="status-chip">{statusLabel(request, started)}</span>}
      </header>

      <div className={styles.presets}>
        {request.startsAt && !canInvite && <p>
          <time dateTime={request.startsAt}>{appointmentRange(request)}</time> · {request.location || "地点待定"}
        </p>}
        <p>{formatLabel(request.format)}{request.durationMin > 0 && ` · ${trimNumber(request.durationMin)} 分钟`}
          {request.assigneeName && ` · 负责 HR ${request.assigneeName}`}</p>
      </div>

      {canInvite && <section className={styles.section} aria-label="建议可约时间">
        <h4>{request.suggestedAt ? "候选人建议的时间" : "建议可约时间"}</h4>
        {preferredSlots.length ? (
          <ul className={styles.slots}>
            {preferredSlots.map(({ label, value }, index) => (
              <li key={`${label}:${index}`}>
                {value ? (
                  <button type="button" aria-pressed={startsAt === value} disabled={busy}
                    onClick={() => { setStartsAt(value); setFormError(""); }}>
                    <time dateTime={value}>{label}</time>
                  </button>
                ) : <span>{label}</span>}
              </li>
            ))}
          </ul>
        ) : <p className={styles.muted}>暂未提供可约时间。</p>}
      </section>}

      {(focusLabels.length > 0 || internalNote) && <details className={styles.section}>
        <summary>{focusLabels.length ? (internalNote ? "面试重点和内部备注" : "面试重点") : "内部备注"}</summary>
        {focusLabels.length > 0 && <ul className={styles.chips} aria-label="重点关注">
          {focusLabels.map((label, index) => <li key={`${label}:${index}`}>{label}</li>)}
        </ul>}
        {internalNote && <section className={styles.internalNote} aria-label="内部备注">
          <h4>内部备注 <span>不会发送给候选人</span></h4>
          <p>{internalNote}</p>
        </section>}
      </details>}

      {request.feedback && (
        <section className={styles.section} aria-label="部门反馈">
          <h4>部门反馈</h4>
          <p className={styles.noteText}>{request.feedback}</p>
        </section>
      )}

      {request.status === "invited" && (
        <p className={styles.inviteState}>
          已通知求职者{request.invitedAt ? ` · ${formatTime(request.invitedAt)}` : ""}。尚未回复，原安排仍有效。
        </p>
      )}
      {request.status === "confirmed" && (
        <p className={styles.confirmedState}>
          候选人已确认参加{request.confirmedAt ? ` · ${formatTime(request.confirmedAt)}` : ""}。
        </p>
      )}
      {request.status === "reschedule" && (
        <p className={styles.warning}>原时间已暂停，请确认新时间后重新发送邀请。</p>
      )}
      {!canInvite && request.candidateMessage && (
        <details className={styles.section}><summary>给候选人的留言</summary>
          <p className={styles.noteText}>{request.candidateMessage}</p>
        </details>
      )}

      {mine && started && (request.status === "invited" || request.status === "confirmed") && request.ratings && (
        request.ratings.hr.status === "submitted"
          ? <p className={styles.muted}>HR 评分已提交，等待{request.departmentName || "用人部门"}评分。{" "}
              <ScoreReminder departmentName={request.departmentName} key={request.id} applicationId={request.applicationId} roundNumber={request.roundNumber}
                side="hr" viewer={userId} busy={busy} availableAt={request.ratings.hr.reminderAvailableAt ?? request.reminderAvailableAt} />
            </p>
          : interviewLocked(request.ratings)
            ? <a className="btn" href={`/recruitment?applicationId=${encodeURIComponent(request.applicationId)}#score`}>填写 HR 评分</a>
            : <button className="btn" type="button" disabled={busy} onClick={() => {
                if (!window.confirm([
                  `确认与${displayName}的${interviewName(request.roundNumber)}已结束？`,
                  `${request.jobTitle} · ${appointmentRange(request)}`,
                  "确认后无法改期、取消或标记未出席。双方可评分，需单独提交。",
                ].join("\n"))) return;
                return onAct({ action: "finish_interview" }, "已确认面试结束。");
              }}>确认面试结束</button>
      )}
      {canInvite && (
        <form className={styles.form} aria-label={request.status === "reschedule" ? "重新发送面试邀请" : "发送面试邀请"} onSubmit={invite}>
          <div className={styles.formRow}>
            <label>
              面试时间
              <input className="field" name="startsAt" type="datetime-local" required
                aria-describedby="hr-interview-time-hint"
                value={startsAt} disabled={busy} onChange={event => {
                  setStartsAt(event.target.value);
                  if (formError) setFormError("");
                }} />
            </label>
            <label>
              面试地点
              <input className="field" name="location" type="text" maxLength={120} required
                placeholder="会议室或线上会议链接"
                value={location} disabled={busy} onChange={event => {
                  setLocation(event.target.value);
                  if (formError) setFormError("");
                }} />
            </label>
          </div>
          <p className={styles.timeHint} id="hr-interview-time-hint">
            时间可改，确认发送后才会通知求职者。
          </p>
          <label>
            给候选人的说明（可选）
            <input className="field" name="candidateMessage" type="text" maxLength={500}
              placeholder="例如：请提前 5 分钟进入会议室"
              value={candidateMessage} disabled={busy}
              onChange={event => setCandidateMessage(event.target.value)} />
          </label>
          {formError && <p role="alert" className={styles.warning}>{formError}</p>}
          <div className={styles.actions}>
            <button className="btn" type="submit" disabled={busy}>
              {request.status === "reschedule" ? "重新发送邀请" : "发送邀请"}
            </button>
          </div>
        </form>
      )}

      {canAsk && (
        <details className={styles.section}>
          <summary>没有合适的时间</summary>
          <form className={styles.askForm} aria-label="请部门补充时间" onSubmit={askUpdate}>
            <label>
              补充说明
              <input className="field" name="feedback" type="text" maxLength={500}
                value={feedback} disabled={busy}
                onChange={event => setFeedback(event.target.value)} />
            </label>
            <div className={styles.actions}>
              <button className="btn-secondary btn-compact" type="submit" disabled={busy}>请部门补充时间</button>
            </div>
          </form>
        </details>
      )}

      {(canReassign || canRelease || canCancel) && (
        <details className={styles.section}>
          <summary>更多操作</summary>
          <div className={styles.manage}>
            {canReassign && (
              <div className={styles.inlineForm}>
                <label>
                  转交给其他 HR
                  <select className="field" value={chosenTarget} disabled={busy}
                    onChange={event => setTargetHr(event.target.value)}>
                    {otherHrs.map(member => (
                      <option key={member.userId} value={member.userId}>
                        {member.displayName?.trim() || "未命名 HR"}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="btn-secondary btn-compact" type="button" disabled={busy || !chosenTarget}
                  onClick={reassign}>转交</button>
              </div>
            )}
            {canRelease && (
              <button className="btn-secondary btn-compact" type="button" disabled={busy}
                onClick={() => onAct({ action: "release" }, "已释放回待认领队列。")}>
                释放回队列
              </button>
            )}
            {canMarkAbsent && (
              <button className="btn-secondary btn-compact" type="button" disabled={busy}
                onClick={() => closeRound("no_show")}>标记未出席</button>
            )}
            {canCancel && (
              <button className="btn-ghost btn-ghost-danger" type="button" disabled={busy}
                onClick={() => closeRound("cancel")}>取消面试</button>
            )}
          </div>
        </details>
      )}
    </>
  );
}

function QueueStats({ stats: value }: { stats: Stats | null }) {
  if (!value?.total) return null;
  return (
    <details className={styles.stats}>
      <summary>处理统计</summary>
      <dl className={styles.metrics}>
        <div>
          <dt>待认领</dt>
          <dd>{neutralMetric(value.queued)}</dd>
        </div>
        <div>
          <dt>超时（24 小时）</dt>
          <dd>{neutralMetric(value.overdue)}</dd>
        </div>
        <div>
          <dt>认领中位时长</dt>
          <dd>{minuteMetric(value.medianClaimMinutes)}</dd>
        </div>
        <div>
          <dt>邀请中位时长</dt>
          <dd>{minuteMetric(value.medianInviteMinutes)}</dd>
        </div>
        <div>
          <dt>一次通过</dt>
          <dd>{neutralMetric(value.firstPass)}</dd>
        </div>
      </dl>
      <p className={styles.muted}>只统计本企业可见的请求。— 表示暂无数据。提醒仅站内可见。</p>
    </details>
  );
}

function RequestCard({ request, selected, onSelect, busy }: {
  request: MeetingRequest;
  selected: boolean;
  onSelect: () => void;
  busy: boolean;
}) {
  const queued = request.status === "queued";
  const started = useStarted(request.startsAt);
  const name = queued && !request.teamReview ? "待认领候选人" : request.candidateName?.trim() || "候选人";
  return (
    <li>
      <button type="button" disabled={busy} aria-pressed={selected} onClick={onSelect}>
        {!queued && request.startsAt && appointmentTime(request) !== null &&
          <time dateTime={request.startsAt}>{appointmentRange(request)}</time>}
        <span className={styles.itemTop}>
          <strong>{name}</strong>
          {request.urgent && <span className={styles.urgentBadge}>加急</span>}
          {request.overdue && <span className={styles.overdueBadge}>超时 24 小时</span>}
        </span>
        <span>{request.jobTitle} · {interviewName(request.roundNumber)}</span>
        <small>
          {statusLabel(request, started)}
          {started && request.ratings && appointmentTime(request) !== null &&
            (request.status === "confirmed" ? " · 已确认参加" : " · 未回复")}
          {request.status === "invited" && (!started || !request.ratings) && " · 待回复"}
        </small>
      </button>
    </li>
  );
}

export default function HrInterviewQueue({ userId, workspace, applicationId, onClaimConflict, renderHeader, onRefreshRoster, onScheduledRounds, hasDirectAppointments }: QueueProps) {
  const enterpriseId = workspace?.id ?? "";
  const active = workspace?.role === "hr" && Boolean(enterpriseId) && Boolean(userId);

  const [requests, setRequests] = useState<MeetingRequest[] | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [hrStaff, setHrStaff] = useState<StaffMember[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [historyOpen, setHistoryOpen] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);

  const mounted = useRef(false);
  const operation = useRef(0);
  const mutation = useRef(0);
  const refreshing = useRef(false);
  const writeLock = useRef(false);
  const busyRef = useRef(false);
  const pendingRefresh = useRef(false);

  const clearRevoked = useCallback((message: string) => {
    operation.current++;
    refreshing.current = false;
    pendingRefresh.current = false;
    busyRef.current = false;
    writeLock.current = false;
    setRequests(null);
    setStats(null);
    setHrStaff([]);
    setSelectedId("");
    setNotice(null);
    setActionError("");
    setBusy(false);
    setChecking(false);
    setError(message);
  }, []);

  const refresh = useCallback(async (options: { background?: boolean } = {}) => {
    if (!active || !mounted.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (writeLock.current) {
      pendingRefresh.current = true;
      return;
    }
    if (refreshing.current && options.background) return;
    refreshing.current = true;
    const ticket = ++operation.current;
    if (!options.background) setChecking(true);
    setError("");
    try {
      const statsRequest = applicationId ? null : Promise.resolve().then(() => requestStats()).catch(reason => {
        if (isAuthorizationFailure(reason)) throw reason;
        return null;
      });
      const staffRequest = Promise.resolve().then(() => staff(enterpriseId)).catch(reason => {
        if (isAuthorizationFailure(reason)) throw reason;
        return [] as StaffMember[];
      });
      const [nextRequests, nextStats, nextStaff] = await Promise.all([
        Promise.resolve().then(() => applicationId ? listRequests(applicationId) : listRequests()), statsRequest, staffRequest,
      ]);
      if (ticket !== operation.current || !mounted.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!Array.isArray(nextRequests)) throw new Error("无法读取面试请求");
      setRequests(nextRequests.filter(request =>
        request.status !== "revoked" &&
        (request.status === "queued" ? !request.assigneeHrId : request.assigneeHrId === userId)
      ));
      setStats(nextStats && typeof nextStats === "object" ? nextStats : null);
      setHrStaff(Array.isArray(nextStaff)
        ? nextStaff.filter(member => member && member.role === "hr")
        : []);
      setChecking(false);
    } catch (reason) {
      if (ticket !== operation.current || !mounted.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (isAuthorizationFailure(reason)) {
        clearRevoked("当前授权已失效，无法读取面试请求。");
      } else {
        setRequests(null);
        setStats(null);
        setHrStaff([]);
        setChecking(false);
        setError("暂时无法读取面试请求，请稍后重试。");
      }
    } finally {
      if (ticket === operation.current) {
        refreshing.current = false;
      }
    }
  }, [active, enterpriseId, applicationId, userId, clearRevoked]);

  useEffect(() => {
    if (!active) {
      operation.current++;
      refreshing.current = false;
      pendingRefresh.current = false;
      writeLock.current = false;
      busyRef.current = false;
      setRequests(null);
      setStats(null);
      setHrStaff([]);
      setSelectedId("");
      setChecking(false);
      setBusy(false);
      setError("");
      setActionError("");
      setNotice(null);
      return () => { mounted.current = false; };
    }
    mounted.current = true;
    operation.current++;
    refreshing.current = false;
    pendingRefresh.current = false;
    writeLock.current = false;
    busyRef.current = false;
    setRequests(null);
    setStats(null);
    setHrStaff([]);
    setNotice(null);
    setActionError("");
    setError("");
    setSelectedId(readRequestIdFromUrl());
    setHistoryOpen(null);
    void refresh({ background: false });

    const scheduler = typeof window !== "undefined" && typeof window.setInterval === "function"
      ? window
      : globalThis;
    const interval = scheduler.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refresh({ background: true });
      }
    }, POLL_INTERVAL_MS);

    const onFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void refresh({ background: false });
      }
    };
    const onVisibility = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") {
        operation.current++;
        refreshing.current = false;
        pendingRefresh.current = false;
        setRequests(null);
        setStats(null);
        setHrStaff([]);
        setChecking(false);
        setNotice(null);
        setActionError("");
      } else {
        void refresh({ background: false });
      }
    };
    const onStorage = () => {
      void refresh({ background: false });
    };

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", onFocus);
      window.addEventListener("pageshow", onFocus);
      window.addEventListener("online", onFocus);
      window.addEventListener("storage", onStorage);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      mounted.current = false;
      refreshing.current = false;
      pendingRefresh.current = false;
      writeLock.current = false;
      busyRef.current = false;
      scheduler.clearInterval(interval);
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("pageshow", onFocus);
        window.removeEventListener("online", onFocus);
        window.removeEventListener("storage", onStorage);
      }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [active, enterpriseId, userId, refresh]);

  const deepLink = readRequestIdFromUrl();
  // A legacy invitation can also appear as an interview in the paged roster.
  useEffect(() => {
    if (!onScheduledRounds || applicationId) return;
    const keys = new Set<string>();
    for (const row of requests ?? []) {
      if (row.status === "invited" || row.status === "confirmed" || row.status === "reschedule") {
        keys.add(`${row.applicationId}:${row.roundNumber}`);
      }
    }
    onScheduledRounds(keys);
  }, [applicationId, requests, onScheduledRounds]);

  const pending = requests?.filter(request => !isEnded(request)) ?? [];
  const single = pending.length === 1 ? pending[0] : null;

  // Only select from the authorized queue. Never substitute a different person for a stale link.
  useEffect(() => {
    if (!requests) return;
    setSelectedId(previous => {
      if (previous && requests.some(request => request.id === previous)) return previous;
      if (deepLink) return requests.some(request => request.id === deepLink) ? deepLink : "";
      if (single) return single.id;
      return applicationId && !pending.length ? requests[0]?.id ?? "" : "";
    });
  }, [requests, applicationId, deepLink, single, pending.length]);

  function selectRequest(id: string) {
    setSelectedId(id);
    setHistoryOpen(null);
    setNotice(null);
    setActionError("");
    updateRequestIdInUrl(id);
  }

  async function runAction(
    target: MeetingRequest,
    payload: Omit<RequestAction, "version">,
    successText: string,
  ) {
    if (!active || busyRef.current || writeLock.current) return false;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setActionError("网络连接已断开，请恢复连接后再操作。");
      return false;
    }
    const ticket = ++mutation.current;
    busyRef.current = true;
    writeLock.current = true;
    pendingRefresh.current = false;
    setBusy(true);
    setActionError("");
    setNotice(null);
    try {
      await actRequest(target.id, { ...payload, version: target.version });
      if (!mounted.current || ticket !== mutation.current) return false;
      if (target.historyClaim) selectRequest(target.id);
      setNotice({ id: target.id, text: successText });
      writeLock.current = false;
      pendingRefresh.current = false;
      await refresh({ background: false });
      return true;
    } catch (reason) {
      // The roster may unmount this queue while it rechecks a competing claim.
      const conflict = payload.action === "claim" && errorStatus(reason) === 409
        ? conflictMessage(reason) : "";
      if (conflict && ticket === mutation.current) {
        onClaimConflict?.({ enterpriseId, applicationId: target.applicationId, version: target.version + 1, text: conflict });
      }
      if (!mounted.current || ticket !== mutation.current) return false;
      if (isAuthorizationFailure(reason)) {
        clearRevoked("当前授权已失效，面试请求已隐藏。");
      } else {
        const conflict = payload.action === "invite" && bookingConflict(reason);
        setActionError(conflict || failureText(reason));
        if (!conflict && errorStatus(reason) === 409) {
          writeLock.current = false;
          pendingRefresh.current = false;
          await refresh({ background: false });
        }
      }
      return false;
    } finally {
      if (ticket === mutation.current) {
        writeLock.current = false;
        busyRef.current = false;
        if (mounted.current) {
          setBusy(false);
          if (pendingRefresh.current) {
            pendingRefresh.current = false;
            void refresh({ background: true });
          }
        }
      }
    }
  }

  const selected = requests?.find(request => request.id === selectedId) ?? (deepLink ? null : single);
  const historyTarget = selected && isEnded(selected) ? selected.id : "";
  const historyRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (historyTarget) historyRow.current?.scrollIntoView({ block: "nearest" });
  }, [historyTarget]);

  if (!active) return null;

  const deepMissing = Boolean(deepLink && requests && !requests.some(request => request.id === deepLink));
  const queued = pending.filter(request => request.status === "queued");
  const reschedule = pending.filter(request => request.status === "reschedule");
  const ended = requests?.filter(isEnded) ?? [];
  const inHistory = ended.length > 0 && (historyOpen ?? Boolean(historyTarget));
  const scheduled = pending.filter(row => row.status === "confirmed" || row.status === "invited")
    .sort((a, b) => (appointmentTime(a) ?? Infinity) - (appointmentTime(b) ?? Infinity));
  const waiting = pending.filter(row => row.status === "claimed" || row.status === "needs_update");
  const groups = [
    { key: "scheduled", title: "已安排", items: scheduled, unit: "场" },
    { key: "reschedule", title: "待改期", items: reschedule, unit: "份" },
    { key: "queued", title: "待认领", items: queued, unit: "份" },
    { key: "waiting", title: "待安排", items: waiting, unit: "份" },
  ].filter(group => group.items.length > 0);
  const firstAction = queued[0] ?? waiting.find(row => row.status === "claimed") ?? reschedule[0];
  const hasPending = groups.length > 0;

  const actions = <>
    {ended.length > 0 && <button type="button" className="action-link" disabled={busy}
      aria-pressed={inHistory} onClick={() => {
        if (historyTarget) selectRequest("");
        setHistoryOpen(!inHistory);
      }}>{inHistory ? "返回待办" : `查看历史 ${ended.length} 条`}</button>}
    <button className="btn-secondary btn-compact" type="button" disabled={checking || busy}
      onClick={() => onRefreshRoster ? onRefreshRoster() : void refresh({ background: false })}>
      刷新约面
    </button>
  </>;

  if (hasDirectAppointments && requests?.length === 0 && !error && !actionError && !deepMissing) {
    return <>{renderHeader?.(actions)}</>;
  }

  return <>
    {renderHeader?.(actions)}
    <section className={styles.queue} aria-labelledby="hr-queue-title" data-hr-queue>
      <header className={styles.head}>
        <div>
          <h2 id="hr-queue-title">{inHistory ? "约面历史" : applicationId ? "这份投递的约面记录" : "面试日程"}</h2>
        </div>
        {!renderHeader && <div className={styles.headActions}>{actions}</div>}
      </header>

      {!applicationId && !inHistory && firstAction && <QueueStats stats={stats} />}
      <ActionNotice notice={notice} error={actionError} />
      {error && (
        <div className={styles.errorBox} role="alert">
          <p>{error}</p>
          <button className="btn-secondary btn-compact" type="button" disabled={checking || busy}
            onClick={() => void refresh({ background: false })}>
            重新加载
          </button>
        </div>
      )}
      {deepMissing && <p className={styles.muted} role="status">链接中的面试请求不在当前列表内，已显示可用请求。</p>}
      {checking && !requests && !error && <p role="status" className={styles.empty}>正在读取面试请求…</p>}
      {!checking && !requests && !error && (
        <div className={styles.empty}>
          <p>暂无可显示的面试请求。</p>
          <a className="btn-secondary btn-compact" href="/recruitment">查看候选人名单</a>
        </div>
      )}
      {applicationId && !actionError && requests?.length === 0 && (
        <div className={styles.empty} role="status">
          <p>用人部门还没有发起约面。</p>
          <a className="btn-secondary btn-compact" href="/recruitment">返回候选人名单</a>
        </div>
      )}
      {requests && !hasDirectAppointments && !inHistory && !hasPending && (!applicationId || ended.length > 0) && (
        <div className={styles.empty} role="status">
          <p>暂无待约面</p>
          {!applicationId && <a className="btn-secondary btn-compact" href="/recruitment">查看候选人名单</a>}
        </div>
      )}
      {hasPending && (!inHistory || (selected && !historyTarget)) && (
        <div className={styles.workspace} hidden={inHistory}>
          <div className={styles.rail}>
            {groups.map(group => (
              <section key={group.key} className={styles.group} aria-label={group.title}>
                <h3 className={styles.groupTitle}>{group.title} <span>{group.items.length} {group.unit}</span></h3>
                <ul className={styles.list}>
                  {group.items.map(request => (
                    <RequestCard key={request.id} request={request}
                      selected={request.id === selected?.id} busy={busy}
                      onSelect={() => selectRequest(request.id)} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
          <div className={styles.detail}>
            {selected && !historyTarget ? (
              <RequestDetail key={`${selected.id}:${selected.version}`} request={selected}
                userId={userId} hrStaff={hrStaff} busy={busy || checking}
                onAct={(payload, successText) => runAction(selected, payload, successText)} />
            ) : (
              <p className={styles.empty} role="status">选择一场面试查看详情</p>
            )}
          </div>
        </div>
      )}
      {inHistory && (
        <ul className={styles.history}>
          {ended.map(request => (
            <li key={request.id} ref={request.id === historyTarget ? historyRow : undefined}
              aria-current={request.id === historyTarget ? "true" : undefined}>
              <div>
                <strong>{request.candidateName?.trim() || "候选人"}</strong>
                <span> · {request.jobTitle} · {interviewName(request.roundNumber)}</span>
                <p className={styles.muted}>
                  {request.startsAt && <time dateTime={request.startsAt}>{formatTime(request.startsAt)} · </time>}
                  {request.historyClaim ? "已评分，接手后可查看结果" : statusLabel(request, false)}
                </p>
              </div>
              {request.historyClaim && (
                <button className="btn-secondary btn-compact" type="button" disabled={busy || checking}
                  onClick={() => void runAction(request, { action: "claim" }, "已接手历史记录。")}>接手历史记录</button>
              )}
              {request.status === "completed" && (
                <a className="btn-secondary btn-compact"
                  href={`/recruitment?applicationId=${encodeURIComponent(request.applicationId)}#results`}>查看结果</a>
              )}
              {request.status === "cancelled" && request.assigneeHrId === userId && request.applicationId &&
                !requests?.some(row => row.applicationId === request.applicationId && !isEnded(row)) && (
                <a className="btn-secondary btn-compact"
                  href={`/recruitment?applicationId=${encodeURIComponent(request.applicationId)}#feedback`}>查看反馈</a>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  </>;
}
