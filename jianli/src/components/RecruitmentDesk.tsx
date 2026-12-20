"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ApiError, api, type ApplicationView } from "@/lib/api/client";
import { pageBounds } from "@/lib/list-pagination.js";
import { createRefreshGate } from "@/lib/refresh-gate";
import {
  finalResultLabels, mergeJobOptions, recruitmentStep, recruitmentSteps,
  rosterPageMatches, rosterPageRevoked, roundLabel,
  type RecruitmentEntry, type RecruitmentJobOption, type RecruitmentPageInfo, type RecruitmentStep,
  type RecruitmentViewQuery,
} from "@/lib/recruitment";
import {
  readRecruitmentPage, recruitmentAccessPage, RecruitmentRefreshError, updateRecruitment,
  watchRecruitmentAccess, type RecruitmentAction, type RecruitmentPageResult,
} from "@/lib/recruitment-api";
import { completedCount, interviewName } from "@/lib/interview-rounds";
import { readWorkspace, saveWorkspace } from "@/lib/workspace";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import HrInterviewQueue from "./HrInterviewQueue";
import type { RatingEdit } from "./InterviewRatings";
import RecruitmentDeskPanels, { RoundHistory } from "./RecruitmentDeskPanels";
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

function successText(action: RecruitmentAction) {
  switch (action.kind) {
    case "view": return "";
    case "schedule": return `第 ${action.roundNumber} 轮面试预约已保存。`;
    case "score": return action.submit ? "评分已提交，可在面试结果中查看。" : "评分草稿已保存，尚未计入面试结果。";
    case "reply": return "站内回复已发送。";
    case "result": return "最终结果已确认，求职者可在站内查看。";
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

export default function RecruitmentDesk() {
  const { user } = useAuth();
  return user?.id ? <MemberDesk key={user.id} userId={user.id} /> : null;
}

function MemberDesk({ userId }: { userId: string }) {
  const step = useSyncExternalStore<RecruitmentStep>(watchStep, () => recruitmentStep(window.location.hash || (new URLSearchParams(window.location.search).has("requestId") ? "#schedule" : "")), () => "preview");
  const [entries, setEntries] = useState<RecruitmentEntry[] | null>(null);
  const [pagination, setPagination] = useState<RecruitmentPageInfo | null>(null);
  const [jobOptions, setJobOptions] = useState<RecruitmentJobOption[]>([]);
  const [view, setViewState] = useState<RecruitmentViewQuery>(() => {
    const applicationId = typeof window === "undefined" ? null
      : new URLSearchParams(window.location.search).get("applicationId");
    return { page: 1, q: "", jobId: "", ...(applicationId ? { applicationId } : {}) };
  });
  const [queryInput, setQueryInput] = useState("");
  const [checking, setChecking] = useState(true);
  const [workspace, setWorkspace] = useState<HrDeskWorkspace>(() => readDeskWorkspace(userId));
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(view.applicationId ?? "");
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
    setRatingEdit(edit => edit && page.entries.some(row => row.applicationId === edit.applicationId) ? edit : null);
    setPagination({ total: page.total, page: page.page, pageSize: page.pageSize });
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
      // Retry a changing snapshot once, and use a second bounded round only
      // when the last visible page shrank and the view moved back to the new last page.
      for (let round = 0; round < 2 && !loaded; round++) {
        let consistent = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const candidate = await readRecruitmentPage(userId, query, controller.signal);
          controller.signal.throwIfAborted();
          if (ticket !== operation.current || !mounted.current) return;
          if (!candidate) {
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
        row.applicationId === previous.id && row.candidateId === previous.candidateId &&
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
    document.getElementById(step)?.scrollIntoView({ block: "start" });
  }, [step]);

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
    setPicked(id);
    setRatingEdit(edit => edit?.applicationId === id ? edit : null);
    setApplication(null);
    setNotice(null);
  }

  function changeView(next: RecruitmentViewQuery) {
    const current = viewRef.current;
    if (current.page === next.page && current.q === next.q && current.jobId === next.jobId) return;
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
    changeView({ page: 1, q: "", jobId: "" });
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

  const activeFilters = Boolean(view.q || view.jobId);
  const visible = entries ?? [];
  const selected = visible.find(item => item.applicationId === picked);
  const bounds = pagination ? pageBounds(pagination) : null;
  const hrQueueActive = workspace?.role === "hr" && Boolean(workspace.id) && step === "schedule"
    && entries !== null && !checking && (!view.applicationId || Boolean(selected));
  const showDirectory = step === "preview" && !selected;
  const showRoster = step !== "schedule" || visible.some(item => !item.teamReview);

  async function act(action: RecruitmentAction, target = selected) {
    if (!target || busy || checking || writeLock.current) return;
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
        anchor.download = `interview-${id}.csv`;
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

  return (
    <section className={styles.desk} aria-labelledby={step}>
      <nav className={styles.mobileNav} aria-label="招聘步骤">
        {Object.entries(recruitmentSteps).map(([slug, title]) =>
          <a key={slug} href={`#${slug}`} aria-current={slug === step ? "page" : undefined}>{title}</a>)}
      </nav>
      <header className={styles.top}>
        <h1 id={step}>{recruitmentSteps[step]}</h1>
        <div className={styles.topActions}>
          {view.applicationId && <a className="action-link" href="/recruitment">返回全部投递</a>}
          <Link className="btn-secondary btn-compact" href="/jobs/mine">岗位管理</Link>
          {step === "preview" && !selected && <a className="btn btn-compact" href="#schedule">处理约面</a>}
          {showRoster && <button className="btn-secondary btn-compact" type="button" disabled={checking || busy}
            onClick={refreshWithPendingFilters}>
            刷新名单
          </button>}
        </div>
      </header>
      {hrQueueActive && workspace && <HrInterviewQueue userId={userId} workspace={workspace} applicationId={view.applicationId} />}
      {checking && <p role="status" className={styles.empty}>正在核对权限和招聘名单…</p>}
      {loadError && <ErrorNotice message={loadError} retry={() => refreshWithPendingFilters()} />}
      {entries && !checking && !entries.length && !activeFilters && !(pagination?.total) && !hrQueueActive && (
        <div className={styles.empty}>
          <h2>{view.applicationId ? "这份投递已不可查看" : "暂无可处理的投递"}</h2>
          {!view.applicationId && <p>求职者授权投递后，名单会显示在这里。</p>}
        </div>
      )}
      {entries && showRoster && !checking && (entries.length > 0 || activeFilters || (pagination?.total ?? 0) > 0) && (
        <div>
          {!view.applicationId && <div className={styles.filters}>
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
            {pagination && <span className={styles.muted} aria-live="polite">{pagination.total} 份投递</span>}
            {(view.jobId || view.q || queryInput) && (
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
          {!entries.length ? (
            <p className={styles.empty} role="status">
              {(pagination?.total ?? 0) > 0 ? "当前页已超出范围，请返回上一页。" : "没有符合条件的投递。"}
            </p>
          ) : step === "results" && selected && view.applicationId ? (
            <section className={styles.detail}>
              <header className={styles.person}>
                <h2>{selected.name}</h2>
                <p>{selected.jobTitle}</p>
              </header>
              <RoundHistory entry={selected} showScores />
              <a className="action-link" href="#preview">返回这份投递</a>
            </section>
          ) : step === "results" ? (
            <RecruitmentDeskResults key={JSON.stringify([view.page, view.q, view.jobId])} entries={visible} checking={checking} />
          ) : (
            <div className={showDirectory || view.applicationId ? styles.directory : styles.workspace}>
              {showDirectory && <p className={styles.muted}>点击姓名查看本次授权的材料，系统会记录查看。{picked && "原投递不在当前页，请重新选择。"}</p>}
              {!view.applicationId && <ul aria-label="候选人名单" className={styles.roster}>
                {visible.map(item => {
                  const round = item.rounds.at(-1);
                  return (
                    <li key={item.applicationId}>
                      <button type="button" disabled={busy} aria-pressed={selected?.applicationId === item.applicationId}
                        onClick={() => {
                          select(item.applicationId);
                          if (step === "preview") void act({ kind: "view" }, item);
                        }}>
                        <strong>{item.name}</strong>
                        <span>{item.jobTitle}</span>
                        <small>
                          {round && `已面试 ${completedCount(item.rounds)} 次 · `}
                          {item.archived ? "已归档" : item.finalResult ? finalResultLabels[item.finalResult.kind]
                            : round ? `${interviewName(round.roundNumber)}${roundLabel(round)}` : "尚未预约"}
                        </small>
                      </button>
                    </li>
                  );
                })}
              </ul>}
              {selected ? (
                <div className={styles.detail}>
                  <header className={styles.person}>
                    {step === "preview" && !view.applicationId && <button type="button" className="action-link" disabled={busy} onClick={() => select()}>返回名单</button>}
                    <h2>{selected.name}</h2>
                    <p>{selected.jobTitle}</p>
                    {selected.finalResult && <span className="status-chip">{finalResultLabels[selected.finalResult.kind]}</span>}
                    {selected.archived && <span className="status-chip">已归档</span>}
                  </header>
                  {busy && <p role="status" className={styles.notice}>正在处理…</p>}
                  {notice?.id === selected.applicationId && notice.text && (
                    <p role={notice.error ? "alert" : "status"} className={notice.error ? styles.warning : styles.notice}>{notice.text}</p>
                  )}
                  <RecruitmentDeskPanels key={`${selected.applicationId}:${selected.version}`} entry={selected}
                    application={application?.id === selected.applicationId ? application : null}
                    step={step} busy={busy || checking} act={act} buffer={[ratingEdit, setRatingEdit]} onUpdated={() => void refresh()} />
                </div>
              ) : !showDirectory && <p role="status" className={styles.empty}>{picked ? "原投递已不在名单内，请重新选择。" : "请选择一位候选人。"}</p>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
