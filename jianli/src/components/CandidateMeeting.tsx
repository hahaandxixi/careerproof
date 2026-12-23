"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { actRequest, listRequests, type MeetingRequest } from "@/lib/scheduling";
import type { ApplicationView } from "@/lib/api/client";
import { completedCount, completedLabel, interviewName } from "@/lib/interview-rounds";
import ApplicationAppointments, { type AppointmentView } from "./ApplicationAppointments";
import CandidateMeetingReply, { type ReplyHandler } from "./CandidateMeetingReply";

const appointmentTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric",
  weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

const CANDIDATE_VISIBLE_STATES = new Set<MeetingRequest["status"]>([
  "invited", "confirmed", "reschedule", "cancelled", "revoked", "completed",
]);

export type CandidateMeetingNotice = {
  requestId: string | null;
  version?: number;
  kind: "error" | "status";
  text: string;
  refresh?: boolean;
};

export function isCandidateVisibleStatus(status: MeetingRequest["status"] | string): boolean {
  return CANDIDATE_VISIBLE_STATES.has(status as MeetingRequest["status"]);
}

export function isCancelledLike(request: Pick<MeetingRequest, "status">, withdrawn: boolean): boolean {
  if (withdrawn) return request.status !== "completed";
  return request.status === "cancelled" || request.status === "revoked";
}

export function candidateStatusLabel(status: MeetingRequest["status"] | string, withdrawn = false): string {
  if (withdrawn && status !== "completed") return "已取消";
  switch (status) {
    case "invited": return "已邀请";
    case "confirmed": return "已确认参加";
    case "reschedule": return "待重新安排";
    case "cancelled":
    case "revoked": return "已取消";
    case "completed": return "已完成";
    default: return "面试安排";
  }
}

function visibleMeetingLabel(row: MeetingRequest, withdrawn = false) {
  if (!withdrawn && row.status === "cancelled") {
    if (row.cancellationReason === "decline") return "已放弃本轮";
    if (row.cancellationReason === "no_show") return "未出席";
  }
  return candidateStatusLabel(row.status, withdrawn);
}

export type CandidateProgress = {
  applicationId: string;
  version: number;
  label: string;
  rounds?: Pick<MeetingRequest, "roundNumber" | "status" | "invitedAt" | "confirmedAt" | "cancellationReason">[];
};

function progressOf(row: MeetingRequest): CandidateProgress {
  const label = row.status === "invited" ? "已收到面试邀请"
    : row.status === "confirmed" ? "已确认参加面试"
    : row.status === "cancelled" && row.cancellationReason === "decline" ? "已放弃本轮面试"
    : "面试" + visibleMeetingLabel(row);
  return { applicationId: row.applicationId, version: row.version, label };
}

export function candidateMeetingProgress(rows: MeetingRequest[], applicationId: string) {
  const visible = candidateMeetingRequests(rows, applicationId);
  const last = visible.at(-1);
  if (!last) return;
  return {
    ...progressOf(last),
    rounds: visible.map(({ roundNumber, status, invitedAt, confirmedAt, cancellationReason }) =>
      ({ roundNumber, status, invitedAt, confirmedAt, cancellationReason })),
  };
}

// The legacy appointment status cannot distinguish a time change from a
// cancellation. Read the candidate's public replies once for the visible page.
export function useCandidateProgress(items: ApplicationView[]) {
  const [page, setPage] = useState(() => new Map<string, CandidateProgress>());
  const [opened, setOpened] = useState<CandidateProgress>();
  useEffect(() => {
    const relevant = items.filter(item => item.status !== "withdrawn" && !item.finalResult &&
      (item.appointments?.length || item.events.some(event => event.type.startsWith("scheduled:"))));
    if (!relevant.length) return;
    let active = true;
    listRequests().then(rows => {
      if (!active) return;
      const next = new Map<string, CandidateProgress>();
      for (const item of relevant) {
        const progress = candidateMeetingProgress(rows, item.id);
        if (progress) next.set(item.id, progress);
      }
      setPage(next);
    }, () => {
      if (active) setPage(new Map(relevant.map(item => [item.id, {
        applicationId: item.id, version: item.workflowVersion ?? 0, label: "面试安排待核对",
      }])));
    });
    return () => { active = false; };
  }, [items]);
  function progressFor(item: ApplicationView) {
    const bulk = page.get(item.id);
    return opened?.applicationId === item.id && (!bulk || opened.version >= bulk.version) ? opened : bulk;
  }
  return { progressFor, setOpened };
}

