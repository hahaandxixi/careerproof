"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, errorMessage, request } from "@/lib/api/client";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import { workbenchEvidenceDistribution } from "@/lib/applicant-workbench";
import { applicantGuidance, specificAdvice } from "@/lib/applicant-guidance";
import { displayFixtureText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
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

/** The single latest ready material, comparing only real timestamps across resumes and projects. */
export function latestReadyMaterial<T extends { kind: string; id: string; createdAt?: string | null }>(materials: readonly T[] | undefined) {
  let best: { item: T; at: number | null } | undefined;
  for (const item of materials ?? []) {
    const parsed = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
    const at = Number.isFinite(parsed) ? parsed : null;
    if (!best || (at !== null && (best.at === null || at > best.at))) best = { item, at };
  }
  return best?.item;
}

const PRIORITY_RESULT_TEXT: Record<string, string> = {
  passed: "面试通过", declined: "面试未通过", closed_without_interview: "未面试结束",
};

export type WorkbenchPriority = {
  key: string;
  jobId: string;
  jobTitle: string;
  companyName: string;
  id: string;
  reportId: string;
  group: "invitation" | "feedback";
  note: string;
  at: string;
};

type PrioritySource = {
  id: string; jobId: string; jobTitle: string; companyName: string; reportId: string; status: string;
  replyText?: string | null;
  replyKind?: string | null;
  finalResult?: { kind: string; at: string } | null;
  appointments?: readonly { roundNumber: number; startsAt: string; status: string }[] | null;
  events?: readonly { type: string; at: string }[] | null;
};

/** Public invitation records never require check-in or expose an internal assessment. */
export function workbenchPriorities(items: readonly PrioritySource[] | undefined, now = Date.now()): WorkbenchPriority[] {
  const rows: WorkbenchPriority[] = [];
  for (const item of items ?? []) {
    if (item.status === "withdrawn" || item.events?.some(event => event.type === "withdrawn")) continue;
    const common = { jobId: item.jobId, jobTitle: item.jobTitle, companyName: item.companyName, id: item.id, reportId: item.reportId };
    const upcoming = item.appointments?.filter(a => a.status === "pending" && Date.parse(a.startsAt) >= now)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
    if (upcoming && !item.finalResult) {
      rows.push({ ...common, key: "invite:" + item.id, group: "invitation", at: upcoming.startsAt,
        note: (["一面", "二面", "三面"][upcoming.roundNumber - 1] || `第 ${upcoming.roundNumber} 轮`) + "邀请" });
      continue;
    }
    const repliedAt = item.events?.findLast(e => e.type === "replied" && Number.isFinite(Date.parse(e.at)))?.at;
    const at = item.finalResult?.at ?? repliedAt;
    if (at && Number.isFinite(Date.parse(at)) && (item.finalResult || item.replyText?.trim())) {
      rows.push({ ...common, key: "feedback:" + item.id, group: "feedback", at,
        note: item.finalResult ? PRIORITY_RESULT_TEXT[item.finalResult.kind] ?? "招聘结果" : "企业回复" });
    }
  }
  return rows.sort((a, b) => {
    if (a.group !== b.group) return a.group === "invitation" ? -1 : 1;
    const delta = Date.parse(a.at) - Date.parse(b.at);
    return a.group === "invitation" ? delta : -delta;
  }).slice(0, 3);
}

function priorityDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    timeZone: "Asia/Shanghai", hourCycle: "h23" }).format(new Date(value));
}

