"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, errorMessage, request } from "@/lib/api/client";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { workbenchEvidenceDistribution } from "@/lib/applicant-workbench";
import { applicantGuidance, specificAdvice } from "@/lib/applicant-guidance";
import { displayFixtureText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { listRequests, type MeetingRequest } from "@/lib/scheduling";
import { interviewName } from "@/lib/interview-rounds";
import { candidateMeetingRequests, candidateStatusLabel, WorkbenchInvitation } from "./CandidateMeeting";
import { RESULT_LABELS } from "@/lib/application-display";
import { isApplicationTracking } from "@/lib/notification-session";
import { reportVersionHref, WORKBENCH_GAPS, WORKBENCH_RECOMMENDATIONS, WORKBENCH_REPORTS } from "@/lib/report-navigation";
import AccessGate from "./AccessGate";
import ApplicationList from "./ApplicationList";
import { reportMaterialCount } from "./ReportMaterialVersions";
import { useWorkbenchSummary } from "./WorkbenchTabs";
import MatchesForUpload, { MatchedJobs } from "./MatchedJobs";
import styles from "./ApplicantWorkbench.module.css";

const reportOrigin = `/applications#${WORKBENCH_REPORTS}`;
const recommendationOrigin = `/applications#${WORKBENCH_RECOMMENDATIONS}`;
const reportDate = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });

export type WorkbenchPriority = {
  key: string;
  jobId: string;
  jobTitle: string;
  companyName: string;
  id: string;
  reportId: string;
  group: "invitation" | "feedback";
  meeting?: MeetingRequest;
  canReply?: boolean;
  note: string;
  at: string;
};

type PrioritySource = {
  id: string; jobId: string; jobTitle: string; companyName: string; reportId: string; status: string;
  workflowVersion?: number;
  replyText?: string | null;
  replyKind?: string | null;
  finalResult?: { kind: keyof typeof RESULT_LABELS; at: string } | null;
  appointments?: readonly { roundNumber: number; startsAt: string; status: string }[] | null;
  events?: readonly { type: string; at: string }[] | null;
};

export function workbenchPriorities(
  items: readonly PrioritySource[] = [], now = Date.now(), requests: readonly MeetingRequest[] = [],
): WorkbenchPriority[] {
  const rows: WorkbenchPriority[] = [];
  // A confirmed interview can outlive the future-only appointment summary.
  const applications = new Map(items.map(item => [item.id, item]));
  const byApplication = new Map<string, MeetingRequest[]>();
  for (const request of requests) {
    const group = byApplication.get(request.applicationId) ?? [];
    group.push(request);
    byApplication.set(request.applicationId, group);
  }
  const withdrawn = (item: PrioritySource) => item.status === "withdrawn" || item.events?.some(e => e.type === "withdrawn");
  const scheduled = new Set<string>();
  for (const [id, group] of byApplication) {
    const meeting = candidateMeetingRequests(group, id).at(-1);
    if (!meeting || !["invited", "confirmed", "reschedule"].includes(meeting.status)) continue;
    const item = applications.get(id);
    if (item && (withdrawn(item) || item.finalResult || item.jobId !== meeting.jobId ||
      (item.workflowVersion ?? 0) > meeting.version)) continue;
    const at = meeting.status === "reschedule" ? meeting.createdAt : meeting.startsAt;
    if (!at || !Number.isFinite(Date.parse(at))) continue;
    const canReply = meeting.status === "invited" && Date.parse(at) > now;
    const status = meeting.status === "invited" ? canReply ? "待回复" : "回执已截止" : candidateStatusLabel(meeting.status);
    rows.push({
      key: `meeting:${meeting.id}:${meeting.version}`, id, group: "invitation", at, meeting, canReply,
      jobId: meeting.jobId, jobTitle: meeting.jobTitle, companyName: item?.companyName ?? "", reportId: item?.reportId ?? "",
      note: `${interviewName(meeting.roundNumber)} · ${status}`,
    });
    scheduled.add(id);
  }
  for (const item of items) {
    if (withdrawn(item) || scheduled.has(item.id)) continue;
    const common = { jobId: item.jobId, jobTitle: item.jobTitle, companyName: item.companyName, id: item.id, reportId: item.reportId };
    const upcoming = item.appointments?.filter(a => a.status === "pending" && Date.parse(a.startsAt) >= now)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
    if (upcoming && !item.finalResult && !byApplication.has(item.id)) {
      rows.push({ ...common, key: "invite:" + item.id, group: "invitation", at: upcoming.startsAt,
        note: interviewName(upcoming.roundNumber) + "邀请" });
      continue;
    }
    const repliedAt = item.events?.findLast(e => e.type === "replied" && Number.isFinite(Date.parse(e.at)))?.at;
    const at = item.finalResult?.at ?? repliedAt;
    if (at && Number.isFinite(Date.parse(at)) && (item.finalResult || item.replyText?.trim())) {
      rows.push({ ...common, key: "feedback:" + item.id, group: "feedback", at,
        note: item.finalResult ? RESULT_LABELS[item.finalResult.kind] ?? "招聘结果" : "企业回复" });
    }
  }
  const rank = (row: WorkbenchPriority) => row.group === "feedback" ? 3 : row.canReply ? 0
    : row.meeting?.status !== "reschedule" && Date.parse(row.at) > now ? 1 : 2;
  return rows.sort((a, b) => {
    const delta = Date.parse(a.at) - Date.parse(b.at);
    return rank(a) - rank(b) || (rank(a) < 2 ? delta : -delta);
  }).slice(0, 3);
}

function priorityDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    timeZone: "Asia/Shanghai", hourCycle: "h23" }).format(new Date(value));
}

export function WorkbenchPriorities() {
  const [rows, setRows] = useState<WorkbenchPriority[]>([]);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let sequence = 0;
    const read = () => {
      const current = ++sequence;
      if (document.hidden) { setRows([]); return; }
      void Promise.all([api.myApplications(1, 6, undefined, { view: "priority" }), listRequests()]).then(([result, requests]) => {
        if (current !== sequence) return;
        setFailed(false);
        setRows(workbenchPriorities(result.items, Date.now(), requests));
      }, () => {
        if (current === sequence) { setRows([]); setFailed(true); }
      });
    };
    read();
    const timer = window.setInterval(read, 60000);
    document.addEventListener("visibilitychange", read);
    window.addEventListener("pageshow", read);
    return () => {
      ++sequence;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("pageshow", read);
    };
  }, [revision]);
  if (failed) return <p role="status" className={styles.meta}>邀请与反馈暂未同步。<Link className={styles.textLink} href="/applications?tab=tracking">查看投递记录</Link></p>;
  if (!rows.length) return null;
  const invitations = rows.filter(row => row.group === "invitation").length;
  const title = invitations === 0 ? "最近的企业反馈" : invitations === rows.length ? "面试安排" : "面试安排与企业反馈";
  return <section className={styles.panel} data-workbench-priorities data-invitations={invitations || undefined} aria-labelledby="workbench-priority-title">
    <header className={styles.panelHead}><h2 id="workbench-priority-title">{title}</h2></header>
    <ul className={styles.rows}>{rows.map((row, i) => {
      const title = displayJobTitle(row.jobTitle, row.jobId);
      const company = row.companyName && displayJobCompany(row.companyName, row.jobId);
      const label = row.meeting ? "查看安排" : row.group === "invitation" ? "查看邀请" : "查看反馈";
      return <li className={styles.gapRow} key={row.key}>
        <div className={styles.gapCopy}>
          <h3 title={title}>{title}</h3>
          <p className={styles.meta}>{row.note}
            {row.meeting?.status !== "reschedule" && ` · ${priorityDate(row.at)}（北京时间）`}
            {company && ` · ${company}`}</p>
        </div>
        <Link className={i === 0 && row.group === "invitation" && !row.canReply ? styles.primary : styles.secondary} href={`/applications#application-${row.id}`}
          aria-label={`${label} · ${title}`}>{label}</Link>
        {row.canReply && row.meeting && <div className="col-span-full">
          <WorkbenchInvitation request={row.meeting} onRefresh={() => setRevision(n => n + 1)} />
        </div>}
      </li>;
    })}</ul>
  </section>;
}

