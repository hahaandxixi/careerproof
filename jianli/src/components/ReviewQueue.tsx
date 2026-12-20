"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import { claimReview, reviewTickets, transferReview, type ReviewTicket } from "@/lib/departments";
import { listRequests, staff, type MeetingRequest, type StaffMember } from "@/lib/scheduling";
import { completedCount, interviewName } from "@/lib/interview-rounds";
import type { Workspace } from "@/lib/workspace";
import styles from "./ReviewQueue.module.css";

const POLL_INTERVAL_MS = 15_000;
const EMPTY_INTERVIEW = { applicationId: "", status: "idle", request: null } as const;

const TABS = [
  { key: "available", label: "部门待办" },
  { key: "mine", label: "我负责的" },
] as const;

type Tab = (typeof TABS)[number]["key"];

type InterviewState =
  | { applicationId: string; status: "idle" | "loading" | "error"; request: null }
  | { applicationId: string; status: "ready"; completed: number; request: MeetingRequest | null };

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
  hour12: false,
});

function errorStatus(reason: unknown): number {
  if (!reason || typeof reason !== "object") return 0;
  const status = (reason as { status?: unknown }).status;
  return typeof status === "number" ? status : 0;
}

function isReadAuthFailure(reason: unknown): boolean {
  return [401, 403, 404, 410].includes(errorStatus(reason));
}

function isActionAuthFailure(reason: unknown): boolean {
  return [401, 403, 410].includes(errorStatus(reason));
}

function failureText(reason: unknown): string {
  const status = errorStatus(reason);
  if (status === 409 || status === 404) {
    const message = reason instanceof Error ? reason.message.trim() : "";
    return message && !/^请求失败（HTTP/.test(message)
      ? message
      : "记录已更新，已刷新待办，请核对后再操作。";
  }
  if (status === 422) return "提交内容未通过校验，请核对。";
  return "未能确认操作结果，请刷新核对后再继续。";
}

function formatTime(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? dateFormat.format(date) : value;
}

function ticketHref(ticket: ReviewTicket): string {
  const applicationId = encodeURIComponent(ticket.applicationId);
  const jobId = encodeURIComponent(ticket.jobId);
  return `/jobs/${jobId}/applications?applicationId=${applicationId}#application-${applicationId}`;
}

function navigate(path: string): void {
  if (typeof window === "undefined" || !window.location) return;
  try {
    if (typeof window.location.assign === "function") {
      window.location.assign(path);
      return;
    }
  } catch {
    // Fall back to href when assign is unavailable.
  }
  try {
    window.location.href = path;
  } catch {
    // Navigation can be blocked in embedded frames; the visible link still works.
  }
}

function normalizeTickets(value: unknown): ReviewTicket[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is ReviewTicket => {
    if (!row || typeof row !== "object") return false;
    const item = row as ReviewTicket;
    return typeof item.applicationId === "string" &&
      typeof item.jobId === "string" &&
      (item.state === "available" || item.state === "mine");
  });
}

function memberName(member: StaffMember): string {
  const name = typeof member.displayName === "string" ? member.displayName.trim() : "";
  return name || "未命名成员";
}

function sameDepartmentPeers(
  rows: StaffMember[] | null,
  workspace: Workspace,
  userId: string,
): StaffMember[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const result: StaffMember[] = [];
  for (const row of rows) {
    if (!row || row.role !== "reviewer" || !row.userId || row.userId === userId) continue;
    const sameDepartment = workspace?.departmentId && row.departmentId
      ? row.departmentId === workspace.departmentId
      : Boolean(workspace?.departmentName) && row.departmentName === workspace.departmentName;
    if (!sameDepartment || seen.has(row.userId)) continue;
    seen.add(row.userId);
    result.push(row);
  }
  return result;
}

function scopedRequests(value: unknown, applicationId: string, jobId: string): MeetingRequest[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is MeetingRequest => {
    if (!row || typeof row !== "object") return false;
    const item = row as MeetingRequest;
    if (item.applicationId !== applicationId || typeof item.status !== "string") return false;
    if (jobId && item.jobId && item.jobId !== jobId) return false;
    return true;
  });
}

