"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { api, errorMessage, type AnalysisTask } from "@/lib/api/client";
import MatchTaskReading from "./MatchTaskReading";
import type { MatchTask } from "@/lib/match-task-preview";
import { taskUsedExternalAI } from "@/lib/analysis-status";
import {
  connectionLabel,
  formatSeconds,
  realDurationSeconds,
  stageText,
  taskModeLabel,
  type ConnectionState,
} from "@/lib/process-trace";
import { ErrorNotice } from "./AccessGate";
import MaterialContentNotice from "./MaterialContentNotice";
import { resolveTaskOutcome, retryTaskHref } from "@/lib/task-navigation";
import { safeReturnJob } from "@/lib/job-return";
import { buildTaskStages, type TaskStageItem } from "@/lib/task-pipeline";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const MODEL_STEPS = ["模型证据分析", "千问证据分析"];
const LABELS: Record<string, string> = { pending: "等待处理", running: "正在分析", completed: "处理完成", failed: "处理失败", cancelled: "已取消" };
// Neutral slate and the brand Prussian blue only: state is never signalled by a tick.
const STAGE_CLASS: Record<TaskStageItem["state"], string> = {
  done: "border-slate-200 bg-slate-50 text-slate-500",
  current: "border-brand-primary bg-brand-surface text-brand-ink",
  pending: "border-slate-200 bg-slate-50 text-slate-500",
  failed: "border-rose-300 bg-rose-50 text-rose-800",
};
const STAGE_STATE_LABELS: Record<TaskStageItem["state"], string> = { done: "已完成", current: "当前阶段", pending: "未开始", failed: "已中断" };
interface TaskProgressEvent {
  taskId: string;
  status: AnalysisTask["status"];
  progress: number;
  currentStep: string | null;
  errorMessage: string | null;
}

