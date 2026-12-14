"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api, errorMessage, request } from "@/lib/api/client";
import type { ReportSummary, VerdictCounts } from "@/lib/api/domain";
import {
  findWorkbenchReports, recommendationCoverage,
  skippedProjectNotice, workbenchCounts, workbenchEvidenceDistribution,
} from "@/lib/applicant-workbench";
import { displayFixtureText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { isApplicationTracking } from "@/lib/notification-session";
import { careerPlanHref, jobAnalysisHref } from "@/lib/recommendation-selection";
import { reportVersionHref, WORKBENCH_GAPS, WORKBENCH_RECOMMENDATIONS, WORKBENCH_REPORTS } from "@/lib/report-navigation";
import AccessGate from "./AccessGate";
import ApplicationList from "./ApplicationList";
import { reportDistributionLegend, reportVersionSummary } from "./ReportHistoryCard";
import { reportMaterialCount } from "./ReportMaterialVersions";
import { useWorkbenchSummary } from "./WorkbenchTabs";
import { WorkbenchTabLinks } from "./WorkbenchTabLinks";
import styles from "./ApplicantWorkbench.module.css";
import overviewStyles from "./ApplicantOverview.module.css";

const reportOrigin = `/applications#${WORKBENCH_REPORTS}`;
const recommendationOrigin = `/applications#${WORKBENCH_RECOMMENDATIONS}`;
const gapOrigin = `/applications#${WORKBENCH_GAPS}`;
const historyFilters = { scope: "product", view: "jobs" } as const;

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
  return <AccessGate roles={["student"]}><Overview /></AccessGate>;
}

async function readReports(query: string, signal: AbortSignal) {
  if (!query) return (await api.listReports(1, 3, historyFilters)).items;
  // Search displayed titles (including aliases), stopping after three hits.
  const matches: ReportSummary[] = [];
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    const result = await api.listReports(page, 100, historyFilters);
    if (result.page !== page) break;
    matches.push(...findWorkbenchReports(result.items, query));
    if (matches.length >= 3 || page * result.pageSize >= result.total) break;
  }
  return matches.slice(0, 3);
}

type ReportOverview = {
  reportCount: number;
  jobCount: number;
  gapCount: number;
  preview: {
    reportId: string; requirementId: string; jobId: string; jobTitle: string; title: string; hint: string;
  }[];
};