function timestamp(value?: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function currentRequest(rows: MeetingRequest[]): MeetingRequest | null {
  if (!rows.length) return null;
  return [...rows].sort((a, b) => {
    const roundA = Number.isFinite(Number(a.roundNumber)) ? Number(a.roundNumber) : 0;
    const roundB = Number.isFinite(Number(b.roundNumber)) ? Number(b.roundNumber) : 0;
    if (roundA !== roundB) return roundB - roundA;
    const created = timestamp(b.createdAt) - timestamp(a.createdAt);
    if (created !== 0) return created;
    return String(b.id ?? "").localeCompare(String(a.id ?? ""));
  })[0] ?? null;
}

// Only short progress text is shown here; candidate/HR names and materials stay on the application page.
function interviewHint(request: MeetingRequest | null, now: number): {
  label: string;
  detail: string;
  action: string | null;
} {
  if (!request) {
    return { label: "尚未发起约面", detail: "可进入投递发起约面。", action: null };
  }
  switch (request.status) {
    case "queued":
      return { label: "待 HR 认领", detail: "等待 HR 认领面试请求。", action: null };
    case "claimed":
      return { label: "已交给 HR", detail: "等待 HR 发出面试邀请。", action: null };
    case "needs_update":
      return { label: "待补充时间", detail: "HR 请求补充可约时间。", action: "补充可约时间" };
    case "invited":
    case "confirmed": {
      const startsAt = timestamp(request.startsAt);
      return startsAt > 0 && startsAt <= now
        ? { label: "待评分", detail: "面试结束后填写评分。", action: "填写评分" }
        : { label: "已邀请", detail: formatTime(request.startsAt) || "面试时间待安排", action: null };
    }
    case "reschedule":
      return { label: "待改期", detail: "等待 HR 按新时间重新发出邀请。", action: null };
    case "completed":
      return { label: "已评分", detail: "可以查看评分或约下一面。", action: null };
    case "cancelled":
      return { label: "已取消", detail: "本轮约面已取消。", action: null };
    case "revoked":
      return { label: "已撤回", detail: "本轮约面已撤回。", action: null };
    default:
      return { label: "面试状态待核对", detail: "请进入投递查看当前进度。", action: null };
  }
}

function setConstInterviewIdle(
  setInterview: Dispatch<SetStateAction<InterviewState>>,
) {
  setInterview(previous => previous.applicationId === "" && previous.status === "idle"
    ? previous
    : { applicationId: "", status: "idle", request: null });
}

export default function ReviewQueue({
  userId,
  workspace,
}: {
  userId: string;
  workspace: Workspace;
}) {
  const enterpriseId = workspace?.id ?? "";
  const active = workspace?.role === "reviewer" && Boolean(enterpriseId) && Boolean(userId);

  const [tickets, setTickets] = useState<ReviewTicket[] | null>(null);
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const [tab, setTab] = useState<Tab>("available");
  const [focusIndex, setFocusIndex] = useState(0);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [transferId, setTransferId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [interview, setInterview] = useState<InterviewState>(EMPTY_INTERVIEW);
  const [interviewTick, setInterviewTick] = useState(0);

  const mounted = useRef(false);
  const operation = useRef(0);
  const interviewOperation = useRef(0);
  const mutation = useRef(0);
  const refreshing = useRef(false);
  const writeLock = useRef(false);
  const busyRef = useRef(false);
  const pendingRefresh = useRef(false);

  const clearRevoked = useCallback((message: string) => {
    operation.current++;
    interviewOperation.current++;
    mutation.current++;
    refreshing.current = false;
    pendingRefresh.current = false;
    writeLock.current = false;
    busyRef.current = false;
    setTickets(null);
    setStaffList([]);
    setTransferId("");
    setTargetId("");
    setConstInterviewIdle(setInterview);
    setNotice("");
    setActionError("");
    setBusy(false);
    setChecking(false);
    setLoadError(message);
  }, []);

  const refresh = useCallback(async (options: { background?: boolean; clear?: boolean } = {}) => {
    if (!active || !mounted.current) return false;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    if (writeLock.current) {
      pendingRefresh.current = true;
      return false;
    }
    if (options.background && refreshing.current) return false;

    const ticket = ++operation.current;
    refreshing.current = true;
    if (!options.background) setChecking(true);
    if (!options.background || options.clear) {
      setTickets(null);
      setTransferId("");
      setTargetId("");
    }
    setLoadError("");
    try {
      const staffRequest = Promise.resolve().then(() => staff(enterpriseId)).catch(reason => {
        if (isReadAuthFailure(reason)) throw reason;
        return [] as StaffMember[];
      });
      const [nextTickets, nextStaff] = await Promise.all([
        Promise.resolve().then(() => reviewTickets()),
        staffRequest,
      ]);
      if (ticket !== operation.current || !mounted.current) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      setTickets(normalizeTickets(nextTickets));
      setStaffList(Array.isArray(nextStaff) ? nextStaff : []);
      setInterviewTick(value => value + 1);
      setChecking(false);
      return true;
    } catch (reason) {
      if (ticket !== operation.current || !mounted.current) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      if (isReadAuthFailure(reason)) {
        clearRevoked("当前授权已失效，部门待办已隐藏。");
      } else {
        setTickets(null);
        setStaffList([]);
        setTransferId("");
        setTargetId("");
        setConstInterviewIdle(setInterview);
        setChecking(false);
        setLoadError("暂时无法读取部门待办，请稍后重试。");
      }
      return false;
    } finally {
      if (ticket === operation.current) refreshing.current = false;
    }
  }, [active, enterpriseId, clearRevoked]);

  useEffect(() => {
    if (!active) {
      operation.current++;
      interviewOperation.current++;
      mutation.current++;
      refreshing.current = false;
      pendingRefresh.current = false;
      writeLock.current = false;
      busyRef.current = false;
      setTickets(null);
      setStaffList([]);
      setFocusIndex(0);
      setTransferId("");
      setTargetId("");
      setConstInterviewIdle(setInterview);
      setChecking(false);
      setBusy(false);
      setLoadError("");
      setActionError("");
      setNotice("");
      return () => { mounted.current = false; };
    }

    mounted.current = true;
    operation.current++;
    interviewOperation.current++;
    mutation.current++;
    refreshing.current = false;
    pendingRefresh.current = false;
    writeLock.current = false;
    busyRef.current = false;
    setTickets(null);
    setStaffList([]);
    setTab("available");
    setFocusIndex(0);
    setTransferId("");
    setTargetId("");
    setConstInterviewIdle(setInterview);
    setChecking(false);
    setBusy(false);
    setLoadError("");
    setActionError("");
    setNotice("");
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
        interviewOperation.current++;
        mutation.current++;
        refreshing.current = false;
        pendingRefresh.current = false;
        writeLock.current = false;
        busyRef.current = false;
        setTickets(null);
        setStaffList([]);
        setTransferId("");
        setTargetId("");
        setConstInterviewIdle(setInterview);
        setChecking(false);
        setBusy(false);
        setActionError("");
        setNotice("");
      } else {
        void refresh({ background: false });
      }
    };
    const onStorage = () => { void refresh({ background: false }); };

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

  const visible = (tickets ?? []).filter(ticket => ticket.state === tab);
  const safeIndex = visible.length ? Math.min(Math.max(focusIndex, 0), visible.length - 1) : 0;
  const focused = visible[safeIndex];
  const focusedMineId = tab === "mine" && focused ? focused.applicationId : "";
  const focusedMineJobId = tab === "mine" && focused ? focused.jobId : "";

  useEffect(() => {
    if (!active || !focusedMineId) {
      interviewOperation.current++;
      setConstInterviewIdle(setInterview);
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      interviewOperation.current++;
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setInterview({ applicationId: focusedMineId, status: "error", request: null });
      return;
    }
    const current = ++interviewOperation.current;
    setInterview({ applicationId: focusedMineId, status: "loading", request: null });
    Promise.resolve()
      .then(() => listRequests(focusedMineId))
      .then(rows => {
        if (current !== interviewOperation.current || !mounted.current) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        const scoped = scopedRequests(rows, focusedMineId, focusedMineJobId);
        setInterview({
          applicationId: focusedMineId,
          status: "ready",
          completed: completedCount(scoped),
          request: currentRequest(scoped),
        });
      })
      .catch(reason => {
        if (current !== interviewOperation.current || !mounted.current) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (isReadAuthFailure(reason)) {
          clearRevoked("当前授权已失效，部门待办已隐藏。");
          return;
        }
        setInterview({ applicationId: focusedMineId, status: "error", request: null });
      });
    const cancelInterview = () => { ++interviewOperation.current; };
    return cancelInterview;
  }, [active, focusedMineId, focusedMineJobId, interviewTick, clearRevoked]);

  if (!active) return null;

  async function claim(ticket: ReviewTicket) {
    if (!active || busyRef.current || writeLock.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setActionError("网络连接已断开，请恢复连接后再操作。");
      return;
    }
    const ticketId = ++mutation.current;
    busyRef.current = true;
    writeLock.current = true;
    pendingRefresh.current = false;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const claimed = await claimReview(ticket.applicationId, ticket.version);
      if (!mounted.current || ticketId !== mutation.current) return;
      const nextTicket: ReviewTicket = claimed && typeof claimed === "object" &&
        claimed.applicationId === ticket.applicationId
        ? { ...ticket, ...claimed, state: "mine" }
        : { ...ticket, state: "mine" };
      setTickets(previous => previous
        ? previous.map(row => row.applicationId === ticket.applicationId ? nextTicket : row)
        : previous);
      navigate(ticketHref(ticket));
    } catch (reason) {
      if (!mounted.current || ticketId !== mutation.current) return;
      if (isActionAuthFailure(reason)) {
        clearRevoked("当前授权已失效，部门待办已隐藏。");
        return;
      }
      const status = errorStatus(reason);
      setActionError(failureText(reason));
      if (status === 409 || status === 404) {
        writeLock.current = false;
        pendingRefresh.current = false;
        await refresh({ background: false, clear: true });
      }
    } finally {
      if (ticketId === mutation.current) {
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

  async function transfer(ticket: ReviewTicket, reviewerId: string) {
    if (!active || busyRef.current || writeLock.current) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setActionError("网络连接已断开，请恢复连接后再操作。");
      return;
    }
    const target = staffList.find(member => member.userId === reviewerId);
    if (!reviewerId || !target) {
      setActionError("请选择同部门同事。");
      return;
    }
    const ticketId = ++mutation.current;
    busyRef.current = true;
    writeLock.current = true;
    pendingRefresh.current = false;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      await transferReview(ticket.applicationId, ticket.version, reviewerId);
      if (typeof window.BroadcastChannel === "function") {
        const tabs = new window.BroadcastChannel("careerproof-review-transfer");
        tabs.postMessage(ticket.applicationId);
        tabs.close();
      }
      if (!mounted.current || ticketId !== mutation.current) return;
      setNotice(`已转交给 ${memberName(target)}。`);
      setTransferId("");
      setTargetId("");
      writeLock.current = false;
      pendingRefresh.current = false;
      await refresh({ background: false });
    } catch (reason) {
      if (!mounted.current || ticketId !== mutation.current) return;
      if (isActionAuthFailure(reason)) {
        clearRevoked("当前授权已失效，部门待办已隐藏。");
        return;
      }
      const status = errorStatus(reason);
      setActionError(failureText(reason));
      if (status === 409 || status === 404) {
        setTransferId("");
        setTargetId("");
        writeLock.current = false;
        pendingRefresh.current = false;
        await refresh({ background: false, clear: true });
      }
    } finally {
      if (ticketId === mutation.current) {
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

  const peers = sameDepartmentPeers(staffList, workspace, userId);
  const chosenTarget = peers.some(member => member.userId === targetId)
    ? targetId
    : peers[0]?.userId ?? "";

  const ticket = focused;
  const interviewKnown = ticket && interview.applicationId === ticket.applicationId ? interview : null;
  const hint = ticket && tab === "mine" && interviewKnown?.status === "ready"
    ? interviewHint(interviewKnown.request, Date.now())
    : null;

  function selectTab(next: Tab) {
    if (next === tab) return;
    setTab(next);
    setFocusIndex(0);
    setTransferId("");
    setTargetId("");
    setActionError("");
  }

  function moveFocus(delta: number) {
    if (!visible.length) return;
    const next = Math.min(Math.max(safeIndex + delta, 0), visible.length - 1);
    if (next === safeIndex) return;
    setFocusIndex(next);
    setTransferId("");
    setTargetId("");
    setActionError("");
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = index;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    const next = TABS[nextIndex];
    selectTab(next.key);
    if (typeof document !== "undefined") {
      const element = document.getElementById?.(`review-queue-tab-${next.key}`);
      if (element && typeof (element as HTMLElement).focus === "function") {
        (element as HTMLElement).focus();
      }
    }
  }

  function openTransfer(nextTicket: ReviewTicket) {
    if (busy || checking) return;
    setActionError("");
    setNotice("");
    setTransferId(nextTicket.applicationId);
    setTargetId(peers[0]?.userId ?? "");
  }

  function closeTransfer() {
    if (busy) return;
    setTransferId("");
    setTargetId("");
  }

  const open = Boolean(ticket) && transferId === ticket?.applicationId && peers.length > 0;

  return (
    <section className={styles.desk} aria-labelledby="review-queue-title" data-review-queue>
      <header className={styles.head}>
        <h2 id="review-queue-title">核验队列</h2>
        <button
          className="btn-secondary btn-compact"
          type="button"
          disabled={checking || busy}
          onClick={() => void refresh({ background: false })}
        >
          刷新待办
        </button>
      </header>

      <div className={styles.tabs} role="tablist" aria-label="核验待办">
        {TABS.map((item, index) => {
          const selected = item.key === tab;
          return (
            <button
              key={item.key}
              id={`review-queue-tab-${item.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="review-queue-panel"
              tabIndex={selected ? 0 : -1}
              disabled={busy}
              onClick={() => selectTab(item.key)}
              onKeyDown={event => onTabKeyDown(event, index)}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div
        id="review-queue-panel"
        role="tabpanel"
        aria-labelledby={`review-queue-tab-${tab}`}
        className={styles.panel}
      >
        {actionError && <p role="alert" className={styles.alert}>{actionError}</p>}
        {notice && <p role="status" className={styles.notice}>{notice}</p>}
        {loadError && (
          <div className={styles.errorBox} role="alert">
            <p>{loadError}</p>
            <button
              className="btn-secondary btn-compact"
              type="button"
              disabled={checking || busy}
              onClick={() => void refresh({ background: false })}
            >
              重新加载
            </button>
          </div>
        )}
        {checking && !tickets && !loadError && (
          <p role="status" className={styles.empty}>正在读取待办…</p>
        )}
        {tickets && !visible.length && (
          <p role="status" className={styles.empty}>
            {tab === "available" ? "暂无部门待办。" : "暂无我负责的投递。"}
          </p>
        )}
        {ticket && (
          <>
            {visible.length > 1 && (
              <div className={styles.pager} aria-label="逐项处理待办">
                <button
                  className="btn-secondary btn-compact"
                  type="button"
                  disabled={busy || checking || safeIndex === 0}
                  onClick={() => moveFocus(-1)}
                >
                  上一项
                </button>
                <span className={styles.focusCount}>第 {safeIndex + 1} / {visible.length} 项</span>
                <button
                  className="btn-secondary btn-compact"
                  type="button"
                  disabled={busy || checking || safeIndex >= visible.length - 1}
                  onClick={() => moveFocus(1)}
                >
                  下一项
                </button>
              </div>
            )}
            <article
              key={`${tab}:${ticket.applicationId}`}
              className={styles.row}
              aria-label={tab === "available" ? "当前部门待办" : "当前我负责的投递"}
            >
              <div className={styles.rowMain}>
                <strong className={styles.jobTitle}>{ticket.jobTitle?.trim() || "未命名岗位"}</strong>
                <span className={styles.meta}>
                  {ticket.departmentName?.trim() && <span>{ticket.departmentName.trim()}</span>}
                  {formatTime(ticket.submittedAt) && (
                    <time dateTime={ticket.submittedAt}>{formatTime(ticket.submittedAt)}</time>
                  )}
                </span>
                {tab === "mine" && (
                  <div className={styles.interview} aria-label="面试进度">
                    {!interviewKnown || interviewKnown.status === "loading" || interviewKnown.status === "idle" ? (
                      <span role="status" className={styles.meta}>正在读取面试状态…</span>
                    ) : interviewKnown.status === "error" ? (
                      <span role="status" className={styles.meta}>面试状态暂不可用，可进入投递查看。</span>
                    ) : hint ? (
                      <>
                        <span className={styles.interviewStatus}>
                          {interviewKnown.status === "ready" && interviewKnown.request &&
                            `已面试 ${interviewKnown.completed} 次 · ${interviewName(interviewKnown.request.roundNumber)} · `}
                          {hint.label}
                        </span>
                        <span className={styles.meta}>{hint.detail}</span>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
              {ticket.state === "available" ? (
                <div className={styles.actions}>
                  <button
                    className="btn btn-compact"
                    type="button"
                    disabled={busy || checking}
                    onClick={() => void claim(ticket)}
                  >
                    认领并继续
                  </button>
                </div>
              ) : (
                <div className={styles.actions}>
                  {hint?.action && (
                    <a className="btn btn-compact" href={ticketHref(ticket)}>{hint.action}</a>
                  )}
                  <a className="btn-secondary btn-compact" href={ticketHref(ticket)}>查看投递</a>
                  {peers.length > 0 && <button
                    className="btn-secondary btn-compact"
                    type="button"
                    aria-expanded={open}
                    aria-controls={`review-transfer-${ticket.applicationId}`}
                    disabled={busy || checking || peers.length === 0}
                    onClick={() => openTransfer(ticket)}
                  >
                    转交同事
                  </button>}
                </div>
              )}
              {open && (
                <form
                  id={`review-transfer-${ticket.applicationId}`}
                  className={styles.transfer}
                  aria-label="转交同事"
                  onSubmit={event => {
                    event.preventDefault();
                    void transfer(ticket, chosenTarget);
                  }}
                  onKeyDown={event => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    closeTransfer();
                  }}
                >
                  <label
                    className={styles.transferField}
                    htmlFor={`review-transfer-${ticket.applicationId}-reviewer`}
                  >
                    <span>转交给</span>
                    <select
                      id={`review-transfer-${ticket.applicationId}-reviewer`}
                      className="field"
                      name="reviewerId"
                      value={chosenTarget}
                      disabled={busy}
                      onChange={event => setTargetId(event.target.value)}
                    >
                      {peers.map(member => (
                        <option key={member.userId} value={member.userId}>
                          {memberName(member)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className={styles.actions}>
                    <button
                      className="btn-secondary btn-compact"
                      type="button"
                      disabled={busy}
                      onClick={closeTransfer}
                    >
                      取消
                    </button>
                    <button
                      className="btn btn-compact"
                      type="submit"
                      disabled={busy || !chosenTarget}
                      onClick={event => {
                        event?.preventDefault?.();
                        void transfer(ticket, chosenTarget);
                      }}
                    >
                      确认转交
                    </button>
                  </div>
                </form>
              )}
            </article>
          </>
        )}
      </div>
    </section>
  );
}