export function meetingFormatLabel(format: MeetingRequest["format"] | string): string {
  switch (format) {
    case "video": return "在线";
    case "onsite": return "现场";
    case "phone": return "电话";
    default: return "面试";
  }
}

export function meetingDurationLabel(durationMin: number | null | undefined): string {
  return typeof durationMin === "number" && Number.isFinite(durationMin) && durationMin > 0
    ? `${durationMin} 分钟`
    : "时长待通知";
}

export function meetingTime(startsAt: string | null | undefined): { text: string; dateTime: string } | null {
  if (!startsAt) return null;
  const time = Date.parse(startsAt);
  if (!Number.isFinite(time)) return null;
  return { text: appointmentTime.format(time), dateTime: startsAt };
}

export function meetingLocationLabel(request: Pick<MeetingRequest, "format" | "location">): string {
  const location = request.location?.trim();
  if (location) return location;
  if (request.format === "video") return "会议链接待通知";
  if (request.format === "phone") return "电话方式待通知";
  return "地点待通知";
}

export function candidateMeetingRequests(
  requests: readonly MeetingRequest[] | null | undefined,
  applicationId: string,
): MeetingRequest[] {
  if (!applicationId || !Array.isArray(requests)) return [];
  const active = (status: MeetingRequest["status"]) =>
    status === "invited" || status === "confirmed" || status === "reschedule";
  const byRound = new Map<number, { request: MeetingRequest; active: boolean; order: number; at: number }>();
  requests.forEach((request, order) => {
    if (!request || request.applicationId !== applicationId) return;
    if (!isCandidateVisibleStatus(request.status)) return;
    if (typeof request.roundNumber !== "number" || !Number.isFinite(request.roundNumber)) return;
    const at = Number.isFinite(Date.parse(request.createdAt)) ? Date.parse(request.createdAt) : 0;
    const next = { request, active: active(request.status), order, at };
    const previous = byRound.get(request.roundNumber);
    if (!previous
      || (next.active && !previous.active)
      || (next.active === previous.active && (next.at > previous.at || (next.at === previous.at && next.order > previous.order)))) {
      byRound.set(request.roundNumber, next);
    }
  });
  return [...byRound.values()]
    .sort((a, b) => a.request.roundNumber - b.request.roundNumber || a.order - b.order)
    .map(item => item.request);
}

export function legacyAppointmentsWithoutMeetingRequests<T extends { roundNumber: number }>(
  appointments: readonly T[] | null | undefined,
  requests: readonly MeetingRequest[],
): T[] {
  if (!Array.isArray(appointments)) return [];
  const rounds = new Set(requests.map(request => request.roundNumber));
  return appointments.filter(appointment => !rounds.has(appointment.roundNumber));
}

export function candidateActionFailure(error: unknown): {
  kind: "conflict" | "unavailable" | "invalid" | "unknown";
  text: string;
} {
  const rawStatus = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  const status = typeof rawStatus === "number" ? rawStatus : undefined;
  if (status === 409) {
    return { kind: "conflict", text: "面试安排已有更新，请刷新后查看最新状态。" };
  }
  if (status === 401 || status === 403 || status === 404 || status === 410) {
    return { kind: "unavailable", text: "当前面试安排不可访问，请刷新投递记录。" };
  }
  if (status === 422) {
    return { kind: "invalid", text: "请核对建议时间，另选一个晚于现在的时间。" };
  }
  return { kind: "unknown", text: "回执是否送达还无法确认，请先刷新安排，避免重复提交。" };
}

type MeetingListProps = {
  headingStatus?: string;
  requests: readonly MeetingRequest[];
  withdrawn: boolean;
  notice?: CandidateMeetingNotice | null;
  legacyAppointments?: readonly AppointmentView[];
  onRefresh?: () => void;
  onReply?: ReplyHandler;
  busy?: boolean;
};