export function WorkbenchPriorities() {
  const [rows, setRows] = useState<WorkbenchPriority[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let sequence = 0;
    const read = () => {
      const current = ++sequence;
      if (document.hidden) { setRows([]); return; }
      void api.myApplications(1, 6, undefined, { view: "priority" }).then(result => {
        if (current !== sequence) return;
        setFailed(false);
        setRows(workbenchPriorities(result.items));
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
  }, []);
  if (failed) return <p role="status" className={styles.meta}>邀请与反馈暂未同步。<Link className={styles.textLink} href="/applications?tab=tracking">查看投递记录</Link></p>;
  if (!rows.length) return null;
  return <section className={styles.panel} data-workbench-priorities aria-labelledby="workbench-priority-title">
    <header className={styles.panelHead}><h2 id="workbench-priority-title">面试邀请与企业反馈</h2></header>
    <ul className={styles.rows}>{rows.map((row, i) => {
      const title = displayJobTitle(row.jobTitle, row.jobId);
      const company = displayJobCompany(row.companyName, row.jobId);
      const label = row.group === "invitation" ? "查看邀请" : "查看反馈";
      return <li className={styles.gapRow} key={row.key}>
        <div className={styles.gapCopy}>
          <h3 title={title}>{title}</h3>
          <p className={styles.meta}>{row.note} · {priorityDate(row.at)}（北京时间） · {company}</p>
        </div>
        <Link className={i ? styles.secondary : styles.primary} href={`/applications#application-${row.id}`}
          aria-label={`${label} · ${title}`}>{label}</Link>
      </li>;
    })}</ul>
  </section>;
}

function selectionFromMaterial(material: { kind: string; id: string } | undefined) {
  if (!material) return undefined;
  return material.kind === "resume"
    ? { resumeVersionId: material.id, projectVersionIds: [] as string[] }
    : { resumeVersionId: "", projectVersionIds: [material.id] };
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
        <p className={styles.meta}>选一个岗位补充证明。每个岗位单独核对版本和授权，补充后不会自动分享。</p>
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
  const resumeId = usedMaterials?.find(item => item.kind === "resume")?.id ?? readyMaterials?.resumeVersionId;
  const projectIds = usedMaterials?.filter(item => item.kind === "project").map(item => item.id) ?? readyMaterials?.projectVersionIds ?? [];
  const defaultMaterial = latestReadyMaterial(readyMaterials?.preview);
  const defaultSelection = selectionFromMaterial(defaultMaterial);
  const recommendationSelection = usedMaterials?.length ? {
    resumeVersionId: usedMaterials.find(item => item.kind === "resume")?.id ?? "",
    projectVersionIds: usedMaterials.filter(item => item.kind === "project").map(item => item.id),
  } : defaultSelection ?? { resumeVersionId: resumeId ?? "", projectVersionIds: projectIds };
  const recommendationQuery = new URLSearchParams({ from: recommendationOrigin });
  if (recommendationSelection.resumeVersionId) recommendationQuery.set("resumeVersionId", recommendationSelection.resumeVersionId);
  recommendationSelection.projectVersionIds.forEach(id => recommendationQuery.append("projectVersionId", id));
  const recommendationsHref = `/recommendations?${recommendationQuery}`;
  const hasReadyMaterial = (readyMaterials?.readyCount ?? readyMaterials?.preview.length ?? 0) > 0;
  const noMaterials = readyMaterials?.total === 0 && !summary.materialsError;
  const showHistory = !noMaterials || !!reports.value?.length || !!reports.error || !!overview.error;
  const projectOnly = readyMaterials && !resumeId && readyMaterials.projectVersionIds.length > 0;
  const previewProjectIds = defaultSelection && !defaultSelection.resumeVersionId && defaultSelection.projectVersionIds.length
    ? defaultSelection.projectVersionIds : projectIds;
  const matchingPending = !noMaterials && !summary.materialsError && !summary.recommendationError
    && !projectOnly && recommendationResult === undefined;

  return <div className={styles.overview} data-applicant-workbench>
    {noMaterials ? <header className={styles.start} id={WORKBENCH_RECOMMENDATIONS}>
      <p className={styles.kicker}>求职工作台</p>
      <h1>从一份简历或项目开始</h1>
      <p className={styles.intro}>上传后直接看匹配岗位，选中一个再看具体要求。</p>
      <div className={styles.actions}>
        <Link className={styles.primary} data-match-start="true" href="/portfolio?match=1">上传材料，查看匹配岗位<span aria-hidden="true">→</span></Link>
        <Link className={styles.textLink} href="/jobs">先看所有岗位</Link>
      </div>
      <p className={styles.privacy}>材料只对你可见。投递时，你可以选择企业能看哪些内容。</p>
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
            : projectOnly ? <MatchesForUpload key={previewProjectIds.join(",")} resume="" projects={previewProjectIds} compact pending={<MatchingSkeleton />} />
            : matchingPending ? <MatchingSkeleton />
            : recommendationResult ? <MatchedJobs key={recommendationResult.materials.map(m => m.id).join(",")} result={recommendationResult} compact />
            : recommendationResult === null ? <p className={styles.message}>材料还不能用于匹配，<Link className="action-link" href="/portfolio">查看处理进度</Link>。</p>
            : <WorkbenchMessage error={summary.recommendationError} retry={retryRecommendations}>正在匹配岗位…</WorkbenchMessage>}
          </div>
          {(hasReadyMaterial || !!resumeId) && <Link className={styles.planLink} href={recommendationsHref}>查看完整匹配结果或切换材料 →</Link>}
        </section>}

        <section className={styles.panel} id={WORKBENCH_REPORTS} aria-labelledby="workbench-report-title">
          <header className={styles.panelHead}>
            <h2 id="workbench-report-title">最近的报告</h2>
            <Link className={styles.textLink} href="/reports">全部报告 →</Link>
          </header>
          {!matchingPending && reports.value
            ? reports.value.length ? <ul className={styles.rows}>{reports.value.map(report => <ReportRow key={report.id} report={report} />)}</ul>
              : <WorkbenchMessage>查看岗位要求并生成报告后，就能在这里找到它。</WorkbenchMessage>
            : !matchingPending && reports.error
              ? <WorkbenchMessage error={reports.error} retry={reports.retry}>正在读取报告…</WorkbenchMessage>
              : <ReportsSkeleton />}
        </section>
      </div>

      <div className={styles.column}>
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

        {(!!gaps?.length || !!overview.error) && <section className={styles.panel} id={WORKBENCH_GAPS} aria-labelledby="workbench-gap-title">
          <header className={styles.panelHead}><h2 id="workbench-gap-title">还需补充的材料</h2></header>
          {gaps?.length ? <ul className={styles.rows}>{gaps.map(gap =>
            <SupplementReminder gap={gap} hash={hash} key={`${gap.reportId}:${gap.requirementId}`} />)}</ul> : gaps ? <WorkbenchMessage>暂时没有需要补充的材料。</WorkbenchMessage>
            : <WorkbenchMessage pending={!overview.error} error={overview.error} retry={overview.retry}>正在查找还需补充的材料…</WorkbenchMessage>}
        </section>}
      </div>
    </div>}
  </div>;
}