export default function TaskView({ id }: { id: string }) {
  const router = useRouter();
  const query = useSearchParams();
  const compareTo = query.get("compareTo") || "";
  const requirementId = query.get("sourceRequirement");
  const returnJob = safeReturnJob(query.get("returnJob"));
  const [savedTask, setTask] = useState<MatchTask | null>(null);
  const task = savedTask?.id === id ? savedTask : null;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  // Set while a lost event stream or a failed read is being re-confirmed against
  // the backend, so the page never presents a disconnected task as final.
  const [recovery, setRecovery] = useState<"idle" | "rechecking">("idle");
  // null until the first client effect: avoids claiming either capability during SSR.
  const [streamSupported, setStreamSupported] = useState<boolean | null>(null);
  // True once a stream actually reached onopen, so a first-connect failure is not
  // reported as an interrupted connection.
  const [streamOpened, setStreamOpened] = useState(false);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let source: EventSource | undefined;
    let connectionMode: ConnectionState = "connecting";
    // True once the stream broke or a read failed; polling after that is a
    // re-confirmation, which the page states explicitly.
    let interrupted = false;
    setError("");
    setConnection("connecting");
    setRecovery("idle");
    setStreamSupported(typeof EventSource !== "undefined");
    setStreamOpened(false);

    function stopStream() {
      source?.close();
      source = undefined;
    }

    function schedulePoll() {
      if (!current || timer) return;
      connectionMode = "polling";
      setConnection("polling");
      // A polled re-read is the only proof of what the backend saved.
      if (interrupted) setRecovery("rechecking");
      timer = setTimeout(() => {
        timer = undefined;
        void loadTask(true);
      }, 1800);
    }

    // SSE carries status only. Re-read the owner-scoped task after its evidence
    // and explanation checkpoints. Older reads must not replace newer results.
    let previewCheckpoint = 0;
    let isMatchTask = false;
    async function refreshPreview(checkpoint: number) {
      previewCheckpoint = checkpoint;
      try {
        const value: MatchTask = await api.getAnalysisTask(id);
        if (!current || checkpoint !== previewCheckpoint || !value.matchPreview) return;
        setTask(previous => previous?.id === id && !TERMINAL.has(previous.status)
          ? { ...previous, matchPreview: value.matchPreview } : previous);
      } catch {
        if (!current || checkpoint !== previewCheckpoint) return;
        stopStream();
        interrupted = true;
        schedulePoll();
      }
    }

    function applyEvent(event: MessageEvent<string>) {
      let update: TaskProgressEvent;
      try {
        update = JSON.parse(event.data) as TaskProgressEvent;
      } catch {
        stopStream();
        schedulePoll();
        return;
      }
      if (!current || update.taskId !== id) return;
      setTask((previous) => previous ? {
        ...previous,
        status: update.status,
        progress: update.progress,
        currentStep: update.currentStep,
        errorMessage: update.errorMessage,
      } : previous);
      setError("");
      setRecovery("idle");
      const checkpoint = update.progress >= 85 ? 85 : update.progress >= 55 ? 55 : 0;
      if (isMatchTask && !TERMINAL.has(update.status) && checkpoint > previewCheckpoint) void refreshPreview(checkpoint);
      if (TERMINAL.has(update.status)) {
        stopStream();
        connectionMode = "idle";
        setConnection("idle");
        void loadTask(false);
      }
    }

    function openStream() {
      if (!current || source || typeof EventSource === "undefined") {
        if (typeof EventSource === "undefined") schedulePoll();
        return;
      }
      source = new EventSource(api.analysisTaskEventsUrl(id), { withCredentials: true });
      source.onopen = () => { if (current) { connectionMode = "live"; setConnection("live"); setStreamOpened(true); } };
      source.addEventListener("task.progress", applyEvent as EventListener);
      source.addEventListener("task.completed", applyEvent as EventListener);
      source.addEventListener("task.failed", applyEvent as EventListener);
      // task.timeout only ends the live connection; it is not a task failure.
      source.addEventListener("task.timeout", () => {
        interrupted = true;
        stopStream();
        schedulePoll();
      });
      source.onerror = () => {
        interrupted = true;
        stopStream();
        schedulePoll();
      };
    }

    async function loadTask(continueUpdates: boolean) {
      try {
        const value = await api.getAnalysisTask(id);
        if (!current) return;
        isMatchTask = value.taskType === "job_match";
        setTask(previous => {
          if (value.status !== "completed" || value.taskType !== "job_match" || previous?.id !== value.id || !previous.matchPreview) return value;
          const finalModel = value.steps.find(step => MODEL_STEPS.includes(step.name) && step.eventType.endsWith(".completed"));
          const prior = previous.matchPreview;
          // A terminal read omits the preview. Bridge only this task's confirmed
          // provider receipt while the saved report is being fetched.
          if (finalModel?.payload.fallbackUsed === false && !prior.fallbackUsed && finalModel.payload.provider === prior.provider) {
            return { ...value, matchPreview: prior };
          }
          return value;
        });
        setError("");
        setRecovery("idle");
        if (TERMINAL.has(value.status)) {
          stopStream();
          connectionMode = "idle";
          setConnection("idle");
        } else if (continueUpdates) {
          if (connectionMode === "polling") schedulePoll();
          else openStream();
        }
      } catch (reason) {
        if (!current) return;
        interrupted = true;
        setError(errorMessage(reason));
        setRecovery("rechecking");
        if (continueUpdates) schedulePoll();
      }
    }

    void loadTask(true);
    return () => {
      current = false;
      stopStream();
      if (timer) clearTimeout(timer);
    };
  // A revision intentionally restarts both the initial read and the event stream.
  }, [id, revision]);

  async function retry() {
    setBusy(true); setError("");
    try {
      // A lost browser response is not proof of failure. Ask the backend what it
      // saved before creating any retry; a completed task opens its saved result.
      const latest = await api.getAnalysisTask(id);
      setTask(latest);
      setRecovery("idle");
      if (latest.status === "completed") return;
      if (latest.status !== "failed" && latest.status !== "cancelled") {
        // Still pending or running: keep watching instead of starting a new run.
        setRevision(value => value + 1);
        return;
      }
      if (latest.taskType === "job_match" && latest.matchExternalAiConsent !== false) return;
      const accepted = await api.retryTask(id);
      const next = retryTaskHref(id, accepted.taskId, compareTo, requirementId);
      if (next) router.push(next);
      else setRevision(value => value + 1);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  const aiStep = task?.steps.find(step => MODEL_STEPS.includes(step.name));
  const usedAI = taskUsedExternalAI(aiStep?.payload.provider, aiStep?.payload.fallbackUsed);
  const fellBack = aiStep?.payload.fallbackUsed === true;
  const active = task ? !TERMINAL.has(task.status) : false;
  // A missing model record during retrieval is not evidence of a rules-only run.
  const modeLabel = taskModeLabel({ usedAI, fellBack, active, modelRecorded: !!aiStep });
  const duration = task ? realDurationSeconds(task.startedAt, task.completedAt) : null;
  const connectionText = connectionLabel(connection, streamSupported, streamOpened);
  const outcome = task ? resolveTaskOutcome(task, { compareTo, requirementId, returnJob }) : null;
  const outcomeLinks = outcome && <>
    <Link className="btn" href={outcome.primary.href}>{outcome.primary.label}</Link>
    {outcome.secondary && <Link className="btn-secondary" href={outcome.secondary.href}>{outcome.secondary.label}</Link>}
  </>;
  const completed = task?.status === "completed";
  const matchJob = safeReturnJob(task?.matchJobId);
  // A live stage bar only while work is in flight (or after a failure); a finished
  // task keeps the single link + progress order the page is checked against.
  const pipelineStages = task && (active || task.status === "failed") ? buildTaskStages(task) : null;
  if (task?.taskType === "job_match") return <div className="analysis-task-view match-task-page">
    <MatchTaskReading key={task.id} task={task} />
    {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />}
    {recovery === "rechecking" && !completed && <p role="status">连接中断或超时，正在重新确认后端任务状态…</p>}
    {task.errorMessage && <p role="alert">{task.errorMessage}</p>}
    {(task.status === "failed" || task.status === "cancelled") && <div className="match-task-actions">
      {task.explanationSourceReportId
        ? <Link className="btn" href={`/reports/${encodeURIComponent(task.explanationSourceReportId)}`}>返回原报告</Link>
        : task.matchExternalAiConsent !== false
        ? <Link className="btn" href={matchJob ? `/jobs/${matchJob}#job-match` : "/jobs"}>返回岗位重新确认</Link>
        : <><button type="button" className="btn-secondary" disabled={busy} onClick={() => void retry()}>{busy ? "提交重试…" : "重试此任务"}</button><p>重试会复用原材料版本。</p></>}
    </div>}
    {outcome && (completed || task.reportId) && <div className="match-task-actions">{outcomeLinks}</div>}
  </div>;
  return <div className="analysis-task-view centered-page">
    <div className="page-card">
      <header className="page-card-header">
        <nav className="flex flex-wrap gap-2 text-sm text-brand-primary" aria-label="分析任务相关页面"><Link href="/portfolio">我的材料</Link><Link href="/reports">匹配报告</Link></nav>
        <h1 className="page-title">分析任务</h1>
      </header>
      {error && <ErrorNotice message={error} retry={() => setRevision(value => value + 1)} />}
      {recovery === "rechecking" && !completed && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm leading-6 text-amber-900">连接中断或超时，正在重新确认后端任务状态…</p>}
      {!task && !error && <p className="text-sm text-slate-500">正在加载任务…</p>}
      {task && <>
        <section className="task-status-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="section-title">{LABELS[task.status] ?? task.status}</h2>
            <div className="flex flex-wrap items-center gap-2">
              <span className="page-meta">{Math.round(task.progress)}%</span>
              {completed && outcomeLinks}
            </div>
          </div>
          <progress className={`task-progress mt-4 h-3 w-full ${task.status === "failed" || task.status === "cancelled" ? "task-progress-failed" : completed && task.progress >= 100 ? "task-progress-done" : ""}`} max={100} value={task.progress} aria-label="分析进度" />
          {/* aria-live stays on this short line only; the history below is not re-announced. */}
          <p role="status" className="task-stage mt-3 text-sm text-slate-700">
            {active && <span className="task-stage-dot" aria-hidden="true" />}
            <span>{stageText(task.currentStep, active)}</span>
          </p>
          {pipelineStages && <ol aria-label="分析阶段" className="mt-4 grid grid-cols-2 gap-2 text-xs sm:flex sm:flex-wrap">
            {pipelineStages.map((stage, index) => <li key={stage.key} aria-current={stage.state === "current" ? "step" : undefined} className={`flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 sm:flex-1 ${STAGE_CLASS[stage.state]}`}>
              <span aria-hidden="true" className="font-semibold tabular-nums opacity-70">{index + 1}</span>
              <span className="break-words">{stage.label}</span>
              <span className="sr-only">{STAGE_STATE_LABELS[stage.state]}</span>
            </li>)}
          </ol>}
          {task.errorMessage && <p className="mt-4 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{task.errorMessage}</p>}
          <dl className="mt-4 grid gap-x-6 gap-y-1 text-xs text-slate-500 sm:grid-cols-2">
            <div><dt className="inline">创建时间：</dt><dd className="inline">{new Date(task.createdAt).toLocaleString("zh-CN")}</dd></div>
            <div><dt className="inline">处理方式：</dt><dd className="inline">{modeLabel}</dd></div>
            {/* Only real start/end timestamps produce a duration. */}
            {duration !== null && <div><dt className="inline">实际处理时长：</dt><dd className="inline">{formatSeconds(duration)}</dd></div>}
            {!completed && <div><dt className="inline">进度连接：</dt><dd className="inline">{connectionText}</dd></div>}
          </dl>
          {!completed && (task.reportId || task.status === "failed") && <div className="mt-5 flex flex-wrap gap-3">
            {outcome?.kind === "report" && <Link className="btn" href={outcome.primary.href}>{outcome.primary.label}</Link>}{task.status === "failed" && <button className="btn-secondary" disabled={busy} onClick={() => void retry()}>{busy ? "提交重试…" : "重试此任务"}</button>}
          </div>}
          {task.status === "failed" && <p className="mt-3 text-xs text-slate-500">重试会复用原材料版本。如果文件本身不受支持，请上传修正后的新版本。</p>}
        </section>
        {task.steps.filter(step => step.eventType === "material.content_warning").map(step =>
          <MaterialContentNotice key={step.step} report={step.payload} />)}

      </>}
    </div>
  </div>;
}
