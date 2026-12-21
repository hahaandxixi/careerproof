"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { api } from "@/lib/api/client";
import type { JobRecommendation, JobRecommendationResult } from "@/lib/api/domain";
import { skippedProjectNotice, workbenchRecommendationError, type WorkbenchSummary } from "@/lib/applicant-workbench";
import { displayFixtureText, displayJobCompany, displayJobTitle, jobScenario } from "@/lib/demo-display-identity.js";
import { jobAnalysisHref, recommendationJobReturnHref } from "@/lib/recommendation-selection";
import { recommendationReports, recommendationVersions } from "@/lib/recommendation-reports";
import { reportVersionHref } from "@/lib/report-navigation";
import { watchJobReturns } from "@/lib/job-visible-refresh";
import { ErrorNotice } from "./AccessGate";
import { useWorkbenchSummary } from "./WorkbenchTabs";
import { RecommendationComparison, RecommendationRequirements, supportSummary } from "./CareerRequirementsComparison";
import RecommendationCitations from "./RecommendationCitations";
import styles from "./RecommendationResults.module.css";

type Selection = { resumeVersionId: string; projectVersionIds: string[] };

function sameSelection(a: Selection, b: Selection) {
  return a.resumeVersionId === b.resumeVersionId && a.projectVersionIds.length === b.projectVersionIds.length
    && a.projectVersionIds.every((id, index) => id === b.projectVersionIds[index]);
}

// The overview links to the versions actually used. The tab can also include
// skipped projects. Both must open the same ordered response, including ties.
export function selectionSource(selection: Selection, summary: WorkbenchSummary) {
  if (summary.materials && sameSelection(selection, summary.materials)) return "workbench";
  const used = recommendationVersions(summary.recommendation?.materials);
  if (used && sameSelection(selection, used)) return "workbench";
  if (summary.materialsError || summary.recommendationError || summary.recommendation !== undefined) return "selected";
  return "pending";
}

function useRecommendations(selection: Selection, restored: JobRecommendationResult | undefined, paused: boolean) {
  // This view owns its return listener so a custom selection never also
  // requests matching for the workbench's default materials.
  const { summary, retryRecommendations, session } = useWorkbenchSummary({}, !!restored, false);
  const initialSource = selectionSource(selection, summary);
  const source = restored && initialSource === "pending" ? "selected" : initialSource;
  const [failedSnapshot, setFailedSnapshot] = useState<JobRecommendationResult | null>();
  const [revision, setRevision] = useState(0);
  const [custom, setCustom] = useState<{ session: typeof session; result?: JobRecommendationResult; error?: string }>({ session, result: restored });
  // Do not replay the previous account's material IDs or restored response.
  const active = !!session && !session.aborted && (!custom.session || custom.session === session);
  // A retry clears the store error before replacing the old response. Keep
  // the failed snapshot off every reading surface until a new one arrives.
  useEffect(() => {
    if (summary.recommendationError) setFailedSnapshot(summary.recommendation);
  }, [summary.recommendationError, summary.recommendation]);
  useEffect(() => {
    if (!active || source !== "selected" || (restored && !revision)) return;
    let current = true;
    setCustom({ session });
    api.recommendJobs({ resumeVersionId: selection.resumeVersionId, projectVersionIds: selection.projectVersionIds })
      .then(result => { if (current && !session.aborted) setCustom({ session, result }); },
        reason => { if (current && !session.aborted) setCustom({ session, error: workbenchRecommendationError(reason) }); });
    return () => { current = false; };
  }, [selection, source, revision, restored, session, active]);
  useEffect(() => {
    if (paused || !active || source === "pending") return;
    return watchJobReturns(() => {
      if (source === "workbench") void retryRecommendations?.();
      if (source === "selected" || restored) setRevision(n => n + 1);
    }, session);
  }, [paused, session, active, source, restored, retryRecommendations]);
  if (!active) return {};
  if (source === "workbench") return {
    result: summary.recommendationError || (failedSnapshot && summary.recommendation === failedSnapshot)
      ? undefined : failedSnapshot || revision ? summary.recommendation : restored ?? summary.recommendation,
    error: summary.recommendationError, retry: retryRecommendations,
  };
  const current = source === "selected" ? custom : undefined;
  return { result: current?.result, error: current?.error, retry: () => setRevision(n => n + 1) };
}