export function CandidateMeetingList({
  requests, withdrawn, headingStatus, notice = null, legacyAppointments, onRefresh, onReply, busy = false,
}: MeetingListProps) {
  const visible = requests.filter(request => isCandidateVisibleStatus(request.status));
  const legacy = legacyAppointmentsWithoutMeetingRequests(legacyAppointments, visible);
  const summary = completedLabel(completedCount([...visible, ...legacy]));
  const hasRows = visible.length > 0;

  return <>
    {notice && <div role={notice.kind === "error" ? "alert" : "status"}
      className={`mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-brand-line bg-[var(--bg-paper)] px-3 py-2 ${notice.kind === "error" ? "text-rose-700" : "text-brand-hover"}`}>
      <span>{notice.text}</span>
      {notice.refresh && <button type="button" className="btn-secondary btn-compact" onClick={() => onRefresh?.()}>刷新安排</button>}
    </div>}
    {summary && <p className="mt-2 text-brand-secondary">{summary}</p>}
    {hasRows && <ol role="list" className="mt-2 divide-y divide-brand-line">
      {visible.map(request => {
        const cancelled = isCancelledLike(request, withdrawn);
        const reason = !withdrawn && request.status === "cancelled" ? request.cancellationReason : null;
        const confirmedInHeading = !withdrawn && request.status === "confirmed" &&
          request === visible.at(-1) && headingStatus === progressOf(request).label;
        const time = meetingTime(request.startsAt);
        const proposed = meetingTime(request.suggestedAt);
        const message = request.candidateMessage?.trim();
        return <li key={request.id} className="space-y-1 py-2 last:pb-0">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong className="font-medium text-brand-ink">{interviewName(request.roundNumber)}</strong>
            {!confirmedInHeading && <span className={cancelled ? "font-medium text-amber-800" : "font-medium text-brand-hover"}>
              {visibleMeetingLabel(request, withdrawn)}
            </span>}
          </div>
          {reason === "decline" && <p>仅取消本轮面试，投递和材料授权仍然保留。</p>}
          {reason === "no_show" && <p>企业已将本轮标记为未出席。如有误，请联系招聘方。</p>}
          {!cancelled && request.status === "reschedule" && <>
            {proposed && <p>你建议的时间　<time dateTime={proposed.dateTime}>{proposed.text}</time></p>}
            <p>原时间已暂停，请等待新邀请。</p>
            {message && <p className="whitespace-pre-wrap break-words">企业留言　{message}</p>}
          </>}
          {!cancelled && request.status !== "reschedule" && <>
            <p className="text-brand-ink">
              <span>{meetingFormatLabel(request.format)}</span>
              <span aria-hidden="true"> · </span>
              <span>{meetingDurationLabel(request.durationMin)}</span>
              <span aria-hidden="true"> · </span>
              {time
                ? <time dateTime={time.dateTime}>{time.text}</time>
                : <span>时间待通知</span>}
            </p>
            {request.status !== "completed" && <p className="whitespace-pre-wrap break-words text-brand-secondary">{meetingLocationLabel(request)}</p>}
            {request.status !== "completed" && message && <p className="whitespace-pre-wrap break-words text-brand-ink">企业留言　{message}</p>}
            {time && onReply && !notice?.refresh && (request.status === "invited" || request.status === "confirmed") &&
              <CandidateMeetingReply key={request.version} row={request} onReply={onReply} busy={busy} />}
          </>}
        </li>;
      })}
    </ol>}
  </>;
}

type CandidateMeetingProps = {
  applicationId: string;
  headingStatus?: string;
  closed?: boolean;
  version?: number;
  withdrawn: boolean;
  onRefresh?: () => void | Promise<void>;
  legacyAppointments?: readonly AppointmentView[];
  onProgress?: (progress: CandidateProgress) => void;
};

