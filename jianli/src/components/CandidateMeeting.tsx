"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { listRequests, type MeetingRequest } from "@/lib/scheduling";
import { completedCount, interviewName } from "@/lib/interview-rounds";
import ApplicationAppointments, { type AppointmentView } from "./ApplicationAppointments";

const appointmentTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric",
  weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

const CANDIDATE_VISIBLE_STATES = new Set<MeetingRequest["status"]>([
  "invited", "confirmed", "reschedule", "cancelled", "revoked", "completed",
]);

export type CandidateMeetingNotice = {
  requestId: string | null;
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
    case "invited":
    case "confirmed": return "已邀请";
    case "reschedule": return "待重新安排";
    case "cancelled":
    case "revoked": return "已取消";
    case "completed": return "已完成";
    default: return "面试安排";
  }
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
    return { kind: "invalid", text: "请求内容无效，请刷新后重试。" };
  }
  return { kind: "unknown", text: "暂时无法更新面试安排，请刷新后重试。" };
}

type MeetingListProps = {
  requests: readonly MeetingRequest[];
  withdrawn: boolean;
  notice?: CandidateMeetingNotice | null;
  legacyAppointments?: readonly AppointmentView[];
  onRefresh?: () => void;
};

export function CandidateMeetingList({
  requests, withdrawn, notice = null, legacyAppointments, onRefresh,
}: MeetingListProps) {
  const visible = requests.filter(request => isCandidateVisibleStatus(request.status));
  const legacy = legacyAppointmentsWithoutMeetingRequests(legacyAppointments, visible);
  const completed = completedCount([...visible, ...legacy]);
  const hasRows = visible.length > 0;
  const showSummary = hasRows || legacy.length > 0;

  return <>
    {notice && <div role={notice.kind === "error" ? "alert" : "status"}
      className={`mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-brand-line bg-[var(--bg-paper)] px-3 py-2 ${notice.kind === "error" ? "text-rose-700" : "text-brand-hover"}`}>
      <span>{notice.text}</span>
      {notice.refresh && <button type="button" className="btn-secondary btn-compact" onClick={() => onRefresh?.()}>刷新安排</button>}
    </div>}
    {showSummary && <p className="mt-2 text-brand-secondary">已面试 {completed} 次</p>}
    {hasRows && <ol role="list" className="mt-2 divide-y divide-brand-line">
      {visible.map(request => {
        const cancelled = isCancelledLike(request, withdrawn);
        const statusLabel = candidateStatusLabel(request.status, withdrawn);
        const time = meetingTime(request.startsAt);
        const message = request.candidateMessage?.trim();
        return <li key={request.id} className="space-y-1 py-2 last:pb-0">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <strong className="font-medium text-brand-ink">{interviewName(request.roundNumber)}</strong>
            <span className={cancelled ? "font-medium text-amber-800" : "font-medium text-brand-hover"}>{statusLabel}{!cancelled && (request.status === "invited" || request.status === "confirmed") && " · 无需回复"}</span>
          </div>
          {!cancelled && request.status === "reschedule" && <p>原时间已取消，请等待新邀请。</p>}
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
            {request.status !== "completed" && message && <p className="whitespace-pre-wrap break-words text-brand-ink">{message}</p>}
          </>}
        </li>;
      })}
    </ol>}
  </>;
}

type CandidateMeetingProps = {
  applicationId: string;
  closed?: boolean;
  version?: number;
  withdrawn: boolean;
  onRefresh?: () => void | Promise<void>;
  legacyAppointments?: readonly AppointmentView[];
};

export default function CandidateMeeting({
  applicationId, version, withdrawn, closed, onRefresh, legacyAppointments,
}: CandidateMeetingProps) {
  const meeting = useCandidateMeeting({ applicationId, version, withdrawn, closed, onRefresh });
  const entries = meeting.entries;
  const loadError = !withdrawn ? meeting.loadError : "";
  const hasNewContent = entries.length > 0 || Boolean(loadError) || (legacyAppointments?.length ?? 0) > 0;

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
        withdrawn={withdrawn}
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

function useCandidateMeeting({ applicationId, version, withdrawn, closed, onRefresh }: CandidateMeetingProps) {
  const [requests, setRequests] = useState<MeetingRequest[] | null>(null);
  const [loadError, setLoadError] = useState("");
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
    const identityChanged = previousIdRef.current !== applicationId;
    previousIdRef.current = applicationId;
    const ticket = ++ticketRef.current;
    let cancelled = false;
    if (identityChanged) {
      setRequests(null);
      setLoadError("");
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
  }, [applicationId, version]);

  const entries = candidateMeetingRequests(requests, applicationId);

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
    if (!applicationId || withdrawn || closed || !requests || loadError) return;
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
  }, [applicationId, version, withdrawn, closed, requests, loadError, triggerParentRefresh]);

  const refresh = useCallback(async () => {
    if (!applicationIdRef.current) return;
    const ticket = ticketRef.current;
    setLoadError("");
    try {
      const list = await listRequests(applicationIdRef.current);
      if (ticket !== ticketRef.current) return;
      if (Array.isArray(list)) setRequests(list);
      triggerParentRefresh();
    } catch (error) {
      if (ticket !== ticketRef.current) return;
      const failure = candidateActionFailure(error);
      setLoadError(failure.kind === "unavailable" ? "当前面试安排不可访问。" : "暂时无法读取面试安排，请稍后重试。");
    }
  }, [triggerParentRefresh]);

  return {
    entries,
    loadError,
    refresh,
  };
}
