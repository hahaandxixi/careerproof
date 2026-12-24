"use client";

import { applicantGuidance } from "@/lib/applicant-guidance";
import { matchingOutcome } from "@/lib/matching-funnel";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useOpenJobs } from "@/lib/use-open-jobs";
import { api, currentSessionSignal, errorMessage, request, type ProjectHistory, type ResumeHistory } from "@/lib/api/client";
import type { JobRecommendation, JobRecommendationResult } from "@/lib/api/domain";
import { skippedProjectNotice, workbenchMaterials, workbenchRecommendationError } from "@/lib/applicant-workbench";
import { displayFixtureText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { jobAnalysisHref, resolveInitialMaterialSelection, unavailableRequestedMaterials } from "@/lib/recommendation-selection";
import { WORKBENCH_RECOMMENDATIONS } from "@/lib/report-navigation";
import { ErrorNotice } from "./AccessGate";
import MatchMaterialSelect, { type MaterialSelection } from "./MatchMaterialSelect";
import styles from "./MatchedJobs.module.css";

type Results = JobRecommendationResult & {
  scannedCount?: number;
  skippedProjects?: { projectVersionId: string; reason: string }[];
};

function projectPreviewNote(result: Results) {
  const count = result.scannedCount;
  if (count && (count >= 100 || result.recommendations.length === 5)) {
    return `已核对 ${count} 个在招岗位，最多推荐 5 个。选好岗位后，再用简历核对要求。`;
  }
  return "先用项目看看方向。选好岗位后，再用简历核对具体要求。";
}

type Intent = { desiredRole?: string; desiredCity?: string };
const lastMatch = new WeakMap<AbortSignal, {selectionKey: string; preferences: Intent; result: Results}>();

const EMPTY_PROJECT_IDS: string[] = [];
const UNAVAILABLE_SELECTION = "链接中的部分材料版本不可用或不属于当前账号，已移除不可用版本；请确认下方选择。";

export function displayGap(gap: string) {
  return applicantGuidance(displayFixtureText(gap))
    .replace(/[。；]?\s*[：:]?\s*当前仅见简历声明，缺少可定位项目证据[。；]?$/u, "（简历中提到，可补充相关经历）")
    .trim();
}

export function firstJobReason(job: JobRecommendation, skills: string) {
  const facts: string[] = [];
  if (!job.assessedCount) return "暂未核对";
  if (job.partialCount == null) return `${job.supportedCount} 项有完整或部分依据`;
  const partial = job.partialCount;
  const claimed = job.claimedCount ?? 0;
  if (skills) facts.push(skills);
  if (job.supportedCount > 0) facts.push(`${job.supportedCount}/${job.requirementCount} 项要求在作品里有依据`);
  if (partial > 0) facts.push(`${partial} 项还需补充`);
  if (claimed > 0) facts.push(`${claimed} 项只在简历里提到`);
  if (!facts.length) {
    facts.push(job.assessedCount > 0
      ? `已核对 ${job.assessedCount}/${job.requirementCount} 项要求，暂未找到相关作品`
      : "暂未自动识别，请打开岗位查看要求");
  } else if (job.assessedCount > 0 && job.assessedCount < job.requirementCount) {
    facts.push(`已核对 ${job.assessedCount}/${job.requirementCount} 项要求`);
  }
  return `推荐理由　${facts.join(" · ")}`;
}

/** 工作台只突出一条理由，完整匹配明细按需查看。 */
export function shortJobReason(job: JobRecommendation) {
  if (!job.assessedCount) return "暂未核对";
  if (job.partialCount == null) return `${job.supportedCount} 项有完整或部分依据`;
  const partial = job.partialCount;
  if (partial === 0 && (job.claimedCount ?? 0) === 0 && job.supportedCount > 0) {
    return `${job.supportedCount}/${job.requirementCount} 项要求有作品依据`;
  }
  const skill = job.matchedSkills.find(Boolean);
  if (skill) return `技能匹配　${displayFixtureText(skill)}`;
  return job.assessedCount > 0 ? "已核对要求，暂未找到作品依据" : "已按你的材料比对岗位要求";
}

function MatchSummary({ job }: { job: JobRecommendation }) {
  const { requirementCount, assessedCount, supportedCount, partialCount, claimedCount } = job;
  const coverage = `共 ${requirementCount} 项要求，` + (assessedCount ? `已核对 ${assessedCount} 项` : "暂未核对");
  // Earlier results counted partially supported requirements as supported.
  const evidence = partialCount == null ? "完整或部分依据" : "作品依据";
  const summary = assessedCount ? `${coverage}，${supportedCount} 项有${evidence}` : coverage;
  const missing = [
    partialCount && `${partialCount} 项还需补充`,
    claimedCount && `${claimedCount} 项只在简历里提到`,
  ].filter(Boolean).join(" · ");
  const gap = job.gaps[0] && displayGap(job.gaps[0]);
  const reason = shortJobReason(job);
  if (!assessedCount || (!missing && !gap && assessedCount === requirementCount)) return <p className={styles.reason}>{reason}</p>;
  return <details className={styles.matchDetails}>
    <summary>{reason}<span>匹配详情</span></summary>
    <p>{summary}</p>
    {missing && <p>{missing}</p>}
    {gap && <p className={styles.gap}>{gap}</p>}
  </details>;
}

export function MatchedJobs({ result, workbenchOrigin, jobsContext = "", compact = false }: {
  result: Results;
  compact?: boolean;
  workbenchOrigin?: string;
  jobsContext?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const resume = result.materials.find(item => item.kind === "resume");
  const projects = result.materials.filter(item => item.kind === "project").map(item => item.id);
  const skipped = skippedProjectNotice(result.skippedProjectCount);
  const {rows: jobs, error: checkFailed} = useOpenJobs(result.recommendations);
  useEffect(() => {
    matchingOutcome(result.materials.map(item => item.id), jobs.length);
  }, [result, jobs.length]);
  // Workbench callers keep returning to the workbench. The recommendations
  // route passes its own origin (possibly empty) so job detail returns here.
  const origin = workbenchOrigin === undefined
    ? { workbenchOrigin: `/applications#${WORKBENCH_RECOMMENDATIONS}` }
    : workbenchOrigin
      ? { workbenchOrigin }
      : { currentRecommendations: true };
  const linkOrigin = { ...origin, jobsContext };
  const shown = expanded ? jobs : jobs.slice(0, 3);
  return <>
    {skipped && <p className={styles.note}>{skipped}</p>}
    {result.skippedProjects?.map(item => <p className={styles.note} key={item.projectVersionId}>{displayFixtureText(item.reason)}</p>)}
    {checkFailed ? <p role="alert">暂时无法核对在招状态，请刷新重试。</p> : !jobs.length ? <>
      <p className={styles.empty}>暂时没找到合适的岗位。<Link className="action-link" href="/jobs">看看所有岗位</Link></p>
      {result.summary && !result.recommendations.length && <p className={styles.note}>{displayFixtureText(result.summary)}</p>}
    </> : <ol className={styles.list} data-compact={compact || undefined}>
      {shown.map((job, index) => {
        const title = displayJobTitle(job.jobTitle, job.jobId);
        const href = jobAnalysisHref(job.jobId, resume?.id ?? "", projects, linkOrigin);
        const skills = job.matchedSkills.slice(0, 4).map(skill => displayFixtureText(skill)).join("、");
        const first = index === 0;
        const primary = first && !compact;
        const action = primary ? (resume ? "查看岗位要求" : "查看岗位，选择简历") : "查看岗位";
        return <li key={job.jobId} id={`recommendation-job-${job.jobId}`} tabIndex={-1}>
          <div className={styles.info}>
            <h3>{title}{compact && first && job.priority === "high" && <span className={styles.priority}>优先推荐</span>}</h3>
            <p className={styles.company}>{[displayJobCompany(job.companyName, job.jobId), job.city, compact && skills].filter(Boolean).join(" · ")}</p>
            {job.matchReasons?.length ? <p className={styles.reason}>{job.matchReasons.join(" · ")}</p> : compact ? first && <MatchSummary job={job} /> : first ? <p className={styles.reason}>{firstJobReason(job, skills)}</p> : <>
              {skills && <p className={styles.reason}>相关技能　{skills}</p>}
              {job.supportedCount > 0 && <p>有作品依据的要求　{job.supportedCount} / {job.requirementCount} 项</p>}
            </>}
            {!compact && result.rankingSource !== "ai" && job.gaps[0] && <p className={styles.gap}>还需说明　{displayGap(job.gaps[0])}</p>}
          </div>
          <Link href={href} className={styles.open} data-primary={primary || undefined}
            aria-label={`${action} · ${title}`}>{action}<span aria-hidden="true"> →</span></Link>
        </li>;
      })}
    </ol>}
    {!compact && jobs.length > 3 && <button type="button" className={styles.more} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起更多岗位" : `查看其余 ${jobs.length - 3} 个岗位`}
    </button>}
  </>;
}

function UploadMatches({ resume = "", projects = EMPTY_PROJECT_IDS, compact = false, pending }: {
  resume?: string;
  projects?: string[];
  compact?: boolean;
  pending?: ReactNode;
}) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Results>();
  const [error, setError] = useState("");
  const payload = JSON.stringify({ ...(resume && { resumeVersionId: resume }), projectVersionIds: projects });
  useEffect(() => {
    const controller = new AbortController();
    const endpoint = resume ? "/job-recommendations" : "/project-job-previews";
    void request<Results>(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: controller.signal,
    }).then(data => {
      if (!controller.signal.aborted) setResult(data);
    }, reason => {
      if (!controller.signal.aborted) {
        matchingOutcome([resume, ...JSON.parse(payload).projectVersionIds], null);
        setError(workbenchRecommendationError(reason));
      }
    });
    return () => controller.abort();
  }, [resume, payload, revision]);

  const contents = error ? <ErrorNotice message={error} retry={() => { setError(""); setRevision(value => value + 1); }} />
    : !result ? pending ?? <p role="status" className={styles.note}>正在对照已发布的岗位…</p>
    : compact ? <MatchedJobs result={result} compact />
    : <>
      <p className={styles.note}>{result.materials.map(item => displayMaterialTitle(item.title, item.id)).join("、")} · 本次匹配不会投递材料</p>
      {!resume && <p className={styles.note}>{projectPreviewNote(result)}</p>}
      <MatchedJobs result={result} />
    </>;
  if (compact) return contents;
  return <section className={styles.result} aria-labelledby="matching-title">
    <div className={styles.heading}>
      <h1 id="matching-title" className="page-title">匹配岗位</h1>
      <Link className="action-link" href="/portfolio?match=1">换一份材料</Link>
    </div>
    {contents}
    <Link className="action-link" href="/applications">返回工作台</Link>
  </section>;
}

