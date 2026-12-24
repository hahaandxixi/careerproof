"use client";
import { displayJobCompany, displayJobTitle } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import ListPagination from "./ListPagination";
import { pageBounds } from "@/lib/list-pagination.js";
import { api, ApiError, errorMessage } from "@/lib/api/client";
import type { ApplicationView } from "@/lib/api/client";
import { applicationAnchorId } from "@/lib/notification-session";
import { createApplicationListSession, type ApplicationListState } from "@/lib/application-list-session";
import { createRefreshGate } from "@/lib/refresh-gate";
import { applicationNextAction, applicationStatusText } from "@/lib/application-display";
import AccessGate from "./AccessGate";
import ApplicationReply from "./ApplicationReply";
import CandidateMeeting, { useCandidateProgress, type CandidateProgress } from "./CandidateMeeting";
import { useAuth } from "./AuthProvider";
import EditorialPageHeader from "./EditorialPageHeader";
import { ApplicationUnreadDot, useApplicationUnread } from "./ApplicationUnread";
import styles from "./ApplicationList.module.css";
import { applicationWorkspaceHref, reportVersionHref } from "@/lib/report-navigation";
import { isMaterialGap } from "@/lib/verdict-display.js";

const EVENT_LABELS: Record<string, string> = {
  submitted: "授权投递", viewed: "企业查看", downloaded: "企业下载", replied: "企业回复", withdrawn: "撤回授权",
  scheduled: "面试安排更新",
};

export type ApplicationTimelineStage = {
  key: string;
  label: string;
  at: string | null;
  detail?: string;
  state: "recorded" | "pending" | "stopped";
};

function currentProgress(item: Partial<Pick<ApplicationView, "id" | "workflowVersion">>, meeting?: CandidateProgress) {
  return meeting && meeting.applicationId === item.id && meeting.version >= (item.workflowVersion ?? 0) ? meeting : undefined;
}

export function publicProgress(item: ApplicationView, meeting?: CandidateProgress) {
  if (item.status === "withdrawn") return applicationStatusText(item.status);
  if (item.finalResult) return item.finalResult.message?.trim() ? "已有招聘结果 · 含留言" : "已有招聘结果";
  const progress = currentProgress(item, meeting);
  if (progress) return progress.label;
  const appointment = item.appointments?.at(-1);
  if (appointment?.status === "submitted") return "面试已完成";
  if (appointment?.status === "pending" || appointment?.status === "draft") return "面试已安排";
  return applicationStatusText(item.status);
}

type TimelineItem = Pick<ApplicationView, "status" | "events" | "finalResult" | "appointments">
  & Partial<Pick<ApplicationView, "id" | "workflowVersion">>;

function validTime(value?: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}

// Use the public reply, never the scheduled start time, for confirmation and completion.
function interviewStages(item: TimelineItem, meeting?: CandidateProgress) {
  const stages: ApplicationTimelineStage[] = [];
  const rounds = currentProgress(item, meeting)?.rounds ?? [];
  const lastSchedule = item.events.findLast(event => event.type.startsWith("scheduled:") && validTime(event.at));
  const legacy = (item.appointments ?? []).filter(row => !rounds.some(r => r.roundNumber === row.roundNumber));
  for (const row of legacy) {
    if (row.status === "submitted") {
      stages.push({ key: `completed-${row.roundNumber}`, label: `第 ${row.roundNumber} 轮已完成`, at: null, state: "recorded" });
    }
  }
  const latest = legacy.at(-1);
  if (!rounds.length && lastSchedule && (!latest || latest.status === "pending" || latest.status === "draft")) {
    stages.push({ key: "invitation", label: latest ? `第 ${latest.roundNumber} 轮面试邀请` : "面试安排更新",
      at: lastSchedule.at, detail: lastSchedule.detail?.trim() || undefined, state: "recorded" });
  }
  for (const row of rounds) {
    const { roundNumber, status } = row;
    const round = `第 ${roundNumber} 轮`;
    const invited = validTime(row.invitedAt);
    const confirmed = validTime(row.confirmedAt);
    if (invited || status === "invited") {
      stages.push({ key: `invitation-${roundNumber}`, label: `${round}面试邀请`, at: invited, state: "recorded" });
    }
    if (status === "confirmed" || confirmed) {
      stages.push({ key: `confirmed-${roundNumber}`, label: "已确认参加", at: confirmed, state: "recorded" });
    }
    const label = status === "completed" ? `${round}已完成`
      : status === "reschedule" ? "待重新安排"
      : status === "cancelled" || status === "revoked"
        ? row.cancellationReason === "decline" ? "已放弃本轮" : row.cancellationReason === "no_show" ? "未出席" : `${round}已取消`
        : null;
    if (label) stages.push({ key: `${status}-${roundNumber}`, label, at: null, state: "recorded" });
  }
  return stages;
}