export function displayRecommendations(result: JobRecommendationResult) {
  return result.recommendations.map(job => ({
    ...job,
    jobTitle: displayJobTitle(job.jobTitle, job.jobId),
    scenario: jobScenario(job.jobTitle, job.jobId),
    companyName: displayJobCompany(job.companyName, job.jobId),
    city: displayFixtureText(job.city),
    requirements: job.requirements?.map(row => ({
      ...row, skill: displayFixtureText(row.skill), text: displayFixtureText(row.text),
    })),
  }));
}

function Support({ job }: { job: JobRecommendation }) {
  const core = job.requirements?.slice(0, 5) ?? [];
  if (!core.length) return <p className={styles.meta}>{supportSummary(job)}</p>;
  const missing = core.filter(row => ["gap", "partial"].includes(row.ruleVerdict));
  const skills = Array.from(new Set(missing.map(row => row.skill).filter(Boolean)));
  const claimed = core.filter(row => row.ruleVerdict === "claimed_only").length;
  const unsupported = core.filter(row => row.ruleVerdict === "unsupported").length;
  const pending = core.filter(row => row.ruleVerdict === "not_evaluated").length;
  const detail = [
    missing.length ? `${skills.length && missing.every(row => row.skill) ? skills.join("、") : missing.length + " 项"} 还需说明` : "",
    claimed ? `${claimed} 项简历提过，项目佐证不足` : "",
    unsupported ? `${unsupported} 项暂未自动识别` : "",
    pending ? `${pending} 项尚未核对` : "",
  ].filter(Boolean).join(" · ");
  return <div>
    <div className={styles.countLine}>
      <span className={core.some(row => row.ruleVerdict === "supported") ? styles.confirmed : undefined}>{supportSummary(job)}</span>
      <span className={styles.bar} aria-hidden="true">{core.map((row, index) =>
        <i key={index} data-verdict={row.ruleVerdict} />)}</span>
    </div>
    {detail && <p className={styles.meta}>{detail}</p>}
  </div>;
}

type Origin = NonNullable<Parameters<typeof jobAnalysisHref>[3]>;
type PlanProps = {
  plan: JobRecommendationResult;
  planOrigin?: Origin;
  planCitations?: (job: JobRecommendation) => ReactNode;
};

type SelectedProps = {
  selection: Selection; workbenchOrigin: string; jobsContext: string; readingPlan?: boolean; historyLoading?: boolean;
  responseRef?: RefObject<JobRecommendationResult | undefined>; restored?: JobRecommendationResult;
  toggleMaterials: ReactNode; materialForm: ReactNode; children: ReactNode;
};

export default function RecommendationResults(props: SelectedProps | PlanProps) {
  if ("plan" in props) return <RecommendationRows result={props.plan} origin={props.planOrigin}
    planCitations={props.planCitations} saved />;
  return <SelectedRecommendations key={JSON.stringify([props.selection.resumeVersionId, ...props.selection.projectVersionIds])} {...props} />;
}

function SelectedRecommendations({ selection, workbenchOrigin, jobsContext, responseRef, restored, ...props }: SelectedProps) {
  const { result, error, retry } = useRecommendations(selection, restored, !!(props.readingPlan || props.historyLoading));
  useEffect(() => { if (responseRef) responseRef.current = result ?? undefined; }, [result, responseRef]);
  return <RecommendationRows {...props} result={result} error={error} retry={retry}
    origin={{ workbenchOrigin, jobsContext, currentRecommendations: true }} />;
}