function EmptyMaterialState({ resumes, projects, explicitSelection }: {
  resumes: ResumeHistory[];
  projects: ProjectHistory[];
  explicitSelection: boolean;
}) {
  const ready = workbenchMaterials(resumes, projects);
  if (ready.readyCount > 0) return <p className={styles.empty}>
    {explicitSelection ? "链接中没有可用的材料版本，请在上方重新选择。" : "当前还没有选中要参考的材料版本，请在上方选择。"}
    <Link className="action-link" href="/portfolio">查看我的材料</Link>
  </p>;
  if (ready.total > 0) return <p className={styles.empty}>
    材料还在解析中，完成后这里才能对照岗位。<Link className="action-link" href="/portfolio">查看处理进度</Link>
  </p>;
  return <p className={styles.empty}>
    还没有可用于匹配的材料。<Link className="action-link" href="/portfolio">去上传材料</Link>
  </p>;
}

export function RecommendationsEntry({ explicitSelection = false, fromUpload = false, initialResumeVersionId = "", initialProjectVersionIds = EMPTY_PROJECT_IDS, jobsContext = "", workbenchOrigin = "" }: {
  explicitSelection?: boolean;
  fromUpload?: boolean;
  initialResumeVersionId?: string;
  initialProjectVersionIds?: string[];
  jobsContext?: string;
  workbenchOrigin?: string;
}) {
  const initialKey = JSON.stringify([explicitSelection, initialResumeVersionId, initialProjectVersionIds]);
  const [revision, setRevision] = useState(0);
  const [materials, setMaterials] = useState<{ resumes: ResumeHistory[]; projects: ProjectHistory[] } | null>(null);
  const [loadingMaterials, setLoadingMaterials] = useState(true);
  const [materialsError, setMaterialsError] = useState("");
  const [selection, setSelection] = useState<MaterialSelection | null>(null);
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<Results>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [resultRevision, setResultRevision] = useState(0);
  const recommendOnce = useRef(false);
  const [preferences,setPreferences] = useState<Intent>({});
  const returning = useRef(true);
  const intent = useRef<Intent>({});
  const selectionKey = selection ? JSON.stringify([selection.resumeVersionId, selection.projectVersionIds]) : "";

  useEffect(() => {
    const [explicit, initialResume, initialProjects] = JSON.parse(initialKey) as [boolean, string, string[]];
    const controller = new AbortController();
    setLoadingMaterials(true);
    setMaterialsError("");
    setMaterials(null);
    setSelection(null);
    setNotice("");
    setResult(undefined);
    setError("");
    setLoading(false);
    Promise.all([api.listResumes(), api.listProjects()]).then(([resumeRows, projectRows]) => {
      if (controller.signal.aborted) return;
      setMaterials({ resumes: resumeRows, projects: projectRows });
      if (explicit) {
        const completedResumes = resumeRows.filter(resume => !resume.isArchived)
          .flatMap(resume => resume.versions.filter(version => version.status === "completed").map(version => version.id));
        const completedProjects = projectRows.filter(project => !project.isArchived)
          .flatMap(project => project.versions.filter(version => version.status === "completed").map(version => version.id));
        const next = resolveInitialMaterialSelection(completedResumes, completedProjects, initialResume, initialProjects);
        const missing = unavailableRequestedMaterials(next, initialResume, initialProjects);
        if (fromUpload && !missing.length && next.projectVersionIds.length <= 1) {
          const defaults = workbenchMaterials(resumeRows, projectRows);
          const uploaded = projectRows.find(row => row.versions.some(v => v.id === next.projectVersionIds[0]));
          const extra = defaults.projectVersionIds.filter(id => !uploaded?.versions.some(v => v.id === id));
          setSelection({
            resumeVersionId: next.resumeVersionId || defaults.resumeVersionId,
            projectVersionIds: [...next.projectVersionIds, ...extra].slice(0, 5),
          });
        } else {
          setSelection(next);
        }
        if (missing.length) setNotice(UNAVAILABLE_SELECTION);
      } else {
        const latest = workbenchMaterials(resumeRows, projectRows);
        setSelection({ resumeVersionId: latest.resumeVersionId, projectVersionIds: latest.projectVersionIds });
      }
      setLoadingMaterials(false);
    }, reason => {
      if (controller.signal.aborted) return;
      setMaterialsError(displayFixtureText(errorMessage(reason)));
      setLoadingMaterials(false);
    });
    return () => controller.abort();
  }, [revision, initialKey, fromUpload]);

  useEffect(() => {
    if (!selection) return;
    const hasResume = Boolean(selection.resumeVersionId);
    const hasProjects = selection.projectVersionIds.length > 0;
    if (!hasResume && !hasProjects) {
      setResult(undefined);
      setError("");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setResult(undefined);
    setError("");
    setLoading(true);
    const session = currentSessionSignal();
    const prior = returning.current && !recommendOnce.current && !fromUpload
      && window.location.hash.startsWith("#recommendation-job-") ? lastMatch.get(session) : undefined;
    returning.current = false;
    if (prior && prior.selectionKey === selectionKey) {
      intent.current = prior.preferences;
      setPreferences(prior.preferences);
      setResult(prior.result);
      setLoading(false);
      return;
    }
    const preferences = intent.current;
    const endpoint = hasResume ? "/job-recommendations" : "/project-job-previews";
    const consent = recommendOnce.current;
    recommendOnce.current = false;
    const body = JSON.stringify({
      ...(hasResume ? { resumeVersionId: selection.resumeVersionId, ...preferences } : {}),
      ...(hasResume && consent ? {recommendationAiConsent:true} : {}),
      projectVersionIds: selection.projectVersionIds,
    });
    void request<Results>(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body, signal: controller.signal,
    }).then(data => {
      if (controller.signal.aborted) return;
      if (!session.aborted) lastMatch.set(session, { selectionKey, preferences, result: data });
      setResult(data);
      setLoading(false);
    }, reason => {
      if (controller.signal.aborted) return;
      matchingOutcome([selection.resumeVersionId, ...selection.projectVersionIds], null);
      setError(workbenchRecommendationError(reason));
      setLoading(false);
    });
    return () => controller.abort();
  }, [selection, resultRevision, fromUpload, selectionKey]);

  useEffect(() => {
    if (!result || typeof window === "undefined" || typeof document === "undefined") return;
    const hash = window.location.hash;
    if (!hash.startsWith("#recommendation-job-")) return;
    let id: string;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch {
      return;
    }
    const row = document.getElementById(id);
    if (!row) return;
    row.scrollIntoView?.({ block: "start" });
    (row as HTMLElement).focus?.({ preventScroll: true });
  }, [result]);

  function changeSelection(next: MaterialSelection) {
    setSelection(next);
    setNotice("");
    setResult(undefined);
    setError("");
    setLoading(true);
    if (typeof window !== "undefined") {
      try {
        const query = new URLSearchParams(window.location.search);
        query.delete("match");
        query.delete("resumeVersionId");
        query.delete("projectVersionId");
        if (next.resumeVersionId || !next.projectVersionIds.length) query.set("resumeVersionId", next.resumeVersionId);
        next.projectVersionIds.slice(0, 10).forEach(id => query.append("projectVersionId", id));
        window.history.replaceState(window.history.state, "", `/recommendations${query.size ? `?${query}` : ""}${window.location.hash}`);
      } catch {
        // URL synchronisation is optional; the selected versions still apply.
      }
    }
  }

  const activeSelection = selection ?? {
    resumeVersionId: initialResumeVersionId,
    projectVersionIds: initialProjectVersionIds,
  };
  const planQuery = new URLSearchParams({ plan: "1" });
  if (activeSelection.resumeVersionId || (selection && !selection.projectVersionIds.length)) {
    planQuery.set("resumeVersionId", activeSelection.resumeVersionId);
  }
  activeSelection.projectVersionIds.slice(0, 10).forEach(id => planQuery.append("projectVersionId", id));
  if (jobsContext) planQuery.set("jobsContext", jobsContext);
  if (workbenchOrigin) planQuery.set("from", workbenchOrigin);
  const planHref = `/recommendations?${planQuery}`;
  const emptySelection = !selection || (!selection.resumeVersionId && !selection.projectVersionIds.length);

  const contents = loadingMaterials
    ? <p role="status" className={styles.note}>正在读取你的材料…</p>
    : materialsError
      ? <ErrorNotice message={materialsError} retry={() => { setMaterialsError(""); setLoadingMaterials(true); setRevision(value => value + 1); }} retryLabel="重新加载材料" />
      : !materials
        ? <p role="status" className={styles.note}>正在读取你的材料…</p>
        : <>
          {notice && <p role="alert" className={styles.notice}>{notice}</p>}
          <div className={styles.materialBar}>
            <MatchMaterialSelect resumes={materials.resumes} projects={materials.projects}
              resumeVersionId={selection?.resumeVersionId ?? ""}
              projectVersionIds={selection?.projectVersionIds ?? EMPTY_PROJECT_IDS}
              onChange={changeSelection} />
          </div>
          {selection?.resumeVersionId && <form className="my-4 flex flex-wrap items-end gap-3 text-sm"
            onSubmit={e => {
              e.preventDefault();
              const submitter = (e.nativeEvent as SubmitEvent).submitter;
              const ai = submitter?.getAttribute("value") === "ai";
              if (ai && !window.confirm("允许 DeepSeek 根据脱敏简历、专业、岗位和城市意向及招聘要求推荐岗位？不发送作品。脱敏可能遗漏个人信息。")) return;
              recommendOnce.current = ai;
              const data = new FormData(e.currentTarget);
              setResultRevision(n => n + 1);
              intent.current = {desiredRole:String(data.get("role") ?? "").trim(),desiredCity:String(data.get("city") ?? "").trim()};
              setPreferences(intent.current);
            }}>
            <label>意向岗位<input className="field mt-1" name="role" defaultValue={preferences.desiredRole} maxLength={60} placeholder="如数据分析师" /></label>
            <label>工作城市<input className="field mt-1" name="city" defaultValue={preferences.desiredCity} maxLength={40} placeholder="如广州" /></label>
            <button className="btn" type="submit" value="ai" disabled={loading}>AI 推荐</button>
            <button className="btn-secondary" type="submit" disabled={loading}>站内匹配</button>
          </form>}
          {emptySelection
            ? <EmptyMaterialState resumes={materials.resumes} projects={materials.projects} explicitSelection={explicitSelection} />
            : error
              ? <ErrorNotice message={error} retry={() => { setResult(undefined); setError(""); setLoading(true); setResultRevision(value => value + 1); }} retryLabel="重试匹配" />
              : loading || !result
                ? <p role="status" className={styles.note}>正在对照已发布的岗位…</p>
                : <>
                  <p className={styles.note}>
                    {selection?.resumeVersionId && (result.rankingSource === "ai" ? "DeepSeek 推荐 · " : result.rankingSource === "fallback" ? "AI 暂不可用，已显示站内匹配 · " : "站内匹配 · ")}
                    {result.materials.map(item => displayMaterialTitle(item.title, item.id)).filter(Boolean).join("、")}
                    {result.materials.length ? " · " : ""}本次匹配不会投递材料
                  </p>
                  {!selection?.resumeVersionId && <p className={styles.note}>{projectPreviewNote(result)}</p>}
                  <MatchedJobs key={selectionKey} result={result} workbenchOrigin={workbenchOrigin} jobsContext={jobsContext} />
                </>}
        </>;

  return <section className={styles.result} aria-labelledby="matching-title">
    <div className={styles.heading}>
      <div>
        <h1 id="matching-title" className="page-title">匹配岗位</h1>
        <p className={styles.entryNote}>根据求职意向、专业和已选材料推荐。</p>
      </div>
    </div>
    {contents}
    <p className={styles.entryNote}><Link className="action-link" href={planHref}>查看职业规划</Link></p>
  </section>;
}

export type MatchesForUploadProps = {
  pending?: ReactNode;
  auto?: boolean;
  explicitSelection?: boolean;
  fromUpload?: boolean;
  resume?: string;
  projects?: string[];
  compact?: boolean;
  jobsContext?: string;
  workbenchOrigin?: string;
};

export default function MatchesForUpload({
  pending,
  auto = false,
  explicitSelection = false,
  fromUpload = false,
  resume = "",
  projects = EMPTY_PROJECT_IDS,
  compact = false,
  jobsContext = "",
  workbenchOrigin = "",
}: MatchesForUploadProps) {
  if (auto) {
    return <RecommendationsEntry fromUpload={fromUpload} explicitSelection={explicitSelection} initialResumeVersionId={resume}
      initialProjectVersionIds={projects} jobsContext={jobsContext} workbenchOrigin={workbenchOrigin} />;
  }
  return <UploadMatches resume={resume} projects={projects} compact={compact} pending={pending} />;
}
