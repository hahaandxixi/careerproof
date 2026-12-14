"use client";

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

const validationHint = (status: string) => status === "change_attribution_conflict"
  ? "对比只能确认变化同时发生，不能证明补证导致推荐档位变化。"
  : status === "change_fact_conflict"
    ? "这段 AI 说明与已保存的材料或岗位变化冲突，请以下方逐项变化为准。"
    : status === "saved_plan_needs_recheck"
      ? "请核对下方规则候选、逐项变化和可定位引用；历史 AI 建议不会自动恢复。"
      : "这是有限的表述检查；请核对已展示的操作与尚未核验的运行、覆盖范围。";
const EMPTY_PROJECT_IDS: string[] = [];
const UNAVAILABLE_SELECTION = "链接中的部分材料版本不可用或不属于当前账号，请重新选择并核对版本。";

function completedVersions(rows: (ResumeHistory | ProjectHistory)[]) {
  return rows.flatMap(row => row.versions.filter(version => version.status === "completed").map(version => version.id));
}

function savedMaterialSummary(materials: CareerPlanResult["materials"]) {
  const resumes = materials.filter(item => item.kind === "resume").length;
  const projects = materials.filter(item => item.kind === "project").length;
  const counts = [resumes && `${resumes} 份简历`, projects && `${projects} 个项目版本`].filter(Boolean);
  return counts.length ? `保存时使用 ${counts.join(" · ")}` : "";
}

const planTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function planTimestamp(value?: string | null) {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? planTime.format(time) : "";
}

function fileSource(evidence: JobRecommendation["evidence"][number]) {
  return JSON.stringify([evidence.projectVersionId, evidence.projectFileId, evidence.lineStart, evidence.lineEnd]);
}

