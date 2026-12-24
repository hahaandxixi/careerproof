"use client";

import { displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { parseOutcome, submittedMaterial, uploadOutcome } from "@/lib/matching-funnel";
import Link from "next/link";
import LoginLink from "@/components/LoginLink";
import MaterialFileDropzone from "@/components/MaterialFileDropzone";
import { isListedMaterialProject, latestMaterialVersions, materialFileError, materialResourceKey, type UploadedMaterial } from "@/lib/material-upload";
import GrowthUploadReturn from "@/components/GrowthUploadReturn";
import ReportUploadReturn from "@/components/ReportUploadReturn";
import PortfolioJobReturnBanner from "@/components/PortfolioJobReturnBanner";
import MaterialUploadIntent from "@/components/MaterialUploadIntent";
import { jobResumeReturnTarget, jobReturnHref, jobReturnQuery, latestReadyResumeVersion, materialMatchHref, safeJobTitle, safeReturnJob } from "@/lib/job-return.js";
import ListPagination from "@/components/ListPagination";
import OverflowMenu from "@/components/OverflowMenu";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/components/AuthProvider";
import { ErrorNotice } from "@/components/AccessGate";
import {
  api,
  bindApiSession,
  clearReadCache,
  errorMessage,
  type ProjectHistory,
  type ResumeHistory,
  type ProjectView,
} from "@/lib/api/client";
import type { MatchReport, ResumePreview } from "@/lib/api/domain";
import {
  newProjectAttempt, newResumeAttempt, readAttempt, readResumeAttempt, resumeAttemptMatches, submitProjectAttempt, writeAttempt, writeResumeAttempt,
  type ProjectAttempt, type ResumeAttempt,
} from "@/lib/portfolio-upload";
import styles from "./material-cards.module.css";

export interface UploadRecord {
  key: string;
  kind: "resume" | "project";
  title: string;
  filename: string;
  resourceId: string;
  versionId: string;
  taskId: string | null;
  status: string;
  versionNumber: number;
  materialRole?: "portfolio" | "reference" | null;
  createdAt: string;
  progress: number;
  currentStep: string;
  errorMessage?: string;
}

interface PendingJobReturn {
  userId: string;
  jobId: string;
  key: string;
  projectVersionIds: string[];
  versionId: string;
}

/** One selectable entry of the material list: an owned material, with or without a saved file. */
type MaterialRow =
  | { key: string; kind: UploadRecord["kind"]; resourceId: string; title: string; versioned: false; project: ProjectHistory }
  | { key: string; kind: UploadRecord["kind"]; resourceId: string; title: string; versioned: true; item: UploadRecord; history: UploadRecord[] };
type EmptyMaterialRow = Extract<MaterialRow, { versioned: false }>;
type SavedMaterialRow = Extract<MaterialRow, { versioned: true }>;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

// Display-only pagination for the material register. Full data (uploads, report
// versions, polling, follow-up context) keeps using the unfiltered lists.
const MATERIAL_PAGE_SIZE = 6;
const MATERIAL_FILTERS = [
  { key: "all", label: "全部" },
  { key: "resume", label: "简历" },
  { key: "project", label: "项目" },
] as const;
type MaterialFilter = (typeof MATERIAL_FILTERS)[number]["key"];

function statusText(status: string): string {
  const labels: Record<string, string> = {
    pending: "等待解析",
    running: "正在解析",
    completed: "解析完成",
    failed: "解析失败",
    cancelled: "已取消",
  };
  return labels[status] ?? "历史处理状态待确认";
}

const materialTime = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const materialDay = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });

/**
 * A parse-task page inherits the job the visitor came from, so finishing an
 * upload never strands them on an unrelated task screen.
 */
function JobReturnTaskLink({ taskId, failed }: { taskId: string; failed: boolean }) {
  const query = useSearchParams();
  const suffix = jobReturnQuery(safeReturnJob(query.get("returnJob")), safeJobTitle(query.get("jobTitle")));
  return <Link className={failed ? "btn" : "btn-secondary"} href={`/tasks/${taskId}${suffix}`}>{failed ? "查看原因 / 重试任务" : "查看处理记录"}</Link>;
}

function MaterialIcon({ kind }: { kind: UploadRecord["kind"] }) {
  return <svg aria-hidden="true" focusable="false" className={styles.icon} data-kind={kind} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    {kind === "project" ? <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      : <path d="M6 3h8l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm8 0v5h5M8 12h7m-7 4h7" />}
  </svg>;
}

function MaterialOverflowMenu({ onArchive, disabled }: { onArchive: () => void; disabled: boolean }) {
  return <OverflowMenu name="material-card-actions" className="material-card-more" popoverClassName="material-card-popover" label="更多操作">
    <button type="button" className="btn-ghost" disabled={disabled} onClick={onArchive}>删除</button>
  </OverflowMenu>;
}

