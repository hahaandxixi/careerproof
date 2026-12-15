"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, type ApplicationView, type ProjectHistory, type ResumeHistory } from "@/lib/api/client";
import { applicationReplyInfo, latestApplicationAction, RESULT_LABELS } from "@/lib/application-display";
import { displayJobCompany, displayJobTitle } from "@/lib/demo-display-identity.js";
import { CATEGORY_LABELS, type CareerPlanResult, type ReportSummary } from "@/lib/api/domain";
import { jobWorkspaceNextStep } from "@/lib/job-workspace-next-step";
import { reportVersionHref } from "@/lib/report-navigation";
import styles from "./JobWorkspaceNextStep.module.css";

// Reports are stored in UTC. SQLite can return the ISO time without its offset.
function reportTimestamp(value: string) {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value + "Z" : value;
}

// Date.parse normalizes offsets but drops sub-millisecond digits sent by the API.
function sameValidTime(left?: string | null, right?: string | null) {
  if (!left || !right || Date.parse(left) !== Date.parse(right)) return false;
  const remainder = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? "").slice(3).replace(/0+$/, "");
  return remainder(left) === remainder(right);
}

type WorkspaceState = {
  versions: Parameters<typeof jobWorkspaceNextStep>[0]["versions"];
  report: ReportSummary | null | undefined;
  reply?: ApplicationView;
  replyCount: number;
  tasksIncomplete: boolean;
};

type WorkspaceReads = [
  PromiseSettledResult<ResumeHistory[]>,
  PromiseSettledResult<ProjectHistory[]>,
  PromiseSettledResult<Awaited<ReturnType<typeof api.listReports>>>,
  PromiseSettledResult<Awaited<ReturnType<typeof api.myApplications>>>,
];

function readMissing<T>(previous: PromiseSettledResult<T> | undefined, read: () => Promise<T>) {
  if (previous?.status === "fulfilled") return Promise.resolve(previous);
  return Promise.allSettled([read()]).then(([result]) => result);
}