export function RecommendationRows({ result, origin, saved = false, planCitations, error, retry, toggleMaterials, materialForm,
  children, readingPlan = false, historyLoading = false }: Partial<SelectedProps> & {
  result?: JobRecommendationResult | null; origin?: Origin; saved?: boolean; planCitations?: PlanProps["planCitations"];
  error?: string; retry?: () => void;
}) {
  const [checked, setChecked] = useState<{ result: JobRecommendationResult; reports?: Map<string, string> }>();
  useEffect(() => {
    if (!result || readingPlan) return;
    const controller = new AbortController();
    recommendationReports(result, api, controller.signal).then(
      reports => { if (!controller.signal.aborted) setChecked({ result, reports }); },
      () => { if (!controller.signal.aborted) setChecked({ result }); },
    );
    return () => controller.abort();
  }, [result, readingPlan]);
  const reports = checked?.result === result ? checked?.reports : undefined;
  const jobAnchor = (job: JobRecommendation) => `${saved ? "plan" : "recommendation"}-job-${job.jobId}`;
  const jobs = useMemo(() => result ? displayRecommendations(result) : [], [result]);
  const [sourceJobId, openSources] = useState("");
  const [hash, setHash] = useState("");
  const opener = useRef<{ id: string; y: number } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const active = !readingPlan && jobs.find(job => hash === `#recommendation-requirements-${encodeURIComponent(job.jobId)}`);
  const sources = !readingPlan && jobs.find(job => job.jobId === sourceJobId);
  const titles = new Map<string, JobRecommendation[]>();
  for (const job of jobs) {
    const rows = titles.get(job.jobTitle) ?? [];
    rows.push(job);
    titles.set(job.jobTitle, rows);
  }
  const groups = [...titles.values()].filter(group => group.length > 1);
  const comparing = !readingPlan && groups.find(group => hash === `#recommendation-compare-${encodeURIComponent(group[0].jobId)}`);
  const detail = !!(comparing || active);

  useEffect(() => {
    const navigate = () => {
      openSources("");
      setHash(location.hash);
    };
    navigate();
    window.addEventListener("popstate", navigate);
    window.addEventListener("hashchange", navigate);
    return () => {
      window.removeEventListener("popstate", navigate);
      window.removeEventListener("hashchange", navigate);
    };
  }, []);

  useEffect(() => {
    if (!result || readingPlan) return;
    if (detail) {
      heading.current?.focus({ preventScroll: true });
      // Keep the return action below the sticky header, ahead of the heading.
      returnButton.current?.scrollIntoView({ block: "start" });
      return;
    }
    if (opener.current) {
      const { id, y } = opener.current;
      opener.current = null;
      document.getElementById(id)?.focus({ preventScroll: true });
      window.scrollTo({ top: y });
      return;
    }
    if (saved || !heading.current) return;
    const returning = jobs.find(job => hash === `#recommendation-job-${encodeURIComponent(job.jobId)}`);
    if (returning) {
      const row = document.getElementById(`recommendation-job-${returning.jobId}`);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "center" });
    }
  }, [jobs, hash, detail, result, readingPlan, saved]);

  function readSection(id: string, fragment: string) {
    opener.current = { id, y: window.scrollY };
    history.pushState({ ...history.state, recommendationSection: fragment }, "", fragment);
    setHash(fragment);
  }

  function returnToList() {
    if (opener.current && history.state?.recommendationSection === hash) {
      history.back();
    } else {
      history.replaceState(history.state, "", location.pathname + location.search);
      setHash("");
      heading.current?.focus();
    }
  }

  const used = result && recommendationVersions(result.materials);
  const jobLink = (job: JobRecommendation, entry: "title" | "report" | "detail") => {
    const resume = used?.resumeVersionId ?? "";
    const projects = used?.projectVersionIds ?? [];
    const backHref = recommendationJobReturnHref(job.jobId, resume, projects, origin);
    const reportId = entry === "report" ? reports?.get(job.jobId) : undefined;
    if (entry === "report" && !reportId) return used ? null : <span className={styles.meta}>请先核对材料版本</span>;
    const label = entry === "title" ? job.jobTitle : reportId ? "查看报告" : "查看岗位 →";
    if (historyLoading) return <span aria-disabled="true">{label}</span>;
    const href = reportId ? reportVersionHref(reportId, backHref) : jobAnalysisHref(job.jobId, resume, projects, origin);
    return <Link href={href} className={entry === "title" ? styles.jobLink : undefined}
      aria-label={`${job.companyName} · ${job.jobTitle}，${reportId ? "查看报告" : "查看详情"}`}
      onNavigate={() => { if (backHref) history.replaceState(history.state, "", backHref); }}>{label}</Link>;
  };
  const citations = (job: JobRecommendation) => job.evidence.length > 0
    ? <button type="button" className={styles.sourceButton} aria-haspopup="dialog" disabled={historyLoading}
      aria-label={`${job.companyName} · ${job.jobTitle}，材料引用 ${job.evidence.length} 条`}
      onClick={() => openSources(job.jobId)}>材料引用 {job.evidence.length}<span aria-hidden="true"> ↗</span></button>
    : <span className={styles.meta}>暂无材料引用</span>;
  const skipped = skippedProjectNotice(result?.skippedProjectCount);
  return <>
    {detail && <button ref={returnButton} type="button" className={`${styles.textButton} ${styles.returnButton}`} onClick={returnToList}>← 返回推荐岗位</button>}
    {comparing ? <RecommendationComparison key={comparing[0].jobId} jobs={comparing} citations={citations} heading={heading} />
      : active ? <>
        <header className={styles.heading}>
          <div>
            <h1 ref={heading} tabIndex={-1}>{active.jobTitle}</h1>
            {active.scenario && <span className="status-chip job-scenario">项目场景 · {active.scenario}</span>}
            <p className={styles.meta}>{[active.companyName, active.city, supportSummary(active)].filter(Boolean).join(" · ")}</p>
          </div>
          <div className={styles.actions}>{citations(active)}{jobLink(active, "detail")}</div>
        </header>
        <RecommendationRequirements job={active} />
      </> : <>
        {!readingPlan && (!saved || !!groups.length) && <header className={styles.heading}>
          {!saved && <div>
            <h1 ref={heading} tabIndex={-1}>推荐岗位{result && <span>{jobs.length}</span>}</h1>
            <div className={styles.context}>
              {result && <p className={styles.meta}>基于 {result.materials.filter(item => item.kind === "resume").length} 份简历和 {used?.projectVersionIds.length ?? 0} 个项目版本自动匹配{skipped && ` · ${skipped}`}</p>}
              {toggleMaterials}
            </div>
          </div>}
          {!!groups.length && <div className={styles.actions}>{groups.map(([job]) => {
            const id = `compare-${job.jobId}`;
            return <button id={id} key={job.jobId} type="button" className="btn" disabled={historyLoading}
              onClick={() => readSection(id, `#recommendation-compare-${encodeURIComponent(job.jobId)}`)}>对比 {job.jobTitle} <span aria-hidden="true">　→</span></button>;
          })}</div>}
        </header>}
        {materialForm}
        {!readingPlan && checked && checked.result === result && !reports && <p role="status" className={styles.meta}>暂时无法核对已有报告，仍可前往岗位页确认材料。</p>}
        {!readingPlan && error && <ErrorNotice message={error} retryLabel="重新匹配岗位" retry={retry} />}
        {!readingPlan && !result && !error && <p role="status" className={styles.feedback}>正在匹配推荐岗位…</p>}
        {!readingPlan && result && (!jobs.length ? <p role="status" className={styles.feedback}>当前暂无可推荐的岗位。<Link href="/jobs">去岗位发现</Link></p>
          : <section className={styles.paper} aria-label="当前推荐">
            {jobs.map((job, index) => {
              return <article className={saved ? `${styles.row} scroll-mt-24` : styles.row} key={job.jobId} data-job-id={job.jobId} id={jobAnchor(job)} tabIndex={-1}>
                <div>
                  <h2>{jobLink(job, "title")}</h2>
                  {job.scenario && <span className="status-chip job-scenario">项目场景 · {job.scenario}</span>}
                  <p className={styles.meta}>{[job.companyName, job.city].filter(Boolean).join(" · ")}</p>
                </div>
                <Support job={job} />
                <div className={styles.actions}>
                  {!planCitations && citations(job)}
                  <span className={styles.reportSlot}>{jobLink(job, "report")}</span>
                  <span className={styles.detailHint} aria-hidden="true">查看详情 →</span>
                </div>
                {planCitations && <div className="col-span-full min-w-0">{planCitations(result.recommendations[index])}</div>}
              </article>;
            })}
          </section>)}
        {children}
      </>}
    {sources && result && <RecommendationCitations key={sources.jobId} job={sources} materials={result.materials}
      returnLabel={comparing ? "返回岗位对比" : active ? "返回岗位要求" : "返回推荐岗位"} close={() => openSources("")} />}
  </>;
}