function materialProgressFields(item: UploadRecord, title: string) {
  const failed = item.status === "failed" || item.status === "cancelled";
  return (
    <div>
      <div className="flex items-center gap-3">
        <div role="progressbar" aria-label={`${title}处理进度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.progress} className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100">
          <div
            className={`h-full rounded-full transition-all duration-500 ${failed ? "bg-rose-500" : "bg-brand-primary"}`}
            style={{ width: `${Math.max(item.progress, item.status === "pending" ? 4 : 0)}%` }}
          />
        </div>
        <span className="shrink-0 text-xs tabular-nums text-slate-500">{item.progress > 0 ? `${item.progress}%` : item.status === "pending" ? "等待开始" : "处理中"}</span>
      </div>
      <div className="mt-2 text-xs">
        <span className={`block break-words ${failed ? "font-medium text-rose-700" : "text-slate-500"}`}>{item.errorMessage || item.currentStep}</span>
      </div>
      {!item.taskId && <p className="mt-2 text-xs text-amber-700">历史版本未关联任务，无法恢复实时进度。</p>}
    </div>
  );
}

function rememberProjectPreview(ownerId: string, { versionId, versionNumber }: UploadRecord, title: string) {
  const { signal } = bindApiSession(ownerId, "student");
  return import("@/components/ProjectPreviewIdentity").then(({ rememberPreview }) =>
    rememberPreview({ ownerId, versionId, versionNumber, title }, signal));
}

function ResumeContentPreview({ ownerId, item, title, historical = false }: {
  ownerId: string; item: UploadRecord; title: string; historical?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const [preview, setPreview] = useState<ResumePreview | null>(null);
  const [error, setError] = useState("");

  function clear() {
    generation.current++;
    setPreview(null);
    setError("");
  }

  async function show() {
    const panel = dialog.current;
    if (!panel) return;
    clear();
    const current = generation.current;
    if (!panel.open) panel.showModal();
    try {
      const binding = bindApiSession(ownerId, "student");
      const result = await api.previewResume(item.versionId, binding);
      if (current !== generation.current || !panel.open) return;
      if (result.id !== item.versionId || result.versionNumber !== item.versionNumber) {
        throw new Error("版本信息已变更，请刷新材料库后重试。");
      }
      setPreview(result);
    } catch (reason) {
      if (current === generation.current && panel.open) setError(errorMessage(reason));
    }
  }

  const label = `${title} · 第 ${item.versionNumber} 版`;
  return <>
    <button type="button" className={historical ? "btn-ghost" : "btn-secondary"}
      aria-label={`预览「${title}」第 ${item.versionNumber} 版`} aria-haspopup="dialog" onClick={show}>
      {historical ? "查看此版本" : "查看内容"}
    </button>
    <dialog className={styles.resumePreview} aria-label={label} ref={dialog} onClose={clear}>
      <div className={styles.previewHead}>
        <div className="min-w-0">
          <h3 className="text-lg font-semibold">{label}</h3>
          <p className="text-sm text-slate-600">{item.filename}</p>
        </div>
        <button type="button" className="btn-ghost" onClick={() => dialog.current?.close()}>关闭</button>
      </div>
      <div className={styles.previewText} tabIndex={0}>
        {error ? <div role="alert">{error} <button type="button" className="btn-secondary" onClick={show}>重试</button></div>
          : !preview ? <p role="status">正在读取简历…</p>
          : preview.sections.length ? preview.sections.map(part => <p key={part.id}>{part.content}</p>)
          : <p>本版未提取到可预览的文字。</p>}
      </div>
    </dialog>
  </>;
}

/** A historic version keeps the established progress, error and task behavior. */
function UploadProgress({ item, previewQuery, historical, ownerId }: {
  item: UploadRecord; previewQuery: string; historical: boolean; ownerId: string;
}) {
  const title = displayMaterialTitle(item.title, item.versionId);
  const complete = item.status === "completed";
  const failed = item.status === "failed" || item.status === "cancelled";
  const date = new Date(item.createdAt);
  return (
    <article id={`material-${item.versionId}`} className={`${styles.historyRow} scroll-mt-24`} data-historical={historical || undefined}>
      <div className={styles.heading}>
        <div className={styles.identity}>
          <span className={`material-kind-badge ${item.kind}`}>{item.kind === "resume" ? "简历" : "项目"}</span>
        </div>
        <h3 className={styles.title}>{title}</h3>
        {item.materialRole === "reference" && <span className="status-chip">参考资料</span>}
        {!complete && <p className="material-row-status" data-status={item.status}>{statusText(item.status)}</p>}
      </div>
      <div className={`${styles.metadata} text-sm leading-6 text-slate-700`}>
        <span className="whitespace-nowrap">第 {item.versionNumber} 版</span>
        <time className="text-slate-600" dateTime={item.createdAt} title={date.toLocaleString("zh-CN")}>{Number.isNaN(date.valueOf()) ? "—" : materialTime.format(date)}</time>
      </div>
      {!complete && materialProgressFields(item, title)}
      <div className={styles.actions}>
        {complete && item.kind === "resume" && <ResumeContentPreview ownerId={ownerId} item={item} title={title} historical />}
        {complete && item.kind === "project" && <Link className="btn-ghost" href={`/materials/project/${item.versionId}?${previewQuery}`}
          aria-label={`预览「${title}」第 ${item.versionNumber} 版`}
          onNavigate={() => rememberProjectPreview(ownerId, item, title)}>查看此版本</Link>}
        {!complete && item.taskId && <Suspense fallback={<Link className={failed ? "btn" : "btn-secondary"} href={`/tasks/${item.taskId}`}>{failed ? "查看原因 / 重试任务" : "查看处理记录"}</Link>}><JobReturnTaskLink taskId={item.taskId} failed={failed} /></Suspense>}
      </div>
    </article>
  );
}

function MaterialDetailPane({ ownerId, item, history, title, previewQuery, reportVersions, onUploadVersion, uploadDisabled, isTarget, onArchive, archiveDisabled }: {
  ownerId: string;
  item: UploadRecord; history: UploadRecord[]; title: string; previewQuery: (versionId: string) => string;
  reportVersions?: number[]; onUploadVersion?: (trigger: HTMLButtonElement) => void; uploadDisabled: boolean;
  isTarget: boolean; onArchive: () => void; archiveDisabled: boolean;
}) {
  const complete = item.status === "completed";
  const failed = item.status === "failed" || item.status === "cancelled";
  const date = new Date(item.createdAt);
  return (
    <article id={`material-${item.versionId}`} className={`${styles.detailPane} scroll-mt-24`} aria-label="所选材料" data-upload-target={isTarget || undefined}>
      <MaterialOverflowMenu onArchive={onArchive} disabled={archiveDisabled} />
      <header className={styles.detailHead}>
        <div className={styles.detailTopline}>
          <span className={`material-kind-badge ${item.kind}`}>{item.kind === "project" ? "项目" : "简历"}</span>
          {item.materialRole === "reference" && <span className="status-chip">参考资料</span>}
          {isTarget && <span className={styles.targetNote}>当前上传目标</span>}
        </div>
        <h2 className={styles.detailTitle}>{title}</h2>
        <div className={styles.detailActions}>
          {complete && item.kind === "resume" && <ResumeContentPreview key={item.versionId} ownerId={ownerId} item={item} title={title} />}
          {complete && item.kind === "project" && <Link className="btn-secondary" href={`/materials/project/${item.versionId}?${previewQuery(item.versionId)}`}
            aria-label={`预览「${title}」第 ${item.versionNumber} 版`}
            onNavigate={() => rememberProjectPreview(ownerId, item, title)}>查看内容</Link>}
          {onUploadVersion && !isTarget && <button type="button" className="btn-ghost" disabled={uploadDisabled} onClick={event => onUploadVersion(event.currentTarget)}>上传新版</button>}
          {!complete && item.taskId && <Suspense fallback={<Link className={failed ? "btn" : "btn-secondary"} href={`/tasks/${item.taskId}`}>{failed ? "查看原因 / 重试任务" : "查看处理记录"}</Link>}><JobReturnTaskLink taskId={item.taskId} failed={failed} /></Suspense>}
        </div>
        {reportVersions && <p className={styles.reportRef}>原报告使用第 {reportVersions.join("、")} 版</p>}
        {!complete && materialProgressFields(item, title)}
      </header>
      <ol className={styles.timeline} aria-label="版本记录">
        <li className={`${styles.versionItem} ${styles.currentVersion}`} data-current="true">
          <span className={styles.versionDot} aria-hidden="true" />
          <div className={styles.versionBody}>
            <div className={styles.versionHead}>
              <span className={styles.versionNumber}>第 {item.versionNumber} 版</span>
              <span className={styles.currentChip}>当前版本</span>
              {!complete && <span className="material-row-status" data-status={item.status}>{statusText(item.status)}</span>}
            </div>
            <time className={styles.versionTime} dateTime={item.createdAt} title={date.toLocaleString("zh-CN")}>
              {Number.isNaN(date.valueOf()) ? "—" : materialTime.format(date)}
            </time>
          </div>
        </li>
        {history.length > 0 && <li className={styles.historyItem}>
          <details className={styles.history}>
            <summary className={`disclosure ${styles.historySummary}`}>
              <span className={styles.versionDot} aria-hidden="true" />
              <span className={styles.historyLabel}>历史版本（{history.length}）</span>
            </summary>
            <ol className={styles.historyList} aria-label="历史版本">
              {history.map(version => <li key={version.key} className={styles.historyVersion}>
                <span className={styles.versionDot} aria-hidden="true" />
                <UploadProgress ownerId={ownerId} item={version} previewQuery={previewQuery(version.versionId)} historical />
              </li>)}
            </ol>
          </details>
        </li>}
      </ol>
    </article>
  );
}

function EmptyMaterialPane({ project, title, isTarget, locked, onUpload, onArchive, archiveDisabled }: {
  project: ProjectHistory; title: string; isTarget: boolean; locked: boolean;
  onUpload: (trigger: HTMLButtonElement) => void; onArchive: () => void; archiveDisabled: boolean;
}) {
  return (
    <article className={styles.detailPane} aria-label="所选材料" data-project={project.id} data-upload-target={isTarget || undefined}>
      <MaterialOverflowMenu onArchive={onArchive} disabled={archiveDisabled} />
      <header className={styles.detailHead}>
        <div className={styles.detailTopline}>
          <span className="material-kind-badge project">项目</span>
          {isTarget && <span className={styles.targetNote}>当前上传目标</span>}
        </div>
        <h2 className={styles.detailTitle}>{title}</h2>
        <p className={styles.detailNote}>尚未保存文件</p>
        <div className={styles.detailActions}>
          <button type="button" className="btn-secondary" disabled={locked} onClick={event => onUpload(event.currentTarget)}>继续上传</button>
        </div>
      </header>
    </article>
  );
}

function useMaterialHistory() {
  const [resumes, setResumes] = useState<ResumeHistory[]>([]);
  const [projects, setProjects] = useState<ProjectHistory[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const historyRequest = useRef(0);

  const loadHistory = useCallback(async (fresh = false) => {
    const requestNumber = ++historyRequest.current;
    if (fresh) {
      clearReadCache("/resumes");
      clearReadCache("/projects");
    }
    try {
      const [savedResumes, savedProjects] = await Promise.all([api.listResumes(), api.listProjects()]);
      if (requestNumber !== historyRequest.current) return;
      setResumes(savedResumes);
      setProjects(savedProjects);
      setHistoryLoaded(true);
      setHistoryError("");
    } catch (reason) {
      if (requestNumber === historyRequest.current) setHistoryError(errorMessage(reason));
    }
  }, []);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  return { resumes, setResumes, projects, setProjects, historyLoaded, historyError, historyRequest, loadHistory };
}

function useActiveAnalysisTasks(uploads: UploadRecord[], loadHistory: (fresh?: boolean) => Promise<void>) {
  const activeTaskIds = useMemo(
    () => uploads.filter((item) => item.taskId && !TERMINAL_STATUSES.has(item.status)).map((item) => item.taskId),
    [uploads]
  );
  const activeTaskKey = activeTaskIds.join(",");

  useEffect(() => {
    if (!activeTaskKey) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let lastRefresh = 0;
    let terminalRefreshPending = false;
    const sources: EventSource[] = [];
    const visibilityDocument = typeof document !== "undefined" ? document : null;
    const taskIds = activeTaskKey.split(",").filter(Boolean);

    function closeStreams() {
      while (sources.length) sources.pop()?.close();
    }

    function schedule(delay: number) {
      if (cancelled || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, delay);
    }

    async function refresh() {
      lastRefresh = Date.now();
      const fresh = terminalRefreshPending;
      terminalRefreshPending = false;
      await loadHistory(fresh);
    }

    async function tick() {
      if (cancelled || visibilityDocument?.hidden) return;
      await refresh();
      if (!cancelled && polling) schedule(5000);
    }

    function startPolling() {
      closeStreams();
      polling = true;
      // Do not poll two material lists while the tab is in the background.
      if (visibilityDocument?.hidden) return;
      schedule(5000);
    }

    function onChange(event: Event) {
      if (cancelled) return;
      if (event.type === "task.completed" || event.type === "task.failed") terminalRefreshPending = true;
      if (visibilityDocument?.hidden) return;
      const wait = lastRefresh + 1200 - Date.now();
      if (wait > 0) {
        schedule(wait);
        return;
      }
      void refresh();
    }

    if (typeof EventSource === "undefined") {
      startPolling();
    } else {
      for (const taskId of taskIds) {
        const source = new EventSource(api.analysisTaskEventsUrl(taskId), { withCredentials: true });
        sources.push(source);
        for (const event of ["task.progress", "task.completed", "task.failed"]) {
          source.addEventListener(event, onChange);
        }
        // The server closes long-lived streams at its own limit; fall back to
        // a 5s poll instead of reconnecting forever.
        source.addEventListener("task.timeout", startPolling);
        source.onerror = startPolling;
      }
    }

    function onVisibility() {
      if (visibilityDocument?.hidden) return;
      // A pending terminal event should refresh even when a timer is already queued.
      if (terminalRefreshPending) void tick();
      else if (polling) schedule(0);
      else if (typeof EventSource !== "undefined") void refresh();
    }
    visibilityDocument?.addEventListener?.("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      closeStreams();
      if (timer) clearTimeout(timer);
      visibilityDocument?.removeEventListener?.("visibilitychange", onVisibility);
    };
  }, [activeTaskKey, loadHistory]);
}

function useMaterialRegister({ filter, page, uploads, projects, reportVersions, historyLoaded, historyError, targetProject }: {
  filter: [MaterialFilter, React.Dispatch<React.SetStateAction<MaterialFilter>>];
  page: [number, React.Dispatch<React.SetStateAction<number>>];
  uploads: UploadRecord[];
  projects: ProjectHistory[];
  reportVersions: Map<string, number[]>;
  historyLoaded: boolean;
  historyError: string;
  targetProject: ProjectView | null;
}) {
  const [materialFilter, setMaterialFilter] = filter;
  const [materialPage, setMaterialPage] = page;
  const [materialSearch, setMaterialSearch] = useState("");
  const materialSearchField = useRef<HTMLInputElement>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [returnVersion, setReturnVersion] = useState<string | null>(null);
  const restoredVersion = useRef<string | null>(null);

  const newestUploads = latestMaterialVersions(uploads).sort(
    (a, b) => Number(reportVersions.has(`${b.kind}:${b.resourceId}`)) - Number(reportVersions.has(`${a.kind}:${a.resourceId}`)),
  );
  const listedProjects = projects.filter(project => isListedMaterialProject(project.id) ||
    project.versions.some(version => version.id === returnVersion));
  const listedProjectIds = new Set(listedProjects.map(project => project.id));
  const listedUploads = newestUploads.filter(item => item.kind === "resume" || listedProjectIds.has(item.resourceId));
  const query = materialSearch.trim().toLocaleLowerCase();
  const searchedResources = new Set(uploads.filter(item => !query ||
    [displayMaterialTitle(item.title, item.versionId), item.title, item.filename].some(value => value.toLocaleLowerCase().includes(query))
  ).map(item => `${item.kind}:${item.resourceId}`));
  const filteredUploads = listedUploads.filter(item =>
    (materialFilter === "all" || item.kind === materialFilter) && searchedResources.has(`${item.kind}:${item.resourceId}`),
  );
  const emptyProjects = listedProjects.filter(project => !project.versions.length);
  const materialFilterCounts = {
    all: listedUploads.length + emptyProjects.length,
    resume: listedUploads.filter(item => item.kind === "resume").length,
    project: listedUploads.filter(item => item.kind === "project").length + emptyProjects.length,
  } satisfies Record<MaterialFilter, number>;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const version = params.get("materialVersion");
    if (!version) return;
    setMaterialFilter(MATERIAL_FILTERS.find(filter => filter.key === params.get("materialType"))?.key ?? "all");
    const page = Number(params.get("materialPage"));
    setMaterialPage(Number.isSafeInteger(page) && page > 0 ? page : 1);
    setMaterialSearch(params.get("materialSearch") ?? "");
    setReturnVersion(version);
  }, [setMaterialFilter, setMaterialPage]);

  function previewQuery(versionId: string) {
    return new URLSearchParams({ from: "portfolio", materialType: materialFilter,
      materialPage: String(materialPageCurrent), materialSearch, materialVersion: versionId }).toString();
  }

  // Use one offset for empty projects and uploaded resources. A history entry
  // stays under its parent and never consumes a separate page slot.
  const filteredEmpty = materialFilter === "resume" ? [] : emptyProjects.filter(project =>
    displayMaterialTitle(project.name, project.id).toLocaleLowerCase().includes(query));
  const filteredCount = filteredEmpty.length + filteredUploads.length;
  const materialPageCount = Math.max(1, Math.ceil(filteredCount / MATERIAL_PAGE_SIZE));
  const materialPageCurrent = Math.min(materialPage, materialPageCount);
  const start = (materialPageCurrent - 1) * MATERIAL_PAGE_SIZE;
  const end = start + MATERIAL_PAGE_SIZE;
  const emptyRows: EmptyMaterialRow[] = filteredEmpty.slice(start, end).map(project => ({
    key: materialResourceKey("project", project.id), kind: "project", resourceId: project.id, versioned: false, project,
    title: displayMaterialTitle(project.name, project.id),
  }));
  const pagedUploads = filteredUploads.slice(
    Math.max(0, start - filteredEmpty.length), Math.max(0, end - filteredEmpty.length),
  );
  const hasCompletedMaterial = historyLoaded && !historyError && listedUploads.some(item => item.status === "completed");
  const versionRows: SavedMaterialRow[] = pagedUploads.map(item => ({
    key: materialResourceKey(item.kind, item.resourceId), kind: item.kind, resourceId: item.resourceId, versioned: true, item,
    title: displayMaterialTitle(item.title, item.versionId),
    history: uploads.filter(version => version.kind === item.kind && version.resourceId === item.resourceId && version.key !== item.key),
  }));
  const rows: MaterialRow[] = [...emptyRows, ...versionRows];
  const returnedUpload = uploads.find(item => item.versionId === returnVersion);
  const returnedKey = returnedUpload ? materialResourceKey(returnedUpload.kind, returnedUpload.resourceId) : null;
  // A file return outranks an earlier selection until its own material is shown.
  const returningKey = returnVersion && restoredVersion.current !== returnVersion ? returnedKey : null;
  const selected = rows.find(row => row.key === returningKey)
    ?? rows.find(row => row.key === selectedKey)
    ?? rows.find(row => row.key === returnedKey)
    ?? rows.find(row => row.kind === "project" && row.resourceId === targetProject?.id)
    ?? rows[0] ?? null;

  useEffect(() => {
    if (!historyLoaded || !returnVersion || restoredVersion.current === returnVersion) return;
    const returned = uploads.find(item => item.versionId === returnVersion);
    if (!returned) return;
    const index = filteredUploads.findIndex(item => item.kind === returned.kind && item.resourceId === returned.resourceId);
    if (index < 0) return;
    const targetPage = Math.floor((filteredEmpty.length + index) / MATERIAL_PAGE_SIZE) + 1;
    if (targetPage !== materialPageCurrent) {
      setMaterialPage(targetPage);
      return;
    }
    const key = materialResourceKey(returned.kind, returned.resourceId);
    // A different material may have been selected first; switch to the returned
    // material. The returned row is already painted when this effect can find it.
    if (selectedKey !== key) setSelectedKey(key);
    const version = document.getElementById(`material-${returnVersion}`);
    if (!version) return;
    // The existing history disclosure stays collapsed until a file return needs it.
    const history = version.closest("details");
    if (history) history.open = true;
    restoredVersion.current = returnVersion;
    version.scrollIntoView({ block: "nearest" });
    version.querySelector<HTMLElement>("a[href*='/materials/project/']")?.focus({ preventScroll: true });
  }, [historyLoaded, returnVersion, selectedKey, selected?.key, uploads, filteredUploads, filteredEmpty.length, materialPageCurrent, setMaterialPage]);

  return {
    materialFilter, materialPage, materialPageCount, materialPageCurrent, materialSearch,
    materialSearchField, setMaterialFilter, setMaterialPage, setMaterialSearch,
    listedProjects, listedUploads, filteredCount, materialFilterCounts, hasCompletedMaterial,
    newestUploads, previewQuery, emptyRows, versionRows, query, selected, setSelectedKey,
  };
}

function renderMaterialSearchBox({ value, inputRef, onChange, onClear }: {
  value: string;
  inputRef: React.Ref<HTMLInputElement>;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <div className={styles.searchRow}>
      <label className={styles.searchBox}>
        <svg aria-hidden="true" focusable="false" className={styles.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
          <circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" />
        </svg>
        <span className="sr-only">搜索材料</span>
        <input ref={inputRef} type="search" name="materialSearch" className={styles.searchInput} placeholder="名称或文件名"
          value={value} onChange={event => onChange(event.target.value)} />
      </label>
      {value && <button type="button" className="btn-quiet" onClick={onClear}>清除搜索</button>}
    </div>
  );
}

function renderMaterialFilterTabs({ active, counts, onChange }: {
  active: MaterialFilter;
  counts: Record<MaterialFilter, number>;
  onChange: (key: MaterialFilter) => void;
}) {
  return (
    <div className={styles.filters} role="group" aria-label="材料类型筛选">
      {MATERIAL_FILTERS.map(filter => (
        <button key={filter.key} type="button" className={styles.filter} aria-pressed={active === filter.key}
          onClick={() => onChange(filter.key)}>
          {filter.label} <span className={styles.filterCount}>{counts[filter.key]}</span>
        </button>
      ))}
    </div>
  );
}

function renderMaterialListRows({ emptyRows, versionRows, selectedKey, uploadOpen, targetProject, resumeTargetId, onSelect }: {
  emptyRows: EmptyMaterialRow[];
  versionRows: SavedMaterialRow[];
  selectedKey: string | null;
  uploadOpen: boolean;
  targetProject: ProjectView | null;
  resumeTargetId?: string;
  onSelect: (key: string) => void;
}) {
  return (
    <ul className={styles.list} aria-label="材料列表">
      {emptyRows.map(row => {
        const isTarget = uploadOpen && targetProject?.id === row.project.id;
        return <li key={row.key} className={styles.listItem}>
          <button type="button" className={styles.row} aria-pressed={selectedKey === row.key}
            data-material-row={row.resourceId} data-material-kind="project"
            data-upload-target={isTarget || undefined} onClick={() => onSelect(row.key)}>
            <MaterialIcon kind="project" />
            <span className={styles.rowBody}>
              <span className={styles.rowTitle}>{row.title}</span>
              <span className={styles.rowMeta}>{isTarget ? "当前上传目标 · " : ""}尚未保存文件</span>
            </span>
            <span className="material-kind-badge project">项目</span>
          </button>
        </li>;
      })}
      {versionRows.map(row => {
        const { item } = row;
        const uploaded = new Date(item.createdAt);
        const isTarget = uploadOpen && (item.kind === "project" ? targetProject?.id : resumeTargetId) === row.resourceId;
        return <li key={row.key} className={styles.listItem}>
          <button type="button" className={styles.row} aria-pressed={selectedKey === row.key}
            data-material-row={row.resourceId} data-material-kind={item.kind}
            data-material-version={item.versionId} data-upload-target={isTarget || undefined}
            onClick={() => onSelect(row.key)}>
            <MaterialIcon kind={item.kind} />
            <span className={styles.rowBody}>
              <span className={styles.rowTitle}>{row.title}</span>
              <span className={styles.rowMeta}>
                {isTarget && "当前上传目标 · "}第 {item.versionNumber} 版
                {!Number.isNaN(uploaded.valueOf()) && <> · <time dateTime={item.createdAt} title={materialTime.format(uploaded)}>{materialDay.format(uploaded)}</time></>}
                {item.status !== "completed" && <> · {statusText(item.status)}</>}
              </span>
            </span>
            <span className={`material-kind-badge ${item.kind}`}>{item.kind === "resume" ? "简历" : "项目"}</span>
          </button>
        </li>;
      })}
    </ul>
  );
}

const resumeFields = ["姓名", "求职意向", "学校", "专业", "毕业时间", "联系方式", "相关经历与技能"] as const;
type ResumeDraft = Partial<Record<typeof resumeFields[number], string>>;

function renderResumeUploadForm({ online, setOnline, draft, setDraft, matching, returning, currentVersion, title, file, busy, error, onTitleChange, onFileChange, onError, onSubmit }: {
  matching: boolean;
  online: boolean;
  setOnline: (value: boolean) => void;
  draft: ResumeDraft;
  setDraft: React.Dispatch<React.SetStateAction<ResumeDraft>>;
  returning?: boolean;
  currentVersion?: number;
  title: string;
  file: File | null;
  busy: boolean;
  error: string;
  onTitleChange: React.Dispatch<React.SetStateAction<string>>;
  onFileChange: React.Dispatch<React.SetStateAction<File | null>>;
  onError: React.Dispatch<React.SetStateAction<string>>;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <form onSubmit={onSubmit} className="min-w-0">
      <div className="space-y-4">
        {currentVersion && <p className="text-sm leading-6">当前第 {currentVersion} 版。已有报告和投递保留原版。</p>}
        {!matching && !returning && !currentVersion && <label className="block">
          <span className="text-sm font-medium text-slate-700">简历名称</span>
          <input
            required
            maxLength={200}
            name="resumeTitle"
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
          />
        </label>}
        <div className="flex gap-2" role="group" aria-label="简历来源">
          {["上传文件", "在线填写"].map((label, index) =>
            <button key={label} type="button" className="selection-toggle" disabled={busy}
              aria-pressed={online === (index === 1)} onClick={() => { setOnline(index === 1); onError(""); }}>{label}</button>)}
        </div>
        {online ? <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
          {resumeFields.map(key => {
            const note = key === "相关经历与技能";
            const required = note || key === "姓名";
            const props = {
              required, className: "field mt-1 w-full", value: draft[key] ?? "",
              onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                const value = event.target.value;
                setDraft(prev => ({ ...prev, [key]: value }));
                onError("");
              },
            };
            return <label key={key} className={note ? "sm:col-span-2" : undefined}>
              {key}{required && <span className="text-sm text-slate-500">（必填）</span>}
              {note ? <textarea {...props} rows={5} maxLength={6000} placeholder="写下课程、实习或工作中做过的事，以及用到的技能。" />
                : <input {...props} maxLength={60} />}
            </label>;
          })}
          {error && <p className="text-red-800 sm:col-span-2" role="alert">{error}</p>}
        </fieldset> : <MaterialFileDropzone id="resume-file" kind="resume" file={file} target={title.trim() || "新简历"} disabled={busy} error={error} onChange={onFileChange} onError={onError} />}
      </div>
      <button
        type="submit"
        disabled={busy}
        className="mt-5 w-full rounded-lg bg-brand-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-hover disabled:opacity-60"
      >
        {busy ? "正在上传…" : online ? (returning ? "保存简历并返回岗位" : matching ? "保存并查看匹配岗位" : currentVersion ? "保存新版本" : "保存简历") : currentVersion ? "上传新版本" : returning ? "上传简历并返回岗位" : matching ? "上传并查看匹配岗位" : "上传并解析简历"}
      </button>
    </form>
  );
}

function renderProjectUploadForm({ matching, targetProject, activeAttempt, uploadTarget, targetReportVersions, projectBusy, deletingProjectId, attemptReady, attempt, projectName, projectDescription, projectRole, projectFile, projectError, onProjectNameChange, onProjectDescriptionChange, onProjectRoleChange, onProjectFileChange, onProjectError, onSubmit, onResetToAdd }: {
  matching: boolean;
  targetProject: ProjectView | null;
  activeAttempt: ProjectAttempt | null;
  uploadTarget: UploadRecord | null | undefined;
  targetReportVersions: number[] | undefined;
  projectBusy: boolean;
  deletingProjectId: string | null;
  attemptReady: boolean;
  attempt: ProjectAttempt | null;
  projectName: string;
  projectDescription: string;
  projectRole: "portfolio" | "reference";
  projectFile: File | null;
  projectError: string;
  onProjectNameChange: React.Dispatch<React.SetStateAction<string>>;
  onProjectDescriptionChange: React.Dispatch<React.SetStateAction<string>>;
  onProjectRoleChange: React.Dispatch<React.SetStateAction<"portfolio" | "reference">>;
  onProjectFileChange: React.Dispatch<React.SetStateAction<File | null>>;
  onProjectError: React.Dispatch<React.SetStateAction<string>>;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onResetToAdd: () => void;
}) {
  return (
    <form onSubmit={onSubmit} className="min-w-0">
      {(targetProject || activeAttempt) && (
        <div className="mb-4 border-l-2 border-brand-border pl-3 text-sm text-slate-700">
          <p>{targetProject && displayMaterialTitle(targetProject.name, targetProject.id)}
            {uploadTarget && ` · 当前第 ${uploadTarget.versionNumber} 版`}</p>
          {targetReportVersions && <p className="mt-1">原报告使用第 {targetReportVersions.join("、")} 版</p>}
          {activeAttempt && <p className="mt-1">请选择上次的文件继续上传。</p>}
          <button type="button" disabled={projectBusy} onClick={onResetToAdd} className="btn-quiet mt-2">改为添加材料</button>
        </div>
      )}
      <div className="space-y-4">
        {!targetProject && !matching && <>
        <label className="block">
          <span className="text-sm font-medium text-slate-700">项目名称</span>
          <input
            required
            maxLength={200}
            name="projectName"
            value={projectName}
            disabled={projectBusy || !!activeAttempt}
            onChange={(event) => onProjectNameChange(event.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
            placeholder="如：校园二手交易平台"
          />
        </label>
        <label className="block">
          <span className="text-sm font-medium text-slate-700">项目说明</span>
          <textarea
            rows={2}
            maxLength={5000}
            name="projectDescription"
            value={projectDescription}
            disabled={projectBusy || !!activeAttempt}
            onChange={(event) => onProjectDescriptionChange(event.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
            placeholder="你负责了什么，解决了什么问题"
          />
        </label>
        </>}
        <MaterialFileDropzone id="project-file" kind="project" file={projectFile}
          target={targetProject ? displayMaterialTitle(targetProject.name, targetProject.id)
            : projectName.trim() || (matching ? "新项目（使用文件名）" : "新项目（请先填写名称）")}
          disabled={projectBusy} error={projectError} onChange={onProjectFileChange} onError={onProjectError} />
        {!matching && !uploadTarget && !activeAttempt && <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" name="material-role" checked={projectRole === "reference"} disabled={projectBusy}
            onChange={event => onProjectRoleChange(event.target.checked ? "reference" : "portfolio")} />
          这是参考资料
        </label>}
      </div>
      <button
        type="submit"
        disabled={projectBusy || !!deletingProjectId || !attemptReady || (!!attempt && !activeAttempt)}
        className="mt-5 w-full rounded-lg bg-brand-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-hover disabled:opacity-60"
      >
        {projectBusy ? "正在上传…" : activeAttempt ? "重试上传" : uploadTarget ? "上传新版本" : matching ? "上传并查看匹配岗位" : "上传项目"}
      </button>
    </form>
  );
}

export default function PortfolioPage() {
  const { user, status, error, reload } = useAuth();
  if (status === "loading") {
    return <div className="py-20 text-center text-sm text-slate-500">正在确认登录状态…</div>;
  }
  if (status === "error") return <ErrorNotice message={`暂时无法确认会话：${error}`} retry={() => void reload()} />;
  if (!user) {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-slate-200 bg-white p-8 text-center">
        <h1 className="text-xl font-bold text-slate-900">请先登录</h1>
        <p className="mt-2 text-sm text-slate-500">登录求职者账号后才能查看和上传自己的材料。</p>
        <LoginLink className="btn mt-5 inline-flex">前往登录</LoginLink>
      </div>
    );
  }
  if (user.role !== "student") {
    return <p className="rounded-xl bg-amber-50 p-8 text-center text-amber-800">请使用求职者账号管理个人材料。</p>;
  }
  // Changing accounts unmounts all personal history, pending files and async page state.
  return <Suspense fallback={<p role="status">正在打开材料…</p>}><PortfolioRoute userId={user.id} /></Suspense>;
}

function PortfolioRoute({ userId }: { userId: string }) {
  const query = useSearchParams();
  const matching = query.get("match") === "1";
  const router = useRouter();
  return <PortfolioWorkspace key={userId + matching + (jobResumeReturnTarget(query)?.key ?? "")} userId={userId} matching={matching} router={router} />;
}

function PortfolioWorkspace({ userId, matching = false, router }: { userId: string; matching?: boolean; router?: ReturnType<typeof useRouter> | null }) {
  const searchParams = useSearchParams();
  const returnTarget = jobResumeReturnTarget(searchParams);
  const returnTargetKey = returnTarget?.key ?? "";
  const returnJobId = returnTarget?.jobId ?? "";
  const [resumeTitle, setResumeTitle] = useState("求职简历");
  const [resumeFile, setResumeFile] = useState<File | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [projectRole, setProjectRole] = useState<"portfolio" | "reference">("portfolio");
  const [projectFile, setProjectFile] = useState<File | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const resumeAttempt = useRef<ResumeAttempt | null>(null);
  const [projectBusy, setProjectBusy] = useState(false);
  const [resumeError, setResumeError] = useState("");
  const [projectError, setProjectError] = useState("");
  const { resumes, setResumes, projects, setProjects, historyLoaded, historyError, historyRequest, loadHistory } = useMaterialHistory();
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState<ProjectAttempt | null>(null);
  const attemptRef = useRef<ProjectAttempt | null>(null);
  const projectSubmitting = useRef(false);
  const [attemptReady, setAttemptReady] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const uploadOpener = useRef<HTMLButtonElement | null>(null);
  const addMaterialButton = useRef<HTMLButtonElement>(null);
  const [uploadKind, setUploadKind] = useState<"resume" | "project" | null>(matching ? "resume" : null);
  const [recentUpload, setRecentUpload] = useState<UploadedMaterial | null>(null);
  const [reportMaterials, setReportMaterials] = useState<MatchReport["materials"]>();
  const followUp = Boolean(searchParams.get("growthTask") || (
    searchParams.get("sourceReport") && searchParams.get("sourceRequirement")
  ));
  const uploadResult = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!recentUpload || matching || !uploadResult.current) return;
    uploadResult.current.scrollIntoView({ block: "start" });
    uploadResult.current.focus({ preventScroll: true });
  }, [recentUpload, matching]);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const filter = useState<MaterialFilter>("all");
  const page = useState(1);
  const deletingProject = useRef(false);
  const [selectedProject, setSelectedProject] = useState<ProjectView | null>(null);
  const [resumingUpload, setResumingUpload] = useState(false);
  const activeAttempt = resumingUpload ? attempt : null;
  const targetProject = activeAttempt ? activeAttempt.project : selectedProject;

  const rememberAttempt = useCallback((next: ProjectAttempt | null) => {
    attemptRef.current = next;
    setAttempt(next);
    writeAttempt(window.sessionStorage, userId, next);
  }, [userId]);

  useEffect(() => {
    resumeAttempt.current = readResumeAttempt(window.sessionStorage, userId);
  }, [userId]);

  useEffect(() => {
    const saved = readAttempt(window.sessionStorage, userId);
    attemptRef.current = saved;
    setAttempt(saved);
    if (saved && !matching) {
      setResumingUpload(true);
      setUploadKind("project"); setUploadOpen(true);
      setProjectName(saved.name);
      setProjectDescription(saved.description);
      setProjectRole(saved.materialRole);
    }
    setAttemptReady(true);
  }, [userId, matching]);

  const uploads = useMemo<UploadRecord[]>(() => [
    ...resumes.flatMap((resume) => resume.versions.map((version) => ({
      ...version, key: `resume-${version.id}`, kind: "resume" as const,
      title: resume.title, filename: version.originalFilename ?? "历史简历",
      resourceId: resume.id, versionId: version.id, progress: version.progress ?? 0,
      currentStep: version.currentStep ?? statusText(version.status),
      errorMessage: version.errorMessage ?? undefined,
    }))),
    ...projects.flatMap((project) => project.versions.map((version) => ({
      ...version, key: `project-${version.id}`, kind: "project" as const,
      title: project.name, filename: version.originalFilename ?? "历史项目压缩包",
      resourceId: project.id, versionId: version.id, progress: version.progress ?? 0,
      currentStep: version.currentStep ?? statusText(version.status),
      errorMessage: version.errorMessage ?? undefined,
    }))),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [resumes, projects]);

  const reportVersions = new Map<string, number[]>();
  for (const material of reportMaterials ?? []) {
    const owned = uploads.find(item => item.kind === material.kind && item.versionId === material.id);
    if (owned) {
      const key = `${owned.kind}:${owned.resourceId}`;
      const versions = reportVersions.get(key) ?? [];
      if (!versions.includes(owned.versionNumber)) reportVersions.set(key, [...versions, owned.versionNumber]);
    }
  }
  const {
    materialFilter, materialPageCount, materialPageCurrent, materialSearch,
    materialSearchField, setMaterialFilter, setMaterialPage, setMaterialSearch,
    listedProjects, listedUploads, filteredCount, materialFilterCounts, hasCompletedMaterial,
    newestUploads, previewQuery, emptyRows, versionRows, query, selected, setSelectedKey,
  } = useMaterialRegister({ filter, page, uploads, projects, reportVersions, historyLoaded, historyError, targetProject });
  const [resumeTargetId, setResumeTargetId] = useState<string>();
  const resumeTarget = newestUploads.find(item => item.kind === "resume" && item.resourceId === resumeTargetId);
  const uploadTarget = targetProject && newestUploads.find(item => item.kind === "project" && item.resourceId === targetProject.id);
  const targetReportVersions = uploadTarget ? reportVersions.get(`project:${uploadTarget.resourceId}`) : undefined;
  useActiveAnalysisTasks(uploads, loadHistory);
  const [pendingJobReturn, setPendingJobReturn] = useState<PendingJobReturn | null>(null);
  const jobReturnReplaced = useRef<string | null>(null);
  const [online, setOnline] = useState(false);
  const [draft, setDraft] = useState<ResumeDraft>({});
  const onlineFile = useRef<{ text: string; file: File } | null>(null);

  async function submitResume(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResumeError("");
    let sourceFile = resumeFile;
    if (online) {
      if (!draft["姓名"]?.trim() || !draft["相关经历与技能"]?.trim()) {
        setResumeError("请填写姓名和相关经历与技能。");
        return;
      }
      const text = resumeFields.filter(key => draft[key]?.trim()).map(key => key + "：" + draft[key]!.trim()).join("\n");
      if (onlineFile.current?.text !== text) {
        onlineFile.current = { text, file: new File([text], "求职简历.txt", { type: "text/plain;charset=utf-8" }) };
      }
      sourceFile = onlineFile.current.file;
    }
    if (!sourceFile) {
      setResumeError("请选择简历文件");
      return;
    }
    const invalid = materialFileError("resume", sourceFile);
    if (invalid) { setResumeError(invalid); return; }
    if (resumeTargetId && !resumeTarget) {
      setResumeError("找不到当前简历，请刷新材料库后重新选择。");
      return;
    }
    const title = resumeTitle.trim();
    const attempt = resumeAttemptMatches(resumeAttempt.current, title, sourceFile, resumeTargetId)
      ? resumeAttempt.current
      : newResumeAttempt(title, sourceFile, resumeTargetId);
    resumeAttempt.current = attempt;
    writeResumeAttempt(window.sessionStorage, userId, attempt);
    const pendingReturn = returnTarget && !matching && historyLoaded && !historyError
      && latestReadyResumeVersion(resumes) === null
      ? { userId, jobId: returnTarget.jobId, key: returnTarget.key, projectVersionIds: [...returnTarget.projectVersionIds] }
      : null;
    setResumeBusy(true);
    const tracking = pendingReturn || followUp ? undefined : submittedMaterial("resume", attempt.requestId);
    try {
      const binding = bindApiSession(userId, "student");
      const saved = resumeTargetId
        ? await api.uploadResumeVersion(resumeTargetId, sourceFile, attempt.requestId, binding)
        : await api.uploadResume(title, sourceFile, attempt.requestId, binding);
      if (resumeTargetId && saved.resumeId !== resumeTargetId) throw new Error("请刷新材料库核对本次上传。");
      setResumeTargetId(undefined);
      uploadOutcome(tracking, saved.versionId);
      resumeAttempt.current = null;
      writeResumeAttempt(window.sessionStorage, userId, null);
      setRecentUpload({ kind: "resume", versionId: saved.versionId });
      setUploadOpen(false);
      if (pendingReturn) setPendingJobReturn({ ...pendingReturn, versionId: saved.versionId });
      setNotice("");
      await loadHistory();
      setResumeFile(null);
      setOnline(false); setDraft({}); onlineFile.current = null;
    } catch (reason) {
      uploadOutcome(tracking, undefined, reason);
      setResumeError(errorMessage(reason));
    } finally {
      setResumeBusy(false);
    }
  }

  async function submitProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (projectSubmitting.current || deletingProject.current) return;
    if (attemptRef.current && !resumingUpload) return;
    setProjectError("");
    if (!projectFile) {
      setProjectError("请选择项目压缩包或作品文档");
      return;
    }
    const invalid = materialFileError("project", projectFile);
    if (invalid) { setProjectError(invalid); return; }
    if (!projectName.trim()) {
      setProjectError("请填写项目名称");
      return;
    }
    projectSubmitting.current = true;
    setProjectBusy(true);
    let tracking: string | undefined;
    try {
      const pending = attemptRef.current;
      const role = uploadTarget?.materialRole === "reference" || pending?.materialRole === "reference"
        ? "reference" : uploadTarget?.materialRole ?? projectRole;
      const current = pending ? { ...pending, materialRole: role }
        : newProjectAttempt(projectName.trim(), projectDescription.trim(), selectedProject, role);
      if (!followUp) tracking = submittedMaterial("project", current.uploadRequestId);
      setResumingUpload(true);
      rememberAttempt(current);
      const saved = await submitProjectAttempt(api, current, projectFile, rememberAttempt);
      uploadOutcome(tracking, saved.versionId);
      setRecentUpload({ kind: "project", versionId: saved.versionId });
      setUploadOpen(false);
      rememberAttempt(null);
      setResumingUpload(false);
      setSelectedProject(null);
      setNotice("");
      setProjectName("");
      setProjectDescription("");
      setProjectRole("portfolio");
      setProjectFile(null);
      await loadHistory();
    } catch (reason) {
      uploadOutcome(tracking, undefined, reason);
      setProjectError(errorMessage(reason));
      // Also reveal a project created before the ZIP request failed or its response was lost.
      await loadHistory();
    } finally {
      projectSubmitting.current = false;
      setProjectBusy(false);
    }
  }

  function openUpload(kind: "resume" | "project" | null, project: ProjectView | null = null, resumeAttempt = false, trigger?: HTMLButtonElement) {
    if (projectSubmitting.current || deletingProject.current || resumeBusy) return;
    if (trigger) uploadOpener.current = trigger;
    setUploadOpen(true);
    setUploadKind(kind);
    setOnline(false); setDraft({}); onlineFile.current = null;
    setResumeTargetId(undefined);
    setResumeTitle("求职简历");
    setResumeFile(null);
    setResumeError("");
    requestAnimationFrame(() => { const target = document.getElementById("upload-workspace-title"); target?.scrollIntoView({ block: "nearest" }); target?.focus({ preventScroll: true }); });
    setSelectedProject(project);
    setResumingUpload(resumeAttempt);
    const saved = resumeAttempt ? attemptRef.current : null;
    setProjectName(saved?.name ?? project?.name ?? "");
    setProjectDescription(saved?.description ?? project?.description ?? "");
    setProjectRole(saved?.materialRole ?? newestUploads.find(item => item.kind === "project" && item.resourceId === project?.id)?.materialRole ?? "portfolio");
    setProjectFile(null);
    setProjectError("");
  }

  function openResumeVersion(id: string, title: string, trigger?: HTMLButtonElement) {
    if (projectSubmitting.current || deletingProject.current || resumeBusy) return;
    openUpload("resume", null, false, trigger);
    setResumeTargetId(id);
    setResumeTitle(title);
    setSelectedKey(materialResourceKey("resume", id));
  }

  function closeUpload() {
    setUploadOpen(false);
    setResumeTargetId(undefined);
    setResumeFile(null);
    const trigger = uploadOpener.current;
    uploadOpener.current = null;
    (trigger?.isConnected ? trigger : addMaterialButton.current)?.focus();
  }

  function discardUpload() {
    if (!window.confirm("放弃本地上传恢复？如果服务器已收到上次文件，已保存的材料仍会保留。")) return;
    rememberAttempt(null);
    if (resumingUpload) openUpload("project");
  }

  async function archiveMaterial(kind: UploadRecord["kind"], resourceId: string, name: string) {
    if (projectSubmitting.current || deletingProject.current || resumeBusy) return;
    if (kind === "project" && attemptRef.current?.project?.id === resourceId) {
      setDeleteError("请先继续或放弃该项目的未完成上传，再移出材料库。");
      return;
    }
    if (!window.confirm(`从材料库删除「${name}」及其所有版本？历史报告会保留。`)) return;
    deletingProject.current = true;
    setDeletingProjectId(resourceId);
    setDeleteError("");
    setNotice("");
    try {
      await api.archiveMaterial(kind, resourceId, true);
      // Ignore a list request started before the archive was committed.
      ++historyRequest.current;
      if (kind === "project") {
        setProjects(current => current.filter(project => project.id !== resourceId));
        if (selectedProject?.id === resourceId) {
          setSelectedProject(null);
          setUploadOpen(false);
          setProjectFile(null);
        }
      } else {
        if (resumeTargetId === resourceId) closeUpload();
        setResumes(current => current.filter(resume => resume.id !== resourceId));
      }
      setNotice("已移出材料库。历史报告、已授权投递和引用文件均保留。");
    } catch (reason) {
      setDeleteError(`移除材料失败：${errorMessage(reason)}`);
    } finally {
      deletingProject.current = false;
      setDeletingProjectId(null);
    }
  }

  // The detail pane always describes the selected row, whatever page or filter is showing.
  const selectedItem = selected?.versioned ? selected.item : null;
  const selectedProjectRecord = selectedItem?.kind === "project" ? projects.find(value => value.id === selectedItem.resourceId) : undefined;
  const locked = projectBusy || resumeBusy || !!deletingProjectId;

  const uploaded = recentUpload && uploads.find(row => row.kind === recentUpload.kind && row.versionId === recentUpload.versionId);
  const uploadedMatchHref = !matching && !followUp && uploaded?.status === "completed" ? materialMatchHref(uploaded.kind, uploaded.versionId) : null;
  const pendingReturnVersion = pendingJobReturn && uploads.find(row => row.kind === "resume" && row.versionId === pendingJobReturn.versionId);
  const pendingReturnReady = pendingReturnVersion?.status === "completed";
  useEffect(() => {
    if (!uploaded) return;
    if (uploaded.status === "completed") parseOutcome(uploaded.versionId, true);
    if (uploaded.status === "failed" || uploaded.status === "cancelled") parseOutcome(uploaded.versionId, false);
  }, [uploaded]);
  useEffect(() => {
    if (!matching || !uploaded || uploaded.status !== "completed" || !router?.replace) return;
    const query = new URLSearchParams({ match: "1", [uploaded.kind === "resume" ? "resumeVersionId" : "projectVersionId"]: uploaded.versionId });
    router.replace(`/recommendations?${query}`);
  }, [matching, uploaded, router]);
  useEffect(() => {
    if (!pendingJobReturn || !pendingReturnReady || !router?.replace || matching) return;
    if (pendingJobReturn.userId !== userId) return;
    if (!returnTargetKey || returnTargetKey !== pendingJobReturn.key || returnJobId !== pendingJobReturn.jobId) return;
    if (jobReturnReplaced.current === pendingJobReturn.versionId) return;
    jobReturnReplaced.current = pendingJobReturn.versionId;
    router.replace(jobReturnHref(pendingJobReturn.jobId, pendingJobReturn.versionId, pendingJobReturn.projectVersionIds));
  }, [matching, pendingJobReturn, pendingReturnReady, returnJobId, returnTargetKey, router, userId]);

  const guideReady = historyLoaded && !historyError && !projectBusy && !resumeBusy && !activeAttempt
    && !uploads.some(row => !TERMINAL_STATUSES.has(row.status));
  const needsResume = guideReady && !uploads.some(row => row.kind === "resume" && row.status === "completed");
  const needsProject = guideReady && !uploads.some(row =>
    row.kind === "project" && row.materialRole !== "reference" && row.status === "completed");
  const form = <section id="add-materials" className="material-upload-surface">
          <div className="material-upload-heading">
            <h2 id="upload-workspace-title" tabIndex={-1} className="scroll-mt-24 text-lg font-semibold">{uploadKind === "resume" ? (resumeTargetId ? "上传简历新版" : "上传简历") : uploadKind === "project" ? (activeAttempt ? "继续上次上传" : uploadTarget ? "上传新版本" : "上传项目") : "添加材料"}</h2>
            {!matching && <button type="button" className="btn-quiet" disabled={resumeBusy || projectBusy} onClick={closeUpload}>收起</button>}
          </div>
          {!targetProject && !resumeTargetId && !activeAttempt && <div className="material-upload-kind-switch" role="group" aria-label="上传材料类型">
            <button type="button" disabled={projectBusy || resumeBusy} data-guide={needsResume && !uploadKind ? "resume" : undefined} aria-pressed={uploadKind === "resume"} onClick={() => { setUploadKind("resume"); setResumeError(""); }}>上传简历</button>
            <button type="button" disabled={projectBusy || resumeBusy} data-guide={needsProject && !needsResume && !uploadKind ? "project" : undefined} aria-pressed={uploadKind === "project"} onClick={() => { setUploadKind("project"); setProjectError(""); }}>上传项目</button>
          </div>}
          {attempt && !activeAttempt && (!matching || uploadKind === "project") && <div className="mb-4">
            <p className="text-sm text-slate-700">上次项目未传完。请先继续或放弃恢复，再上传新项目。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {matching ? <Link className="btn-secondary" href="/portfolio">回材料库继续</Link>
                : <button type="button" className="btn-secondary" disabled={resumeBusy || projectBusy} onClick={() => openUpload("project", null, true)}>继续上次上传</button>}
              <button type="button" className="btn-quiet" disabled={resumeBusy || projectBusy} onClick={discardUpload}>放弃恢复</button>
            </div>
          </div>}
      <div className="max-w-3xl">
        {uploadKind === "resume" && renderResumeUploadForm({
            matching, currentVersion: resumeTarget?.versionNumber, title: resumeTitle, file: resumeFile, busy: resumeBusy, error: resumeError,
            online, setOnline, draft, setDraft,
            onTitleChange: setResumeTitle, onFileChange: setResumeFile, onError: setResumeError,
            onSubmit: submitResume,
          })}

        {uploadKind === "project" && renderProjectUploadForm({
            matching, targetProject, activeAttempt, uploadTarget, targetReportVersions, projectBusy,
            deletingProjectId, attemptReady, attempt, projectName, projectDescription, projectRole,
            projectFile, projectError, onProjectNameChange: setProjectName,
            onProjectDescriptionChange: setProjectDescription, onProjectRoleChange: setProjectRole,
            onProjectFileChange: file => {
              if (matching) setProjectName(file ? file.name.replace(/\.[^.]+$/, "").trim().slice(0, 200) || "个人项目" : "");
              setProjectFile(file);
            }, onProjectError: setProjectError, onSubmit: submitProject,
            onResetToAdd: () => openUpload(null),
          })}
      </div>

      </section>;

  // A first resume requested by a job has only one destination. Keep it
  // separate from the library, including while a new version is being parsed.
  const returnToJob = !matching && returnTarget && (pendingJobReturn || !latestReadyResumeVersion(resumes)) ? returnTarget : null;
  if (matching || returnToJob) {
    const failed = uploaded?.status === "failed" || uploaded?.status === "cancelled";
    const jobTitle = returnToJob && displayJobTitle(returnToJob.jobTitle, returnToJob.jobId);
    return <section className={styles.matchUpload} aria-labelledby="find-work-title">
      <header>
        <h1 id="find-work-title" className="page-title">{recentUpload ? failed ? "这份材料没能解析" : returnToJob ? "正在解析简历" : "正在匹配岗位" : returnToJob ? "补充简历" : "用你的材料找岗位"}</h1>
        {returnToJob && !failed && <p>解析完成后会自动回到{jobTitle ? `「${jobTitle}」` : "原岗位"}，并选好这份简历。不会自动投递。</p>}
        {!returnToJob && !recentUpload && <p>上传或在线填写简历，查看匹配岗位。作品选填。投递前，企业看不到你的材料。</p>}
      </header>
      {!recentUpload && returnToJob ? <div className="material-upload-surface">
        {historyError ? <ErrorNotice message={historyError} retry={() => void loadHistory(true)} />
          : !historyLoaded ? <p role="status">正在读取材料…</p>
          : renderResumeUploadForm({
            matching: false, returning: true, title: resumeTitle, file: resumeFile, busy: resumeBusy, error: resumeError,
            online, setOnline, draft, setDraft,
            onTitleChange: setResumeTitle, onFileChange: setResumeFile, onError: setResumeError, onSubmit: submitResume,
          })}
      </div> : !recentUpload ? form : <div className="material-upload-surface">
        {historyError ? <ErrorNotice message={historyError} retry={() => void loadHistory(true)} />
          : !uploaded ? <p role="status">材料已上传，正在读取处理进度…</p>
          : <div role={failed ? "alert" : "status"}>
            <p className="mb-4 font-semibold">{uploaded.filename}</p>
            {materialProgressFields(uploaded, uploaded.title)}
          </div>}
        {!failed && !historyError && uploaded?.status !== "completed" && <button type="button" className="action-link mt-4" onClick={() => void loadHistory(true)}>刷新进度</button>}
        {failed && <button type="button" className="btn mt-4" onClick={() => { setPendingJobReturn(null); setRecentUpload(null); }}>换一份材料</button>}
      </div>}
      {returnToJob ? <Link href={jobReturnHref(returnToJob.jobId, null, returnToJob.projectVersionIds)} className="action-link">返回岗位</Link>
        : <Link href="/portfolio" className="action-link">管理我的材料</Link>}
    </section>;
  }

  return (
    <div className="review-workspace material-workspace space-y-5">
      <Suspense fallback={null}><PortfolioJobReturnBanner resumes={resumes} /></Suspense>
      <Suspense fallback={null}><MaterialUploadIntent projects={projects} resumes={resumes} ready={historyLoaded && attemptReady} onOpen={intent => {
        if ((intent.kind === "project" && attemptRef.current) || projectSubmitting.current || deletingProject.current || resumeBusy) return false;
        if (intent.kind === "resume" && intent.resumeId) openResumeVersion(intent.resumeId, intent.title || "求职简历");
        else openUpload(intent.kind, intent.kind === "project" ? intent.project ?? null : null);
        return true;
      }} /></Suspense>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="page-title">我的材料</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/demo" className="shrink-0 whitespace-nowrap text-sm font-medium text-brand-ink underline-offset-4 hover:underline">示例材料库</Link>
          {hasCompletedMaterial && !recentUpload && <Link href="/applications" className="btn-secondary">查看匹配岗位</Link>}
          <button data-match-start="true" data-guide={!uploadOpen ? needsResume ? "resume" : needsProject ? "project" : undefined : undefined} ref={addMaterialButton} type="button" className={followUp || recentUpload || uploadOpen ? "btn-secondary" : "btn"} disabled={projectBusy || resumeBusy || !!deletingProjectId} onClick={event => openUpload(null, null, false, event.currentTarget)}>添加材料</button>
        </div>
      </header>
      {notice && <p role="status" className="rounded-xl bg-brand-surface p-3 text-sm text-brand-ink">{notice}</p>}
      {(followUp || recentUpload) && <div ref={uploadResult} tabIndex={-1} className="scroll-mt-24">
        <Suspense fallback={null}><GrowthUploadReturn uploaded={recentUpload} /></Suspense>
        <Suspense fallback={null}><ReportUploadReturn uploaded={recentUpload} uploads={uploads} onMaterials={setReportMaterials} /></Suspense>
        {!followUp && recentUpload && <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-brand-line bg-brand-surface p-3 text-sm text-brand-ink">
          {uploadedMatchHref ? <>
            <span className="min-w-0 flex-1">材料已解析。</span>
            <Link className="btn shrink-0" data-guide={!needsResume && !needsProject && !uploadOpen && guideReady ? "recommend" : undefined} href={uploadedMatchHref}>查看该材料的匹配岗位</Link>
          </> : uploaded?.status === "failed" || uploaded?.status === "cancelled"
            ? <>
              <span className="min-w-0 flex-1">这份材料没能解析。请检查文件后重新上传。</span>
              <button type="button" className="btn-secondary shrink-0" disabled={locked} onClick={event => {
                if (uploaded?.kind === "project") openUpload("project", projects.find(project => project.id === uploaded.resourceId) ?? null, false, event.currentTarget);
                else if (uploaded?.kind === "resume") {
                  const resume = resumes.find(resume => resume.id === uploaded.resourceId);
                  if (resume) openResumeVersion(resume.id, resume.title, event.currentTarget);
                  else openUpload("resume", null, false, event.currentTarget);
                }
              }}>重新选择文件</button>
            </>
            : "材料已保存，正在解析…"}
        </div>}
      </div>}

      <div className={styles.ledger}>
      <section className={styles.register} aria-labelledby="material-register-title">
        <div className={styles.registerHead}>
          <h2 id="material-register-title" className={styles.registerTitle}>项目与简历</h2>
          <button type="button" onClick={() => void loadHistory(true)} className="btn-ghost shrink-0 whitespace-nowrap">刷新列表</button>
        </div>
        {renderMaterialSearchBox({
          value: materialSearch, inputRef: materialSearchField,
          onChange: value => { setMaterialSearch(value); setMaterialPage(1); },
          onClear: () => { setMaterialSearch(""); setMaterialPage(1); materialSearchField.current?.focus(); },
        })}
        {materialFilterCounts.all > 0 && (
          renderMaterialFilterTabs({
            active: materialFilter, counts: materialFilterCounts,
            onChange: key => { setMaterialFilter(key); setMaterialPage(1); },
          })
        )}
        {historyError && (
          <p role="alert" className={styles.errorNotice}>
            材料列表暂时无法更新：{historyError}。请点击“刷新列表”重试。
          </p>
        )}
        {!historyLoaded && !historyError && <p className={styles.listMessage}>正在加载已保存材料…</p>}
        {deleteError && <p role="alert" className={styles.errorNotice}>{deleteError}</p>}
        {deletingProjectId && <p role="status" className={styles.listMessage}>正在移除材料…</p>}
        {renderMaterialListRows({
          emptyRows, versionRows, selectedKey: selected?.key ?? null, uploadOpen, targetProject, resumeTargetId,
          onSelect: setSelectedKey,
        })}
        {materialFilterCounts.all > 0 && !filteredCount && (
          <p className={styles.listMessage}>{query ? "没有匹配的材料。" : "当前筛选类型暂无材料。"}</p>
        )}
        {materialPageCount > 1 && (
          <div className={styles.pagination}>
            <ListPagination label="材料分页" value={{ total: filteredCount, page: materialPageCurrent, pageSize: MATERIAL_PAGE_SIZE }} busy={false} onPage={setMaterialPage} />
          </div>
        )}
        {historyLoaded && !historyError && !listedUploads.length && !listedProjects.length && (
          <p className={styles.emptyState}>暂无材料，请添加简历或项目。</p>
        )}
      </section>
      <aside className={styles.aside} aria-label="材料上传与版本">
      {uploadOpen && form}
      {selected && (selected.versioned
        ? <MaterialDetailPane key={selected.key} item={selected.item} history={selected.history} title={selected.title}
            ownerId={userId} previewQuery={previewQuery}
            reportVersions={reportVersions.get(`${selected.item.kind}:${selected.item.resourceId}`)}
            isTarget={uploadOpen && (selected.item.kind === "resume"
              ? resumeTargetId === selected.item.resourceId : targetProject?.id === selected.item.resourceId)}
            onUploadVersion={selected.item.kind === "resume"
              ? trigger => openResumeVersion(selected.item.resourceId, selected.title, trigger)
              : selectedProjectRecord ? trigger => openUpload("project", selectedProjectRecord, false, trigger) : undefined}
            uploadDisabled={locked}
            onArchive={() => void archiveMaterial(selected.item.kind, selected.item.resourceId, selected.title)}
            archiveDisabled={locked} />
        : <EmptyMaterialPane key={selected.key} project={selected.project} title={selected.title}
            isTarget={uploadOpen && targetProject?.id === selected.project.id}
            locked={locked}
            onUpload={trigger => openUpload("project", selected.project, false, trigger)}
            onArchive={() => void archiveMaterial("project", selected.project.id, selected.title)}
            archiveDisabled={locked} />)}
      </aside>
      </div>

    </div>
  );
}