function subscribeToHash(update: () => void) {
  window.addEventListener("hashchange", update);
  window.addEventListener("popstate", update);
  return () => {
    window.removeEventListener("hashchange", update);
    window.removeEventListener("popstate", update);
  };
}

export default function ApplicantWorkbench() {
  const params = useSearchParams();
  const hash = useSyncExternalStore(subscribeToHash, () => location.hash, () => "");
  if (isApplicationTracking(params, hash)) return <ApplicationList />;
  return <AccessGate roles={["student"]}><Overview hash={hash} /></AccessGate>;
}

async function readReports() {
  return (await api.listReports(1, 2, { scope: "product", view: "reports" })).items;
}

type SupplementTarget = { reportId: string; requirementId: string; jobId: string; jobTitle: string };
type WorkbenchGap = SupplementTarget & {
  title: string;
  skill: string;
  hint: string;
  related: SupplementTarget[];
};

async function readReportOverview() {
  return request<{ preview: WorkbenchGap[] }>("/workbench/summary");
}

function reminderId(target: SupplementTarget) {
  return `${WORKBENCH_GAPS}/${target.reportId}/${target.requirementId}`;
}

function supplementLink(target: SupplementTarget, hash: string) {
  const id = reminderId(target);
  const fragment = `#${id}`;
  return {
    id,
    href: reportVersionHref(target.reportId, `/applications${fragment}`, `#supplement-${target.requirementId}`),
    "aria-current": hash === fragment ? "location" as const : undefined,
    // Preserve the same destination for browser Back and the report's back link.
    onNavigate: () => window.history.replaceState(window.history.state, "", fragment),
  };
}

export function SupplementReminder({ gap, hash = "" }: { gap: WorkbenchGap; hash?: string }) {
  const title = displayFixtureText(gap.title);
  const advice = applicantGuidance(displayFixtureText(gap.hint));
  const hint = specificAdvice(advice, title) ? advice : "";
  const job = displayJobTitle(gap.jobTitle, gap.jobId);
  if (gap.related.length) {
    const targets = [gap, ...gap.related];
    const skill = displayFixtureText(gap.skill);
    return <li className={styles.sharedGap}>
      <details open={targets.some(target => hash === `#${reminderId(target)}`)}>
        <summary>{skill}{title.includes("接口") && !skill.includes("接口") ? " 接口" : ""}证明 · 涉及 {targets.length} 个岗位</summary>
        <p className={styles.meta}>{title}{hint && ` · ${hint}`}</p>
        <p className={styles.meta}>选一个岗位补充。新材料不会自动分享给企业。</p>
        {targets.map(target => <Link key={reminderId(target)} {...supplementLink(target, hash)}>
          {displayJobTitle(target.jobTitle, target.jobId)} <span aria-hidden="true">→</span>
        </Link>)}
      </details>
    </li>;
  }
  return <li className={styles.gapRow}>
    <div className={styles.gapCopy}>
      <h3 title={title}>{title}</h3>
      <p className={styles.meta} title={[job, hint].filter(Boolean).join(" · ")}>{job}{hint && ` · ${hint}`}</p>
    </div>
    <Link className={styles.secondary} {...supplementLink(gap, hash)}
      aria-label={`补充材料 · ${title}`}>补充材料</Link>
  </li>;
}

function useWorkbenchRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ read: typeof read; revision: number; value?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then(value => {
      if (!controller.signal.aborted) setResult({ read, revision, value });
    }, reason => {
      if (!controller.signal.aborted) setResult({ read, revision, error: displayFixtureText(errorMessage(reason)) });
    });
    return () => controller.abort();
  }, [read, revision]);
  const current = result?.read === read && result.revision === revision ? result : undefined;
  return { ...current, retry: () => setRevision(value => value + 1) };
}