export function applicationTimeline(item: TimelineItem, meeting?: CandidateProgress) {
  const events = item.events.filter(event => validTime(event.at));
  const withdrawn = item.status === "withdrawn";
  const stages: ApplicationTimelineStage[] = [];
  for (const key of ["submitted", "viewed", "replied"] as const) {
    const event = events.find(event => event.type === key);
    if (!event && (withdrawn || (key === "replied" && !!item.finalResult))) continue;
    stages.push({ key, label: EVENT_LABELS[key], at: event?.at ?? null, state: event ? "recorded" : "pending" });
  }
  const interviews = interviewStages(item, meeting);
  const invitationAt = interviews.find(stage => stage.at)?.at;
  const reply = stages.findIndex(stage => stage.key === "replied" &&
    (!stage.at || (invitationAt && Date.parse(stage.at) >= Date.parse(invitationAt))));
  stages.splice(reply < 0 ? stages.length : reply, 0, ...interviews);
  if (item.finalResult) {
    stages.push({ key: "result", label: "招聘结果", at: validTime(item.finalResult.at), state: "recorded" });
  }
  if (withdrawn) {
    const event = events.find(event => event.type === "withdrawn");
    stages.push({ key: "withdrawn", label: EVENT_LABELS.withdrawn, at: event?.at ?? null, state: "stopped" });
  }
  return stages;
}