export default function CandidateMeeting({
  applicationId, version, withdrawn, closed, onRefresh, legacyAppointments, onProgress, headingStatus,
}: CandidateMeetingProps) {
  const meeting = useCandidateMeeting({ applicationId, version, withdrawn, closed, onRefresh, onProgress });
  const entries = meeting.entries;
  const loadError = !withdrawn ? meeting.loadError : "";
  const hasNewContent = entries.length > 0 || Boolean(loadError || (!withdrawn && meeting.notice))
    || (legacyAppointments?.length ?? 0) > 0;

  return <ApplicationAppointments
    appointments={legacyAppointments}
    withdrawn={withdrawn}
    excludeRounds={entries.map(request => request.roundNumber)}
  >
    {hasNewContent && <>
      {loadError && <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-rose-700">
        <span>{loadError}</span>
        <button type="button" className="btn-secondary btn-compact" onClick={() => void meeting.refresh()}>重试</button>
      </div>}
      <CandidateMeetingList
        requests={entries}
        headingStatus={headingStatus}
        withdrawn={withdrawn}
        busy={meeting.busy}
        notice={withdrawn ? null : meeting.notice}
        onReply={withdrawn || closed || loadError ? undefined : meeting.reply}
        legacyAppointments={legacyAppointments}
        onRefresh={() => void meeting.refresh()}
      />
    </>}
  </ApplicationAppointments>;
}

export function meetingChanged(previous: MeetingRequest[], next: MeetingRequest[], applicationId: string) {
  const before = candidateMeetingRequests(previous, applicationId);
  const after = candidateMeetingRequests(next, applicationId);
  return before.length !== after.length || after.some((row, i) =>
    row.id !== before[i].id || row.status !== before[i].status || row.version !== before[i].version);
}

// Workbench rows are keyed by invitation and version. The parent already
// refreshes the full list, so only the open tracking detail needs its own poll.
export function WorkbenchInvitation({ request, onRefresh }: { request: MeetingRequest; onRefresh: () => void }) {
  const { entries, reply, busy, notice, loadError, refresh } = useCandidateMeeting({
    applicationId: request.applicationId, version: request.version, withdrawn: false, onRefresh,
  }, request);
  const current = entries.at(-1);
  return <>
    {notice && <p role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</p>}
    {loadError && <p role="alert">{loadError}</p>}
    {notice?.refresh || loadError
      ? <button type="button" className="btn-secondary btn-compact" onClick={() => void refresh()}>刷新安排</button>
      : current?.status === "invited" && current.id === request.id && current.version === request.version &&
        <CandidateMeetingReply row={current} busy={busy} onReply={reply} />}
  </>;
}