function WorkbenchMessage({ error, retry, pending, children }: {
  error?: string;
  retry?: () => void;
  pending?: boolean;
  children: string;
}) {
  return <div className={styles.message} role={error ? "alert" : pending ? "status" : undefined}>
    <p>{error || children}</p>
    {error && retry && <button className={styles.secondary} type="button" onClick={retry}>重试</button>}
  </div>;
}

function MatchingSkeleton() {
  return <div className={styles.matchSkeleton} role="status" aria-busy="true" data-workbench-matching-skeleton>
    <span className="sr-only">正在匹配岗位…</span>
    {[0, 1, 2].map(index => <div className={styles.matchSkeletonRow} key={index} aria-hidden="true">
      <span className={styles.skeletonColumn}>
        <span className={`${styles.skeletonLine} ${styles.skeletonTitle}`} />
        <span className={`${styles.skeletonLine} ${styles.skeletonWide}`} />
      </span>
      <span className={`${styles.skeletonLine} ${styles.skeletonAction}`} />
    </div>)}
  </div>;
}

function ReportsSkeleton() {
  return <div className={styles.reportSkeleton} role="status" aria-busy="true" data-workbench-report-skeleton>
    <span className="sr-only">正在读取报告…</span>
    {[0, 1].map(index => <div className={styles.reportSkeletonRow} key={index} aria-hidden="true">
      <span className={styles.skeletonColumn}>
        <span className={`${styles.skeletonLine} ${styles.skeletonTitle}`} />
        <span className={`${styles.skeletonLine} ${styles.skeletonMeta}`} />
      </span>
      <span className={`${styles.skeletonLine} ${styles.skeletonBar}`} />
      <span className={`${styles.skeletonLine} ${styles.skeletonAction}`} />
    </div>)}
  </div>;
}

function EvidenceBar({ counts }: { counts: VerdictCounts }) {
  const distribution = workbenchEvidenceDistribution(counts);
  if (!distribution) return <p className={styles.meta}>暂无逐项证据</p>;
  const { rows, segments, total } = distribution;
  const label = rows.map(row => `${row.label} ${row.count}`).join("，");
  return <div className={styles.evidence}>
    <div className={styles.evidenceBar} role="img" aria-label={`证据分布：${label}，共 ${total} 项`}>
      {segments.map(part => <span key={part.tone} className={styles.evidenceSegment} data-evidence-segment
        data-tone={part.tone} style={{ width: `${part.width}%` }} />)}
    </div>
    <p className={styles.legend} aria-hidden="true">
      {rows.map((row, index) => <span key={row.tone} data-tone={row.tone}>{index > 0 && <i> · </i>}{row.label} {row.count}</span>)}
      <span data-tone="total"><i> · </i>共 {total} 项</span>
    </p>
  </div>;
}

function ReportRow({ report }: { report: ReportSummary }) {
  const title = displayJobTitle(report.jobTitle, report.jobId);
  return <li className={styles.reportRow}>
    <div className={styles.reportCopy}>
      <div className={styles.reportTitleLine}>
        <h3>{title}</h3>
        {report.isLatestForJob !== undefined && <span className={styles.versionMark} data-latest={report.isLatestForJob}>
          {report.isLatestForJob ? "最新报告" : "历史报告"}</span>}
      </div>
      <p className={styles.meta}><time dateTime={report.createdAt}>{reportDate.format(new Date(report.createdAt))}</time> · {reportMaterialCount(report.materials)}</p>
    </div>
    {report.verdictCounts ? <EvidenceBar counts={report.verdictCounts} /> : <p className={styles.meta}>暂无逐项证据</p>}
    <div className={styles.rowActions}>
      {(report.jobReportCount ?? 0) > 1 && <Link className={`${styles.secondary} ${styles.compare}`}
        href={reportVersionHref(report.id, reportOrigin, "#report-comparison")} aria-label={`版本对比 · ${title}`}>版本对比</Link>}
      <Link className={`${styles.textLink} ${styles.reportLink}`} href={reportVersionHref(report.id, reportOrigin)}
        aria-label={`查看报告 · ${title}`}>查看报告<span className={styles.reportArrow} aria-hidden="true">→</span></Link>
    </div>
  </li>;
}