// 传智杯44：单条投递卡片是无状态展示组件，突出岗位/公司/状态/企业回复/下一动作；
// 状态和近期进度基于原事件；撤回、重新投递和报告链接使用既有入口。
export function ApplicationItemCard({item, confirming, busy, reportOrigin, onRefresh, meeting, onProgress, onRequestWithdraw, onConfirmWithdraw, onCancelWithdraw}: {
  item: ApplicationView;
  confirming: boolean;
  busy: boolean;
  reportOrigin?: string;
  onRefresh?: () => void;
  meeting?: CandidateProgress;
  onProgress?: (progress: CandidateProgress) => void;
  onRequestWithdraw(id: string): void;
  onConfirmWithdraw(id: string): void;
  onCancelWithdraw(): void;
}) {
  const reportHref = reportVersionHref(encodeURIComponent(item.reportId), reportOrigin);
  const applicationHref = reportOrigin ?? applicationWorkspaceHref("", "all", 1, `application-${item.id}`);
  const jobHref = `/jobs/${encodeURIComponent(item.jobId)}?${new URLSearchParams({ from: applicationHref })}`;
  const withdrawn = item.status === "withdrawn";
  const progress = currentProgress(item, meeting);
  const headingStatus = publicProgress(item, progress);
  const timeline = applicationTimeline(item, progress);
  const currentStage = timeline.findLast(stage => stage.state !== "pending");
  const completed = progress?.rounds?.at(-1)?.status === "completed" || (!progress && item.appointments?.at(-1)?.status === "submitted");
  const closed = withdrawn || !!item.finalResult;
  const otherRecentEvents = item.events.filter(event =>
    event.detail?.trim() && !event.type.startsWith("scheduled:") &&
    !timeline.some(stage => stage.key === event.type && stage.at === event.at)
  ).slice(-3);
  return <article id={`application-${item.id}`} className={styles.record} tabIndex={-1}>
    <header className={styles.heading}>
      <div className="min-w-0">
        <h2><Link className="application-title-link text-brand-ink" href={jobHref}>{displayJobTitle(item.jobTitle, item.jobId)}</Link></h2>
        <p>{displayJobCompany(item.companyName, item.jobId)}</p>
      </div>
      {(!item.finalResult || withdrawn) && <span className="status-chip application-status">{headingStatus}</span>}
    </header>
    <ol className={styles.flow} aria-label="投递进度" role="list">
      {timeline.map(stage => <li key={stage.key} data-state={stage.state}
        aria-current={stage === currentStage ? "step" : undefined} title={stage.at ? new Date(stage.at).toLocaleString("zh-CN") : undefined}>
        <strong>{stage.label}</strong>
        <span className="sr-only">{stage.state === "stopped" ? "，已终止" : stage.state === "recorded" ? "，已记录" : "，暂无记录"}</span>
      </li>)}
    </ol>
    {closed && <ApplicationReply application={item} />}
    <CandidateMeeting applicationId={item.id} version={item.workflowVersion} headingStatus={headingStatus}
      withdrawn={withdrawn} closed={closed || confirming} onRefresh={onRefresh}
      onProgress={onProgress} legacyAppointments={item.appointments} />
    {!closed && completed && <p className={styles.note}>等待企业反馈。</p>}
    {!closed && !item.replyText && !progress && !item.appointments?.length && <p className={styles.note}>{applicationNextAction(item.status)}</p>}
    {!closed && <ApplicationReply application={item} />}
    {!!item.replyReferences?.length && <div className="rounded-lg bg-slate-50 p-3 text-sm">
      <p className="font-medium">企业回复对应的原报告位置</p>
      <ul className="mt-2 space-y-2">{item.replyReferences.map(reference => {
        const index = item.dimensions.findIndex(dimension => dimension.requirementId === reference.requirementId);
        const requirement = item.dimensions[index];
        const requirementId = encodeURIComponent(reference.requirementId);
        const canSupplement = requirement && (isMaterialGap(requirement.verdict) || requirement.verdict === "claimed_only");
        return <li key={reference.requirementId} className="break-words">
          <Link className="text-brand-ink underline" href={`${reportHref}#requirement-${requirementId}`}>
            {requirement && `第${index + 1}项：`}{requirement?.title || "查看岗位要求"}
          </Link>
          {canSupplement && <Link className="ml-2 text-xs text-brand-ink underline" href={reportVersionHref(encodeURIComponent(item.reportId), applicationHref, `#supplement-${requirementId}`)}>带着这项问题补证 →</Link>}
          {reference.citationIds.length > 0 && <span className="ml-2 text-xs">引用：{reference.citationIds.map((id, citationIndex) => <span key={id}>
            {citationIndex > 0 ? "、" : ""}<Link className="text-brand-ink underline" href={`${reportHref}#citation-${encodeURIComponent(id)}`}>引用 {citationIndex + 1}</Link>
          </span>)}</span>}
        </li>;
      })}</ul>
    </div>}
    {withdrawn && <p className="text-sm text-slate-600">本次授权已撤回。{item.jobAcceptingApplications === false
      ? "该岗位当前不可投递。"
      : item.directResume ? <Link className="action-link" href={`/jobs/${item.jobId}#job-match`}>重新选择简历</Link>
      : <><Link className="ml-2 text-brand-ink underline" href={`${reportHref}#application-submit`}>重新确认授权并投递</Link>；也可从新版报告投递，原记录与企业回复不会被覆盖。</>}</p>}
    <div className={styles.actions}>
      {!item.directResume && <Link className="btn-secondary" href={reportHref}>查看关联报告</Link>}
      <details className={styles.consent}>
        <summary>投递材料与授权</summary>
        {item.sharedMaterialIds?.length ? <p>投递时授权了 {item.sharedMaterialIds.length} 份材料。</p> : null}
        {item.consentAt && validTime(item.consentAt) && <p>授权时间　<time dateTime={item.consentAt}>{new Date(item.consentAt).toLocaleString("zh-CN")}</time></p>}
        {withdrawn ? <p>企业已无法查看或下载。</p> : item.canDownloadResume !== undefined &&
          <p>{item.canDownloadResume ? "企业可下载当时授权的简历。" : "企业不可下载简历。"}</p>}
      </details>
      {!withdrawn && !confirming && <details className={styles.more}>
        <summary>更多操作</summary>
        <button type="button" disabled={busy} className="btn-ghost btn-ghost-danger" onClick={() => onRequestWithdraw(item.id)}>撤回授权</button>
      </details>}
    </div>
    {item.status!=="withdrawn"&&confirming&&<div className="space-y-2 rounded-lg bg-rose-50 p-3"><p className="text-sm text-rose-900">撤回会取消未完成的面试，企业不能再查看报告或下载材料。已下载副本无法追回。重新授权会创建新投递，保留旧记录。</p><div className="flex flex-wrap gap-2"><button type="button" className="btn-danger-quiet border border-rose-300" disabled={busy} onClick={()=>onConfirmWithdraw(item.id)}>{busy ? "正在撤回…" : "确认撤回授权"}</button><button type="button" className="btn-secondary" disabled={busy} onClick={onCancelWithdraw}>取消</button></div></div>}
    {(timeline.some(stage => stage.at) || otherRecentEvents.length > 0) && <details className={styles.times}>
      <summary>查看进展时间</summary>
      <ul>{timeline.map(stage => stage.at && <li key={stage.key}>
        {stage.label}<time dateTime={stage.at}>{new Date(stage.at).toLocaleString("zh-CN")}</time>
      </li>)}</ul>
      {otherRecentEvents.length > 0 && <ul aria-label="其他近期投递事件">
        {otherRecentEvents.map((event, index) => <li key={index}>
          {EVENT_LABELS[event.type.split(":")[0]] ?? "投递记录"}
          {validTime(event.at) && <time dateTime={event.at}>{new Date(event.at).toLocaleString("zh-CN")}</time>}
        </li>)}
      </ul>}
    </details>}
  </article>;
}