async function readReportOverview() {
  const result = await request<ReportOverview>("/workbench/summary");
  return {
    ...result,
    preview: result.preview.map(gap => ({
      ...gap, job: displayJobTitle(gap.jobTitle, gap.jobId),
      title: displayFixtureText(gap.title), hint: displayFixtureText(gap.hint),
    })),
  };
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

function Metric({ label, value, unit, target }: { label: string; value?: number; unit: string; target: string }) {
  return <li>
    <a href={`#${target}`} className={overviewStyles.metric}>
      <span>{label}</span>
      <span><strong>{value ?? "—"}</strong> {value !== undefined && unit}</span>
    </a>
  </li>;
}

function EvidenceBar({ counts }: { counts: VerdictCounts }) {
  const distribution = workbenchEvidenceDistribution(counts);
  if (!distribution) return <p className={styles.meta}>{counts.total > 0 ? `共 ${counts.total} 项 · 暂无分类明细` : "暂无逐项统计"}</p>;
  const { rows, segments, total } = distribution;
  const { label, unclassified } = reportDistributionLegend(rows, total);
  return <div className={styles.evidence}>
    <div className={styles.evidenceBar} role="img" aria-label={label}>
      {segments.map(part => <span key={part.tone} className={styles.evidenceSegment} data-evidence-segment
        data-tone={part.tone} style={{ width: `${part.width}%` }} />)}
    </div>
    <p className={styles.legend} aria-hidden="true">
      {rows.map((row, index) => <span key={row.tone} data-tone={row.tone}>{index > 0 && <i> · </i>}{row.label} {row.count}</span>)}
      {unclassified > 0 && <span><i> · </i>未分类 {unclassified}</span>}
      <span data-tone="total"><i> · </i>共 {total} 项</span>
    </p>
  </div>;
}

function ReportRow({ report }: { report: ReportSummary }) {
  const { title, time, material, identity } = reportVersionSummary(report);
  return <li className={`${styles.reportRow} ${overviewStyles.report}`}>
    <div className={styles.reportCopy}>
      <div className={styles.reportTitleLine}>
        <h3>{title}</h3>
        {report.isLatestForJob !== undefined && <span className={styles.versionMark} data-latest={report.isLatestForJob}>
          {report.isLatestForJob ? "最新报告" : "历史报告"}</span>}
      </div>
      <p className={styles.meta}><time dateTime={report.createdAt}>{time}</time> · {reportMaterialCount(report.materials)}</p>
      {material && <p className={overviewStyles.version}>{material}</p>}
    </div>
    {report.verdictCounts ? <EvidenceBar counts={report.verdictCounts} /> : <p className={styles.meta}>暂无逐项统计</p>}
    <div className={styles.rowActions}>
      {(report.jobReportCount ?? 0) > 1 && <Link className={`${styles.secondary} ${styles.compare}`}
        href={reportVersionHref(report.id, reportOrigin, "#report-comparison")} aria-label={`版本对比 · ${identity}`}>版本对比</Link>}
      <Link className={`${styles.primary} ${styles.reportLink}`} href={reportVersionHref(report.id, reportOrigin)}
        aria-label={`查看报告 · ${identity}`}>查看报告<span className={styles.reportArrow} aria-hidden="true">→</span></Link>
    </div>
  </li>;
}

function Overview() {
  const [query, setQuery] = useState("");
  const term = query.trim();
  const readRows = useMemo(() => (signal: AbortSignal) => readReports(term, signal), [term]);
  const reports = useWorkbenchRead(readRows);
  const overview = useWorkbenchRead(readReportOverview);
  // The overview already counts all report versions. Fetch that count separately only on failure.
  const { summary, retryMaterials, retryRecommendations } = useWorkbenchSummary({ readReportTotal: overview.error !== undefined });
  const gaps = overview.value?.preview;
  const recommendationResult = summary.recommendation;
  const recommendedJobs = recommendationResult?.recommendations;
  const readyMaterials = summary.materials;
  const usedMaterials = recommendationResult?.materials;
  const resumeId = usedMaterials?.find(item => item.kind === "resume")?.id ?? readyMaterials?.resumeVersionId;
  const projectIds = usedMaterials?.filter(item => item.kind === "project").map(item => item.id) ?? readyMaterials?.projectVersionIds ?? [];
  const recommendationsHref = (resumeId
    ? careerPlanHref(resumeId, projectIds) + "&"
    : "/recommendations?") + new URLSearchParams({ from: recommendationOrigin });
  const counts = workbenchCounts({ ...summary, reportTotal: overview.value?.reportCount ?? summary.reportTotal });
  const skippedProjects = skippedProjectNotice(recommendationResult?.skippedProjectCount);

  return <div className={`${styles.overview} ${overviewStyles.overview}`} data-applicant-workbench>
    <header className={styles.masthead}>
      <span className={styles.mastheadGrid} aria-hidden="true" />
      <h1>求职工作台</h1>
      <div className={styles.actions}>
        <Link className={styles.secondary} href="/portfolio?add=material">上传材料</Link>
        <Link className={styles.primary} href="/jobs">新建岗位对照</Link>
      </div>
    </header>
    <WorkbenchTabLinks active="overview" />
    <ul className={overviewStyles.metrics} aria-label="工作台统计">
      <Metric label="已就绪材料" value={readyMaterials?.readyCount} unit="份" target="workbench-materials" />
      <Metric label="推荐岗位" value={counts.recommendations} unit="个" target={WORKBENCH_RECOMMENDATIONS} />
      <Metric label="已生成报告" value={counts.reports} unit="份" target={WORKBENCH_REPORTS} />
      <Metric label="待补证要求" value={overview.value?.gapCount} unit="项" target={WORKBENCH_GAPS} />
    </ul>

    <div className={styles.columns} data-workbench-columns>
      <div className={styles.column}>
        <section className={styles.panel} id={WORKBENCH_REPORTS} tabIndex={-1} aria-labelledby="workbench-report-title">
          <header className={styles.panelHead}>
            <div className={styles.sectionIdentity}>
              <h2 id="workbench-report-title">{term ? "查找报告" : "最近报告"}</h2>
              {!term && !!overview.value?.jobCount && <span className={styles.meta}>已对照 {overview.value.jobCount} 个岗位</span>}
            </div>
            <div className={styles.tools}>
              <label className={styles.search}>
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <circle cx="6.7" cy="6.7" r="4.4" /><path d="m10 10 3.6 3.6" />
                </svg>
                <span className="sr-only">按岗位查找</span>
                <input type="search" placeholder="按岗位查找" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} />
              </label>
              <Link className={styles.textLink} href="/reports" aria-label="查看全部报告">查看全部</Link>
            </div>
          </header>
          {reports.value
            ? reports.value.length ? <ul className={styles.rows}>{reports.value.map(report => <ReportRow key={report.id} report={report} />)}</ul>
              : <WorkbenchMessage>{query.trim() ? "没有符合条件的报告。" : "完成岗位对照后，报告会显示在这里。"}</WorkbenchMessage>
            : <WorkbenchMessage pending={!reports.error} error={reports.error} retry={reports.retry}>正在读取报告…</WorkbenchMessage>}
        </section>

        <section className={styles.panel} id={WORKBENCH_RECOMMENDATIONS} tabIndex={-1} aria-labelledby="workbench-recommendation-title">
          <header className={styles.panelHead}>
            <div className={styles.sectionIdentity}>
              <h2 id="workbench-recommendation-title">
                <Link href={recommendationsHref} className="hover:underline underline-offset-4">推荐岗位<span aria-hidden="true"> →</span></Link>
              </h2>
              {!!recommendedJobs?.length && recommendationResult && <p className={styles.meta}>
                按规则匹配 · {recommendationResult.materials.length} 份材料{skippedProjects && ` · ${skippedProjects}`}
              </p>}
            </div>
            <Link className={styles.textLink} href="/jobs">去岗位发现</Link>
          </header>
          {recommendationResult && recommendedJobs?.length ? <ul className={styles.recommendations}>
            {recommendedJobs.slice(0, 2).map(job => {
              const title = displayJobTitle(job.jobTitle, job.jobId);
              const company = displayJobCompany(job.companyName, job.jobId);
              const selected = recommendationResult.materials;
              const href = jobAnalysisHref(job.jobId, selected.find(item => item.kind === "resume")?.id ?? "",
                selected.filter(item => item.kind === "project").map(item => item.id), { workbenchOrigin: recommendationOrigin });
              return <li className={styles.recommendation} key={job.jobId}>
                <h3>{title}</h3>
                {company && <p className={styles.meta}>{company}</p>}
                <p className={styles.coverage}>{recommendationCoverage(job)}</p>
                <div className={styles.recommendationFoot}>
                  <div className={styles.skills}>{job.matchedSkills.slice(0, 2).map(skill => <span className={styles.tag} key={skill}>{displayFixtureText(skill)}</span>)}</div>
                  <Link className={styles.secondary} href={href} aria-label={`一键对照 · ${[company, title].filter(Boolean).join(" · ")}`}>一键对照</Link>
                </div>
              </li>;
            })}
          </ul> : recommendationResult ? <WorkbenchMessage>当前暂无可推荐的岗位。</WorkbenchMessage>
            : summary.materialsError && !readyMaterials ? <WorkbenchMessage>材料读取成功后可匹配岗位。</WorkbenchMessage>
            : recommendationResult === null ? <WorkbenchMessage>上传并解析一份简历后，即可匹配岗位。</WorkbenchMessage>
            : <WorkbenchMessage pending={!summary.recommendationError} error={summary.recommendationError} retry={retryRecommendations}>正在用就绪材料匹配岗位…</WorkbenchMessage>}
        </section>
      </div>

      <div className={styles.column}>
        <section className={styles.panel} id={WORKBENCH_GAPS} tabIndex={-1} aria-labelledby="workbench-gap-title">
          <header className={styles.panelHead}>
            <h2 id="workbench-gap-title">优先补证</h2>
            {!!overview.value?.jobCount && <span className={styles.meta}>按各岗位最新报告统计</span>}
          </header>
          {gaps?.length ? <ul className={styles.rows}>{gaps.map(gap => <li className={styles.gapRow} key={`${gap.reportId}:${gap.requirementId}`}>
            <div className={styles.gapCopy}>
              <h3>{gap.title}</h3>
              <p className={styles.meta}>{gap.job}</p>
              {gap.hint && <p className={styles.meta} title={gap.hint}>{gap.hint}</p>}
            </div>
            <Link className={styles.secondary} href={reportVersionHref(gap.reportId, gapOrigin, `#supplement-${gap.requirementId}`)}
              aria-label={`去补证 · ${gap.job} · ${gap.title}`}>去补证</Link>
          </li>)}</ul> : gaps && overview.value?.gapCount ? <div className={styles.message}>
            <p>暂无可直接补证的条目。</p>
            <Link className={styles.textLink} href="/reports">核对报告</Link>
          </div> : gaps ? <WorkbenchMessage>当前暂无待补证要求。</WorkbenchMessage>
            : <WorkbenchMessage pending={!overview.error} error={overview.error} retry={overview.retry}>正在读取待补证要求…</WorkbenchMessage>}
        </section>

        <section className={styles.panel} id="workbench-materials" tabIndex={-1} aria-labelledby="workbench-material-title">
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
                <Link className={styles.textLink} href={`/portfolio?${params}`} aria-label={`上传新版 · ${title} · 第 ${material.versionNumber} 版`}>上传新版</Link>
              </li>;
            })}</ul> : <WorkbenchMessage>{readyMaterials.total ? "可在材料库查看处理进度。" : "上传简历或项目，准备岗位对照。"}</WorkbenchMessage>
            : <WorkbenchMessage pending={!summary.materialsError} error={summary.materialsError} retry={retryMaterials}>正在读取材料…</WorkbenchMessage>}
        </section>
      </div>
    </div>
  </div>;
}
