"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { ApiError, api, type ApplicationView } from "@/lib/api/client";
import { pageBounds } from "@/lib/list-pagination.js";
import { createRefreshGate } from "@/lib/refresh-gate";
import {
  canClaimFeedback, finalResultLabels, hrScoreDue, mergeJobOptions, readyToArchive, recruitmentContext, recruitmentStages, recruitmentStep, recruitmentSteps,
  rosterPageMatches, rosterPageRevoked,
  type RecruitmentEntry, type RecruitmentJobOption, type RecruitmentPageInfo, type RecruitmentStep,
  type RecruitmentViewQuery,
} from "@/lib/recruitment";
import {
  readRecruitmentPage, recruitmentAccessPage, RecruitmentRefreshError, updateRecruitment,
  watchRecruitmentAccess, type RecruitmentAction, type RecruitmentPageResult,
} from "@/lib/recruitment-api";
import { hrFinishDue, outdatedScoreLink, rosterProgress } from "@/lib/interview-rounds";
import { requestStats } from "@/lib/scheduling";
import { readWorkspace, saveWorkspace } from "@/lib/workspace";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import HrInterviewQueue, { type ClaimConflict } from "./HrInterviewQueue";
import { ScoreReminder, type RatingEdit } from "./InterviewRatings";
import RecruitmentDeskPanels from "./RecruitmentDeskPanels";
import RecruitmentDeskResults from "./RecruitmentDeskResults";
import styles from "./RecruitmentDesk.module.css";

// A revocation must clear the desk within one second on a normal local
// connection. Keep this a lightweight page-bounded version check (never a full
// roster pull) and leave the default 15s cadence available for other callers.
const ACCESS_POLL_INTERVAL_MS = 700;
const ACCESS_POLL_TIMEOUT_MS = 3_000;
const REFRESH_DEADLINE_MS = 12_000;
const SEARCH_DEBOUNCE_MS = 300;
const OFFLINE_TEXT = "网络连接已断开，已隐藏招聘数据；恢复连接后将重新核对权限。";

function watchStep(refresh: () => void) {
  window.addEventListener("hashchange", refresh);
  return () => window.removeEventListener("hashchange", refresh);
}

function pageSummary(value: RecruitmentPageInfo) {
  const bounds = pageBounds(value);
  const beyond = value.page > bounds.pages;
  return `共 ${value.total} 份投递 · 第 ${value.page} / ${bounds.pages} 页 · 本页记录 ${bounds.start}–${bounds.end}`
    + (beyond ? "（当前页已超出范围，请返回上一页）" : "");
}

// V3 returns a named, detailed HR entry only to the assignee. Legacy
// handoffs may also be readable before anyone is assigned.
function managedByMe(entry: RecruitmentEntry) {
  return entry.teamReview && !!entry.candidateId && !entry.managedByAnotherHr && !entry.awaitingHrClaim;
}

function historyHandoff(entry: RecruitmentEntry) {
  return entry.awaitingHrClaim && entry.archived;
}

function teamProgress(entry: RecruitmentEntry) {
  const stage = entry.archived ? "已归档" : entry.stage ? recruitmentStages[entry.stage] : "";
  if (historyHandoff(entry)) return `${stage}　待接手`;
  if (canClaimFeedback(entry)) return "待认领反馈";
  if (entry.awaitingHrClaim && !entry.archived) {
    return entry.stage === "verify" ? `待${entry.departmentName || "用人部门"}发起约面` : [stage, "待认领"].filter(Boolean).join("　");
  }
  const owner = entry.assignedHrName ? `负责人 · ${entry.assignedHrName}` : "其他 HR 跟进中";
  return [stage, owner].filter(Boolean).join("　");
}

function successText(action: RecruitmentAction) {
  switch (action.kind) {
    case "view": return "";
    case "schedule": return `第 ${action.roundNumber} 轮面试预约已保存。`;
    case "score": return action.submit ? "评分已提交，可在面试结果中查看。" : "评分草稿已保存，尚未计入面试结果。";
    case "reply": return "站内回复已发送。";
    case "claim-feedback": return "已认领这份投递，请核对后发送结果。";
    case "result": return "";
    case "archive": return "这份投递已归档。";
    case "export": return "已请求下载该投递的已提交评分。";
  }
}

function failureText(reason: unknown) {
  if (reason instanceof ApiError) {
    if ([401, 403, 404, 410].includes(reason.status)) return "当前授权已失效，请重新读取招聘名单。";
    if (reason.status === 409) return reason.message || "记录已更新，请刷新名单后核对。";
    if (reason.status === 422) return "提交内容未通过校验，请核对填写项。";
  }
  return "未能确认操作结果，请刷新名单核对后再继续。";
}

type HrDeskWorkspace = { id: string; role: string; name?: string; code?: string } | null;

function readDeskWorkspace(userId: string): HrDeskWorkspace {
  try {
    const value = readWorkspace(userId);
    return value ? { id: value.id, role: value.role, name: value.name, code: value.code } : null;
  } catch {
    return null;
  }
}

function waitingForDepartment(entry: RecruitmentEntry) {
  const round = entry.rounds.at(-1);
  return entry.teamReview && !entry.archived && !entry.finalResult && !entry.reviewDecision &&
    round?.status === "submitted" && round.ratings?.hr.status === "submitted" &&
    round.ratings.technical.status === "submitted";
}

// Direct appointments may have no corresponding invitation or receipt.
function rosterAppointment(row: RecruitmentEntry) {
  const last = row.rounds.at(-1);
  if (row.teamReview || row.managedByAnotherHr || !last || last.status !== "pending") return null;
  return Number.isFinite(Date.parse(last.startsAt)) ? last.startsAt : null;
}

function initialDesk(userId: string, step: RecruitmentStep) {
  const scope = readDeskWorkspace(userId);
  const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const applicationId = params.get("applicationId");
  const jobId = params.get("jobId");
  const direct = !!applicationId || !!jobId || params.has("requestId") || params.get("queue") === "all" || params.get("team") === "1";
  // A search or stage saved in the candidate directory must not hide other tasks or archives.
  const restore = !direct && (step === "preview" || step === "feedback" || step === "schedule");
  const scheduleList = step === "schedule" && !applicationId && !jobId;
  const key = scope?.role !== "hr" ? "" : scheduleList ? `cp:schedule:${userId}:${scope.id}`
    : restore ? `cp:roster:${userId}:${scope.id}` : "";
  let value: unknown;
  try {
    if (key) value = JSON.parse(sessionStorage.getItem(key) ?? "null");
  } catch { /* Tab storage is optional. */ }
  const context = recruitmentContext(value);
  if (scheduleList && params.has("requestId")) context.picked = "";
  if (applicationId) {
    context.view.applicationId = applicationId;
    context.picked = applicationId;
  } else {
    if (jobId) context.view.jobId = jobId;
    if (step === "archive") context.view.stage = "archived";
    if (!direct && (step === "preview" || step === "archive" || step === "score")) {
      context.view.mine ??= true;
    }
  }
  return { ...context, key };
}