export default function JobWorkspaceNextStep({ refreshVersion, workspaceHref, onOpenReply, onViewReplies, openedApplication }: {
  openedApplication?: ApplicationView | null;
  refreshVersion: number;
  workspaceHref: string;
  onOpenReply: (id: string) => void;
  onViewReplies: () => void;
}) {
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [plan, setPlan] = useState<CareerPlanResult | null | undefined>(undefined);
  const [planFailed, setPlanFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  // Keep a focused reply button mounted until blur so deduplication cannot drop keyboard focus.
  const [keepFocusedReply, setKeepFocusedReply] = useState(false);
  const lastReads = useRef<{ refreshVersion: number; results: WorkspaceReads } | null>(null);
  const lastPlanRead = useRef<number | null>(null);
  useEffect(() => {
    let current = true;
    const previous = lastReads.current?.refreshVersion === refreshVersion ? lastReads.current.results : undefined;
    void Promise.all([
      readMissing(previous?.[0], () => api.listResumes()),
      readMissing(previous?.[1], () => api.listProjects()),
      readMissing(previous?.[2], () => api.listReports(1, 1, { scope: "product", view: "jobs" })),
      readMissing(previous?.[3], () => api.myApplications(1, 3, undefined, { view: "action" })),
    ]).then(results => {
      if (!current) return;
      const [resumes, projects, reports, applications] = results;
      lastReads.current = { refreshVersion, results };
      const versions = [
        ...(resumes.status === "fulfilled" ? resumes.value : []),
        ...(projects.status === "fulfilled" ? projects.value : []),
      ].flatMap<ResumeHistory["versions"][number] | ProjectHistory["versions"][number]>(material => material.versions);
      const reply = applications.status === "fulfilled"
        ? latestApplicationAction(applications.value.items)
        : undefined;
      setState({
        versions, reply, replyCount: applications.status === "fulfilled" ? applications.value.total : 0,
        report: reports.status === "fulfilled" ? (reports.value.items[0] ?? null) : undefined,
        tasksIncomplete: [resumes, projects, applications].some(result => result.status === "rejected"),
      });
    });
    return () => { current = false; };
  }, [refreshVersion, revision]);

  useEffect(() => {
    if (lastPlanRead.current === refreshVersion) return;
    let active = true;
    setPlanFailed(false);
    void api.latestCareerPlan().then(value => {
      if (active) {
        lastPlanRead.current = refreshVersion;
        setPlan(value);
      }
    }).catch(() => { if (active) { setPlan(null); setPlanFailed(true); } });
    return () => { active = false; };
  }, [refreshVersion, revision]);
  const direction = plan?.primaryDirection;
  const planQuery = new URLSearchParams({ from: workspaceHref + "#workspace-career-plan" });
  if (plan?.planId) planQuery.set("returnPlan", plan.planId);
  const next = state && jobWorkspaceNextStep({ versions: state.versions, incomplete: state.tasksIncomplete });
  const materialTask = next?.href?.startsWith("/tasks/") ? next : null;
  const latest = state?.reply;
  // A stale detail or a different application must still offer the latest reply.
  const latestReplyAt = latest ? applicationReplyInfo(latest).at : null;
  const openedReplyAt = openedApplication ? applicationReplyInfo(openedApplication).at : null;
  const alreadyReading = Boolean(latest && openedApplication && openedApplication.id === latest.id && (
    latest.finalResult
      ? openedApplication.finalResult?.kind === latest.finalResult.kind
        && sameValidTime(openedApplication.finalResult?.at, latest.finalResult.at)
      : !openedApplication.finalResult
        && Boolean(latest.replyText)
        && openedApplication.replyText === latest.replyText
        && openedApplication.replyKind === latest.replyKind
        && sameValidTime(openedReplyAt, latestReplyAt)
  ));
  const reply = alreadyReading && !keepFocusedReply ? undefined : latest;
  const report = state?.report;
  const reportTime = report && reportTimestamp(report.createdAt);
  const replyMeta = reply ? [displayJobCompany(reply.companyName, reply.jobId), displayJobTitle(reply.jobTitle, reply.jobId)].filter(Boolean).join(" · ") : "";
  const readFailed = planFailed || state?.tasksIncomplete || (state && report === undefined);
  const retry = () => setRevision(value => value + 1);

  return <section className={`workbench-card ${styles.replyCard}`} aria-labelledby="workspace-reply-title">
    <header className="workbench-card-head">
      <h2 id="workspace-reply-title" className="section-title">{reply?.finalResult ? "招聘结果" : reply ? "最新企业回复" : alreadyReading && report && !materialTask ? "报告与推荐" : "下一步"}</h2>
      {plan && direction && <span className={styles.direction}>{CATEGORY_LABELS[direction] ?? direction} · {plan.recommendations.length} 个岗位</span>}
    </header>
    <div id="workspace-recent-report" tabIndex={-1} className="job-workspace-actions scroll-mt-24" aria-label="待办与最近报告">
      {!state && <p role="status">正在读取待办与报告…</p>}
      {reply && <div className={`job-workspace-action ${styles.priority}`}>
        <div>
          <strong>{reply.finalResult ? RESULT_LABELS[reply.finalResult.kind] : applicationReplyInfo(reply).kind}</strong>
          <p className="application-rail-meta" title={replyMeta}>{replyMeta}</p>
        </div>
        <button type="button" className={`btn ${styles.cta}`} onFocus={() => setKeepFocusedReply(true)} onBlur={() => setKeepFocusedReply(false)} onClick={() => onOpenReply(reply.id)}>{reply.finalResult ? "查看招聘结果" : "查看企业回复"}</button>
      </div>}
      {materialTask?.href && <div className={`job-workspace-action ${reply ? styles.history : styles.priority}`}>
        <p>{materialTask.description}</p>
        <Link className={reply ? "action-link" : `btn ${styles.cta}`} href={materialTask.href}>{materialTask.action}</Link>
      </div>}
      {state?.reply && state.replyCount > 1 && <button type="button" className="action-link w-fit" onClick={onViewReplies}>全部回复与结果</button>}
      {state?.tasksIncomplete && <p role="status">部分待办未能读取。</p>}
      {report && <div className={`job-workspace-action job-workspace-report ${styles.history}`}>
        <div>
          <strong>最近报告</strong>
          <Link className="action-link application-rail-title" href={reportVersionHref(report.id, workspaceHref + "#workspace-recent-report")}>{displayJobTitle(report.jobTitle, report.jobId)}</Link>
          {reportTime && <time dateTime={reportTime}>{new Date(reportTime).toLocaleDateString("zh-CN")}</time>}
        </div>
      </div>}
      {state && report === undefined && <p role="status">报告未能读取。</p>}
      {readFailed && <button type="button" className="action-link" onClick={retry}>重试</button>}
      {report === null && !reply && !materialTask && !state?.tasksIncomplete && next?.href && <div className={`job-workspace-action ${styles.priority}`}>
        <p>暂无报告</p>
        <Link className={`btn ${styles.cta}`} href={next.href}>{next.action}</Link>
      </div>}
    </div>
    <footer className={styles.footer}>
      <Link id="workspace-career-plan" className="action-link scroll-mt-24" href={`/recommendations?${planQuery}`}
        onNavigate={() => history.replaceState({ ...history.state, workspacePlanFocus: true }, "")}>职业推荐 <span aria-hidden="true">→</span></Link>
      {planFailed && <span role="status">推荐读取失败</span>}
    </footer>
  </section>;
}