function useCandidateMeeting({ applicationId, version, withdrawn, closed, onRefresh, onProgress }: CandidateMeetingProps, invitation?: MeetingRequest) {
  const fromList = !!invitation;
  const [requests, setRequests] = useState<MeetingRequest[] | null>(() => invitation ? [invitation] : null);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<CandidateMeetingNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const ticketRef = useRef(0);
  const previousIdRef = useRef<string | null>(null);
  const applicationIdRef = useRef(applicationId);
  const onRefreshRef = useRef(onRefresh);
  applicationIdRef.current = applicationId;
  onRefreshRef.current = onRefresh;

  useEffect(() => () => {
    ticketRef.current++;
  }, []);

  useEffect(() => {
    if (fromList) return;
    const identityChanged = previousIdRef.current !== applicationId;
    previousIdRef.current = applicationId;
    const ticket = ++ticketRef.current;
    let cancelled = false;
    writing.current = false;
    setBusy(false);
    if (identityChanged) {
      setRequests(null);
      setLoadError("");
      setNotice(null);
    }
    if (!applicationId) return;
    void (async () => {
      try {
        const list = await listRequests(applicationId);
        if (cancelled || ticket !== ticketRef.current) return;
        setRequests(Array.isArray(list) ? list : []);
        setLoadError("");
      } catch (error) {
        if (cancelled || ticket !== ticketRef.current) return;
        setRequests([]);
        const failure = candidateActionFailure(error);
        setLoadError(failure.kind === "unavailable" ? "当前面试安排不可访问。" : "暂时无法读取面试安排，请稍后重试。");
      }
    })();
    return () => { cancelled = true; };
  }, [applicationId, version, withdrawn, fromList]);

  const entries = candidateMeetingRequests(requests, applicationId);
  useEffect(() => {
    if (!onProgress || !requests) return;
    const progress = candidateMeetingProgress(requests, applicationId);
    if (progress) onProgress(progress);
  }, [requests, applicationId, onProgress]);

  const triggerParentRefresh = useCallback(() => {
    const refresh = onRefreshRef.current;
    if (!refresh) return;
    try {
      void Promise.resolve(refresh()).catch(() => {});
    } catch {
      // Parent refresh is best-effort after the invitation list changes.
    }
  }, []);

  // Only the open application needs live updates. Reload its invitation list
  // when the workflow version changes and ignore stale responses.
  useEffect(() => {
    if (fromList || !applicationId || withdrawn || closed || !requests || loadError || busy || notice?.refresh) return;
    let cancelled = false;
    let reading = false;
    const ticket = ticketRef.current;
    const active = () => !cancelled && ticket === ticketRef.current
      && document.visibilityState === "visible";
    const check = async () => {
      if (reading || !active()) return;
      reading = true;
      try {
        const rows = await listRequests(applicationId);
        if (!active() || !meetingChanged(requests, rows, applicationId)) return;
        setRequests(rows);
        setNotice(null);
        triggerParentRefresh();
      } catch (error) {
        if (!active()) return;
        const unavailable = candidateActionFailure(error).kind === "unavailable";
        if (unavailable) setRequests([]);
        setLoadError(unavailable ? "当前面试安排不可访问。" : "暂时无法更新面试安排，请重试。");
      } finally {
        reading = false;
      }
    };
    const timer = window.setInterval(check, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [applicationId, version, withdrawn, closed, requests, loadError, busy, notice?.refresh, triggerParentRefresh, fromList]);

  const refresh = useCallback(async () => {
    if (!applicationIdRef.current || writing.current) return;
    const ticket = ++ticketRef.current;
    try {
      const list = await listRequests(applicationIdRef.current);
      if (ticket !== ticketRef.current) return;
      setRequests(list);
      setLoadError("");
      setNotice(null);
      triggerParentRefresh();
    } catch (error) {
      if (ticket !== ticketRef.current) return;
      const failure = candidateActionFailure(error);
      setLoadError(failure.kind === "unavailable" ? "当前面试安排不可访问。" : "暂时无法读取面试安排，请稍后重试。");
    }
  }, [triggerParentRefresh]);

  const reply: ReplyHandler = async (row, payload) => {
    if (withdrawn || closed || writing.current || row.applicationId !== applicationId) return;
    writing.current = true;
    const ticket = ++ticketRef.current;
    setBusy(true);
    setNotice(null);
    try {
      const saved = await actRequest(row.id, payload);
      if (ticket !== ticketRef.current) return;
      const expected = { confirm: "confirmed", decline: "cancelled", reschedule: "reschedule" }[payload.action];
      if (!saved || saved.id !== row.id || saved.applicationId !== applicationId
        || saved.version <= row.version || saved.status !== expected) {
        setNotice({ requestId: row.id, kind: "error", refresh: true, text: "请刷新安排，核对最新回执。" });
        return;
      }
      setRequests(previous => previous?.map(item => item.id === row.id ? saved : item) ?? [saved]);
      const text = {
        confirm: "企业已收到回执。",
        reschedule: "改期申请已送达，请等待新邀请。",
        decline: "已通知企业你放弃本轮面试。",
      }[payload.action];
      setNotice({ requestId: row.id, version: saved.version, kind: "status", text });
      triggerParentRefresh();
    } catch (error) {
      if (ticket !== ticketRef.current) return;
      const failure = candidateActionFailure(error);
      if (failure.kind === "unavailable") setRequests([]);
      setNotice({ requestId: row.id, kind: "error", text: failure.text, refresh: failure.kind !== "invalid" });
    } finally {
      if (ticket === ticketRef.current) {
        writing.current = false;
        setBusy(false);
      }
    }
  };

  const currentNotice = notice?.version !== undefined &&
    !entries.some(row => row.id === notice.requestId && row.version === notice.version) ? null : notice;
  return { entries, loadError, refresh, reply, notice: currentNotice, busy };
}