export default function RecruitmentDesk() {
  const { user } = useAuth();
  const step = useSyncExternalStore<RecruitmentStep>(watchStep, () => recruitmentStep(window.location.hash || (new URLSearchParams(window.location.search).has("requestId") ? "#schedule" : "")), () => "preview");
  const list = step === "archive" || step === "score" || step === "results" ? step : "roster";
  return user?.id ? <MemberDesk key={`${user.id}:${list}`} userId={user.id} step={step} /> : null;
}

function MemberDesk({ userId, step }: { userId: string; step: RecruitmentStep }) {
  const [entries, setEntries] = useState<RecruitmentEntry[] | null>(null);
  const [claimConflict, setClaimConflict] = useState<(ClaimConflict & { feedback?: boolean }) | null>(null);
  const [pagination, setPagination] = useState<RecruitmentPageInfo | null>(null);
  const [jobOptions, setJobOptions] = useState<RecruitmentJobOption[]>([]);
  const [initial] = useState(() => initialDesk(userId, step));
  const [view, setViewState] = useState<RecruitmentViewQuery>(initial.view);
  const [queryInput, setQueryInput] = useState(initial.view.q);
  const rosterRef = useRef<HTMLUListElement>(null);
  const position = useRef({ scroll: initial.scroll, tops: initial.tops });
  const pendingReport = useRef(initial.openedVersion);
  const [checking, setChecking] = useState(true);
  const [workspace, setWorkspace] = useState<HrDeskWorkspace>(() => readDeskWorkspace(userId));
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(initial.picked);
  const [historyStep, setHistoryStep] = useState<RecruitmentStep | null>(null);
  const [scheduledRounds, setScheduledRounds] = useState<Set<string>>(() => new Set());
  const [schedule, setSchedule] = useState<{ pending: number; queued: number } | "failed" | null>(null);
  const scheduleCount = schedule && schedule !== "failed" ? schedule.pending : schedule;
  const claimable = schedule && schedule !== "failed" ? schedule.queued : 0;
  const [clock, setClock] = useState(Date.now);
  const pickedRef = useRef(initial.picked);
  const [ratingEdit, setRatingEdit] = useState<RatingEdit | null>(null);
  const [application, setApplication] = useState<ApplicationView | null>(null);
  const [notice, setNotice] = useState<{ id: string; error: boolean; text: string } | null>(null);
  const operation = useRef(0);
  const viewEpoch = useRef(0);
  const writeLock = useRef(false);
  const mounted = useRef(false);
  const viewRef = useRef<RecruitmentViewQuery>(view);
  const refreshAbort = useRef<AbortController | null>(null);
  const pendingRefresh = useRef(false);
  const pendingMismatch = useRef(false);
  const searchTimer = useRef<number | null>(null);

  const updateView = useCallback((next: RecruitmentViewQuery) => {
    viewRef.current = next;
    setViewState(next);
  }, []);

  const applyPage = useCallback((page: RecruitmentPageResult) => {
    setEntries(page.entries);
    setClock(Date.now());
    setRatingEdit(edit => edit && page.entries.some(row => row.applicationId === edit.applicationId &&
      !row.managedByAnotherHr && !row.awaitingHrClaim && !row.finalResult && !row.archived) ? edit : null);
    setPagination({
      total: page.total, visibleMaterialCount: page.visibleMaterialCount, page: page.page, pageSize: page.pageSize,
    });
    setJobOptions(previous => mergeJobOptions(page.jobs, previous, page.entries));
  }, []);

  const conceal = useCallback((error?: string) => {
    operation.current++;
    viewEpoch.current++;
    refreshAbort.current?.abort();
    refreshAbort.current = null;
    pendingRefresh.current = false;
    pendingMismatch.current = false;
    setEntries(null);
    setPagination(null);
    setJobOptions([]);
    setApplication(null);
    setNotice(null);
    setLoadError(error ?? "");
    if (error) setRatingEdit(null);
    setChecking(!error);
  }, []);

  const refresh = useCallback(async (requested?: RecruitmentViewQuery) => {
    if (!mounted.current || document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (writeLock.current) {
      pendingRefresh.current = true;
      return;
    }
    if (refreshAbort.current) {
      if (requested === undefined) return;
      refreshAbort.current.abort();
      refreshAbort.current = null;
    }
    const ticket = ++operation.current;
    viewEpoch.current++;
    const controller = new AbortController();
    refreshAbort.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), REFRESH_DEADLINE_MS);
    setChecking(true);
    setLoadError("");
    setNotice(null);
    // Never leave an old roster page mounted while authorization is being rechecked.
    setEntries(null);
    setPagination(null);
    try {
      let query = requested ?? viewRef.current;
      let page: RecruitmentPageResult | null = null;
      let loaded = false;
      // Keep the selected person when a write moves them out of a filtered stage.
      // Explicit filter changes clear pickedRef. Never paint the probe's snapshot.
      let followed = false;
      for (let round = 0; round < 3 && !loaded; round++) {
        let consistent = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const candidate = await readRecruitmentPage(userId, query, controller.signal);
          controller.signal.throwIfAborted();
          if (ticket !== operation.current || !mounted.current) return;
          if (!candidate) {
            setRatingEdit(null);
            setApplication(null);
            setPagination(null);
            setJobOptions([]);
            setLoadError("当前账号没有人力资源成员权限。");
            return;
          }
          const access = await recruitmentAccessPage(userId, query, controller.signal);
          controller.signal.throwIfAborted();
          if (ticket !== operation.current || !mounted.current) return;
          if (rosterPageMatches(candidate.entries, candidate, access)) {
            page = candidate;
            consistent = true;
            break;
          }
        }
        if (ticket !== operation.current || !mounted.current) return;
        if (!consistent || !page) {
          setApplication(null);
          setPagination(null);
          setJobOptions([]);
          setLoadError("招聘名单正在变化，请重新读取核对。");
          return;
        }
        const id = pickedRef.current;
        if (!followed && id && query.stage && !query.applicationId &&
            !page.entries.some(row => row.applicationId === id)) {
          followed = true;
          const probe = await readRecruitmentPage(userId, {
            ...query, stage: undefined, page: 1, applicationId: id,
          }, controller.signal);
          controller.signal.throwIfAborted();
          if (ticket !== operation.current || !mounted.current) return;
          const stage = probe?.entries.find(row => row.applicationId === id)?.stage;
          if (stage && stage !== query.stage && pickedRef.current === id) {
            query = { ...query, stage, page: 1 };
            updateView(query);
            position.current = { scroll: 0, tops: {} };
            page = null;
            continue;
          }
        }
        const pages = Math.max(1, Math.ceil(page.total / page.pageSize));
        if (query.page > pages) {
          query = { ...query, page: pages };
          updateView(query);
          page = null;
          continue;
        }
        loaded = true;
      }
      if (ticket !== operation.current || !mounted.current) return;
      if (!loaded || !page) {
        setApplication(null);
        setPagination(null);
        setJobOptions([]);
        setLoadError("招聘名单正在变化，请重新读取核对。");
        return;
      }
      applyPage(page);
      const visible = page.entries;
      // Never retain an opened snapshot after the application leaves the HR page
      // or its workflow version has moved on.
      setApplication(previous => previous && visible.some(row =>
        !row.managedByAnotherHr && row.applicationId === previous.id && row.candidateId === previous.candidateId &&
        row.jobId === previous.jobId &&
        (previous.workflowVersion === undefined || row.version === previous.workflowVersion),
      ) ? previous : null);
    } catch (reason) {
      if (ticket !== operation.current || !mounted.current) return;
      viewEpoch.current++;
      setEntries(null);
      setPagination(null);
      setJobOptions([]);
      setApplication(null);
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) setRatingEdit(null);
      setLoadError(reason instanceof ApiError && [401, 403].includes(reason.status)
        ? "当前账号已无法访问招聘名单。" : "暂时无法读取招聘名单，请稍后重试。");
    } finally {
      window.clearTimeout(deadline);
      if (refreshAbort.current === controller) refreshAbort.current = null;
      if (ticket === operation.current && mounted.current) setChecking(false);
    }
  }, [userId, updateView, applyPage]);

  useEffect(() => {
    mounted.current = true;
    function invalidateView() {
      operation.current++;
      viewEpoch.current++;
    }
    const gate = createRefreshGate(() => void refresh());
    function hide() {
      gate.reset();
      conceal();
    }
    function disconnect() {
      gate.reset();
      conceal(OFFLINE_TEXT);
    }
    function restore() {
      if (document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      gate.trigger();
    }
    function visibility() {
      if (document.visibilityState === "hidden") hide();
      else restore();
    }
    restore();
    window.addEventListener("focus", restore);
    window.addEventListener("pageshow", restore);
    window.addEventListener("pagehide", hide);
    window.addEventListener("online", restore);
    window.addEventListener("offline", disconnect);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      mounted.current = false;
      invalidateView();
      refreshAbort.current?.abort();
      refreshAbort.current = null;
      pendingRefresh.current = false;
      pendingMismatch.current = false;
      if (searchTimer.current !== null) {
        window.clearTimeout(searchTimer.current);
        searchTimer.current = null;
      }
      gate.reset();
      window.removeEventListener("focus", restore);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("online", restore);
      window.removeEventListener("offline", disconnect);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [refresh, conceal]);

  useEffect(() => {
    if (checking || !entries || !pagination) return;
    const epoch = viewEpoch.current;
    const rows = entries;
    const snapshot = pagination;
    const query: RecruitmentViewQuery = { ...view, page: snapshot.page };
    return watchRecruitmentAccess(
      signal => recruitmentAccessPage(userId, query, signal),
      access => {
        if (!mounted.current || epoch !== viewEpoch.current) return;
        if (document.visibilityState !== "visible") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        if (rosterPageMatches(rows, snapshot, access)) return;
        const revoked = rosterPageRevoked(rows, snapshot, access);
        if (writeLock.current) {
          // A write in flight must not keep revoked data visible. A mere
          // version advance can be reconciled once the write settles.
          if (revoked) conceal("当前授权已失效，请重新读取招聘名单。");
          else pendingMismatch.current = true;
          return;
        }
        // Drop the stale detail and roster page immediately, then re-read a
        // version-consistent snapshot before showing anything again.
        if (revoked) setRatingEdit(null);
        conceal();
        void refresh();
      },
      () => {
        if (!mounted.current || epoch !== viewEpoch.current) return;
        conceal("当前授权已失效或无法确认，请重新读取招聘名单。");
      },
      {
        intervalMs: rows.length ? ACCESS_POLL_INTERVAL_MS : 15_000,
        timeoutMs: ACCESS_POLL_TIMEOUT_MS,
        immediate: false,
      },
    );
  }, [checking, entries, pagination, view, userId, conceal, refresh]);

  useEffect(() => {
    setHistoryStep(null);
    if (!position.current.tops[step]) document.getElementById(step)?.scrollIntoView({ block: "start" });
  }, [step]);

  useEffect(() => {
    if (!initial.key || !entries || checking || workspace?.role !== "hr" ||
        (initial.key !== `cp:roster:${userId}:${workspace.id}` && initial.key !== `cp:schedule:${userId}:${workspace.id}`)) return;
    const list = rosterRef.current;
    const url = window.location.href;
    const row = entries.find(entry => entry.applicationId === picked);
    const version = application?.id === picked && application?.report
      ? application.workflowVersion : pendingReport.current;
    const openedVersion = row?.reviewed && !row.managedByAnotherHr && row.version === version ? version : undefined;
    // The router scrolls the destination to the top before unmounting us.
    // Ignore that scroll and wait for the reauthorized report to take up space.
    const awaitingReport = step === "preview" && !openedVersion && (pendingReport.current !== null || busy);
    if (list) list.scrollTop = position.current.scroll;
    const top = position.current.tops[step];
    if (!awaitingReport && top) window.scrollTo(0, top);
    const save = () => {
      try {
        sessionStorage.setItem(initial.key, JSON.stringify({
          ...view, picked: row?.applicationId ?? "", openedVersion,
          scroll: position.current.scroll, tops: picked && !row ? {} : position.current.tops,
        }));
      } catch { /* Navigation still works with storage disabled. */ }
    };
    const remember = () => {
      if (document.visibilityState === "hidden" || window.location.href !== url || awaitingReport) return;
      if (list) position.current.scroll = list.scrollTop;
      position.current.tops[step] = window.scrollY;
      save();
    };
    window.addEventListener("pagehide", save);
    window.addEventListener("scroll", remember);
    list?.addEventListener("scroll", remember);
    save();
    return () => {
      save();
      window.removeEventListener("pagehide", save);
      window.removeEventListener("scroll", remember);
      list?.removeEventListener("scroll", remember);
    };
  }, [initial.key, userId, workspace?.id, workspace?.role, view, picked, step, entries, checking, application, busy]);

  useEffect(() => {
    let active = true;
    const syncWorkspace = () => {
      if (!active) return;
      const next = readDeskWorkspace(userId);
      setWorkspace(previous => previous && next &&
        previous.id === next.id && previous.role === next.role &&
        previous.name === next.name && previous.code === next.code ? previous : next);
    };
    const syncWhenVisible = () => {
      if (document.visibilityState === "visible") syncWorkspace();
    };
    syncWhenVisible();
    window.addEventListener("focus", syncWhenVisible);
    window.addEventListener("pageshow", syncWhenVisible);
    window.addEventListener("storage", syncWorkspace);
    document.addEventListener("visibilitychange", syncWhenVisible);
    return () => {
      active = false;
      window.removeEventListener("focus", syncWhenVisible);
      window.removeEventListener("pageshow", syncWhenVisible);
      window.removeEventListener("storage", syncWorkspace);
      document.removeEventListener("visibilitychange", syncWhenVisible);
    };
  }, [userId]);

  useEffect(() => {
    let active = true;
    const read = () => {
      const pending = typeof api?.listEnterprises === "function" ? api.listEnterprises() : null;
      if (!pending) return;
      void pending.then(list => {
        if (!active) return;
        const saved = readDeskWorkspace(userId);
        const current = list.find(row => row.id === saved?.id && row.role === saved.role)
          ?? (list.length === 1 ? list[0] : null);
        saveWorkspace(userId, current);
        setWorkspace(current);
      }, () => {
        if (active) setWorkspace(null);
      });
    };
    const readWhenVisible = () => {
      if (document.visibilityState === "visible") read();
    };
    readWhenVisible();
    document.addEventListener("visibilitychange", readWhenVisible);
    window.addEventListener("focus", readWhenVisible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", readWhenVisible);
      window.removeEventListener("focus", readWhenVisible);
    };
  }, [userId]);

  function clearSearchTimer() {
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  }

  function select(id = "") {
    pendingReport.current = null;
    if (pickedRef.current !== id) position.current.tops = {};
    pickedRef.current = id;
    setPicked(id);
    setRatingEdit(edit => edit?.applicationId === id ? edit : null);
    setApplication(null);
    setNotice(null);
  }

  function changeView(next: RecruitmentViewQuery) {
    const current = viewRef.current;
    if (current.page === next.page && current.q === next.q && current.jobId === next.jobId &&
        current.stage === next.stage && current.mine === next.mine) return;
    position.current = { scroll: 0, tops: {} };
    setHistoryStep(null);
    select();
    updateView(next);
    void refresh(next);
  }

  function scheduleSearch(value: string) {
    setQueryInput(value);
    clearSearchTimer();
    searchTimer.current = window.setTimeout(() => {
      searchTimer.current = null;
      if (!mounted.current) return;
      const q = value.trim();
      const current = viewRef.current;
      if (q === current.q) return;
      changeView({ ...current, q, page: 1 });
    }, SEARCH_DEBOUNCE_MS);
  }

  function applySearchNow() {
    clearSearchTimer();
    const q = queryInput.trim();
    const current = viewRef.current;
    if (q === current.q) return;
    changeView({ ...current, q, page: 1 });
  }

  function applyJobFilter(value: string) {
    clearSearchTimer();
    const current = viewRef.current;
    changeView({ ...current, q: queryInput.trim(), jobId: value, page: 1 });
  }

  function clearFilters() {
    clearSearchTimer();
    setQueryInput("");
    changeView({ page: 1, q: "", jobId: "", mine: view.mine, ...(step === "archive" ? { stage: "archived" } : {}) });
  }

  function navigate(targetPage: number) {
    if (checking || busy || writeLock.current) return;
    if (!Number.isInteger(targetPage) || targetPage < 1) return;
    clearSearchTimer();
    const current = viewRef.current;
    const q = queryInput.trim();
    if (q !== current.q) {
      changeView({ ...current, q, page: 1 });
      return;
    }
    changeView({ ...current, page: targetPage });
  }

  function refreshWithPendingFilters() {
    clearSearchTimer();
    const current = viewRef.current;
    const q = queryInput.trim();
    if (q !== current.q) {
      changeView({ ...current, q, page: 1 });
      return;
    }
    void refresh();
  }

  const archiveList = step === "archive" && !view.applicationId;
  const activeFilters = Boolean(view.q || view.jobId || (!archiveList && view.stage));
  const resultsView = step === "results" || step === "feedback";
  // Passing the appointment time does not change the server's roster version.
  useEffect(() => {
    if ((step !== "score" && step !== "preview") || !entries) return;
    const next = Math.min(...entries.map(row => Date.parse(row.rounds.at(-1)?.startsAt ?? ""))
      .filter(time => time > clock));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [step, entries, clock]);

  const team = (entries ?? []).filter(item => (!view.mine || (!item.managedByAnotherHr && !item.awaitingHrClaim)) && (!archiveList || item.archived));
  const taskView = !view.applicationId && (step === "score" || resultsView);
  const owned = taskView ? team.filter(item => !item.managedByAnotherHr && !item.awaitingHrClaim) : [];
  const history = owned.filter(item => step === "score"
    ? item.rounds.some(round => round.status === "submitted" || round.ratings?.hr.status === "submitted")
    : item.archived);
  const inHistory = historyStep === step && history.length > 0;
  const canClaim = workspace?.role === "hr" && !!workspace.id;
  const feedbackQueue = taskView && resultsView && !inHistory && canClaim ? team.filter(canClaimFeedback) : [];
  // Archive can also link here to close an application without an interview.
  const tasks = owned.filter(item => step === "score" ? hrScoreDue(item, clock)
    : !item.archived && (!item.stage || item.stage === "feedback" || item.finalResult ||
      (step === "feedback" && item.applicationId === picked)));
  const visible = taskView ? (inHistory ? history : tasks) : team;
  const appointments = step === "schedule" && !view.applicationId;
  const roster = appointments
    ? team.filter(row => {
      if (row.teamReview || row.archived || row.finalResult) return false;
      const round = row.rounds.at(-1);
      return !round || round.status === "submitted" ||
        !scheduledRounds.has(`${row.applicationId}:${round.roundNumber}`);
    }) : visible;
  const planned = appointments ? roster.filter(row => rosterAppointment(row)).length : 0;
  const waiting = appointments ? roster.filter(row => !row.managedByAnotherHr && row.stage === "arrange" && !rosterAppointment(row)).length : 0;
  if (planned) {
    const start = (row: RecruitmentEntry) => {
      const time = rosterAppointment(row);
      return time ? Date.parse(time) : Infinity;
    };
    roster.sort((a, b) => start(a) - start(b));
  }
  const selected = visible.find(item => item.applicationId === picked);
  const submittedByMe = step === "score" && taskView && !inHistory && !selected
    ? owned.find(item => item.applicationId === picked && item.teamReview && item.rounds.at(-1)?.ratings?.hr.status === "submitted")
    : null;
  const awaitingAdvice = submittedByMe && waitingForDepartment(submittedByMe);
  function waitingForScore(entry: RecruitmentEntry) {
    const round = entry.rounds.at(-1);
    return <>等待{entry.departmentName || "用人部门"}评分，双方提交后可互看。{" "}
      {managedByMe(entry) && !entry.archived && !entry.finalResult && round?.ratings?.hr.status === "submitted"
        && round.ratings.technical.status !== "submitted" && ["draft", "pending"].includes(round.status) &&
        <ScoreReminder key={`${entry.applicationId}:${round.roundNumber}`} applicationId={entry.applicationId}
          roundNumber={round.roundNumber} side="hr" viewer={userId} busy={busy || checking}
          availableAt={round.ratings.hr.reminderAvailableAt} />}
    </>;
  }
  const bounds = pagination ? pageBounds(pagination) : null;
  const hrQueueActive = workspace?.role === "hr" && Boolean(workspace.id) && step === "schedule"
    && entries !== null && !checking && (!view.applicationId || Boolean(selected));
  // A masked, unclaimed row still leads to the claim queue. The full
  // interview and candidate records remain locked until ownership is confirmed.
  const assignedElsewhere = selected?.managedByAnotherHr && !selected.awaitingHrClaim;
  const recentClaim = claimConflict && claimConflict.enterpriseId === workspace?.id &&
    (claimConflict.feedback ? team : visible).some(row => row.applicationId === claimConflict.applicationId &&
      row.managedByAnotherHr && !row.awaitingHrClaim && row.version === claimConflict.version) &&
    (claimConflict.feedback ? (resultsView || step === "preview") && !inHistory : !selected || selected.applicationId === claimConflict.applicationId)
    ? claimConflict.text : "";
  const showViewNotice = step === "preview" && roster.some(item => !item.managedByAnotherHr);
  const showOwnerNotice = roster.some(item => item.managedByAnotherHr);
  const showRoster = step !== "schedule" || roster.some(item => !item.teamReview) || activeFilters || !!bounds?.previous || !!bounds?.next;
  const showDirectory = !selected || selected.managedByAnotherHr || !roster.includes(selected);
  const paged = !!bounds && (bounds.previous || bounds.next);
  const showFilters = !view.applicationId &&
    (!taskView || visible.length + feedbackQueue.length > 0 || activeFilters || queryInput !== "" || paged);
  const awaitingFinish = step === "score" && !inHistory ? tasks.filter(item => {
    const round = item.rounds.at(-1);
    return round && hrFinishDue(round, item.teamReview, clock);
  }).length : 0;
  const readyForScore = tasks.length - awaitingFinish;
  const scoreSummary = awaitingFinish
    ? `待确认结束 ${awaitingFinish} 份` + (readyForScore ? ` · 待评分 ${readyForScore} 份` : "")
    : `待评分 ${readyForScore} 份`;
  const showScheduleCount = step === "preview" && !view.applicationId && !selected &&
    workspace?.role === "hr" && !!workspace.id && !!entries && !checking;

  // The HR queue spans all roster pages. Refresh it with the verified roster,
  // never on the access poll and never while the appointment page is polling.
  useEffect(() => {
    setSchedule(null);
    if (!showScheduleCount) return;
    let current = true;
    void requestStats().then(stats => {
      const count = stats?.pendingSchedule;
      if (current) setSchedule(Number.isSafeInteger(count) && count >= 0 ? {
        pending: count,
        queued: Number.isSafeInteger(stats.queued) && stats.queued > 0 && stats.queued <= count ? stats.queued : 0,
      } : "failed");
    }, () => {
      if (current) setSchedule("failed");
    });
    return () => { current = false; };
  }, [showScheduleCount, entries, workspace?.id]);

  async function act(action: RecruitmentAction, target = selected) {
    if (!target || busy || checking || writeLock.current) return;
    if (action.kind === "claim-feedback" ? !canClaim || !canClaimFeedback(target) : target.managedByAnotherHr) return;
    if (document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const ticket = ++operation.current;
    const id = target.applicationId;
    const query = viewRef.current;
    writeLock.current = true;
    pendingMismatch.current = false;
    setBusy(true);
    setNotice(null);
    try {
      const result = await updateRecruitment(userId, target, action, query);
      if (ticket !== operation.current) return;
      if (result.file) {
        const url = URL.createObjectURL(result.file);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `智能捷聘-面试评分-${id}.csv`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      if (result.page) {
        applyPage(result.page);
      } else if (result.roster) {
        setEntries(result.roster);
      } else {
        setEntries(rows => rows?.map(row => row.applicationId === id ? result.entry : row) ?? null);
      }
      if (action.kind === "claim-feedback") {
        select(id);
        setPagination(page => page?.visibleMaterialCount == null ? page :
          { ...page, visibleMaterialCount: Math.min(page.total, page.visibleMaterialCount + 1) });
        setHistoryStep(null);
        if (!resultsView) window.location.hash = "#results";
      }
      setApplication(result.application ?? null);
      setNotice({ id, error: false, text: successText(action) });
    } catch (reason) {
      if (ticket !== operation.current) return;
      if (reason instanceof RecruitmentRefreshError ||
          (reason instanceof ApiError && [401, 403, 404, 410].includes(reason.status))) {
        viewEpoch.current++;
        setEntries(null);
        setPagination(null);
        setJobOptions([]);
        setApplication(null);
        setLoadError(reason instanceof RecruitmentRefreshError ? reason.message : failureText(reason));
      } else {
        if (action.kind === "claim-feedback" && workspace && reason instanceof ApiError && reason.status === 409) {
          // The poll can reset notice immediately after a competing HR wins.
          // Only repeat this refusal for the same newly assigned roster version.
          setClaimConflict({ enterpriseId: workspace.id, applicationId: id, version: target.version + 1,
            feedback: true, text: failureText(reason) });
        }
        setNotice({ id, error: true, text: failureText(reason) });
      }
    } finally {
      writeLock.current = false;
      setBusy(false);
      // Returning to the tab, losing the connection, or a revocation can race
      // an in-flight write. Reconcile only after the write settles.
      const mustRefresh = pendingRefresh.current || pendingMismatch.current ||
        ticket !== operation.current;
      pendingRefresh.current = false;
      pendingMismatch.current = false;
      if (mounted.current && mustRefresh) {
        void refresh();
      }
    }
  }

  useEffect(() => {
    if (step !== "preview" || pendingReport.current === null || checking || busy || !entries) return;
    const version = pendingReport.current;
    pendingReport.current = null;
    if (!initial.key || initial.key !== `cp:roster:${userId}:${workspace?.id}` ||
        workspace?.role !== "hr" || !selected?.reviewed || selected.managedByAnotherHr || selected.version !== version ||
        selected.applicationId !== initial.picked || view.applicationId || application) return;
    // Never persist the snapshot or open a new application on a passive visit.
    // The normal view action rechecks the live identity, grant and roster version.
    void act({ kind: "view" }, selected);
  });

  function followup(entry: RecruitmentEntry, resultShown: boolean) {
    // The first result can be shown without a saved selection. Pin it before
    // following an in-page link; writes always target the displayed entry.
    const pin = () => { if (pickedRef.current !== entry.applicationId) select(entry.applicationId); };
    return <div className={styles.detail} key={`${entry.applicationId}:${entry.version}`}
      onClickCapture={pin} onFocusCapture={pin}>
      <header className={styles.person}>
        <h2>{entry.name}</h2>
        <p>{entry.jobTitle}</p>
        {managedByMe(entry) && <span className="status-chip">我负责</span>}
        <a className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(entry.applicationId)}#preview`}>返回这份投递</a>
      </header>
      {notice?.id === entry.applicationId && notice.text &&
        <p role={notice.error ? "alert" : "status"} className={notice.error ? styles.warning : styles.notice}>{notice.text}</p>}
      <RecruitmentDeskPanels entry={entry} step="feedback" resultShown={resultShown} onUpdated={() => void refresh()}
        application={application?.id === entry.applicationId ? application : null}
        busy={busy || checking} act={action => act(action, entry)} buffer={[ratingEdit, setRatingEdit, userId]} />
    </div>;
  }

  function claimFeedback(entry: RecruitmentEntry) {
    if (!canClaim || !canClaimFeedback(entry)) return null;
    return <div className={styles.claimAction}>
      <button type="button" disabled={busy || checking} className="btn-secondary btn-compact"
        onClick={() => void act({ kind: "claim-feedback" }, entry)}>认领反馈</button>
      {notice?.id === entry.applicationId && notice.error && <p role="alert" className={styles.warning}>{notice.text}</p>}
    </div>;
  }

  function pageHeader(queueActions?: ReactNode) {
    return <>
      <header className={styles.top}>
        <h1 id={step}>{recruitmentSteps[step]}</h1>
        <div className={styles.topActions}>
          {view.applicationId && <a className="action-link" href="/recruitment">返回候选人名单</a>}
          {step !== "schedule" && <Link className="btn-secondary btn-compact" href="/jobs/mine" data-guide-check-jobs={showScheduleCount && !loadError &&
            !activeFilters && scheduleCount === 0 && !entries?.length && !pagination?.total && !jobOptions.length || undefined}>岗位管理</Link>}
          {showScheduleCount && scheduleCount === "failed" &&
            <span className={styles.muted} role="status">约面待办未能加载，请刷新名单。</span>}
          {showScheduleCount && scheduleCount === 0 && team.length > 0 &&
            <span className={styles.muted} role="status">
              {team.some(historyHandoff) ? "有历史记录待接手"
                : !activeFilters && !paged && team.every(row => row.archived) ? "当前没有待处理事项" : "当前没有待处理的约面"}
            </span>}
          {showScheduleCount && typeof scheduleCount === "number" && scheduleCount > 0 &&
            <a className="btn btn-compact" data-guide="schedule" href="/recruitment?queue=all#schedule">处理约面（{scheduleCount}）</a>}
          {queueActions}
          {history.length > 0 && <button type="button" className="action-link" disabled={busy}
            aria-pressed={inHistory} onClick={() => {
              select();
              setHistoryStep(inHistory ? null : step);
            }}>{inHistory ? "返回待办" : `查看历史 ${history.length} 份`}</button>}
          {showRoster && !queueActions && !(hrQueueActive && assignedElsewhere) && <button className="btn-secondary btn-compact" type="button" disabled={checking || busy}
            onClick={refreshWithPendingFilters}>
            刷新名单
          </button>}
        </div>
      </header>
      {queueActions && selected && !view.applicationId &&
        <button type="button" className="action-link" onClick={() => select()}>查看所有约面</button>}
      {(queueActions || claimConflict?.feedback) && recentClaim && <p role="alert" className={styles.warning}>{recentClaim}</p>}
    </>;
  }

  return (
    <section className={styles.desk} aria-labelledby={step}>
      <nav className={styles.mobileNav} aria-label="招聘步骤">
        {Object.entries(recruitmentSteps).filter(([slug]) => slug !== "feedback").map(([slug, title]) =>
          <a key={slug} href={`#${slug}`} aria-current={slug === (resultsView ? "results" : step) ? "page" : undefined}>{title}</a>)}
      </nav>
      {hrQueueActive && workspace && !assignedElsewhere
        ? <HrInterviewQueue userId={userId} workspace={workspace} renderHeader={pageHeader}
            onRefreshRoster={showRoster ? refreshWithPendingFilters : undefined}
            onScheduledRounds={setScheduledRounds}
            hasDirectAppointments={selected ? !selected.teamReview : !!roster.length}
            applicationId={selected?.applicationId ?? view.applicationId}
            onClaimConflict={issue => { if (mounted.current) setClaimConflict(issue); }} />
        : pageHeader()}
      {hrQueueActive && assignedElsewhere && (
        <div className={`${styles.line} ${recentClaim ? styles.warning : styles.notice}`}>
          <div>
            <strong>{selected.name} · {selected.jobTitle}</strong>
            <p role={recentClaim ? "alert" : "status"}>{recentClaim || teamProgress(selected)}</p>
          </div>
          <a className="btn btn-compact" href="/recruitment?queue=all#schedule">查看所有约面</a>
        </div>
      )}
      {!view.applicationId && step === "preview" && !loadError && (
        <div>
        <div className={styles.scope} role="group" aria-label="查看范围">
          <button type="button" aria-pressed={!!view.mine} disabled={busy}
            onClick={() => { clearSearchTimer(); changeView({ ...view, mine: true, q: queryInput.trim(), page: 1 }); }}>我负责</button>
          <button type="button" aria-pressed={!view.mine} disabled={busy}
            onClick={() => { clearSearchTimer(); changeView({ ...view, mine: false, q: queryInput.trim(), page: 1 }); }}>团队进度</button>
        </div>
        <nav className={styles.stages} aria-label="招聘阶段">
          {[["", "全部"], ...Object.entries(recruitmentStages)].map(([key, label]) => (
            <button key={key} type="button" disabled={busy}
              aria-pressed={(view.stage ?? "") === key}
              onClick={() => {
                clearSearchTimer();
                changeView({ ...view, page: 1, q: queryInput.trim(), stage: key as RecruitmentViewQuery["stage"] || undefined });
              }}>{label}</button>
          ))}
        </nav>
        </div>
      )}
      {checking && <p role="status" className={styles.empty}>正在核对权限和招聘名单…</p>}
      {loadError && <ErrorNotice message={loadError} retry={() => refreshWithPendingFilters()} />}
      {entries && !checking && !entries.length && !activeFilters && !(pagination?.total) && !hrQueueActive && !taskView && (
        <div className={styles.empty}>
          <h2>{view.applicationId ? "这份投递已不可查看" : archiveList ? "还没有已归档的投递" : view.mine ? "你还没有负责的投递" : "暂无可处理的投递"}</h2>
          {archiveList ? <a className="action-link" href="/recruitment#results">查看结果与反馈</a>
            : view.mine ? <button type="button" className="btn-secondary btn-compact" onClick={() => changeView({ ...view, mine: false, page: 1 })}>{showScheduleCount && claimable > 0 ? `查看团队进度（${claimable} 份约面待认领）` : "查看团队进度"}</button>
            : !view.applicationId && <>
            <p>请确认岗位已发布并分配给用人部门。</p>
            <Link className="btn-secondary btn-compact" href="/jobs/mine">检查我的岗位</Link>
          </>}
        </div>
      )}
      {entries && showRoster && !checking && (taskView || entries.length > 0 || activeFilters || (pagination?.total ?? 0) > 0) && (
        <div>
          {showFilters && <div className={styles.filters}>
            <label>
              <span className="sr-only">筛选岗位</span>
              <select className="field" value={view.jobId} disabled={busy}
                onChange={event => applyJobFilter(event.target.value)}>
                <option value="">全部岗位</option>
                {view.jobId && !jobOptions.some(job => job.id === view.jobId) && (
                  <option value={view.jobId}>岗位已不在名单内</option>
                )}
                {jobOptions.map(job => <option key={job.id} value={job.id}>{job.title}</option>)}
              </select>
            </label>
            <label>
              <span className="sr-only">搜索姓名或岗位</span>
              <input type="search" className="field" placeholder="搜索姓名或岗位" maxLength={200}
                value={queryInput} disabled={busy}
                onChange={event => scheduleSearch(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  applySearchNow();
                }} />
            </label>
            {step === "preview" && view.jobId && workspace?.role === "hr" &&
              team.some(row => row.jobId === view.jobId && !row.managedByAnotherHr && !row.awaitingHrClaim) &&
              <a className="action-link" href={`/jobs/${encodeURIComponent(view.jobId)}/applications`}>查看投递</a>}
            {pagination && !taskView && <span className={styles.muted} aria-live="polite">
              {appointments ? <>
                {planned > 0 && `本页已安排 ${planned} 场`}
                {planned > 0 && waiting > 0 && " · "}
                {waiting > 0 && `本页待安排 ${waiting} 份`}
              </>
                : <>{archiveList ? "已归档" : view.stage || view.q ? "符合筛选" : view.mine ? "我负责" : "团队投递"} {pagination.total} 份</>}
              {step === "preview" && !view.mine && pagination.visibleMaterialCount != null && <> · 我可查看的材料 {pagination.visibleMaterialCount} 份</>}
            </span>}
            {taskView && visible.length + feedbackQueue.length > 0 && <strong aria-live="polite">{paged && "本页"}{inHistory ? `历史记录 ${visible.length} 份` : step === "score" ? scoreSummary : `待处理结果 ${visible.length + feedbackQueue.length} 份`}</strong>}
            {view.stage && step !== "preview" && !archiveList && <span className="status-chip">{recruitmentStages[view.stage]}</span>}
            {(activeFilters || queryInput) && (
              <button type="button" className="btn-ghost" disabled={busy} onClick={clearFilters}>清除筛选</button>
            )}
          </div>}
          {pagination && bounds && (bounds.previous || bounds.next) && (
            <nav className={styles.pagination} aria-label="招聘名单分页">
              <span className={styles.muted} aria-live="polite">{pageSummary(pagination)}</span>
              <div className={styles.pagerButtons}>
                <button type="button" className="btn-secondary btn-compact"
                  disabled={busy || checking || !bounds.previous}
                  onClick={() => navigate(pagination.page - 1)}>上一页</button>
                <button type="button" className="btn-secondary btn-compact"
                  disabled={busy || checking || !bounds.next}
                  onClick={() => navigate(pagination.page + 1)}>下一页</button>
              </div>
            </nav>
          )}
          {feedbackQueue.length > 0 && <section className={styles.claimQueue} aria-label="待认领反馈">
            <h2>待认领反馈</h2>
            {feedbackQueue.map(item => <div key={item.applicationId} className={styles.claimRow}>
              <strong>{item.name}</strong><span>{item.jobTitle}</span>{claimFeedback(item)}
            </div>)}
          </section>}
          {submittedByMe && <p role="status" className={styles.notice}>
            {submittedByMe.name} · {awaitingAdvice ? `已评分，等${submittedByMe.departmentName || "用人部门"}提交建议 ` : "HR 评分已提交。"}
            {submittedByMe.rounds.at(-1)?.status === "submitted"
              ? <a className="action-link" href={`/recruitment?applicationId=${encodeURIComponent(submittedByMe.applicationId)}#results`}>查看双方评分</a>
              : waitingForScore(submittedByMe)}
          </p>}
          {taskView && !visible.length ? feedbackQueue.length ? null : submittedByMe ? (
            <a className="action-link" href="/recruitment?team=1#preview">查看团队进度</a>
          ) : (
            <section className={styles.empty} role="status">
              <h2>{paged ? "本页" : activeFilters ? "当前筛选下" : ""}{step === "score" ? "暂无待评分的面试" : "暂无待处理的结果"}</h2>
              {notice && !notice.error && notice.text && <p>{notice.text}</p>}
              <a className="action-link" href="/recruitment?team=1#preview">查看团队进度</a>
            </section>
          ) : !entries.length ? (
            <p className={styles.empty} role="status">
              {(pagination?.total ?? 0) > 0 ? "本页无记录，请返回上一页。" : "没有符合条件的投递，请清除筛选。"}
            </p>
          ) : selected?.managedByAnotherHr && (view.applicationId || resultsView) ? (
            <div className={`${styles.line} ${styles.notice}`} role="status">
              <div>
                <strong>{selected.name} · {selected.jobTitle}</strong>
                <p>{teamProgress(selected)}</p>
                {canClaimFeedback(selected)
                  ? claimFeedback(selected)
                  : historyHandoff(selected)
                  ? <a className="action-link" href="#schedule">查看约面历史</a>
                  : selected.awaitingHrClaim && !selected.archived && selected.stage !== "verify"
                  ? <a className="action-link" href="#schedule">去约面待办认领</a>
                  : <p>仅负责人可查看投递详情和内部评价。</p>}
              </div>
              {!view.applicationId && <button className="action-link" onClick={() => select()}>查看其他结果</button>}
            </div>
          ) : step === "score" && selected && view.applicationId && outdatedScoreLink(selected.applicationId, selected.rounds.at(-1)?.roundNumber) ? (
            <p role="status">此轮评分提醒已失效。 <a className="action-link" href="/recruitment#score">查看待评分面试</a></p>
          ) : step === "score" && selected && view.applicationId && !hrScoreDue(selected, clock) ? (
            <div className={styles.empty} role="status">
              <h2>{selected.name} · {waitingForDepartment(selected) ? `已评分，等${selected.departmentName || "用人部门"}提交建议`
                : selected.rounds.at(-1)?.ratings?.hr.status === "submitted" ? "HR 评分已提交" : "本轮无需评分"}</h2>
              {selected.archived || selected.finalResult || selected.rounds.at(-1)?.status === "submitted"
                ? <a className="action-link" href="#results">{waitingForDepartment(selected) ? "查看双方评分" : "查看结果"}</a>
                : selected.rounds.at(-1)?.ratings?.hr.status === "submitted"
                  ? <p>{waitingForScore(selected)}</p>
                  : <a className="action-link" href="#schedule">查看面试安排</a>}
            </div>
          ) : step === "score" && inHistory ? (
            <div className={styles.directory}>
              <ul className={styles.roster} aria-label="评分历史">
                {history.map(item => <li key={item.applicationId}>
                  <a className={styles.historyRow} href={`/recruitment?applicationId=${encodeURIComponent(item.applicationId)}#results`}>
                    <strong>{item.name}</strong><span>{item.jobTitle}</span>
                    <small>{item.archived ? "已归档" : rosterProgress(item.rounds, clock, item.teamReview, item.departmentName)}　查看结果 <span aria-hidden="true">→</span></small>
                  </a>
                </li>)}
              </ul>
            </div>
          ) : resultsView && selected && view.applicationId ? (
            followup(selected, false)
          ) : resultsView ? (
            <RecruitmentDeskResults key={JSON.stringify([view.page, view.q, view.jobId, view.stage, inHistory])} entries={visible}
              selectedId={selected?.applicationId} onSelect={select} busy={busy} renderFollowup={entry => followup(entry, true)} />
          ) : (
            <div className={showDirectory || view.applicationId ? styles.directory : styles.workspace}>
              {showDirectory && (showViewNotice || showOwnerNotice) &&
                <p className={styles.muted}>
                  {showViewNotice && <>点姓名查看授权材料，会留下查看记录。{picked && !selected && "原投递不在本页，请重选。"}</>}
                  {showOwnerNotice && "详情和内部评价仅负责人可见。"}
                </p>}
              {!view.applicationId && <ul ref={rosterRef} aria-label="候选人名单" className={styles.roster}>
                {roster.map(item => {
                  const startsAt = appointments && rosterAppointment(item);
                  if (item.managedByAnotherHr) return (
                    <li key={item.applicationId}>
                      <div className={styles.teamProgress}>
                        <strong>{item.name}{!canClaimFeedback(item) && <span className={styles.progressOnly}>仅查看进度</span>}</strong>
                        <span>{item.jobTitle}</span>
                        {canClaimFeedback(item) && canClaim ? claimFeedback(item) : <small>{teamProgress(item)}</small>}
                        {historyHandoff(item) && <a className="action-link"
                          href={`/recruitment?applicationId=${encodeURIComponent(item.applicationId)}#schedule`}>查看约面历史</a>}
                      </div>
                    </li>
                  );
                  return (
                    <li key={item.applicationId}>
                      <button type="button" disabled={busy} aria-pressed={selected?.applicationId === item.applicationId}
                        data-guide={step === "preview" && !selected && !item.awaitingHrClaim && !item.archived && !item.finalResult
                          && item.stage !== "feedback" && !item.reviewed ? "candidate" : undefined}
                        data-guide-results={step === "preview" && !selected && !item.awaitingHrClaim && !item.archived
                          && !item.finalResult && item.stage === "feedback" ? "" : undefined}
                        onClick={() => {
                          select(item.applicationId);
                          if (step === "preview") void act({ kind: "view" }, item);
                        }}>
                        <strong>{item.name}</strong>
                        <span>{item.jobTitle}</span>
                        {archiveList ? (
                          !view.mine && managedByMe(item) && <small>我负责</small>
                        ) : <small>
                          {startsAt && <time dateTime={startsAt}>{new Date(startsAt).toLocaleString("zh-CN", {
                            dateStyle: "medium", timeStyle: "short", hour12: false,
                          })} · </time>}
                          {item.archived ? "已归档" : step === "archive" && readyToArchive(item) ? "待归档" : item.finalResult ? finalResultLabels[item.finalResult.kind]
                            : item.stage && ["arrange", "verify", "feedback"].includes(item.stage) ? recruitmentStages[item.stage]
                            : rosterProgress(item.rounds, clock, item.teamReview, item.departmentName)}
                          {!view.mine && managedByMe(item) && "　我负责"}
                        </small>}
                      </button>
                    </li>
                  );
                })}
              </ul>}
              {selected && !showDirectory && (
                <div className={styles.detail}>
                  <header className={styles.person}>
                    {!view.applicationId && <button type="button" className="action-link" disabled={busy} onClick={() => select()}>返回名单</button>}
                    <h2>{selected.name}</h2>
                    <p>{selected.jobTitle}</p>
                    {managedByMe(selected) && <span className="status-chip">我负责</span>}
                    {step !== "archive" && step !== "preview" && selected.finalResult && <span className="status-chip">{finalResultLabels[selected.finalResult.kind]}</span>}
                    {selected.archived && <span className="status-chip">已归档</span>}
                  </header>
                  {busy && <p role="status" className={styles.notice}>正在处理…</p>}
                  {notice?.id === selected.applicationId && notice.text && (
                    <p role={notice.error ? "alert" : "status"} className={notice.error ? styles.warning : styles.notice}>{notice.text}</p>
                  )}
                  <RecruitmentDeskPanels key={`${selected.applicationId}:${selected.version}`} entry={selected}
                    application={application?.id === selected.applicationId ? application : null}
                    step={step} busy={busy || checking} act={act} buffer={[ratingEdit, setRatingEdit, userId]} onUpdated={() => void refresh()} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