/** Older saved snapshots may omit or mistype advice fields. Never invent text. */
function adviceText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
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
  // Older servers omit the field. Explicit null means no prior success was found.
  const previousSuccess = savedResult?.previousSuccessfulPlan;
  const previousId = previousSuccess === undefined ? savedResult?.previousPlanId : previousSuccess?.planId;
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
      const selection = !initialResumeVersionId && !initialProjectVersionIds.length && !restoring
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
  }, [revision, initialResumeVersionId, initialProjectVersionIds, restoring]);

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
    let current = true;
    setHistoryLoading(true);
    setHistoryError("");
    setHistoryNotice("");
    const { planId, taskId } = historyRequest;
    const request = taskId ? readTaskPlan(taskId) : planId ? api.getCareerPlan(planId) : api.latestCareerPlan();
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

  // The previous plan opens as a separate document. Consume the marker on
  // this entry once, including when the browser restores the cached document.
  useLayoutEffect(() => {
    if (!savedResult || historyLoading) return;
    const restoreLink = () => {
      const { previousPlanReturn, ...state } = history.state ?? {};
      if (!previousPlanReturn) return;
      history.replaceState(state, "");
      const link = previousPlanLink.current;
      const params = new URLSearchParams(location.search);
      const handle = savedResult.planId ?? temporaryTaskId;
      if (!link || !handle || location.hash || previousPlanReturn.handle !== handle ||
        previousPlanReturn.previousId !== previousId ||
        params.get(savedResult.planId ? "returnPlan" : "returnTask") !== handle) return;
      window.scrollTo({ top: previousPlanReturn.y });
      link.focus({ preventScroll: true });
    };
    restoreLink();
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) restoreLink(); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [historyLoading, savedResult, temporaryTaskId, previousId]);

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
    if (!materialsReady || !savedResult || (!historyRequest?.planId && !historyRequest?.taskId)) return;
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
    setWaitingNotice("已停止等待。后台若已完成，可稍后点击“查看上次保存的规划”刷新查看。");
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
      if (isAbortError(reason)) setWaitingNotice("已停止等待。后台若已完成，可稍后点击“查看上次保存的规划”刷新查看。");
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
    returnPosition.current = opener ?? null;
    clearDisplayedResult();
    setExternalAiConsent(false);
    if (opener) return;
    const current = resumeVersionId || projectVersionIds.length || selectionNotice
      ? { resumeVersionId, projectVersionIds } : workbenchMaterials(resumes, projects);
    setResumeVersionId(current.resumeVersionId);
    setProjectVersionIds(current.projectVersionIds);
    if (restoring || location.hash.startsWith("#plan-")) rememberSelection(current);
  }

  function rememberSelection(current: ReturnType<typeof resolveInitialMaterialSelection>) {
    const query = new URLSearchParams();
    if (current.resumeVersionId) query.set("resumeVersionId", current.resumeVersionId);
    current.projectVersionIds.forEach(id => query.append("projectVersionId", id));
    if (workbenchOrigin) query.set("from", workbenchOrigin);
    if (jobsContext) query.set("jobsContext", jobsContext);
    history.replaceState(history.state, "", `/recommendations?${query}`);
  }

  function changeSelection() {
    clearDisplayedResult();
    setExternalAiConsent(false);
  }

  function viewPreviousPlan() {
    if (busy || historyLoading) return;
    setHistoryRequest({ opener: { y: window.scrollY, url: location.search + location.hash,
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

  const result = useMemo(() => savedResult ? careerPlanDisplayIdentity(savedResult) : null, [savedResult]);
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
  const noJobs = result?.aiStatus === "no_jobs";
  const failed = invalidFormat || result?.aiFallbackUsed;
  const acceptedPlan = result?.aiStatus === "validated" && result.aiModel?.trim() && result.aiFallbackUsed === false
    ? result.aiPlan : null;
  const comparison = result && !failed && result.aiPlan?.comparison
    ? careerComparisonText(result.aiPlan.comparison, result.recommendations) : "";
  const compareRequirements = new Set(visibleRecommendations.map(item => item.jobTitle)).size > 1 &&
    visibleRecommendations.some(item => item.requirements?.length);
  const focusId = acceptedPlan?.focusJobId;
  const focused = focusId && acceptedPlan.advice.filter(entry => entry.jobId === focusId).length === 1
    ? visibleRecommendations.filter(job => job.jobId === focusId) : [];
  const focusJob = focused.length === 1 ? focused[0] : undefined;
  const comparisonLabel = acceptedPlan
    ? resultKind === "history" ? "AI 解释 · 已保存的比较说明" : "AI 解释 · 完整比较说明"
    : "完整比较说明";
  const comparisonDetails = comparison && <details className="career-comparison-original">
    <summary className="disclosure">{comparisonLabel}</summary>
    <p className="career-reason max-w-[90ch]">{comparison}</p>
  </details>;
  const planOrigin = result?.planId || temporaryTaskId
    ? { planId: result?.planId ?? undefined, taskId: temporaryTaskId, jobsContext, workbenchOrigin }
    : undefined;
  const savedMaterials = result && resultKind === "history" ? savedMaterialSummary(result.materials) : "";
  const savedTime = resultKind === "history" ? planTimestamp(result?.planCreatedAt) : "";
  const historicalKind = noJobs ? "历史记录" : failed && result?.recommendations.length ? "历史规则候选" : "历史规划";
  const historyLabel = savedTime
    ? `${historicalKind} · ${savedTime}`
    : historyRequest?.planId || historyRequest?.taskId ? "已保存的规划" : "上次保存的规划";
  const successfulTime = planTimestamp(previousSuccess?.createdAt);
  const previousLabel = previousSuccess
    ? successfulTime ? `查看上次成功的规划 · ${successfulTime}` : "查看上次成功的规划"
    : "查看前一份规划";
  const previousQuery = (failed || noJobs) && previousId && UUID.test(previousId) &&
    previousId.toLowerCase() !== (result?.planId ?? temporaryTaskId)?.toLowerCase()
    ? new URLSearchParams({ returnPlan: previousId }) : null;
  if (previousQuery && workbenchOrigin) previousQuery.set("from", workbenchOrigin);
  if (previousQuery && jobsContext) previousQuery.set("jobsContext", jobsContext);
  const direction = result?.primaryDirection;
  const resultTitle = direction ? CATEGORY_LABELS[direction] ?? direction
    : noJobs ? "岗位推荐" : "当前材料不足以确定方向";

  const historyButton = <button ref={historyOpener} type="button" className={styles.textButton} disabled={busy || loading || historyLoading}
    onClick={viewPreviousPlan}>{historyLoading ? (historyRequest?.taskId ? "正在恢复这次推荐…" : "正在读取上次规划…") : "查看上次保存的规划"}</button>;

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
    <div className={styles.planHead}><h2>AI 职业规划</h2></div>
    <fieldset disabled={loading || busy || historyLoading}>
      <div className="rec-consent"><label className="material-consent"><input type="checkbox" checked={externalAiConsent} onChange={event => setExternalAiConsent(event.target.checked)} /><span>同意将岗位要求和相关材料片段发给 AI</span></label>
        <button type="button" className="rec-help" aria-label="查看发送给 AI 的内容" popoverTarget="rec-ai-scope">?</button>
        <p className="rec-pop" id="rec-ai-scope" popover="auto">最多选 3 个岗位，将岗位要求、还缺哪些证明，以及每个岗位最多 3 条必要材料片段发给当前使用的 AI。AI 暂时用不了时，只显示按规则筛出的岗位。规划只保存在你的账号里。</p>
      </div>
      {materialsReady && !resumeVersionId && <p className={styles.meta}>请先选择一份简历。</p>}
      <button type="submit" className="btn" disabled={!materialsReady || !resumeVersionId || !externalAiConsent || busy || historyLoading || !!configurationStatus}>{busy ? "正在生成 AI 职业规划…" : configurationStatus ? "当前 AI 配置不可用" : "生成 AI 职业规划"}</button>
      {configurationStatus && <p role="status" className="text-sm text-amber-800">{careerPlanFailureMessage(configurationStatus)}</p>}
    </fieldset>
  </form>;

  const notices = <>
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

  function savedAdvice(item: JobRecommendation) {
    const advice = acceptedPlan?.advice.find(entry => entry.jobId === item.jobId);
    const reason = adviceText(advice?.reason);
    const nextTask = adviceText(advice?.nextTask);
    const keyGap = adviceText(advice?.keyGap);
    const plan = advice?.taskPlan ?? null;
    const deliverable = adviceText(plan?.deliverable);
    const steps = plan && Array.isArray(plan.steps) ? plan.steps.map(adviceText).filter(Boolean) : [];
    const checks = plan && Array.isArray(plan.acceptanceChecks) ? plan.acceptanceChecks.map(adviceText).filter(Boolean) : [];
    return { reason, nextTask, keyGap, deliverable, steps, checks,
      hasAdvice: !!(reason || nextTask || keyGap || deliverable || steps.length || checks.length) };
  }

  function planLead(item: JobRecommendation) {
    if (!result) return null;
    const { reason, nextTask, hasAdvice } = savedAdvice(item);
    // Only a validated plan with a matching jobId may label text as AI advice.
    if (nextTask) return <p className={styles.aiLead}>
      <span className={styles.aiLeadLabel}>AI 下一步</span>
      <span className={styles.aiLeadText} data-plan-next-task>{careerComparisonText(nextTask, result.recommendations)}</span>
    </p>;
    if (reason) return <p className={styles.aiLead}>
      <span className={styles.aiLeadLabel}>AI 建议</span>
      <span className={styles.aiLeadText} data-plan-reason>{careerComparisonText(reason, result.recommendations)}</span>
    </p>;
    return !hasAdvice && <p className={styles.ruleCandidate} data-plan-rule-candidate>
      <span className={styles.ruleCandidateBadge}>规则候选</span>
    </p>;
  }

  function planCitations(item: JobRecommendation) {
    if (!result) return null;
    const evidenceRows = item.evidence ?? [];
    const activeEvidence = readingCitation ? evidenceRows.filter(evidence => evidence.citationId === readingCitation) : [];
    const { reason, nextTask, keyGap, deliverable, steps, checks } = savedAdvice(item);
    const showReason = !!(reason && nextTask && reason !== nextTask);
    const hasMethod = !!(showReason || keyGap || deliverable || steps.length || checks.length);
    const hasSources = evidenceRows.some(e => e.citationId || (e.projectFileId && e.projectVersionId));
    return <>
      {!item.requirements?.length && item.assessedCount === 0 && <p className={styles.meta}>规则未评估任何要求，请人工核对</p>}
      {(hasMethod || hasSources || item.evidenceTruncated) && <div data-plan-advice className={styles.advicePanel}>
        <details>
          <summary className="disclosure">{hasMethod ? "查看具体做法与依据" : "查看依据"}</summary>
          <div className={styles.adviceBody}>
            {hasMethod && <dl className={styles.adviceFacts}>
              {showReason && <><dt>理由</dt><dd>{careerComparisonText(reason, result.recommendations)}</dd></>}
              {keyGap && <><dt>待补充</dt><dd>{careerComparisonText(keyGap, result.recommendations)}</dd></>}
              {deliverable && <><dt>产物</dt><dd>{careerComparisonText(deliverable, result.recommendations)}</dd></>}
              {!!steps.length && <><dt>步骤</dt><dd><ol>
                {steps.map((step, index) => <li key={index}>{careerComparisonText(step, result.recommendations)}</li>)}
              </ol></dd></>}
              {!!checks.length && <><dt>验收条件</dt><dd><ul>
                {checks.map((check, index) => <li key={index}>{careerComparisonText(check, result.recommendations)}</li>)}
              </ul></dd></>}
            </dl>}
            <section className={styles.adviceCitations} aria-label="文件引用">
              <h4>文件引用</h4>
              {hasSources ? <div className="career-citation-links" data-recommendation-citations>
                {evidenceRows.map((evidence, index) => {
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
              </div> : <p className={styles.meta}>暂无材料引用</p>}
              {item.evidenceTruncated && <p className={styles.meta}>本次推荐仅列出部分材料引用。</p>}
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
            </section>
          </div>
        </details>
      </div>}
    </>;
  }

  return <div className={styles.workspace}>
    <header className={styles.heading}>
      <h1>{result ? "职业规划" : "推荐岗位"}</h1>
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
      <p className="text-xs leading-5 text-slate-500">取消只停止本页等待，不会删除后台任务；若后台已完成，可稍后点击“查看上次保存的规划”刷新查看。</p>
    </section>}
    {waitingNotice && <p role="status" className="rounded-xl bg-slate-50 p-3 text-sm text-slate-600">{waitingNotice}</p>}
    {result && <section className="space-y-4" data-plan-id={result.planId ?? undefined}>
      <header className="panel space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-slate-600">{resultKind === "history"
              ? historyLabel
              : result.planId ? "本次规划" : "本次候选岗位（未保存）"}</p>
            <h2 ref={savedPlanHeading} tabIndex={-1} className="scroll-mt-24 text-2xl font-semibold">{resultTitle}</h2>
            {focusJob && <>
              <p className="mt-2 text-base text-brand-ink"><strong>AI 建议先看</strong>　{focusJob.companyName} · {focusJob.jobTitle}</p>
              {comparisonDetails}
            </>}
            {savedMaterials && <p className={styles.meta}>{savedMaterials}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost" disabled={!!incoming && loading} onClick={returnToRecommendations}>返回推荐岗位</button>
          </div>
        </div>
      </header>
      {(failed || noJobs) && <section className={`panel space-y-2 text-sm ${noJobs ? "text-slate-600" : "text-amber-800"}`}>
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1">
          {noJobs ? <p>当前没有可推荐的已发布岗位。</p> : invalidFormat ? <p className="font-medium text-amber-900">{result.recommendations.length
            ? "AI 规划未通过格式检查，下方仅显示规则候选。无需重填材料。"
            : "AI 规划未通过格式检查，本次没有规则候选。无需重填材料。"}</p> : <div className="space-y-1">
            <p className="font-medium text-amber-900">{result.recommendations.length ? "以下仅为规则候选，没有可用的 AI 规划建议。" : "未生成可用的 AI 规划建议。"}</p>
            <p>{careerPlanFailureMessage(result.aiStatus)}</p>
            {!result.planId && <p className="text-xs">本次未保存职业规划，上次保存的规划保持不变。</p>}
          </div>}
          {/* The current workspace can still be keyed to a previously opened plan. */}
          {previousQuery && <a ref={previousPlanLink} href={`/recommendations?${previousQuery}`}
            className="min-w-0 py-1 font-medium text-brand-hover underline underline-offset-4"
            target={planOrigin ? undefined : "_blank"} rel={planOrigin ? undefined : "noopener"}
            onClick={event => {
              if (!planOrigin || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              const previousPlanReturn = { handle: planOrigin.planId ?? planOrigin.taskId, previousId, y: window.scrollY };
              history.replaceState({ ...history.state, previousPlanReturn }, "", evidenceHref(""));
            }}>{previousLabel}</a>}
        </div>
        {!!result.aiValidationIssues?.length && <details className="space-y-2">
          <summary className="cursor-pointer font-medium">查看原因</summary>
          {result.aiValidationIssues.map((issue, index) => <div key={index} className="space-y-2 rounded-lg border border-amber-200 p-3">
            <p>{issue.reason}</p>
            <blockquote className="border-l-2 border-amber-300 pl-3">被拒绝的表述：{issue.rejectedClaim}</blockquote>
            <div>{issue.citationIds.map(id => <a key={id} className="mr-3 underline" href={evidenceHref(id)} onClick={event => openEvidence(event, id)}>核对引用 {id}</a>)}</div>
            <p className="text-xs">{validationHint(result.aiStatus)}</p>
          </div>)}
        </details>}
      </section>}
      {!invalidFormat && !noJobs && !result.recommendations.length && <div className="panel text-sm text-slate-500">当前没有可推荐的已发布岗位。</div>}
      {visiblePlan && visibleRecommendations.length > 0 && <RecommendationResults
        plan={visiblePlan} planOrigin={planOrigin} planLead={planLead} planCitations={planCitations} />}
      {result.recommendations.length > careerPlanRecommendations(result, false).length && <button type="button" className="rounded-xl border border-slate-200 px-4 py-3 text-sm text-brand-hover" aria-expanded={expandedCandidates} onClick={() => setExpandedCandidates(value => !value)}>{expandedCandidates ? "收起其他候选，只看重点岗位" : `展开其余 ${result.recommendations.length - visibleRecommendations.length} 个规则候选`}</button>}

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
