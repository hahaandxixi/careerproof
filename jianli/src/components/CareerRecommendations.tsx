"use client";
import { useOpenJobs } from "@/lib/use-open-jobs";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type ProjectHistory, type ResumeHistory } from "@/lib/api/client";
import {
  CATEGORY_LABELS,
  type CareerPlanResult,
  type JobRecommendation,
} from "@/lib/api/domain";
import { resolveInitialMaterialSelection } from "@/lib/recommendation-selection";
import { careerComparisonText, careerPlanConfigurationBlocked, careerPlanDisplayIdentity, careerPlanFailureMessage, careerPlanRecommendations, visibleCareerChanges } from "@/lib/career-plan-display";
import { ErrorNotice } from "./AccessGate";
import ConsentField from "./ConsentField";
import { useAuth } from "./AuthProvider";
import ProjectVersionPicker from "./ProjectVersionPicker";
import ResumeVersionPicker from "./ResumeVersionPicker";
import { citationPath, citationScope, UUID } from "./RecommendationCitations";
import { workbenchMaterials } from "@/lib/applicant-workbench";
import { displayFixtureText } from "@/lib/demo-display-identity.js";
import CareerRequirementsComparison from "./CareerRequirementsComparison";
import RecommendationResults from "./RecommendationResults";
import { useRecommendationFileReturn, type RecommendationOpener } from "./WorkbenchTabs";
import EvidenceSnippet from "./EvidenceSnippet";
import styles from "./RecommendationResults.module.css";
import { useTaskStream } from "@/lib/hooks/useTaskStream";

async function readTaskPlan(taskId: string) {
  const task = await api.getAnalysisTask(taskId);
  if (task.id !== taskId || task.resultId !== taskId || task.taskType !== "career_plan" ||
    task.status !== "completed" || task.reportId) return null;
  const result = await api.getCareerPlan(taskId);
  return result && (result.planId === null || result.planId === taskId) ? result : null;
}

// Older snapshots may contain code-verification assignments instead of study advice.
function careerText(value?: string | null) {
  const text = value?.trim() ?? "";
  return /人工核对|补证|模拟面试|(?:核查|核对|查看|检查|定位|标注|列出|复查|编写|提交|补充|补交|上传|提供|整理|记录|运行|执行)[^。！？\n]{0,24}(?:代码|源码|行号|文件|材料|证明|证据|截图|报告|记录|日志|脚本|接口|测试|用例|输出|实现)|(?:查看|检查|打开|定位|核对)[^。！？\n]{0,30}\.(?:py|tsx?|js|sql)\b/i.test(text)
    ? "" : text;
}

type Advice = NonNullable<CareerPlanResult["aiPlan"]>["advice"][number];

function studyNext(advice: Advice, job: JobRecommendation) {
  if (!advice.taskPlan) return careerText(advice.nextTask);
  const skill = job.requirements?.find(row => row.skill.trim() && ["partial", "gap", "claimed_only"].includes(row.ruleVerdict))?.skill;
  return skill ? "岗位中可继续了解的技能 · " + skill : "";
}

const EMPTY_PROJECT_IDS: string[] = [];
const UNAVAILABLE_SELECTION = "链接中的部分材料版本不可用或不属于当前账号，请重新选择并核对版本。";

function completedVersions(rows: (ResumeHistory | ProjectHistory)[]) {
  return rows.flatMap(row => row.versions.filter(version => version.status === "completed").map(version => version.id));
}

function fileSource(evidence: JobRecommendation["evidence"][number]) {
  return JSON.stringify([evidence.projectVersionId, evidence.projectFileId, evidence.lineStart, evidence.lineEnd]);
}

function materialPickers() {
  return Array.from(document.getElementById("career-material-form")?.querySelectorAll<HTMLDetailsElement>("details.rec-picker") ?? []);
}

function jobAdvice(jobId: string) {
  return document.getElementById(`plan-job-${jobId}`)?.querySelector<HTMLDetailsElement>("[data-plan-advice] details");
}

function isAbortError(reason: unknown): boolean {
  return !!reason && typeof reason === "object" && (reason as { name?: unknown }).name === "AbortError";
}

function asyncEndpointUnavailable(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  const status = (reason as { status?: unknown }).status;
  return status === 404 || status === 405;
}

function newIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch { /* Fall through to a per-attempt key. */ }
  return `career-plan-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function CareerRecommendations({ initialResumeVersionId = "", initialProjectVersionIds = EMPTY_PROJECT_IDS, jobsContext = "", workbenchOrigin = "" }: {
  initialResumeVersionId?: string;
  initialProjectVersionIds?: string[];
  jobsContext?: string;
  workbenchOrigin?: string;
}) {
  const { user } = useAuth();
  const query = useSearchParams();
  const resultKey = [query.getAll("returnPlan"), query.getAll("returnTask")];
  return <CareerPlanWorkspace key={JSON.stringify([user?.id, initialResumeVersionId, initialProjectVersionIds, resultKey])}
    initialResumeVersionId={initialResumeVersionId} initialProjectVersionIds={initialProjectVersionIds} jobsContext={jobsContext} workbenchOrigin={workbenchOrigin} />;
}

function CareerPlanWorkspace({ initialResumeVersionId, initialProjectVersionIds, jobsContext, workbenchOrigin }: {
  initialResumeVersionId: string;
  initialProjectVersionIds: string[];
  jobsContext: string;
  workbenchOrigin: string;
}) {
  const searchParams = useSearchParams();
  const restoring = searchParams.has("returnPlan") || searchParams.has("returnTask");
  const explicitSelection = searchParams.has("resumeVersionId") || searchParams.has("projectVersionId");
  const { incoming, remember } = useRecommendationFileReturn();
  const [resumes, setResumes] = useState<ResumeHistory[]>([]);
  const [projects, setProjects] = useState<ProjectHistory[]>([]);
  const [selectedResume, setResumeVersionId] = useState<string | null>(null);
  const [selectedProjects, setProjectVersionIds] = useState<string[] | null>(null);
  const resumeVersionId = selectedResume ?? "";
  const projectVersionIds = selectedProjects ?? EMPTY_PROJECT_IDS;
  const [loaded, setResult] = useState<{ value: CareerPlanResult; taskId?: string } | null>(null);
  const savedResult = loaded?.value;
  const temporaryTaskId = savedResult?.planId === null ? loaded?.taskId : undefined;
  const [resultKind, setResultKind] = useState<"current" | "history">("current");
  const [expandedCandidates, setExpandedCandidates] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [readingCitation, setReadingCitation] = useState("");
  const [fragmentRevision, refreshFragment] = useState(0);
  const [historyRequest, setHistoryRequest] = useState<{
    planId?: string; taskId?: string; opener?: RecommendationOpener;
  } | null>(null);
  // Only a return to the same saved job, file and line range may restore its view.
  const restored = useMemo(() => {
    if (!incoming || savedResult?.planId !== incoming.planId || historyRequest?.planId !== incoming.planId) return;
    const job = savedResult.recommendations.find(item => item.jobId === incoming.jobId);
    if (job?.evidence.some(item => (item.citationId ?? "") === incoming.citationId &&
      fileSource(item) === incoming.source && citationPath(item, savedResult.materials) !== null)) return incoming;
  }, [incoming, savedResult, historyRequest]);
  const opener = historyRequest?.opener ?? restored?.opener;
  const historyOpener = useRef<HTMLButtonElement>(null);
  const previousPlanLink = useRef<HTMLAnchorElement>(null);
  const [historyLink, setHistoryLink] = useState<{ before?: string; id: string | null } | null>(null);
  const [linkError, setLinkError] = useState(false);
  const [linkRetry, setLinkRetry] = useState(0);
  const returnPosition = useRef<RecommendationOpener | null>(null);
  const savedPlanHeading = useRef<HTMLHeadingElement>(null);
  const [historyError, setHistoryError] = useState("");
  const [historyNotice, setHistoryNotice] = useState("");
  const [externalAiConsent, setExternalAiConsent] = useState(false);
  const [loading, setLoading] = useState(true);
  const [materialsRead, setMaterialsRead] = useState({ resumes: false, projects: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorSource, setErrorSource] = useState<"materials" | "generation">("materials");
  const [selectionNotice, setSelectionNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [configurationStatus, setConfigurationStatus] = useState("");
  const [waitingTaskId, setWaitingTaskId] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [waitingNotice, setWaitingNotice] = useState("");
  const abortController = useRef<AbortController | null>(null);
  const stream = useTaskStream(waitingTaskId);
  const streamTask = stream.task?.id === waitingTaskId ? stream.task : null;
  // Completion events omit resultId. Career plan task results are also readable by task ID.
  const completedResultId = streamTask?.status === "completed" ? streamTask.resultId || waitingTaskId : null;
  const failedTaskMessage = streamTask?.status === "failed" || streamTask?.status === "cancelled"
    ? streamTask.errorMessage || "职业规划生成未完成，请稍后重试。"
    : null;

  useEffect(() => {
    let current = true;
    setLoading(true); setError(""); setErrorSource("materials"); setSelectionNotice("");
    setConfigurationStatus("");
    Promise.allSettled([api.listResumes(), api.listProjects()]).then(([resumeRead, projectRead]) => {
      if (!current) return;
      const resumesAvailable = resumeRead.status === "fulfilled";
      const projectsAvailable = projectRead.status === "fulfilled";
      const resumeRows = resumesAvailable ? resumeRead.value : [];
      const projectRows = projectsAvailable ? projectRead.value : [];
      setMaterialsRead({ resumes: resumesAvailable, projects: projectsAvailable });
      setResumes(resumeRows); setProjects(projectRows);
      const resumeIds = completedVersions(resumeRows);
      const projectIds = completedVersions(projectRows);
      const selection = !initialResumeVersionId && !initialProjectVersionIds.length && !restoring && !explicitSelection
        ? workbenchMaterials(resumeRows, projectRows)
        : resolveInitialMaterialSelection(resumeIds, projectIds, initialResumeVersionId, initialProjectVersionIds);
      if (resumesAvailable) setResumeVersionId(current => current === null ? selection.resumeVersionId : resumeIds.includes(current) ? current : "");
      if (projectsAvailable) setProjectVersionIds(current => current?.filter(id => projectIds.includes(id)) ?? selection.projectVersionIds);
      if ((resumesAvailable && initialResumeVersionId && selection.resumeVersionId !== initialResumeVersionId)
        || (projectsAvailable && initialProjectVersionIds.some(id => !selection.projectVersionIds.includes(id)))) {
        setSelectionNotice(UNAVAILABLE_SELECTION);
      }
      if (!resumesAvailable) setError(errorMessage(resumeRead.reason));
      else if (!projectsAvailable) setError(errorMessage(projectRead.reason));
      setLoading(false);
    });
    return () => { current = false; };
  }, [revision, initialResumeVersionId, initialProjectVersionIds, restoring, explicitSelection]);

  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const plans = query.getAll("returnPlan");
    const tasks = query.getAll("returnTask");
    if (plans.length + tasks.length > 1 || (tasks.length && !UUID.test(tasks[0]))) {
      setHistoryNotice("无法确认这条引用来自哪次推荐，请从原任务重新打开。");
    } else if (tasks.length) setHistoryRequest({ taskId: tasks[0] });
    else if (plans[0]) setHistoryRequest({ planId: plans[0] });
  }, []);

  useEffect(() => {
    if (!historyRequest) return;
    const { planId, taskId } = historyRequest;
    if (!taskId && !planId) return;
    let current = true;
    setHistoryLoading(true);
    setHistoryError("");
    setHistoryNotice("");
    const request = taskId ? readTaskPlan(taskId) : api.getCareerPlan(planId!);
    void request.then(saved => {
      if (!current) return;
      if (saved) {
        if (planId && saved.planId !== planId) {
          setHistoryNotice("原规划不是当前保存的最新规划，无法恢复该引用。");
          return;
        }
        setReadingCitation("");
        setResult({ value: saved, taskId });
        setResultKind(saved.planId ? "history" : "current");
        setExpandedCandidates(false);
        setExternalAiConsent(false);
      } else {
        setHistoryNotice(taskId ? "暂时无法恢复这次推荐，请检查原任务。" : "暂无保存的职业规划。");
      }
    }).catch(reason => {
      if (current) setHistoryError(errorMessage(reason));
    }).finally(() => {
      if (current) setHistoryLoading(false);
    });
    return () => { current = false; };
  }, [historyRequest]);

  useLayoutEffect(() => {
    if (savedResult && !historyLoading && (!historyRequest || historyRequest.opener)) {
      window.scrollTo({ top: 0 });
      savedPlanHeading.current?.focus({ preventScroll: true });
    } else if (!savedResult && returnPosition.current) {
      const { picker, y } = returnPosition.current;
      const expanded = picker !== undefined && picker >= 0 && materialPickers()[picker];
      if (expanded) expanded.open = true;
      window.scrollTo({ top: y });
      returnPosition.current = null;
      historyOpener.current?.focus({ preventScroll: true });
    }
  }, [historyRequest, historyLoading, savedResult]);

  const failed = !!savedResult && (savedResult.aiStatus === "model_output_schema_invalid" || savedResult.aiFallbackUsed);
  const before = failed ? savedResult.planId ?? temporaryTaskId : undefined;
  const findHistory = !busy && (failed || (!savedResult && (!historyRequest || historyRequest.opener) && !restoring));
  const validId = historyLink?.before === before ? historyLink?.id : null;
  useEffect(() => {
    if (!findHistory) return;
    let active = true;
    setLinkError(false);
    api.lastValidCareerPlanId(before).then(id => {
      if (active) setHistoryLink({ before, id });
    }, () => {
      if (active) { setHistoryLink({ before, id: null }); setLinkError(true); }
    });
    return () => { active = false; };
  }, [before, findHistory, linkRetry]);

  // The previous plan opens as a separate document. Consume the marker on
  // this entry once, including when the browser restores the cached document.
  useLayoutEffect(() => {
    if (!savedResult || historyLoading || (failed && (!historyLink || historyLink.before !== before))) return;
    const restoreLink = () => {
      const { previousPlanReturn, ...state } = history.state ?? {};
      if (!previousPlanReturn) return;
      history.replaceState(state, "");
      const link = previousPlanLink.current;
      const params = new URLSearchParams(location.search);
      const handle = savedResult.planId ?? temporaryTaskId;
      if (!link || !handle || location.hash || previousPlanReturn.handle !== handle ||
        previousPlanReturn.previousId !== validId ||
        params.get(savedResult.planId ? "returnPlan" : "returnTask") !== handle) return;
      window.scrollTo({ top: previousPlanReturn.y });
      link.focus({ preventScroll: true });
    };
    restoreLink();
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) restoreLink(); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [historyLoading, savedResult, temporaryTaskId, failed, historyLink, before, validId]);

  const materialsReady = materialsRead.resumes && materialsRead.projects;

  // Reopen before measuring the citation, independently of the material lists.
  useLayoutEffect(() => {
    for (const jobId of restored?.expandedAdvice ?? []) {
      const details = jobAdvice(jobId);
      if (details) details.open = true;
    }
  }, [restored]);

  useLayoutEffect(() => {
    if (!restored || !materialsReady) return;
    const resumeIds = completedVersions(resumes);
    const projectIds = completedVersions(projects);
    const draft = resolveInitialMaterialSelection(resumeIds, projectIds, restored.draft.resumeVersionId, restored.draft.projectVersionIds);
    setResumeVersionId(draft.resumeVersionId);
    setProjectVersionIds(draft.projectVersionIds);
    setSelectionNotice(draft.resumeVersionId !== restored.draft.resumeVersionId
      || draft.projectVersionIds.length !== restored.draft.projectVersionIds.length ? UNAVAILABLE_SELECTION : "");
  }, [restored, materialsReady, resumes, projects]);

  // Back can restore an earlier route tree. Only reselect versions in the
  // recovered result that are still available to this account.
  useEffect(() => {
    if (!materialsReady || !savedResult || historyRequest?.opener || (!historyRequest?.planId && !historyRequest?.taskId)) return;
    if (!savedResult.recommendations.some(job => location.hash === `#plan-job-${encodeURIComponent(job.jobId)}`)) return;
    const resume = savedResult.materials.find(material => material.kind === "resume")?.id ?? "";
    const ids = savedResult.materials.filter(material => material.kind === "project").map(material => material.id);
    const selection = resolveInitialMaterialSelection(completedVersions(resumes), completedVersions(projects), resume, ids);
    setResumeVersionId(selection.resumeVersionId);
    setProjectVersionIds(selection.projectVersionIds);
    setSelectionNotice(selection.resumeVersionId !== resume || selection.projectVersionIds.length !== ids.length
      ? UNAVAILABLE_SELECTION : "");
  }, [historyRequest, savedResult, materialsReady, resumes, projects]);

  useEffect(() => {
    if (!waitingTaskId) return;
    const startedAt = Date.now();
    setElapsedSeconds(0);
    const timer = setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [waitingTaskId]);

  useEffect(() => {
    if (!waitingTaskId) return;
    if (completedResultId) {
      let cancelled = false;
      void (async () => {
        try {
          const next = await api.getCareerPlan(completedResultId);
          if (cancelled) return;
          if (next) {
            setReadingCitation("");
            setResult({ value: next, taskId: completedResultId === waitingTaskId ? waitingTaskId : undefined });
            setResultKind("current");
            setExpandedCandidates(false);
            setExternalAiConsent(false);
            setWaitingNotice("");
            if (careerPlanConfigurationBlocked(next.aiStatus)) setConfigurationStatus(next.aiStatus);
          } else {
            setError("任务已完成，但暂未读取到职业规划结果，请稍后刷新查看。");
          }
        } catch (reason) {
          if (!cancelled) setError(errorMessage(reason));
        } finally {
          if (!cancelled) {
            setWaitingTaskId(null);
            setBusy(false);
          }
        }
      })();
      return () => { cancelled = true; };
    }
    if (failedTaskMessage) {
      setWaitingTaskId(null);
      setBusy(false);
      setError(failedTaskMessage);
    }
  }, [waitingTaskId, completedResultId, failedTaskMessage]);

  function cancelWaiting() {
    abortController.current?.abort();
    abortController.current = null;
    setWaitingTaskId(null);
    setElapsedSeconds(0);
    setBusy(false);
    setWaitingNotice("已停止等待。稍后刷新页面，可查看已保存的有效规划。");
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!materialsReady || loading || !resumeVersionId || !externalAiConsent || busy || historyLoading || configurationStatus || savedResult) return;
    clearDisplayedResult();
    setHistoryRequest(null);
    setBusy(true); setError(""); setErrorSource("generation"); setHistoryError("");
    setWaitingNotice(""); setElapsedSeconds(0); setWaitingTaskId(null);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    abortController.current = controller;
    const idempotencyKey = newIdempotencyKey();
    const payload = { resumeVersionId, projectVersionIds, limit: 10, externalAiConsent };
    let waitingOnTask = false;
    try {
      if (typeof api.createCareerPlanAsync === "function") {
        let accepted: { taskId: string } | null = null;
        try {
          accepted = await api.createCareerPlanAsync(payload, { idempotencyKey, signal: controller?.signal });
        } catch (reason) {
          // Older servers only expose the synchronous route; keep them working.
          if (!asyncEndpointUnavailable(reason)) throw reason;
        }
        if (accepted?.taskId) {
          waitingOnTask = true;
          setWaitingTaskId(accepted.taskId);
          return;
        }
      }
      const next = await api.createCareerPlan(payload);
      setResult({ value: next });
      setExternalAiConsent(false);
      if (careerPlanConfigurationBlocked(next.aiStatus)) setConfigurationStatus(next.aiStatus);
    } catch (reason) {
      if (isAbortError(reason)) setWaitingNotice("已停止等待。稍后刷新页面，可查看已保存的有效规划。");
      else setError(errorMessage(reason));
    } finally {
      abortController.current = null;
      if (!waitingOnTask) setBusy(false);
    }
  }

  function clearDisplayedResult() {
    if (savedResult && opener) {
      const { url } = opener;
      if (location.search + location.hash !== url) history.replaceState(history.state, "", `/recommendations${url}`);
      setHistoryRequest(null);
    }
    setReadingCitation(""); setResult(null); setResultKind("current"); setExpandedCandidates(false);
    setHistoryNotice("");
  }

  function returnToRecommendations() {
    // Restore the explicit history opener before refreshing the link.
    if (opener && savedResult?.planId) setHistoryLink({ id: savedResult.planId });
    setHistoryRequest(null);
    returnPosition.current = opener ?? null;
    clearDisplayedResult();
    setExternalAiConsent(false);
    if (opener) return;
    const current = explicitSelection || resumeVersionId || projectVersionIds.length || selectionNotice
      ? { resumeVersionId, projectVersionIds } : workbenchMaterials(resumes, projects);
    setResumeVersionId(current.resumeVersionId);
    setProjectVersionIds(current.projectVersionIds);
    if (restoring || location.hash.startsWith("#plan-")) {
      const query = matchQuery(current);
      query.set("plan", "1");
      history.replaceState(history.state, "", `/recommendations?${query}`);
    }
  }

  function matchQuery(current: ReturnType<typeof resolveInitialMaterialSelection>) {
    const query = new URLSearchParams();
    if (current.resumeVersionId || !current.projectVersionIds.length) query.set("resumeVersionId", current.resumeVersionId);
    current.projectVersionIds.forEach(id => query.append("projectVersionId", id));
    if (workbenchOrigin) query.set("from", workbenchOrigin);
    if (jobsContext) query.set("jobsContext", jobsContext);
    return query;
  }

  function changeSelection() {
    clearDisplayedResult();
    setExternalAiConsent(false);
  }

  function viewPreviousPlan() {
    if (busy || historyLoading || !validId) return;
    setHistoryRequest({ planId: validId, opener: { y: window.scrollY, url: location.search + location.hash,
      picker: materialPickers().findIndex(item => item.open) } });
  }

  function evidenceHref(citationId: string) {
    const fragment = citationId ? `#plan-citation-${encodeURIComponent(citationId)}` : "";
    if (!savedResult?.planId && !temporaryTaskId) return fragment;
    const query = new URLSearchParams(opener?.url.split("#")[0] ?? searchParams.toString());
    if (temporaryTaskId) {
      query.delete("returnPlan");
      query.set("returnTask", temporaryTaskId);
    } else if (savedResult?.planId) {
      query.delete("returnTask");
      query.set("returnPlan", savedResult.planId);
    }
    return `?${query}${fragment}`;
  }

  function rememberFile(jobId: string, evidence: JobRecommendation["evidence"][number]) {
    const citationId = evidence.citationId ?? "";
    if (savedResult?.planId || temporaryTaskId) history.replaceState(history.state, "", evidenceHref(citationId));
    if (savedResult?.planId) {
      const expandedAdvice = savedResult.recommendations.filter(job => jobAdvice(job.jobId)?.open).map(job => job.jobId);
      remember({ planId: savedResult.planId, jobId, citationId, source: fileSource(evidence), opener, search: location.search, expandedAdvice,
        projectPath: `/materials/project/${evidence.projectVersionId}`,
        draft: { resumeVersionId, projectVersionIds } });
    }
  }

  function materialEvidenceHref(evidence: JobRecommendation["evidence"][number], planId: string | null) {
    if (!evidence.projectFileId || !evidence.projectVersionId) {
      return evidenceHref(evidence.citationId ?? "");
    }
    const query = new URLSearchParams({
      fileId: evidence.projectFileId,
      lineStart: String(evidence.lineStart),
      lineEnd: String(evidence.lineEnd),
      from: "recommendations",
      planCitation: evidence.citationId ?? "",
    });
    if (planId) query.set("planId", planId);
    else if (temporaryTaskId) query.set("returnTask", temporaryTaskId);
    if (jobsContext) query.set("jobsContext", jobsContext);
    if (workbenchOrigin) query.set("recommendationFrom", workbenchOrigin);
    return `/materials/project/${evidence.projectVersionId}?${query}`;
  }

  function openEvidence(event: React.MouseEvent<HTMLAnchorElement>, citationId: string) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    history.replaceState(history.state, "", event.currentTarget.href);
    if (readingCitation === citationId) document.getElementById(`plan-citation-${citationId}`)?.focus();
    else setReadingCitation(citationId);
  }

  const live = useOpenJobs(savedResult?.recommendations ?? []);
  const result = useMemo(() => savedResult ? careerPlanDisplayIdentity(
    { ...savedResult, recommendations: live.rows }) : null, [savedResult, live.rows]);
  const visiblePlan = useMemo(() => result && {
    ...result, recommendations: careerPlanRecommendations(result, expandedCandidates),
  }, [result, expandedCandidates]);
  const fallbackHash = restored && opener === restored.opener && !restored.citationId
    ? `#plan-job-${encodeURIComponent(restored.jobId)}` : "";
  useEffect(() => {
    const changed = () => refreshFragment(value => value + 1);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    if (!savedResult) return;
    const params = new URLSearchParams(location.search);
    const originalPlan = params.get("returnPlan");
    const originalTask = params.get("returnTask");
    if (originalPlan && originalPlan !== savedResult.planId) return;
    if (originalTask && originalTask !== (savedResult.planId ?? temporaryTaskId)) return;
    const hash = location.hash || fallbackHash;
    if (!hash.startsWith("#plan-citation-")) {
      if (readingCitation) setReadingCitation("");
      if (!hash.startsWith("#plan-job-")) return;
    }
    let id: string;
    try { id = decodeURIComponent(hash.slice(1)); } catch { return; }
    if (id.startsWith("plan-citation-") && readingCitation !== id.slice("plan-citation-".length)) {
      setReadingCitation(id.slice("plan-citation-".length));
      return;
    }
    const target = document.getElementById(id);
    if (!target) {
      if (!expandedCandidates && savedResult.recommendations.some(job =>
        `plan-job-${job.jobId}` === id ||
        job.evidence.some(evidence => `plan-citation-${evidence.citationId}` === id))) setExpandedCandidates(true);
      return;
    }
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    target.focus({ preventScroll: true });
    let anchor = target;
    const card = id.startsWith("plan-citation-") && target.closest<HTMLElement>('article[id^="plan-job-"]');
    if (card) {
      // Keep the job title and action in view when the citation through its
      // file and line number fits. A long code excerpt may continue below.
      const source = target.querySelector("[data-citation-location]") ?? target;
      const available = window.innerHeight - parseFloat(window.getComputedStyle(document.documentElement).scrollPaddingTop);
      const sourceBottom = source.getBoundingClientRect().bottom;
      const cardStart = card.getBoundingClientRect().top - parseFloat(window.getComputedStyle(card).scrollMarginTop);
      if (sourceBottom - cardStart <= available) {
        anchor = card;
        // Only include the saved plan header if the card's scroll position
        // would cut through it. Later rows stay anchored to their own job.
        const header = resultKind === "history" && savedPlanHeading.current?.closest("header");
        if (header) {
          const { top, bottom } = header.getBoundingClientRect();
          if (top < cardStart && cardStart < bottom && sourceBottom - top <= available) anchor = header;
        }
      }
    }
    anchor.scrollIntoView({ block: "start" });
  }, [savedResult, resultKind, temporaryTaskId, expandedCandidates, readingCitation, fragmentRevision, fallbackHash]);
  const visibleRecommendations = visiblePlan?.recommendations ?? [];
  const visibleChanges = result ? visibleCareerChanges(result.changes, visibleRecommendations) : [];
  const invalidFormat = result?.aiStatus === "model_output_schema_invalid";
  const comparison = result && !failed && result.aiPlan?.comparison
    ? careerComparisonText(careerText(result.aiPlan.comparison), result.recommendations) : "";
  const compareRequirements = new Set(visibleRecommendations.map(item => item.jobTitle)).size > 1 &&
    visibleRecommendations.some(item => item.requirements?.length);
  const partial = result?.aiStatus === "partially_validated" && result.partialAdvice?.length
    && result.aiModel?.trim() && result.aiFallbackUsed === false ? result.partialAdvice : null;
  const acceptedPlan = partial ? { focusJobId: partial[0].jobId, advice: partial }
    : result?.aiStatus === "validated" && result.aiModel?.trim() && result.aiFallbackUsed === false
      ? result.aiPlan : null;
  const focusId = acceptedPlan?.focusJobId;
  const focused = focusId && acceptedPlan.advice.filter(entry => entry.jobId === focusId).length === 1
    ? visibleRecommendations.filter(job => job.jobId === focusId) : [];
  const focusJob = focused.length === 1 ? focused[0] : undefined;
  const direction = focusJob?.category || result?.primaryDirection;
  const focusAdvice = focusJob && acceptedPlan?.advice.find(item => item.jobId === focusJob.jobId);
  const why = focusAdvice && careerText(focusAdvice.reason);
  const study = focusAdvice && focusJob && studyNext(focusAdvice, focusJob);
  const comparisonDetails = comparison && <details className="career-comparison-original">
    <summary className="disclosure">查看推荐依据</summary>
    {acceptedPlan && <p className={styles.meta}>{resultKind === "history" ? "保存时的 AI 分析" : "本次 AI 分析"}</p>}
    <p className="career-reason max-w-[90ch]">{comparison}</p>
  </details>;
  const planOrigin = result?.planId || temporaryTaskId
    ? { planId: result?.planId ?? undefined, taskId: temporaryTaskId, jobsContext, workbenchOrigin }
    : undefined;
  // A directly opened plan has no picker draft. The matching page checks
  // that these saved versions still belong to this account and are usable.
  const directMaterials = restoring && !explicitSelection && !opener && !restored ? result?.materials : undefined;
  const matchSelection = matchQuery(directMaterials?.length ? {
    resumeVersionId: directMaterials.find(item => item.kind === "resume")?.id ?? "",
    projectVersionIds: directMaterials.filter(item => item.kind === "project").map(item => item.id),
  } : {
    resumeVersionId: selectedResume ?? initialResumeVersionId,
    projectVersionIds: selectedProjects ?? initialProjectVersionIds,
  });
  const savedMaterials = resultKind === "history" ? result?.materials : null;
  const previousId = failed && validId;
  const previousQuery = previousId && UUID.test(previousId) &&
    previousId.toLowerCase() !== (result?.planId ?? temporaryTaskId)?.toLowerCase()
    ? new URLSearchParams({ returnPlan: previousId }) : null;
  if (previousQuery && workbenchOrigin) previousQuery.set("from", workbenchOrigin);
  if (previousQuery && jobsContext) previousQuery.set("jobsContext", jobsContext);

  const historyButton = validId && <button ref={historyOpener} type="button" className={styles.textButton} disabled={busy || loading || historyLoading}
    onClick={viewPreviousPlan}>{historyLoading ? (historyRequest?.taskId ? "正在恢复这次推荐…" : "正在读取上次规划…") : "查看上次有效规划"}</button>;

  const materialForm = <div id="career-material-selection" hidden={!!result}>
    <div className="career-selection-head">
      <h2 className="text-lg font-semibold">这次用哪些材料</h2>
    </div>
    <div id="career-material-form" className="panel career-material-sheet" hidden={!!result}>
      {loading ? <p className="text-sm text-slate-500">正在加载材料…</p> : <fieldset disabled={busy || historyLoading}>
        <div className="rec-stack">
          {materialsRead.resumes && <ResumeVersionPicker compact resumes={resumes} selectedId={resumeVersionId} onChange={id => { setResumeVersionId(id); changeSelection(); }} />}
          {materialsRead.projects && <ProjectVersionPicker compact recommendation projects={projects} selectedIds={projectVersionIds} onChange={ids => { setProjectVersionIds(ids); changeSelection(); }} />}
        </div>
        <div className="material-consent-row">
          <p className={styles.meta}>参考材料可用来找岗位，不计入个人评级。</p>
        </div>
      </fieldset>}
    </div>
  </div>;

  const planning = <form className={styles.planning} hidden={!!result} onSubmit={submit}>
    <div className={styles.planHead}><h2>推荐方向与学习重点</h2>
    </div>
    <fieldset disabled={loading || busy || historyLoading}>
      <ConsentField title="职业规划分析授权" checked={externalAiConsent} onChange={setExternalAiConsent}
        disabled={loading || busy || historyLoading}>
        <p>这次最多分析 3 个岗位。每个岗位会向 DeepSeek 发送岗位要求、还缺哪些证明和最多 3 条必要的材料片段。</p>
        <p>未通过检查的岗位最多重试一次，可能增加费用。AI 不可用时，只显示站内匹配的岗位。</p>
        <p>规划只保存在你的账号里。</p>
      </ConsentField>
      <p className={styles.meta}>相关片段将发给 DeepSeek，重试也会使用额度。</p>
      {materialsReady && !resumeVersionId && <p className={styles.meta}>请先选择一份简历。</p>}
      <button type="submit" className="btn" disabled={!materialsReady || !resumeVersionId || !externalAiConsent || busy || historyLoading || !!configurationStatus}>{busy ? "正在生成 AI 职业规划…" : configurationStatus ? "当前 AI 配置不可用" : "生成 AI 职业规划"}</button>
      {configurationStatus && <p role="status" className="text-sm text-amber-800">{careerPlanFailureMessage(configurationStatus)}</p>}
    </fieldset>
  </form>;

  const notices = <>
    {findHistory && linkError && <ErrorNotice message="暂时无法确认上次有效规划。" retryLabel="重新读取" retry={() => setLinkRetry(n => n + 1)} />}
    {!result && historyNotice && <p role="status" className="text-sm text-slate-600">{historyNotice}</p>}
    {historyError && <ErrorNotice message={historyError} retryLabel={historyRequest?.taskId ? "重新读取这次推荐" : "重新读取历史规划"}
      retry={historyRequest?.opener ? viewPreviousPlan : () => setHistoryRequest(request => request && { ...request })} />}
    {error && <ErrorNotice message={error}
      retryLabel={errorSource === "generation" ? "保留材料，返回重试" : "重新加载材料"}
      retry={() => {
        if (errorSource === "materials") setRevision(value => value + 1);
        else setError("");
      }} />}
    {selectionNotice && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{selectionNotice}</p>}
  </>;

  function planCitations(item: JobRecommendation) {
    if (!result) return null;
    const activeEvidence = readingCitation ? item.evidence.filter(evidence => evidence.citationId === readingCitation) : [];
    const advice = acceptedPlan?.advice.find(entry => entry.jobId === item.jobId);
    const reason = advice && advice !== focusAdvice && careerText(advice.reason);
    const task = advice && advice !== focusAdvice && studyNext(advice, item);
    return <>
      {advice ? <div className="space-y-1 text-sm leading-6">
        {reason && <p><strong>为什么适合</strong>　<span>{careerComparisonText(reason, result.recommendations)}</span></p>}
        {task && <p><strong>优先学什么</strong>　<span>{careerComparisonText(task, result.recommendations)}</span></p>}
      </div> : !failed && <p className={styles.meta}>仅作岗位参考，暂无学习建议。</p>}
      <div data-plan-advice><details>
        <summary className="disclosure">查看岗位依据</summary>
        <p className={styles.meta}>{item.assessedCount
          ? `站内匹配 · 已核对 ${item.assessedCount}/${item.requirementCount} 项要求`
          : "尚未核对岗位要求，请查看原文"}</p>
          {!!item.evidence.length && <div className="career-citation-links" data-recommendation-citations>
            <span>查看原文</span>
            {item.evidence.map((evidence, index) => {
              const citationId = evidence.citationId ?? "";
              const direct = !!(evidence.projectFileId && evidence.projectVersionId);
              if (!citationId && !direct) return null;
              const path = citationPath(evidence, result.materials);
              if (path === null) return <span key={index}>引用的项目版本不在本次规划材料中。</span>;
              const label = `${displayFixtureText(evidence.skill) || "岗位引用"} · ${path} · 第 ${evidence.lineStart}–${evidence.lineEnd} 行`;
              const scope = citationScope(item, evidence) ?? "岗位引用";
              const title = `${scope} · ${label}${citationId ? ` · ${citationId}` : ""}`;
              return direct
                ? <Link key={`${evidence.filePath}-${index}`} className="career-citation-link"
                  href={materialEvidenceHref(evidence, result.planId)} title={title}
                  onNavigate={() => rememberFile(item.jobId, evidence)}
                  aria-label={`${label} · ${scope} · 打开原始文件`}>{label}</Link>
                : <a key={`${evidence.filePath}-${index}`} className="career-citation-link"
                  href={evidenceHref(citationId)} title={title} aria-label={`${label} · ${scope} · 查看引用`}
                  onClick={event => openEvidence(event, citationId)}>{label}</a>;
            })}
          </div>}
          {!!activeEvidence.length && <ul className="space-y-3 border-t border-slate-100 pt-3">{activeEvidence.map((evidence, index) => {
            const path = citationPath(evidence, result.materials);
            if (path === null) return <li key={index} tabIndex={-1} id={`plan-citation-${evidence.citationId}`}>无法查看这条引用，项目版本不在本次规划材料中。</li>;
            const scope = citationScope(item, evidence);
            return <li tabIndex={-1} id={evidence.citationId ? `plan-citation-${evidence.citationId}` : undefined}
              className="scroll-mt-24 text-xs leading-6 text-slate-600" key={`${evidence.filePath}-${index}`}>
              <strong>{evidence.citationId ? `${evidence.citationId} · ` : ""}{scope ?? evidence.skill}</strong> · {evidence.explanation}<br />
              <span data-citation-location className="break-all text-slate-600">{path} · 第 {evidence.lineStart}–{evidence.lineEnd} 行</span>
              {evidence.snippet && <EvidenceSnippet theme="dark" showContextNote={false} evidence={{ ...evidence, snippet: evidence.snippet }} materials={result.materials} />}
              {evidence.projectFileId && evidence.projectVersionId && <Link className="mt-2 inline-block text-brand-hover underline"
                href={materialEvidenceHref(evidence, result.planId)}
                onNavigate={() => rememberFile(item.jobId, evidence)}
                aria-label={scope ? `打开原始文件并定位行号 · ${scope}` : undefined}>打开原始文件并定位行号</Link>}
            </li>;
          })}</ul>}
      </details></div>
    </>;
  }

  return <div className={styles.workspace}>
    <Link className="review-back" href={`/recommendations?${matchSelection}`}>← 返回匹配岗位</Link>
    <header className={styles.heading}>
      <h1>职业规划</h1>
      {!result && historyButton}
    </header>
    {notices}
    {materialForm}
    {planning}
    {waitingTaskId && <section className="panel space-y-3" role="status" aria-live="polite" data-career-task-progress>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm">
        <strong className="text-brand-ink">正在生成 AI 职业规划</strong>
        <span className="tabular-nums text-slate-600">已等待 {elapsedSeconds} 秒 · {stream.connection === "live" ? "实时进度" : stream.connection === "polling" ? "轮询进度" : "正在连接进度"}</span>
      </div>
      <progress className="task-progress h-3 w-full" max={100} value={Math.round(streamTask?.progress ?? 3)} aria-label="职业规划生成进度" />
      <p className="text-sm leading-6 text-slate-700">{streamTask?.currentStep || "任务已受理，正在准备材料与岗位要求…"}{typeof streamTask?.progress === "number" ? ` · ${Math.round(streamTask.progress)}%` : ""}</p>
      {stream.error && <p className="text-xs text-amber-800">实时进度暂时中断：{stream.error}。任务仍在后台运行，可继续等待或稍后刷新。</p>}
      <button type="button" className="btn-secondary" onClick={cancelWaiting}>取消等待</button>
      <p className="text-xs leading-5 text-slate-500">取消只停止本页等待。后台任务仍会继续。</p>
    </section>}
    {waitingNotice && <p role="status" className="rounded-xl bg-slate-50 p-3 text-sm text-slate-600">{waitingNotice}</p>}
    {result && <section className="space-y-4" data-plan-id={result.planId ?? undefined}>
      <header className="panel space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-slate-600">{resultKind === "history"
              ? historyRequest?.opener ? "上次有效规划" : "已保存的规划"
              : result.planId ? "本次规划" : "本次候选岗位（未保存）"}</p>
            <h2 ref={savedPlanHeading} tabIndex={-1} className="scroll-mt-24 text-2xl font-semibold">{direction ? CATEGORY_LABELS[direction] ?? direction : "暂未确定职业方向"}</h2>
            {focusJob && <>
              <p className="mt-2 text-base text-brand-ink"><strong>建议方向</strong>　{focusJob.companyName} · {focusJob.jobTitle}</p>
              {partial && <p className={styles.meta}>仅展示已核对的 {partial.length} 个岗位建议。</p>}
              {why && <p className="mt-3 leading-7"><strong>为什么适合</strong>　{careerComparisonText(why, result.recommendations)}</p>}
              {study && <section aria-label="优先学什么" className="mt-3 leading-7">
                <strong>优先学什么</strong>　{careerComparisonText(study, result.recommendations)}
              </section>}
              {comparisonDetails}
            </>}
            {!!savedMaterials?.length && <details className="mt-2">
              <summary className="disclosure">{`查看材料（${savedMaterials.length}）`}</summary>
              <ul className={styles.meta} aria-label="保存这份规划时使用的材料">
                {savedMaterials.map(material => <li key={material.id}>
                  {material.kind === "resume" ? "简历" : "项目"} · {material.title}
                  {material.versionNumber && ` · 第 ${material.versionNumber} 版`}
                </li>)}
              </ul>
            </details>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost" disabled={!!incoming && loading} onClick={returnToRecommendations}>重新选择材料</button>
          </div>
        </div>
      </header>
      {failed && <section className="panel space-y-2 text-sm text-amber-800">
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1">
          <div className="space-y-1">
            <p className="font-medium text-amber-900">本次未能生成建议</p>
            {invalidFormat && <p>{result.recommendations.length ? "下方仅列出站内匹配的岗位。" : "本次也没有匹配的岗位。"}</p>}
            {!result.planId && <p className="text-xs">本次未保存职业规划，上次保存的规划保持不变。</p>}
          </div>
          {/* The current workspace can still be keyed to a previously opened plan. */}
          {previousQuery && <a ref={previousPlanLink} href={`/recommendations?${previousQuery}`}
            className="shrink-0 py-1 font-medium text-brand-hover underline underline-offset-4"
            target={planOrigin ? undefined : "_blank"} rel={planOrigin ? undefined : "noopener"}
            onClick={event => {
              if (!planOrigin || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              const previousPlanReturn = { handle: planOrigin.planId ?? planOrigin.taskId, previousId, y: window.scrollY };
              history.replaceState({ ...history.state, previousPlanReturn }, "", evidenceHref(""));
            }}>查看上次有效规划</a>}
        </div>
        <details className="space-y-2">
          <summary className="cursor-pointer font-medium">查看原因</summary>
          <p>{careerPlanFailureMessage(result.aiStatus)}</p>
          {result.aiValidationIssues?.map((issue, index) => <div key={index} className="space-y-2 rounded-lg border border-amber-200 p-3">
            <p>{issue.reason}</p>
            <div>{issue.citationIds.map(id => <a key={id} className="mr-3 underline" href={evidenceHref(id)} onClick={event => openEvidence(event, id)}>核对引用 {id}</a>)}</div>
          </div>)}
        </details>
      </section>}
      {live.error && <p role="alert">暂时无法核对在招状态，请刷新重试。</p>}
      {!live.error && !invalidFormat && !result.recommendations.length && <div className="panel text-sm text-slate-500">当前没有可推荐的已发布岗位。</div>}
      {visiblePlan && visibleRecommendations.length > 0 && <RecommendationResults
        plan={visiblePlan} planOrigin={planOrigin} planCitations={planCitations} />}
      {result.recommendations.length > careerPlanRecommendations(result, false).length && <button type="button" className={styles.textButton} aria-expanded={expandedCandidates} onClick={() => setExpandedCandidates(value => !value)}>{expandedCandidates ? "收起其他岗位" : `查看其余 ${result.recommendations.length - visibleRecommendations.length} 个岗位`}</button>}

      {(compareRequirements || (!focusJob && comparison)) && <section className="career-saved-advice" aria-label="岗位方向比较">
        <h3 className="text-lg font-semibold">岗位方向比较</h3>
        {compareRequirements && <details>
          <summary className="disclosure">对比岗位要求</summary>
          <CareerRequirementsComparison jobs={visibleRecommendations} />
        </details>}
        {!focusJob && comparisonDetails}
      </section>}

      {!!result.previousPlanId && visibleChanges.length > 0 && <details className="panel"><summary className="cursor-pointer font-semibold">查看这些岗位与上次规划的变化</summary><p className="mt-1 text-xs text-slate-500">分别核对材料版本、岗位基本信息、岗位要求、可定位证据和规则档位；同时变化不证明因果或能力提升。</p><ul className="mt-3 space-y-2">{visibleChanges.map(change => <li key={change.jobId} className="rounded-lg bg-slate-50 p-3 text-sm"><strong>{change.jobTitle}</strong>{change.status === "not_in_current" && <span className="ml-2 rounded-full bg-amber-50 px-2 py-1 text-xs text-amber-800">本轮列表未见</span>}<p className="mt-1 text-slate-600">{change.detail}</p>{change.jobDetailsChanged && <p className="mt-1 text-amber-800">岗位基本信息已变，请与材料变化分开核对。</p>}{change.requirementsChanged && <p className="mt-1 text-amber-800">岗位要求已变，本次档位不能归因于补证。</p>}{change.evidenceIds.map(id => <a key={id} href={evidenceHref(id)} onClick={event => openEvidence(event, id)} className="mr-3 text-xs text-brand-primary underline">查看新证据 {id}</a>)}</li>)}</ul></details>}
    </section>}
  </div>;
}
