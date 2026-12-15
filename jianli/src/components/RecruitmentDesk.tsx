"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, type ApplicationView } from "@/lib/api/client";
import { createRefreshGate } from "@/lib/refresh-gate";
import {
  filterEntries, finalResultLabels, recruitmentStep, recruitmentSteps, roundStatus,
  type RecruitmentEntry, type RecruitmentStep,
} from "@/lib/recruitment";
import {
  readRecruitment, recruitmentAccess, RecruitmentRefreshError, updateRecruitment,
  watchRecruitmentAccess, type RecruitmentAction,
} from "@/lib/recruitment-api";
import { ErrorNotice } from "./AccessGate";
import { useAuth } from "./AuthProvider";
import RecruitmentDeskPanels from "./RecruitmentDeskPanels";
import RecruitmentDeskResults from "./RecruitmentDeskResults";
import styles from "./RecruitmentDesk.module.css";

// A revocation must clear the desk within one second on a normal local
// connection. Keep this a lightweight version check (never a full roster pull)
// and leave the default 15s cadence available for other callers.
const ACCESS_POLL_INTERVAL_MS = 700;
const ACCESS_POLL_TIMEOUT_MS = 3_000;
const REFRESH_DEADLINE_MS = 12_000;
const OFFLINE_TEXT = "网络连接已断开，已隐藏招聘数据；恢复连接后将重新核对权限。";

function sameRoster(entries: RecruitmentEntry[], versions: Record<string, number>) {
  const keys = Object.keys(versions);
  return entries.length === keys.length &&
    entries.every(entry => versions[entry.applicationId] === entry.version);
}