export default function ApplicationList() {
  const { user } = useAuth();
  return <AccessGate roles={["student"]}><Workspace key={user?.id} /></AccessGate>;
}

const applicationViews = [
  ["all", "全部投递"], ["waiting", "等待企业回复"], ["action", "邀请与反馈"], ["withdrawn", "已撤回"],
] as const;
type Detail = { id: string; item?: ApplicationView; error?: string; unavailable?: boolean; focus?: boolean };

function readCriteria(search: Pick<URLSearchParams, "get">) {
  const savedView = search.get("view");
  const view = applicationViews.find(([value]) => value === savedView)?.[0] ?? "all";
  const parsedPage = Number(search.get("page"));
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  return { page, q: (search.get("q") ?? "").slice(0, 200), view };
}

function sameCriteria(a: ReturnType<typeof readCriteria>, b: ReturnType<typeof readCriteria>) {
  return a.page === b.page && a.q === b.q && a.view === b.view;
}

function Workspace() {
  const { page, q: savedQuery, view } = readCriteria(useSearchParams());
  const criteria = useRef({ page, q: savedQuery, view });
  const appliedPageCorrection = useRef(false);
  const [query, setQuery] = useState(savedQuery);
  const [state, setState] = useState<ApplicationListState>({ items: [], loading: true, error: "" });
  const [detail, setDetail] = useState<Detail | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const { hasUnread, openUnread, readError } = useApplicationUnread(state.items);
  const selected = useRef<string | null>(null);
  const detailTicket = useRef(0);

  const session = useMemo(() => createApplicationListSession({
    list: () => api.myApplications(criteria.current.page, 20, undefined, { q: criteria.current.q, view: criteria.current.view }),
    withdraw: api.withdrawApplication, errorMessage,
  }, next => {
    setState(current => {
      const keep = (next.loading || !!next.error) && current.items.length > 0;
      return {
        ...next,
        items: keep ? current.items : next.items,
        pagination: keep ? current.pagination : next.pagination,
        error: next.error ? "投递记录暂时无法读取，请重试。" : "",
      };
    });
    const resolvedPage = next.pagination?.page;
    if (!resolvedPage || resolvedPage === criteria.current.page) return;
    const url = new URL(location.href);
    if (url.pathname !== "/applications" || !sameCriteria(readCriteria(url.searchParams), criteria.current)) return;
    if (resolvedPage === 1) url.searchParams.delete("page");
    else url.searchParams.set("page", String(resolvedPage));
    criteria.current = { ...criteria.current, page: resolvedPage };
    appliedPageCorrection.current = true;
    const entry = history.state;
    // Let Next observe the URL change and keep the existing entry's state.
    history.replaceState(null, "", url);
    history.replaceState(entry, "");
  }), []);

  const invalidateDetail = useCallback(() => { ++detailTicket.current; }, []);

  const loadDetail = useCallback(async (id: string, focus = false, explicit = false) => {
    const ticket = ++detailTicket.current;
    selected.current = id;
    setDetail(previous => previous?.id === id && previous.item ? previous : { id });
    try {
      const item = await api.applicationDetail(id);
      if (ticket !== detailTicket.current) return;
      if (item.id !== id) throw new Error("投递信息不一致，请重试。");
      setDetail({ id, item, focus });
      if (explicit && selected.current === id) void openUnread(item);
    } catch (error) {
      if (ticket !== detailTicket.current) return;
      const unavailable = error instanceof ApiError && [403, 404].includes(error.status);
      setDetail({ id, error: unavailable ? "这条投递当前不可访问。" : errorMessage(error), unavailable, focus: focus && unavailable });
    }
  }, [openUnread]);

  function storeSelection(id: string) {
    const url = new URL(location.href);
    url.hash = `application-${id}`;
    history.replaceState(null, "", url);
  }

  const openMessageTarget = useCallback((item: ApplicationView) => {
    ++detailTicket.current;
    selected.current = item.id;
    storeSelection(item.id);
    setRevokeId(null);
    setDetail({ id: item.id, item, focus: true });
  }, []);
  useEffect(() => {
    const open = (event: Event) => openMessageTarget((event as CustomEvent<ApplicationView>).detail);
    window.addEventListener("careerproof:message-application", open);
    return () => window.removeEventListener("careerproof:message-application", open);
  }, [openMessageTarget]);
  const waitingForListBeforeErrorFocus = detail?.unavailable === true && state.loading;
  useEffect(() => {
    if (!detail?.focus || (!detail.item && !detail.unavailable) || waitingForListBeforeErrorFocus) return;
    const target = document.getElementById(`application-${detail.id}`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
    if (detail.unavailable) setDetail(current => current === detail ? { ...current, focus: false } : current);
  }, [detail, waitingForListBeforeErrorFocus]);

  useEffect(() => {
    session.activate();
    const openAnchor = () => {
      const id = applicationAnchorId();
      if (!id || document.visibilityState === "hidden") return;
      setRevokeId(null);
      void loadDetail(id, true);
    };
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      setRevokeId(null);
      void session.refresh();
      if (selected.current) void loadDetail(selected.current);
    };
    const gate = createRefreshGate(refresh);
    const visibility = () => {
      setRevokeId(null);
      if (document.visibilityState === "hidden") {
        invalidateDetail();
        setDetail(null);
        session.clear();
        gate.reset();
      } else gate.trigger();
    };
    const focusWindow = () => gate.trigger();
    const blurWindow = () => gate.reset();
    openAnchor();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", focusWindow);
    window.addEventListener("blur", blurWindow);
    window.addEventListener("hashchange", openAnchor);
    return () => {
      invalidateDetail();
      session.dispose();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", focusWindow);
      window.removeEventListener("blur", blurWindow);
      window.removeEventListener("hashchange", openAnchor);
    };
  }, [invalidateDetail, loadDetail, session]);

  useEffect(() => {
    const next = { page, q: savedQuery, view };
    const alreadyRead = appliedPageCorrection.current && sameCriteria(criteria.current, next);
    appliedPageCorrection.current = false;
    if (alreadyRead) return;
    if (!sameCriteria(criteria.current, next) && !applicationAnchorId()) {
      selected.current = null;
      invalidateDetail();
      setDetail(null);
    }
    criteria.current = next;
    setQuery(savedQuery);
    setRevokeId(null);
    if (document.visibilityState !== "hidden") void session.refresh();
  }, [page, savedQuery, view, session, invalidateDetail]);

  useEffect(() => {
    if (selected.current || !state.items.length || document.visibilityState === "hidden") return;
    const item = state.items[0];
    selected.current = item.id;
    setDetail({ id: item.id, item });
  }, [state.items]);

  function filter(q: string, nextView: string, nextPage = 1) {
    const url = new URL(location.href);
    for (const [key, value] of [["q", q.trim()], ["view", nextView === "all" ? "" : nextView], ["page", nextPage === 1 ? "" : String(nextPage)]]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (url.href !== location.href) {
      url.hash = "";
      url.searchParams.set("tab", "tracking");
      history.pushState(null, "", url);
    } else if (!busy) void session.refresh();
  }

  const { items, error, loading: busy } = state;
  const { progressFor, setOpened } = useCandidateProgress(items);
  const listPages = state.pagination ? pageBounds(state.pagination) : null;
  const morePages = Boolean(listPages?.previous || listPages?.next);
  const effectivePage = state.pagination?.page ?? page;
  const filtered = savedQuery || view !== "all";
  const detailOutsidePage = detail?.item && !items.some(item => item.id === detail.id);
  const refresh = () => {
    setRevokeId(null);
    void session.refresh();
    if (selected.current) void loadDetail(selected.current);
  };

  return <div className="application-workspace student-job-workspace">
    <EditorialPageHeader kicker="智能捷聘 / 求职者端" title="投递记录" />
    <section className={styles.panel} aria-label="投递记录">
      <form className={styles.toolbar} onSubmit={event => { event.preventDefault(); filter(query, view); }}>
        <div role="group" aria-label="投递状态" className={styles.options}>
          {applicationViews.map(([value, label]) => <button key={value} type="button" aria-pressed={view === value}
            disabled={busy} onClick={() => filter(query, value)}>{label}</button>)}
        </div>
        <div className={styles.search}>
          <label className="min-w-0"><span className="sr-only">查找岗位或企业</span><input className="field" placeholder="岗位或企业" type="search" value={query} maxLength={200} onChange={event => setQuery(event.target.value)} /></label>
          <button aria-label="搜索" title="搜索" disabled={busy && query.trim() === savedQuery.trim()}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
          </button>
          {(query || filtered || page > 1) && <button type="button" disabled={busy} onClick={() => { setQuery(""); filter("", "all"); }}>重置</button>}
          <button type="button" aria-label="刷新" title="刷新" disabled={busy} onClick={refresh}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 5v5h-5m4.5 0a8 8 0 1 0 0 4"/></svg>
          </button>
        </div>
      </form>
      <div className={styles.layout}>
          <div className={styles.list}>
            {readError && <p role="alert">{readError}</p>}
            {error && <div role="alert" className="job-workspace-list-message space-y-2">
              <p className="text-rose-700">{error}</p>
              <button type="button" className="btn-secondary" disabled={busy} onClick={refresh}>重新读取</button>
            </div>}
            {busy && <p role="status" className={items.length ? "sr-only" : "job-workspace-list-message"}>正在读取投递…</p>}
            {!items.length && !busy && !error && <div className="job-workspace-list-message space-y-2">
              <p>{filtered ? "没有符合条件的投递。" : "暂无投递记录。"}</p>
              {!filtered && !detail?.item && <Link className="action-link" href="/jobs">去选择岗位</Link>}
            </div>}
            {!!items.length && <nav aria-label="投递记录">
              {items.map(item => {
                const isSelected = detail?.id === item.id;
                const updated = validTime(item.events.at(-1)?.at);
                const result = validTime(item.finalResult?.at);
                const at = result && (!updated || Date.parse(result) >= Date.parse(updated)) ? result : updated ?? validTime(item.createdAt);
                return <button key={item.id} type="button" data-status={item.status} className={styles.summary} aria-pressed={isSelected}
                  onClick={() => {
                    storeSelection(item.id);
                    setRevokeId(null);
                    void loadDetail(item.id, false, true);
                  }}>
                  <strong>{hasUnread(item.id) && <ApplicationUnreadDot />}{displayJobTitle(item.jobTitle, item.jobId)}</strong>
                  <span>{displayJobCompany(item.companyName, item.jobId)}</span>
                  <span className={styles.summaryMeta}>
                    <span>{publicProgress(item, progressFor(item))}</span>
                    {at && <time dateTime={at}>{new Date(at).toLocaleDateString("zh-CN")}</time>}
                  </span>
                </button>;
              })}
            </nav>}
            {state.pagination && morePages && <div className="job-workspace-pagination">
              <ListPagination label="投递分页" value={state.pagination} busy={busy} onPage={value => filter(savedQuery, view, value)} />
            </div>}
          </div>
          {(detail || (!busy && !error && (items.length > 0 || !filtered))) && <div className={styles.detail}>
            {!detail && <p className="reading-copy">{items.length ? "选择一条投递查看详情。" : "核对报告后，你可以决定是否向企业投递。"}</p>}
            {detail && !detail.item && !detail.error && <p role="status">正在读取投递详情…</p>}
            {detail?.error && <div role="alert" className="space-y-2"
              id={detail.unavailable ? `application-${detail.id}` : undefined} tabIndex={detail.unavailable ? -1 : undefined}>
              <p className="text-rose-700">{detail.error}</p>
              {!detail.unavailable && <button type="button" className="btn-secondary" onClick={() => void loadDetail(detail.id)}>重试读取</button>}
            </div>}
            {detailOutsidePage && !busy && <p className="job-workspace-outside">当前详情不在本页的投递列表中。</p>}
            {detail?.item && <ApplicationItemCard key={detail.id} item={detail.item} confirming={revokeId === detail.id} busy={busy}
              meeting={progressFor(detail.item)} onProgress={setOpened}
              reportOrigin={applicationWorkspaceHref(savedQuery, view, effectivePage, `application-${detail.id}`)}
              onRefresh={refresh}
              onRequestWithdraw={setRevokeId} onCancelWithdraw={() => setRevokeId(null)}
              onConfirmWithdraw={async id => {
                await session.withdraw(id);
                if (selected.current === id && document.visibilityState !== "hidden") {
                  await loadDetail(id);
                  if (selected.current === id) setRevokeId(null);
                }
              }} />}
          </div>}
        </div>
      </section>
  </div>;
}