function Overview({ hash }: { hash: string }) {
  const { summary, retryMaterials, retryRecommendations } = useWorkbenchSummary();
  const reports = useWorkbenchRead(readReports);
  const overview = useWorkbenchRead(readReportOverview);
  const gaps = overview.value?.preview;
  useEffect(() => {
    if (!gaps || !hash.startsWith(`#${WORKBENCH_GAPS}/`)) return;
    const link = document.getElementById(hash.slice(1));
    if (!link) return;
    link.focus({ preventScroll: true });
    (link.closest("details") ?? link).scrollIntoView({ block: "nearest" });
  }, [gaps, hash]);
  const recommendationResult = summary.recommendation;
  const readyMaterials = summary.materials;
  const usedMaterials = recommendationResult?.materials;
  const resumeId = usedMaterials?.length ? usedMaterials.find(item => item.kind === "resume")?.id : readyMaterials?.resumeVersionId;
  const projectIds = usedMaterials?.length ? usedMaterials.filter(item => item.kind === "project").map(item => item.id)
    : readyMaterials?.projectVersionIds ?? [];
  const recommendationQuery = new URLSearchParams({ from: recommendationOrigin });
  if (resumeId) recommendationQuery.set("resumeVersionId", resumeId);
  projectIds.forEach(id => recommendationQuery.append("projectVersionId", id));
  const recommendationsHref = `/recommendations?${recommendationQuery}`;
  const hasReadyMaterial = (readyMaterials?.readyCount ?? readyMaterials?.preview.length ?? 0) > 0;
  const noMaterials = readyMaterials?.total === 0 && !summary.materialsError;
  const showHistory = !noMaterials || !!reports.value?.length || !!reports.error || !!overview.error;
  const projectOnly = !recommendationResult && !resumeId && projectIds.length > 0;
  const matchingPending = !noMaterials && !summary.materialsError && !summary.recommendationError
    && !projectOnly && recommendationResult === undefined;

  return <div className={styles.overview} data-applicant-workbench>
    {noMaterials ? <header className={styles.start} id={WORKBENCH_RECOMMENDATIONS}>
      <p className={styles.kicker}>求职工作台</p>
      <h1>从一份简历或项目开始</h1>
      <div className={styles.actions}>
        <Link className={styles.primary} data-match-start="true" href="/portfolio?match=1">上传材料，查看匹配岗位<span aria-hidden="true">→</span></Link>
        <Link className={styles.textLink} href="/jobs">先看所有岗位</Link>
      </div>
      <p className={styles.privacy}>上传后不会发给企业。投递前会列出这份报告的全部授权内容。</p>
    </header> : <header className={styles.masthead}>
      <span className={styles.mastheadGrid} aria-hidden="true" />
      <h1>求职工作台</h1>
      <div className={styles.actions}>
        {hasReadyMaterial
          ? <Link className={styles.secondary} data-match-start="true" href="/portfolio?match=1">上传新材料</Link>
          : <Link className={styles.primary} data-match-start="true" href="/portfolio?match=1">上传材料，查看匹配岗位</Link>}
      </div>
    </header>}

    <WorkbenchPriorities />
    {showHistory && <div className={styles.columns} data-workbench-columns>
      <div className={styles.column}>
        {!noMaterials && <section className={styles.panel} id={WORKBENCH_RECOMMENDATIONS} aria-labelledby="workbench-recommendation-title">
          <header className={styles.panelHead}>
            <div className={styles.sectionIdentity}>
              <h2 id="workbench-recommendation-title">匹配岗位</h2>
              {recommendationResult && <p className={styles.meta}>根据 {recommendationResult.materials.length} 份材料</p>}
            </div>
            <Link className={styles.textLink} href="/jobs">所有岗位</Link>
          </header>
          <div className={styles.matchSlot} data-workbench-preview>
          {summary.materialsError ? <WorkbenchMessage error={summary.materialsError} retry={retryMaterials}>材料暂时无法读取。</WorkbenchMessage>
            : projectOnly ? <MatchesForUpload key={projectIds.join(",")} resume="" projects={projectIds} compact pending={<MatchingSkeleton />} />
            : matchingPending ? <MatchingSkeleton />
            : recommendationResult ? <MatchedJobs key={recommendationResult.materials.map(m => m.id).join(",")} result={recommendationResult} compact />
            : recommendationResult === null ? <p className={styles.message}>材料还不能用于匹配，<Link className="action-link" href="/portfolio">查看处理进度</Link>。</p>
            : <WorkbenchMessage error={summary.recommendationError} retry={retryRecommendations}>正在匹配岗位…</WorkbenchMessage>}
          </div>
          {(hasReadyMaterial || !!resumeId) && <Link className={styles.planLink} href={recommendationsHref}>看全部匹配或换材料 →</Link>}
        </section>}

        <section className={styles.panel} id={WORKBENCH_REPORTS} aria-labelledby="workbench-report-title">
          <header className={styles.panelHead}>
            <h2 id="workbench-report-title">最近报告</h2>
            <Link className={styles.textLink} href="/reports">全部报告 →</Link>
          </header>
          {!matchingPending && reports.value
            ? reports.value.length ? <ul className={styles.rows}>{reports.value.map(report => <ReportRow key={report.id} report={report} />)}</ul>
              : <WorkbenchMessage>选择岗位后可生成报告。</WorkbenchMessage>
            : !matchingPending && reports.error
              ? <WorkbenchMessage error={reports.error} retry={reports.retry}>正在读取报告…</WorkbenchMessage>
              : <ReportsSkeleton />}
        </section>
      </div>

      <div className={styles.column}>
        {(!!gaps?.length || !!overview.error) && <section className={styles.panel} id={WORKBENCH_GAPS} aria-labelledby="workbench-gap-title">
          <header className={styles.panelHead}><h2 id="workbench-gap-title">待补材料</h2></header>
          {gaps?.length ? <ul className={styles.rows}>{gaps.map(gap =>
            <SupplementReminder gap={gap} hash={hash} key={`${gap.reportId}:${gap.requirementId}`} />)}</ul>
            : <WorkbenchMessage error={overview.error} retry={overview.retry}>暂时无法读取补充建议。</WorkbenchMessage>}
        </section>}

        {!noMaterials && <section className={styles.panel} aria-labelledby="workbench-material-title">
          <header className={styles.panelHead}>
            <h2 id="workbench-material-title">我的材料</h2>
            <Link className={styles.textLink} href="/portfolio">管理全部</Link>
          </header>
          {readyMaterials
            ? readyMaterials.preview.length ? <ul className={styles.rows}>{readyMaterials.preview.map(material => {
              const title = displayMaterialTitle(material.title, material.id);
              const resume = material.kind === "resume";
              const params = new URLSearchParams({ add: material.kind, [resume ? "sourceResumeVersion" : "sourceProjectVersion"]: material.id });
              return <li className={styles.materialRow} key={material.id}>
                <strong title={title}>{title}</strong>
                <span className={styles.tag}>{resume ? "简历" : "项目"} · 第 {material.versionNumber} 版</span>
                <Link className={styles.textLink} href={`/portfolio?${params}`} aria-label={`上传新版 · ${title}`}>上传新版</Link>
              </li>;
            })}</ul> : <WorkbenchMessage>{readyMaterials.total ? "可在材料库查看处理进度。" : "上传简历或项目，准备岗位对照。"}</WorkbenchMessage>
            : <WorkbenchMessage pending={!summary.materialsError} error={summary.materialsError} retry={retryMaterials}>正在读取材料…</WorkbenchMessage>}
        </section>}

      </div>
    </div>}
  </div>;
}