function watchStep(refresh: () => void) {
  window.addEventListener("hashchange", refresh);
  return () => window.removeEventListener("hashchange", refresh);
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

export default function RecruitmentDesk() {
  const { user } = useAuth();
  return user?.id ? <MemberDesk key={user.id} userId={user.id} /> : null;
}

function MemberDesk({ userId }: { userId: string }) {
  const step = useSyncExternalStore<RecruitmentStep>(watchStep, () => recruitmentStep(window.location.hash), () => "preview");
  const [entries, setEntries] = useState<RecruitmentEntry[] | null>(null);
  const [checking, setChecking] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState("");
  const [jobId, setJobId] = useState("");
  const [query, setQuery] = useState("");
  const [application, setApplication] = useState<ApplicationView | null>(null);
  const [notice, setNotice] = useState<{ id: string; error: boolean; text: string } | null>(null);
  const operation = useRef(0);
  const viewEpoch = useRef(0);
  const writeLock = useRef(false);
  const mounted = useRef(false);
  const refreshAbort = useRef<AbortController | null>(null);
  const pendingRefresh = useRef(false);
  const pendingMismatch = useRef(false);

  const conceal = useCallback((error?: string) => {
    operation.current++;
    viewEpoch.current++;
    refreshAbort.current?.abort();
    refreshAbort.current = null;
    pendingRefresh.current = false;
    pendingMismatch.current = false;
    setEntries(null);
    setApplication(null);
    setNotice(null);
    setLoadError(error ?? "");
    setChecking(!error);
  }, []);

  const refresh = useCallback(async () => {
    if (!mounted.current || document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (writeLock.current) {
      pendingRefresh.current = true;
      return;
    }
    if (refreshAbort.current) return;
    const ticket = ++operation.current;
    viewEpoch.current++;
    const controller = new AbortController();
    refreshAbort.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), REFRESH_DEADLINE_MS);
    setChecking(true);
    setLoadError("");
    setNotice(null);
    // Never leave an old roster mounted while authorization is being rechecked.
    setEntries(null);
    try {
      let rows: RecruitmentEntry[] | null = null;
      let consistent = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        rows = await readRecruitment(userId, controller.signal);
        controller.signal.throwIfAborted();
        if (ticket !== operation.current || !mounted.current) return;
        if (!rows) {
          setApplication(null);
          setLoadError("当前账号没有人力资源成员权限。");
          return;
        }
        const versions = await recruitmentAccess(userId, controller.signal);
        controller.signal.throwIfAborted();
        if (ticket !== operation.current || !mounted.current) return;
        if (sameRoster(rows, versions)) {
          consistent = true;
          break;
        }
      }
      if (ticket !== operation.current || !mounted.current) return;
      if (!consistent || !rows) {
        setApplication(null);
        setLoadError("招聘名单正在变化，请重新读取核对。");
        return;
      }
      const loaded = rows;
      setEntries(loaded);
      // Never retain an opened snapshot after the application leaves the HR scope
      // or its workflow version has moved on.
      setApplication(previous => previous && loaded.some(row =>
        row.applicationId === previous.id && row.candidateId === previous.candidateId &&
        row.jobId === previous.jobId &&
        (previous.workflowVersion === undefined || row.version === previous.workflowVersion),
      ) ? previous : null);
    } catch (reason) {
      if (ticket !== operation.current || !mounted.current) return;
      viewEpoch.current++;
      setEntries(null);
      setApplication(null);
      setLoadError(reason instanceof ApiError && [401, 403].includes(reason.status)
        ? "当前账号已无法访问招聘名单。" : "暂时无法读取招聘名单，请稍后重试。");
    } finally {
      window.clearTimeout(deadline);
      if (refreshAbort.current === controller) refreshAbort.current = null;
      if (ticket === operation.current && mounted.current) setChecking(false);
    }
  }, [userId]);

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
    if (checking || !entries) return;
    const epoch = viewEpoch.current;
    const rows = entries;
    return watchRecruitmentAccess(
      signal => recruitmentAccess(userId, signal),
      versions => {
        if (!mounted.current || epoch !== viewEpoch.current) return;
        if (document.visibilityState !== "visible") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        if (sameRoster(rows, versions)) return;
        const revoked = rows.some(row => versions[row.applicationId] === undefined) ||
          Object.keys(versions).length < rows.length;
        if (writeLock.current) {
          // A write in flight must not keep revoked data visible. A mere
          // version advance can be reconciled once the write settles.
          if (revoked) conceal("当前授权已失效，请重新读取招聘名单。");
          else pendingMismatch.current = true;
          return;
        }
        // Drop the stale detail and roster immediately, then re-read a
        // version-consistent snapshot before showing anything again.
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
  }, [checking, entries, userId, conceal, refresh]);

  useEffect(() => {
    document.getElementById(step)?.scrollIntoView({ block: "start" });
  }, [step]);

  const jobs = new Map(entries?.map(entry => [entry.jobId, entry.jobTitle]));
  const visible = filterEntries(entries ?? [], jobId, query);
  const selected = picked ? visible.find(item => item.applicationId === picked) : visible[0];

  async function act(action: RecruitmentAction) {
    if (!selected || busy || checking || writeLock.current) return;
    if (document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const ticket = ++operation.current;
    const id = selected.applicationId;
    writeLock.current = true;
    pendingMismatch.current = false;
    setBusy(true);
    setNotice(null);
    try {
      const result = await updateRecruitment(userId, selected, action);
      if (ticket !== operation.current) return;
      if (result.file) {
        const url = URL.createObjectURL(result.file);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `interview-${id}.csv`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setEntries(rows => result.roster ?? rows?.map(row => row.applicationId === id ? result.entry : row) ?? null);
      setApplication(result.application ?? null);
      setNotice({ id, error: false, text: successText(action) });
    } catch (reason) {
      if (ticket !== operation.current) return;
      if (reason instanceof RecruitmentRefreshError ||
          (reason instanceof ApiError && [401, 403, 404, 410].includes(reason.status))) {
        viewEpoch.current++;
        setEntries(null);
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

  function select(id = "") {
    setPicked(id);
    setApplication(null);
    setNotice(null);
  }

  return (
    <section className={styles.desk} aria-labelledby={step}>
      <nav className={styles.mobileNav} aria-label="招聘步骤">
        {Object.entries(recruitmentSteps).map(([slug, title]) =>
          <a key={slug} href={`#${slug}`} aria-current={slug === step ? "page" : undefined}>{title}</a>)}
      </nav>
      <header className={styles.top}>
        <h1 id={step}>{recruitmentSteps[step]}</h1>
        <button className="btn-secondary btn-compact" type="button" disabled={checking || busy} onClick={() => void refresh()}>
          刷新名单
        </button>
      </header>
      {checking && <p role="status" className={styles.empty}>正在核对权限和招聘名单…</p>}
      {loadError && <ErrorNotice message={loadError} retry={() => void refresh()} />}
      {entries && !entries.length && !checking && (
        <div className={styles.empty}>
          <h2>暂无可处理的投递</h2>
          <p>部门转交候选人后，仍在授权期内的投递会出现在这里。</p>
        </div>
      )}
      {!!entries?.length && (
        <div hidden={checking}>
          <div className={styles.filters}>
            <label>
              <span className="sr-only">筛选岗位</span>
              <select className="field" value={jobId} disabled={busy} onChange={event => { setJobId(event.target.value); select(); }}>
                <option value="">全部岗位</option>
                {jobId && !jobs.has(jobId) && <option value={jobId}>岗位已不在名单内</option>}
                {[...jobs].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
              </select>
            </label>
            <label>
              <span className="sr-only">搜索姓名或岗位</span>
              <input type="search" className="field" placeholder="搜索姓名或岗位" value={query} disabled={busy}
                onChange={event => { setQuery(event.target.value); select(); }} />
            </label>
            <span className={styles.muted} aria-live="polite">{visible.length} 份投递</span>
            {(jobId || query) && <button type="button" className="btn-ghost" disabled={busy}
              onClick={() => { setJobId(""); setQuery(""); select(); }}>清除筛选</button>}
          </div>
          {!visible.length ? <p className={styles.empty} role="status">没有符合条件的投递。</p> : step === "results" ? (
            <RecruitmentDeskResults key={JSON.stringify([jobId, query])} entries={visible} checking={checking} />
          ) : (
            <div className={styles.workspace}>
              <ul aria-label="候选人名单" className={styles.roster}>
                {visible.map(item => {
                  const round = item.rounds.at(-1);
                  return (
                    <li key={item.applicationId}>
                      <button type="button" disabled={busy} aria-pressed={selected?.applicationId === item.applicationId}
                        onClick={() => select(item.applicationId)}>
                        <strong>{item.name}</strong>
                        <span>{item.jobTitle}</span>
                        <small>{item.archived ? "已归档" : item.finalResult ? finalResultLabels[item.finalResult.kind]
                          : round ? `第 ${round.roundNumber} 轮 · ${roundStatus[round.status]}` : "尚未预约"}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {selected ? (
                <div className={styles.detail}>
                  <header className={styles.person}>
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
                    step={step} busy={busy || checking} act={act} />
                </div>
              ) : <p role="status" className={styles.empty}>原投递已不在名单内，请重新选择。</p>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
