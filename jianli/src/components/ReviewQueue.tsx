"use client";

import Link from "next/link";
import { api } from "@/lib/api/client";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { claimReview, rankedTickets, reviewTickets, transferReview, type ReviewTicket } from "@/lib/departments";
import { listRequests, staff, workspaceJobs, type Assignment, type MeetingRequest, type StaffMember } from "@/lib/scheduling";
import { appointmentRange, appointmentTime, completedCount, completedLabel, interviewLocked, interviewName, ratingStage } from "@/lib/interview-rounds";
import type { Workspace } from "@/lib/workspace";
import styles from "./ReviewQueue.module.css";

const POLL_INTERVAL_MS = 15_000;
const jobStatus: Record<string, string> = { published: "已发布", closed: "已关闭", draft: "草稿" };

const EMPTY_REVIEWS = "当前没有进行中的投递，已归档记录不在这里显示。";
const TABS = [
  { key: "available", label: "待认领" },
  { key: "mine", label: "我负责的" },
] as const;

type Tab = (typeof TABS)[number]["key"] | "rating" | "interviews";

type InterviewProgress = { completed: number; request: MeetingRequest | null };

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

// The API already scopes the batch to this reviewer. Keep only progress for
// their visible applications, including any previous rounds of each one.
function progressByApplication(tickets: ReviewTicket[], rows: MeetingRequest[]) {
  const jobs = new Map(tickets.filter(ticket => ticket.state === "mine" && !ticket.completed)
    .map(ticket => [ticket.applicationId, ticket.jobId]));
  const grouped = new Map<string, MeetingRequest[]>();
  for (const row of rows) {
    if (!row || !jobs.has(row.applicationId) || typeof row.status !== "string") continue;
    if (row.jobId && row.jobId !== jobs.get(row.applicationId)) continue;
    const group = grouped.get(row.applicationId);
    if (group) group.push(row);
    else grouped.set(row.applicationId, [row]);
  }
  const progress = new Map<string, InterviewProgress>();
  for (const id of jobs.keys()) {
    const meetings = grouped.get(id) ?? [];
    progress.set(id, { completed: completedCount(meetings), request: currentRequest(meetings) });
  }
  return progress;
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

// No materials or internal comments are rendered on the shared queue.
function interviewHint(request: MeetingRequest | null, now: number, userId: string): {
  label: string;
  detail: string;
  action: string | null;
  scoreStep?: "finish" | "rate";
} {
  if (!request) {
    return { label: "待核验", detail: "", action: "核验证据" };
  }
  switch (request.status) {
    case "queued":
      return { label: "待 HR 认领", detail: "", action: null };
    case "claimed":
      return { label: "待 HR 发邀请", detail: "", action: null };
    case "needs_update":
      return { label: "HR 需要更多时段", detail: "", action: "补充可约时间" };
    case "invited":
    case "confirmed": {
      if (request.ratings && request.interviewerId !== userId) {
        return { label: "待本轮面试官确认并评分", detail: "", action: null };
      }
      if (request.ratings?.technical.status === "submitted") {
        return { label: "待 HR 评分", detail: "技术分已提交。", action: null };
      }
      const startsAt = timestamp(request.startsAt);
      if (!(startsAt > 0 && startsAt <= now)) {
        return { label: request.status === "confirmed" ? "已确认参加" : "已邀请 · 待回复", detail: appointmentRange(request) || "面试时间待安排", action: null };
      }
      return request.ratings && !interviewLocked(request.ratings)
        ? { label: "待确认结束", detail: "", action: "查看面试", scoreStep: "finish" }
        : { label: ratingStage(request.ratings, request.departmentName), detail: "", action: "填写评分", scoreStep: "rate" };
    }
    case "reschedule":
      return { label: "待 HR 改期并重发邀请", detail: "", action: null };
    case "completed":
      return { label: "已评分", detail: "", action: "查看评分" };
    case "cancelled":
      return { label: "已取消", detail: "", action: null };
    case "revoked":
      return { label: "已撤回", detail: "", action: null };
    default:
      return { label: "面试进度待核对", detail: "", action: null };
  }
}

function queueTab(): Tab | null {
  const hash = window.location.hash;
  return hash === "#interviews" ? "interviews" : hash === "#rating" ? "rating" : hash === "#mine" ? "mine" : hash === "#available" ? "available" : null;
}

export default function ReviewQueue({
  userId,
  workspace,
  jobId,
}: {
  userId: string;
  workspace: Workspace;
  jobId?: string;
}) {
  const enterpriseId = workspace?.id ?? "";
  const active = workspace?.role === "reviewer" && Boolean(enterpriseId) && Boolean(userId);

  const [assignments, setAssignments] = useState<Assignment[] | null>(null);
  const job = assignments?.find(row => row.jobId === jobId);
  const [top, setTop] = useState(0);
  const [focused, setFocused] = useState("");
  function rememberRank(limit: number, focus = "") {
    const url = new URL(window.location.href);
    url.searchParams.set("top", String(limit));
    if (focus) url.searchParams.set("focus", focus);
    else url.searchParams.delete("focus");
    window.history.replaceState(window.history.state, "", url);
    setTop(limit);
    setFocused(focus);
  }
  const [tickets, setTickets] = useState<ReviewTicket[] | null>(null);
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const [chosenTab, setTab] = useState<Tab | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [transferId, setTransferId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [progress, setProgress] = useState<Map<string, InterviewProgress> | "error" | null>(null);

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
    setAssignments(null);
    setStaffList([]);
    setTransferId("");
    setTargetId("");
    setProgress(null);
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
      setAssignments(null);
      setTransferId("");
      setTargetId("");
    }
    setLoadError("");
    try {
      const staffRequest = Promise.resolve().then(() => staff(enterpriseId)).catch(reason => {
        if (isReadAuthFailure(reason)) throw reason;
        return [] as StaffMember[];
      });
      // The jobId variant of reviewTickets is the personal detail rail. The
      // authorized queue also includes anonymous work available to claim.
      const [nextTickets, nextStaff, jobs] = await Promise.all([
        reviewTickets(), staffRequest, workspaceJobs().catch(reason => {
          if (jobId || isReadAuthFailure(reason)) throw reason;
          return null;
        }),
      ]);
      if (ticket !== operation.current || !mounted.current) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      const rows = normalizeTickets(nextTickets);
      const assigned = jobs?.filter(row => row.enterpriseId === enterpriseId) ?? null;
      if (jobId && !assigned?.some(row => row.jobId === jobId)) {
        clearRevoked("当前分工中没有这个岗位，请返回全部岗位。");
        return false;
      }
      setAssignments(assigned);
      setTickets(jobId ? rows.filter(row => row.jobId === jobId) : rows);
      setStaffList(Array.isArray(nextStaff) ? nextStaff : []);
      setChecking(false);
      return true;
    } catch (reason) {
      if (ticket !== operation.current || !mounted.current) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      if (isReadAuthFailure(reason)) {
        clearRevoked("当前授权已失效，部门待办已隐藏。");
      } else {
        setTickets(null);
        setAssignments(null);
        setStaffList([]);
        setTransferId("");
        setTargetId("");
        setProgress(null);
        setChecking(false);
        setLoadError("暂时无法读取部门待办，请稍后重试。");
      }
      return false;
    } finally {
      if (ticket === operation.current) refreshing.current = false;
    }
  }, [active, enterpriseId, jobId, clearRevoked]);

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
      setAssignments(null);
      setStaffList([]);
      setTransferId("");
      setTargetId("");
      setProgress(null);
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
    setAssignments(null);
    setStaffList([]);
    setTab(queueTab());
    setTransferId("");
    setTargetId("");
    setProgress(null);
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
        setAssignments(null);
        setStaffList([]);
        setTransferId("");
        setTargetId("");
        setProgress(null);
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

  useEffect(() => {
    function readRank() {
      const params = new URLSearchParams(window.location?.search);
      const n = Number(params.get("top"));
      setTop([3, 5, 10].includes(n) ? n : 0);
      setFocused(params.get("focus") ?? "");
    }
    readRank();
    function syncTab() {
      readRank();
      setTab(queueTab());
      setTransferId("");
    }
    window.addEventListener("hashchange", syncTab);
    window.addEventListener("popstate", syncTab);
    return () => {
      window.removeEventListener("hashchange", syncTab);
      window.removeEventListener("popstate", syncTab);
    };
  }, []);
  const pending = (tickets ?? []).filter(ticket => !ticket.completed);
  const completed = (tickets ?? []).filter(ticket => ticket.completed && ticket.state === "mine");
  const mineTickets = pending.filter(ticket => ticket.state === "mine");
  const now = Date.now();
  const groups = {
    available: pending.filter(ticket => ticket.state === "available"),
    mine: mineTickets,
    interviews: [] as ReviewTicket[],
    rating: [] as ReviewTicket[],
  };
  let awaitingEnd = 0;
  if (progress && progress !== "error") {
    for (const ticket of mineTickets) {
      const request = progress.get(ticket.applicationId)?.request;
      if (!request || !["queued", "claimed", "needs_update", "invited", "confirmed", "reschedule"].includes(request.status)) continue;
      if (request.ratings?.technical.status === "submitted") continue;
      const step = interviewHint(request, now, userId).scoreStep;
      if (step === "finish") awaitingEnd++;
      if (step === "rate") groups.rating.push(ticket);
      else groups.interviews.push(ticket);
    }
    const time = (ticket: ReviewTicket) => appointmentTime(progress.get(ticket.applicationId)?.request) ?? Infinity;
    groups.interviews.sort((a, b) => time(a) - time(b));
  }
  // Only an unselected landing page follows the available work. A chosen
  // tab, including an empty department queue, survives refresh and Back.
  const tab = chosenTab ?? (!groups.available.length && mineTickets.length ? "mine" : "available");
  const source = groups[tab];
  const ranking = tab === "mine" && new Set(source.map(t => t.jobId)).size === 1;
  const manual = ranking ? source.filter(row => !Number.isFinite(row.coverage)).length : 0;
  const visible = ranking ? rankedTickets(source, top) : source;
  const roster = tab === "mine" || tab === "available";
  const title = tab === "interviews" ? "面试安排" : tab === "rating" ? "面试评分" : "候选人核验";
  const loadingProgress = mineTickets.length > 0 && !progress;

  function ticketHref(ticket: ReviewTicket, score = false): string {
    const applicationId = encodeURIComponent(ticket.applicationId);
    const jobId = encodeURIComponent(ticket.jobId);
    const section = score ? "technical-score" : `application-${applicationId}`;
    const origin = roster ? (job ? "job-mine" : "") : job ? `job-${tab}` : tab;
    return `/jobs/${jobId}/applications?applicationId=${applicationId}${origin ? `&queue=${origin}` : ""}${ranking ? `&top=${top}` : ""}#${section}`;
  }

  // Only an assigned, single pending review may open automatically. Explicit list returns stay put.
  const sole = job?.status === "published" && tab === "mine" && pending.length === 1 && visible.length === 1
    && visible[0].state === "mine" && visible[0].analysisState && !busy && !checking && !loadError
    ? ticketHref(visible[0]) : "";
  useEffect(() => {
    if (!sole || !active || !window.location?.replace || document.hidden) return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has("focus") && !params.has("top") && !params.has("applicationId")) window.location.replace(sole);
  }, [sole, active]);

  useEffect(() => {
    if (!active || !tickets?.some(ticket => ticket.state === "mine" && !ticket.completed)) {
      setProgress(null);
      return;
    }
    const operation = interviewOperation;
    const current = ++operation.current;
    const stale = () => current !== operation.current || !mounted.current ||
      (typeof document !== "undefined" && document.visibilityState === "hidden");
    listRequests().then(rows => {
      if (!stale()) setProgress(progressByApplication(tickets, rows));
    }).catch(reason => {
      if (stale()) return;
      if (isReadAuthFailure(reason)) clearRevoked("当前授权已失效，部门待办已隐藏。");
      else setProgress("error");
    });
    return () => { ++operation.current; };
  }, [active, tickets, clearRevoked]);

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

  function selectTab(next: Tab) {
    if (next === chosenTab) return;
    window.location.hash = next;
    setTab(next);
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

  const mine = tab !== "available";

  return (
    <section className={styles.desk} aria-labelledby="review-queue-title" data-review-queue>
      <header className={styles.head}>
        <div>
          <h1 id="review-queue-title" className="page-title">{title}</h1>
          <p className={styles.jobSummary}>
            {job ? <>{job.departmentName || "用人部门"} · {jobStatus[job.status] || "已分配"}</>
              : <>{workspace.name} · {workspace.departmentName || "用人部门"}</>}
            {tickets && roster && <> · 当前可处理 {pending.length} 条投递</>}
            {tickets && !roster && !!visible.length && <> · {visible.length} 场</>}
          </p>
        </div>
        <div className={styles.tools}>
          {jobId && !job && loadError && <Link className={styles.back} href="/">返回全部岗位</Link>}
          {assignments && <select aria-label="按岗位筛选" className={styles.jobFilter} value={jobId ?? ""}
            disabled={checking || busy} onChange={event => {
              const id = event.target.value;
              const path = id ? `/jobs/${encodeURIComponent(id)}/applications` : "/";
              navigate(path + (chosenTab ? `#${chosenTab}` : ""));
            }}>
            <option value="">全部岗位</option>
            {assignments.map(row => <option key={row.jobId} value={row.jobId}>{row.title}</option>)}
          </select>}
          {tickets && !assignments && <span role="status">岗位未加载，请刷新</span>}
          {job?.status === "published" && <Link className={styles.back}
            href={`/jobs/${encodeURIComponent(job.jobId)}?review=${tab}#job-requirements-title`}>岗位要求</Link>}
          {!loadError && (
            <button
              className="btn-secondary btn-compact"
              type="button"
              disabled={checking || busy}
              onClick={() => void refresh({ background: false })}
            >
              刷新待办
            </button>
          )}
        </div>
      </header>

      {roster && <div className={styles.tabs} role="tablist" aria-label="核验待办" data-active={tab}>
        {TABS.map((item, index) => {
          const selected = item.key === tab;
          const count = tickets ? groups[item.key].length : "—";
          return (
            <button
              key={item.key}
              data-guide={item.key === "available" && typeof count === "number" && count > 0 && !selected ? "queue" : undefined}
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
              {item.label}<span className={styles.count}> {count}</span>
            </button>
          );
        })}
      </div>}

      <div
        id="review-queue-panel"
        role={roster ? "tabpanel" : "region"}
        aria-labelledby={roster ? `review-queue-tab-${tab}` : "review-queue-title"}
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
          !roster ? <p className={styles.empty} role="status">
            {progress === "error" ? "面试进度读取失败，请刷新待办。" : loadingProgress ? "正在读取面试进度…"
              : tab === "rating" && awaitingEnd ? <>有 {awaitingEnd} 场待确认结束 · <a className="action-link" href="#interviews">去面试安排</a></>
              : tab === "rating" ? "暂无待评分的面试" : <>暂无面试安排 · <a className="action-link" href="#mine">我负责的</a></>}
          </p> : jobId && !pending.length ? (
            <div className={styles.empty}>
              <h2 className="section-title">这个岗位暂无待处理投递</h2>
              <p role="status">已归档记录不在这里显示。</p>
            </div>
          ) : tab === "available" ? (
            <div className={styles.empty}>
              <p role="status">{mineTickets.length ? "暂无待认领投递。已归档记录不在这里显示。" : EMPTY_REVIEWS}</p>
              {mineTickets.length > 0 && <button
                className="btn-secondary btn-compact"
                type="button"
                disabled={checking || busy}
                onClick={() => {
                  selectTab("mine");
                  document.getElementById("review-queue-tab-mine")?.focus();
                }}
              >
                去我负责的
              </button>}
            </div>
          ) : (
            <p role="status" className={styles.empty}>
              {groups.available.length ? "请到「待认领」认领投递。已归档记录不在这里显示。" : EMPTY_REVIEWS}
            </p>
          )
        )}
        {ranking && <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
          <strong>AI 简历分析 · 按岗位要求加权排序</strong>
          {manual > 0 && <button type="button" className="action-link"
            onClick={() => document.getElementById("pending-reviews")?.scrollIntoView({block: "center"})}>待人工核对 {manual} 人</button>}
          <label>显示　<select aria-label="同岗排名范围" className="rounded-lg border p-2" value={top} onChange={e => rememberRank(Number(e.target.value))}>
            <option value={0}>全部 {source.length} 人</option>
            {[3, 5, 10].map(n => <option key={n} value={n}>Top {n}</option>)}
          </select></label>
          {visible.length === manual && <span>暂无可排名的简历。</span>}
        </div>}
        {visible.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.queue} aria-label={!roster ? title : mine ? "我负责的投递" : "待认领"}>
              <thead>
                <tr>
                  <th scope="col">候选人</th>
                  <th scope="col">岗位</th>
                  <th scope="col">{roster ? "投递时间" : "面试时间"}</th>
                  {mine && <th scope="col">面试进度</th>}
                  <th scope="col">操作</th>
                </tr>
              </thead>
              {visible.map((ticket, index) => {
                const state = progress && progress !== "error" ? progress.get(ticket.applicationId) : null;
                const hint = state ? interviewHint(state.request, now, userId) : null;
                const meeting = state?.request;
                const date = roster ? ticket.submittedAt : appointmentTime(meeting) !== null ? meeting?.startsAt : null;
                const open = roster && mine && transferId === ticket.applicationId && peers.length > 0;
                return (
                  <tbody key={ticket.applicationId} aria-current={ranking && ticket.applicationId === focused ? "true" : undefined}
                    className={ranking && ticket.applicationId === focused ? "bg-brand-surface ring-1 ring-inset ring-brand-line" : undefined}>
                    {manual > 0 && index === visible.length - manual && <tr id="pending-reviews" className="scroll-mt-24">
                      <th colSpan={5} className="bg-brand-surface text-left font-semibold">待人工核对 {manual} 人</th>
                    </tr>}
                    <tr>
                      <th scope="row" className={styles.number}>
                        {ticket.state === "mine" && ticket.candidateName?.trim()
                          ? <strong className={styles.candidateName}>{ticket.candidateName.trim()}</strong>
                          : <span>候选人 {index + 1}<small className={styles.meta}>{ticket.state === "mine" ? "姓名未提供" : "认领后显示姓名"}</small></span>}
                        {ranking && <span className={styles.meta}>{Number.isFinite(ticket.coverage) ? `第 ${index + 1} 名 · 材料覆盖 ${ticket.coverage}%`
                          : ticket.analysisState === "failed" ? "分析失败 · 人工核对" : ticket.analysisState === "changed" ? "岗位已更新 · 单独核对"
                          : ["pending","running"].includes(ticket.analysisState ?? "") ? "分析中" : "待人工核对"}</span>}
                      </th>
                      <td>
                        <strong className={styles.jobTitle}>{ticket.jobTitle?.trim() || "未命名岗位"}</strong>
                        <span className={styles.meta}>{ticket.departmentName?.trim()}</span>
                      </td>
                      <td>{date ? <time dateTime={date}>{roster || !meeting ? formatTime(date) : appointmentRange(meeting)}</time> : meeting?.status === "reschedule" ? "待改期" : "待安排"}</td>
                      {mine && (
                        <td>
                          {state && hint ? <>
                            {state.request?.status === "completed" ? <strong>{completedLabel(state.completed)}</strong> : <>
                              <strong>{state.request && `${interviewName(state.request.roundNumber)} · `}{hint.label}</strong>
                              {!roster && hint.scoreStep && <span className={styles.meta}>{state.request?.status === "confirmed" ? "已确认参加" : "未回复"}</span>}
                              {state.completed > 0 && <span className={styles.meta}>{completedLabel(state.completed)}</span>}
                            </>}
                            {roster && hint.detail && !hint.action && <span className={styles.meta}>{hint.detail}</span>}
                          </> : progress === "error" ? "请进入投递查看" : "正在读取…"}
                        </td>
                      )}
                      <td>
                        {ticket.state === "available" ? (
                          <div className={styles.actions}>
                            <button
                              className="btn btn-compact"
                              type="button"
                              disabled={busy || checking}
                              data-guide="claim"
                              onClick={() => void claim(ticket)}
                            >
                              认领并继续
                            </button>
                          </div>
                        ) : (
                          <div className={styles.actions}>
                            {roster ? <a className="btn btn-compact" data-guide={hint && !state?.request && !state?.completed ? "verify" : undefined}
                              onClick={() => { if (ranking) rememberRank(top, ticket.applicationId); }}
                              href={ticketHref(ticket)}>{ticket.analysisState === "failed" ? "人工核对" : ticket.analysisState ? "查看画像" : "核验证据"}</a> :
                              <a className="btn btn-compact" data-guide={tab === "rating" ? "opinion" : undefined}
                                href={ticketHref(ticket, !!hint?.scoreStep)}>{hint?.action || "查看面试"}</a>}
                            {roster && ticket.analysisState === "failed" && <button type="button" className="action-link"
                              disabled={busy || checking} onClick={async () => {
                                if (writeLock.current) return;
                                const seq = ++mutation.current;
                                writeLock.current = true;
                                setBusy(true);
                                setActionError("");
                                try {
                                  await api.retryResumeAnalysis(ticket.applicationId);
                                  if (seq === mutation.current) {
                                    writeLock.current = false;
                                    await refresh();
                                  }
                                } catch (reason) {
                                  if (seq === mutation.current) setActionError(failureText(reason));
                                } finally {
                                  if (seq === mutation.current) { writeLock.current = false; setBusy(false); }
                                }
                              }}>重新分析</button>}
                            {roster && peers.length > 0 && <button
                              className="btn-secondary btn-compact"
                              type="button"
                              aria-expanded={open}
                              aria-controls={`review-transfer-${ticket.applicationId}`}
                              disabled={busy || checking}
                              onClick={() => open ? closeTransfer() : openTransfer(ticket)}
                            >
                              转交同事
                            </button>}
                          </div>
                        )}
                      </td>
                    </tr>
                    {open && <tr>
                      <td colSpan={5}>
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
                            >
                              确认转交
                            </button>
                          </div>
                        </form>
                      </td>
                    </tr>}
                  </tbody>
                );
              })}
            </table>
          </div>
        )}
      </div>
      {roster && completed.length > 0 && <details className={styles.completed}>
        <summary>已完成核验 · {completed.length} 份</summary>
        <ul>{completed.map(ticket => <li key={ticket.applicationId}>
          <a className="action-link" href={ticketHref(ticket)}>
            {ticket.candidateName?.trim() || "候选人"} · {ticket.jobTitle}
          </a>
        </li>)}</ul>
      </details>}
    </section>
  );
}
