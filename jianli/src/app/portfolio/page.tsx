"use client";

import { displayMaterialTitle } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import LoginLink from "@/components/LoginLink";
import MaterialFileDropzone from "@/components/MaterialFileDropzone";
import { isListedMaterialProject, latestMaterialVersions, materialFileError, materialResourceKey, type UploadedMaterial } from "@/lib/material-upload";
import GrowthUploadReturn from "@/components/GrowthUploadReturn";
import ReportUploadReturn from "@/components/ReportUploadReturn";
import PortfolioJobReturnBanner from "@/components/PortfolioJobReturnBanner";
import MaterialUploadIntent from "@/components/MaterialUploadIntent";
import WorkbenchTabs from "@/components/WorkbenchTabs";
import { jobReturnQuery, safeJobTitle, safeReturnJob } from "@/lib/job-return.js";
import ListPagination from "@/components/ListPagination";
import OverflowMenu from "@/components/OverflowMenu";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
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
import type { MatchReport } from "@/lib/api/domain";
import {
  newProjectAttempt, newResumeAttempt, readAttempt, readResumeAttempt, resumeAttemptMatches, submitProjectAttempt, writeAttempt, writeResumeAttempt,
  type ProjectAttempt, type ResumeAttempt,
} from "@/lib/portfolio-upload";
import styles from "./material-cards.module.css";

interface UploadRecord {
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
        {item.materialRole === "reference" && <span className="text-sm text-slate-600">第三方参考</span>}
        {!complete && <p className="material-row-status" data-status={item.status}>{statusText(item.status)}</p>}
      </div>
      <div className={`${styles.metadata} text-sm leading-6 text-slate-700`}>
        <span className="whitespace-nowrap">第 {item.versionNumber} 版</span>
        <time className="text-slate-600" dateTime={item.createdAt} title={date.toLocaleString("zh-CN")}>{Number.isNaN(date.valueOf()) ? "—" : materialTime.format(date)}</time>
      </div>
      {!complete && materialProgressFields(item, title)}
      <div className={styles.actions}>
        {complete && item.kind === "project" && <Link className="btn-ghost" href={`/materials/project/${item.versionId}?${previewQuery}`}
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
          {isTarget && <span className={styles.targetNote}>当前上传目标</span>}
        </div>
        <h2 className={styles.detailTitle}>{title}</h2>
        <div className={styles.detailActions}>
          {complete && item.kind === "project" && <Link className="btn" href={`/materials/project/${item.versionId}?${previewQuery(item.versionId)}`}
            onNavigate={() => rememberProjectPreview(ownerId, item, title)}>查看内容</Link>}
          {onUploadVersion && <button type="button" className="btn-ghost" disabled={uploadDisabled} onClick={event => onUploadVersion(event.currentTarget)}>上传新版</button>}
          {!complete && item.taskId && <Suspense fallback={<Link className={failed ? "btn" : "btn-secondary"} href={`/tasks/${item.taskId}`}>{failed ? "查看原因 / 重试任务" : "查看处理记录"}</Link>}><JobReturnTaskLink taskId={item.taskId} failed={failed} /></Suspense>}
        </div>
        {item.materialRole === "reference" && <p className={styles.detailNote}>第三方参考</p>}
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
  return <PortfolioWorkspace key={user.id} userId={user.id} />;
}

function PortfolioWorkspace({ userId }: { userId: string }) {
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
  const [resumes, setResumes] = useState<ResumeHistory[]>([]);
  const [projects, setProjects] = useState<ProjectHistory[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState<ProjectAttempt | null>(null);
  const attemptRef = useRef<ProjectAttempt | null>(null);
  const projectSubmitting = useRef(false);
  const [attemptReady, setAttemptReady] = useState(false);
  const historyRequest = useRef(0);
  const [uploadOpen, setUploadOpen] = useState(false);
  const uploadOpener = useRef<HTMLButtonElement | null>(null);
  const addMaterialButton = useRef<HTMLButtonElement>(null);
  const [uploadKind, setUploadKind] = useState<"resume" | "project" | null>(null);
  const [recentUpload, setRecentUpload] = useState<UploadedMaterial | null>(null);
  const [reportMaterials, setReportMaterials] = useState<MatchReport["materials"]>();
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [materialFilter, setMaterialFilter] = useState<MaterialFilter>("all");
  const [materialPage, setMaterialPage] = useState(1);
  const deletingProject = useRef(false);
  const [selectedMaterial, setSelectedMaterial] = useState<ProjectView | ResumeHistory | null>(null);
  const [resumingUpload, setResumingUpload] = useState(false);
  const [materialSearch, setMaterialSearch] = useState("");
  // The chosen list row; a page or filter change falls back to its first row.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const materialSearchField = useRef<HTMLInputElement>(null);
  const activeAttempt = resumingUpload ? attempt : null;
  const targetProject = activeAttempt ? activeAttempt.project : selectedMaterial && "name" in selectedMaterial ? selectedMaterial : null;
  // A list refresh must never turn an append into a new resume.
  const targetResume = selectedMaterial && "title" in selectedMaterial ? selectedMaterial : null;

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
    if (saved) {
      setResumingUpload(true);
      setUploadKind("project"); setUploadOpen(true);
      setProjectName(saved.name);
      setProjectDescription(saved.description);
      setProjectRole(saved.materialRole);
    }
    setAttemptReady(true);
  }, [userId]);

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
  const newestUploads = latestMaterialVersions(uploads).sort(
    (a, b) => Number(reportVersions.has(`${b.kind}:${b.resourceId}`)) - Number(reportVersions.has(`${a.kind}:${a.resourceId}`)),
  );
  const [returnVersion, setReturnVersion] = useState<string | null>(null);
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
  const materialFilterCounts = {
    all: listedUploads.length,
    resume: listedUploads.filter(item => item.kind === "resume").length,
    project: listedUploads.filter(item => item.kind === "project").length,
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
  }, []);
  function previewQuery(versionId: string) {
    return new URLSearchParams({ from: "portfolio", materialType: materialFilter,
      materialPage: String(materialPageCurrent), materialSearch, materialVersion: versionId }).toString();
  }
  const materialPageCount = Math.max(1, Math.ceil(filteredUploads.length / MATERIAL_PAGE_SIZE));
  // Refreshes and archive restore can shrink the list while page > 1; fall
  // back to the last valid page at render time instead of showing a blank page.
  const materialPageCurrent = Math.min(materialPage, materialPageCount);
  const pagedUploads = filteredUploads.slice(
    (materialPageCurrent - 1) * MATERIAL_PAGE_SIZE,
    materialPageCurrent * MATERIAL_PAGE_SIZE,
  );
  const hasCompletedMaterial = historyLoaded && !historyError && listedUploads.some(item => item.status === "completed");
  const uploadTarget = targetProject && newestUploads.find(item => item.kind === "project" && item.resourceId === targetProject.id);
  const resumeUploadTarget = targetResume && newestUploads.find(item => item.kind === "resume" && item.resourceId === targetResume.id);
  const targetReportVersions = uploadTarget ? reportVersions.get(`project:${uploadTarget.resourceId}`) : undefined;
  const resumeTargetReportVersions = resumeUploadTarget ? reportVersions.get(`resume:${resumeUploadTarget.resourceId}`) : undefined;

  // One compact, selectable row per owned material, in the existing page order:
  // projects without a file first, then the newest version of each uploaded material.
  const emptyRows: EmptyMaterialRow[] = listedProjects.filter(project => !project.versions.length && materialFilter !== "resume" &&
    displayMaterialTitle(project.name, project.id).toLocaleLowerCase().includes(query)
  ).map(project => ({
    key: materialResourceKey("project", project.id), kind: "project", resourceId: project.id, versioned: false, project,
    title: displayMaterialTitle(project.name, project.id),
  }));
  const versionRows: SavedMaterialRow[] = pagedUploads.map(item => ({
    key: materialResourceKey(item.kind, item.resourceId), kind: item.kind, resourceId: item.resourceId, versioned: true, item,
    title: displayMaterialTitle(item.title, item.versionId),
    history: uploads.filter(version => version.kind === item.kind && version.resourceId === item.resourceId && version.key !== item.key),
  }));
  const rows: MaterialRow[] = [...emptyRows, ...versionRows];
  const returnedUpload = uploads.find(item => item.versionId === returnVersion);
  const returnedKey = returnedUpload ? materialResourceKey(returnedUpload.kind, returnedUpload.resourceId) : null;
  const restoredVersion = useRef<string | null>(null);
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
  }, [historyLoaded, returnVersion, selectedKey, selected?.key, uploads]);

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

  async function submitResume(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (resumeBusy) return;
    setResumeError("");
    if (targetResume && !resumes.some(item => item.id === targetResume.id && !item.isArchived)) {
      setResumeError("这份简历已不在材料列表中，请重新选择。");
      return;
    }
    if (!resumeFile) {
      setResumeError("请选择简历文件");
      return;
    }
    const invalid = materialFileError("resume", resumeFile);
    if (invalid) { setResumeError(invalid); return; }
    const title = targetResume?.title ?? resumeTitle.trim();
    const resumeId = targetResume?.id ?? null;
    const attempt = resumeAttemptMatches(resumeAttempt.current, title, resumeFile, resumeId)
      ? resumeAttempt.current
      : newResumeAttempt(title, resumeFile, resumeId);
    resumeAttempt.current = attempt;
    writeResumeAttempt(window.sessionStorage, userId, attempt);
    setResumeBusy(true);
    try {
      const saved = targetResume
        ? await api.uploadResumeVersion(targetResume.id, title, resumeFile, attempt.requestId)
        : await api.uploadResume(title, resumeFile, attempt.requestId);
      resumeAttempt.current = null;
      writeResumeAttempt(window.sessionStorage, userId, null);
      setRecentUpload({ kind: "resume", versionId: saved.versionId });
      if (targetResume) {
        setSelectedKey(materialResourceKey("resume", targetResume.id));
        setSelectedMaterial(null);
        closeUpload();
      }
      setNotice(targetResume ? "新版已保存，原报告仍引用原版本。" : "简历已保存，可以在下方查看处理状态。");
      await loadHistory();
      setResumeFile(null);
    } catch (reason) {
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
    try {
      const current = attemptRef.current ?? newProjectAttempt(projectName.trim(), projectDescription.trim(), targetProject, projectRole);
      setResumingUpload(true);
      rememberAttempt(current);
      const saved = await submitProjectAttempt(api, current, projectFile, rememberAttempt);
      setRecentUpload({ kind: "project", versionId: saved.versionId });
      rememberAttempt(null);
      setResumingUpload(false);
      setSelectedMaterial(null);
      setNotice("项目文件已保存，可以在下方查看处理状态。");
      setProjectName("");
      setProjectDescription("");
      setProjectRole("portfolio");
      setProjectFile(null);
      await loadHistory();
    } catch (reason) {
      setProjectError(errorMessage(reason));
      // Also reveal a project created before the ZIP request failed or its response was lost.
      await loadHistory();
    } finally {
      projectSubmitting.current = false;
      setProjectBusy(false);
    }
  }

  function openUpload(kind: "resume" | "project" | null, material: ProjectView | ResumeHistory | null = null, resumeAttempt = false, trigger?: HTMLButtonElement) {
    if (projectSubmitting.current || deletingProject.current || resumeBusy) return;
    const project = material && "name" in material ? material : null;
    const resume = material && "title" in material ? material : null;
    if (trigger) uploadOpener.current = trigger;
    setUploadOpen(true);
    setUploadKind(kind);
    requestAnimationFrame(() => { const target = document.getElementById("upload-workspace-title"); target?.scrollIntoView({ block: "nearest" }); target?.focus({ preventScroll: true }); });
    setSelectedMaterial(material);
    setResumingUpload(resumeAttempt);
    const saved = resumeAttempt ? attemptRef.current : null;
    setProjectName(saved?.name ?? project?.name ?? "");
    setProjectDescription(saved?.description ?? project?.description ?? "");
    setProjectRole(saved?.materialRole ?? newestUploads.find(item => item.kind === "project" && item.resourceId === project?.id)?.materialRole ?? "portfolio");
    setProjectFile(null);
    setProjectError("");
    if (resume || !kind) setResumeTitle(resume?.title ?? "求职简历");
    setResumeFile(null);
    setResumeError("");
  }

  function closeUpload() {
    setUploadOpen(false);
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
    if (projectSubmitting.current || deletingProject.current) return;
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
        if (targetProject?.id === resourceId) {
          setSelectedMaterial(null);
          setUploadOpen(false);
          setProjectFile(null);
        }
      } else {
        setResumes(current => current.filter(resume => resume.id !== resourceId));
        if (targetResume?.id === resourceId) {
          setSelectedMaterial(null);
          setUploadOpen(false);
          setResumeFile(null);
        }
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
  const selectedResumeRecord = selectedItem?.kind === "resume" ? resumes.find(value => value.id === selectedItem.resourceId && !value.isArchived) : undefined;
  const locked = projectBusy || resumeBusy || !!deletingProjectId;

  return (
    <div className="review-workspace material-workspace space-y-5">
      <Suspense fallback={null}><GrowthUploadReturn uploaded={recentUpload} /></Suspense>
      <Suspense fallback={null}><PortfolioJobReturnBanner resumes={resumes} /></Suspense>
      <Suspense fallback={null}><MaterialUploadIntent projects={projects} resumes={resumes} ready={historyLoaded && attemptReady} onOpen={intent => {
        if ((intent.kind === "project" && attemptRef.current) || projectSubmitting.current || deletingProject.current || resumeBusy) return false;
        openUpload(intent.kind, intent.kind === "project" ? intent.project ?? null : null);
        if (intent.kind === "resume") {
          setResumeTitle(intent.title || "求职简历");
          setResumeFile(null);
          setResumeError("");
        }
        return true;
      }} /></Suspense>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="page-title">我的材料</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/demo" className="shrink-0 whitespace-nowrap text-sm font-medium text-brand-ink underline-offset-4 hover:underline">示例材料库</Link>
          {hasCompletedMaterial && <Link href="/jobs" className="btn-ghost">选择岗位进行对照</Link>}
          <button ref={addMaterialButton} type="button" className="btn" disabled={projectBusy || resumeBusy || !!deletingProjectId} onClick={event => openUpload(null, null, false, event.currentTarget)}>添加材料</button>
        </div>
      </header>
      <WorkbenchTabs active="materials" materialHistory={historyLoaded ? { resumes, projects } : undefined} />


      {notice && <p role="status" className="rounded-xl bg-brand-surface p-3 text-sm text-brand-ink">{notice}</p>}

      <div className={styles.ledger}>
      <section className={styles.register} aria-labelledby="material-register-title">
        <div className={styles.registerHead}>
          <h2 id="material-register-title" className={styles.registerTitle}>项目与简历</h2>
          <button type="button" onClick={() => void loadHistory(true)} className="btn-ghost shrink-0 whitespace-nowrap">刷新列表</button>
        </div>
        <div className={styles.searchRow}>
          <label className={styles.searchBox}>
            <svg aria-hidden="true" focusable="false" className={styles.searchIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
              <circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" />
            </svg>
            <span className="sr-only">搜索材料</span>
            <input ref={materialSearchField} type="search" className={styles.searchInput} placeholder="名称或文件名"
              value={materialSearch} onChange={event => { setMaterialSearch(event.target.value); setMaterialPage(1); }} />
          </label>
          {materialSearch && <button type="button" className="btn-quiet" onClick={() => { setMaterialSearch(""); setMaterialPage(1); materialSearchField.current?.focus(); }}>清除搜索</button>}
        </div>
        {listedUploads.length > 0 && (
          <div className={styles.filters} role="group" aria-label="材料类型筛选">
            {MATERIAL_FILTERS.map(filter => (
              <button key={filter.key} type="button" className={styles.filter} aria-pressed={materialFilter === filter.key}
                onClick={() => { setMaterialFilter(filter.key); setMaterialPage(1); }}>
                {filter.label} <span className={styles.filterCount}>{materialFilterCounts[filter.key]}</span>
              </button>
            ))}
          </div>
        )}
        {historyError && (
          <p role="alert" className={styles.errorNotice}>
            材料列表暂时无法更新：{historyError}。请点击“刷新列表”重试。
          </p>
        )}
        {!historyLoaded && !historyError && <p className={styles.listMessage}>正在加载已保存材料…</p>}
        {deleteError && <p role="alert" className={styles.errorNotice}>{deleteError}</p>}
        {deletingProjectId && <p role="status" className={styles.listMessage}>正在移除材料…</p>}
        <ul className={styles.list} aria-label="材料列表">
          {emptyRows.map(row => {
            const isTarget = uploadOpen && targetProject?.id === row.project.id;
            return <li key={row.key} className={styles.listItem}>
              <button type="button" className={styles.row} aria-pressed={selected?.key === row.key}
                data-material-row={row.resourceId} data-material-kind="project"
                data-upload-target={isTarget || undefined} onClick={() => setSelectedKey(row.key)}>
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
            return <li key={row.key} className={styles.listItem}>
              <button type="button" className={styles.row} aria-pressed={selected?.key === row.key}
                data-material-row={row.resourceId} data-material-kind={item.kind}
                data-material-version={item.versionId} onClick={() => setSelectedKey(row.key)}>
                <MaterialIcon kind={item.kind} />
                <span className={styles.rowBody}>
                  <span className={styles.rowTitle}>{row.title}</span>
                  <span className={styles.rowMeta}>
                    第 {item.versionNumber} 版
                    {!Number.isNaN(uploaded.valueOf()) && <> · <time dateTime={item.createdAt} title={materialTime.format(uploaded)}>{materialDay.format(uploaded)}</time></>}
                    {item.status !== "completed" && <> · {statusText(item.status)}</>}
                  </span>
                </span>
                <span className={`material-kind-badge ${item.kind}`}>{item.kind === "resume" ? "简历" : "项目"}</span>
              </button>
            </li>;
          })}
        </ul>
        {listedUploads.length > 0 && !filteredUploads.length && (
          <p className={styles.listMessage}>{query ? "没有匹配的已上传材料。" : "当前筛选类型暂无材料。"}</p>
        )}
        {materialPageCount > 1 && (
          <div className={styles.pagination}>
            <ListPagination label="材料分页" value={{ total: filteredUploads.length, page: materialPageCurrent, pageSize: MATERIAL_PAGE_SIZE }} busy={false} onPage={setMaterialPage} />
          </div>
        )}
        {historyLoaded && !historyError && !listedUploads.length && !listedProjects.length && (
          <p className={styles.emptyState}>暂无材料，请添加简历或项目。</p>
        )}
      </section>
      <aside className={styles.aside} aria-label="补证上下文与材料上传">
      <Suspense fallback={null}><ReportUploadReturn uploaded={recentUpload} uploads={uploads} onMaterials={setReportMaterials} /></Suspense>
      {uploadOpen && <section id="add-materials" className="material-upload-surface">
          <div className="material-upload-heading">
            <h2 id="upload-workspace-title" tabIndex={-1} className="scroll-mt-24 text-lg font-semibold">{uploadKind === "resume" ? (targetResume ? "上传新版本" : "上传简历") : uploadKind === "project" ? (activeAttempt ? "继续上次上传" : uploadTarget ? "上传新版本" : "上传项目") : "添加材料"}</h2>
            <button type="button" className="btn-quiet" disabled={resumeBusy||projectBusy} onClick={closeUpload}>收起</button>
          </div>
          {!targetProject && !targetResume && !activeAttempt && <div className="material-upload-kind-switch" role="group" aria-label="上传材料类型">
            <button type="button" disabled={projectBusy || resumeBusy} aria-pressed={uploadKind === "resume"} onClick={() => { setUploadKind("resume"); setResumeError(""); }}>上传简历</button>
            <button type="button" disabled={projectBusy || resumeBusy} aria-pressed={uploadKind === "project"} onClick={() => { setUploadKind("project"); setProjectError(""); }}>上传项目</button>
          </div>}
          {attempt && !activeAttempt && <div className="mb-4">
            <p className="text-sm text-slate-700">另有未完成的项目上传。请先继续或放弃该次上传，再提交其他项目。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" disabled={resumeBusy || projectBusy} onClick={() => openUpload("project", null, true)}>继续上次上传</button>
              <button type="button" className="btn-quiet" disabled={resumeBusy || projectBusy} onClick={discardUpload}>放弃恢复</button>
            </div>
          </div>}
      <div className="max-w-3xl">
        {uploadKind === "resume" && <form onSubmit={submitResume} className="min-w-0">
          {targetResume && <div className="mb-4 border-l-2 border-brand-border pl-3 text-sm text-slate-700">
            <p>{displayMaterialTitle(targetResume.title, resumeUploadTarget?.versionId ?? targetResume.id)}
              {resumeUploadTarget && ` · 当前第 ${resumeUploadTarget.versionNumber} 版`}</p>
            {resumeTargetReportVersions && <p className="mt-1">原报告使用第 {resumeTargetReportVersions.join("、")} 版</p>}
            <button type="button" disabled={resumeBusy} onClick={() => openUpload(null)} className="btn-quiet mt-2">改为添加材料</button>
          </div>}
          <div className="space-y-4">
            {!targetResume && <label className="block">
              <span className="text-sm font-medium text-slate-700">简历名称</span>
              <input
                required
                maxLength={200}
                value={resumeTitle}
                onChange={(event) => setResumeTitle(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
              />
            </label>}
            <MaterialFileDropzone id="resume-file" kind="resume" file={resumeFile} target={targetResume ? displayMaterialTitle(targetResume.title, resumeUploadTarget?.versionId ?? targetResume.id) : resumeTitle.trim() || "新简历"} disabled={resumeBusy} error={resumeError} onChange={setResumeFile} onError={setResumeError} />
          </div>
          <button
            type="submit"
            disabled={resumeBusy}
            className="mt-5 w-full rounded-lg bg-brand-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-hover disabled:opacity-60"
          >
            {resumeBusy ? "正在上传…" : targetResume ? "上传新版本" : "上传并解析简历"}
          </button>
        </form>}

        {uploadKind === "project" && <form onSubmit={submitProject} className="min-w-0">
          {(targetProject || activeAttempt) && (
            <div className="mb-4 border-l-2 border-brand-border pl-3 text-sm text-slate-700">
              <p>{targetProject && displayMaterialTitle(targetProject.name, targetProject.id)}
                {uploadTarget && ` · 当前第 ${uploadTarget.versionNumber} 版`}</p>
              {targetReportVersions && <p className="mt-1">原报告使用第 {targetReportVersions.join("、")} 版</p>}
              {activeAttempt && <p className="mt-1">继续时请选择原文件，系统会沿用上次的上传标识。</p>}
              <button type="button" disabled={projectBusy} onClick={() => openUpload(null)} className="btn-quiet mt-2">改为添加材料</button>
            </div>
          )}
          <div className="space-y-4">
            {!targetProject && <>
            <label className="block">
              <span className="text-sm font-medium text-slate-700">项目名称</span>
              <input
                required
                maxLength={200}
                value={projectName}
                disabled={projectBusy || !!activeAttempt}
                onChange={(event) => setProjectName(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
                placeholder="如：校园二手交易平台"
              />
            </label>
            <label className="block">
              <span className="text-sm font-medium text-slate-700">项目说明</span>
              <textarea
                rows={2}
                maxLength={5000}
                value={projectDescription}
                disabled={projectBusy || !!activeAttempt}
                onChange={(event) => setProjectDescription(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-brand-primary focus:ring-2 focus:ring-brand-halo"
                placeholder="你负责了什么，解决了什么问题"
              />
            </label>
            </>}
            <MaterialFileDropzone id="project-file" kind="project" file={projectFile} target={targetProject ? displayMaterialTitle(targetProject.name, targetProject.id) : projectName.trim() || "新项目（请先填写名称）"} disabled={projectBusy} error={projectError} onChange={setProjectFile} onError={setProjectError} />
            <fieldset className="rounded-lg border border-slate-200 p-3 text-sm">
              <legend className="px-1 font-medium text-slate-700">材料归属</legend>
              <label className="flex items-start gap-2"><input type="radio" name="material-role" value="portfolio" checked={(activeAttempt?.materialRole ?? projectRole) === "portfolio"} disabled={projectBusy || !!activeAttempt || !!targetProject} onChange={() => setProjectRole("portfolio")} /><span>个人作品</span></label>
              <label className="mt-2 flex items-start gap-2"><input type="radio" name="material-role" value="reference" checked={(activeAttempt?.materialRole ?? projectRole) === "reference"} disabled={projectBusy || !!activeAttempt || !!targetProject} onChange={() => setProjectRole("reference")} /><span>参考资料</span></label>
            </fieldset>
          </div>
          <button
            type="submit"
            disabled={projectBusy || !!deletingProjectId || !attemptReady || (!!attempt && !activeAttempt)}
            className="mt-5 w-full rounded-lg bg-brand-primary px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-hover disabled:opacity-60"
          >
            {projectBusy ? "正在上传…" : activeAttempt ? "重试上传" : uploadTarget ? "上传新版本" : "上传项目"}
          </button>
        </form>}
      </div>

      </section>}
      {selected && (selected.versioned
        ? <MaterialDetailPane key={selected.key} item={selected.item} history={selected.history} title={selected.title}
            ownerId={userId} previewQuery={previewQuery}
            reportVersions={reportVersions.get(`${selected.item.kind}:${selected.item.resourceId}`)}
            isTarget={uploadOpen && ((targetProject?.id === selectedProjectRecord?.id && !!selectedProjectRecord) || (targetResume?.id === selectedResumeRecord?.id && !!selectedResumeRecord))}
            onUploadVersion={selectedProjectRecord ? trigger => openUpload("project", selectedProjectRecord, false, trigger) : selectedResumeRecord ? trigger => openUpload("resume", selectedResumeRecord, false, trigger) : undefined}
            uploadDisabled={locked}
            onArchive={() => void archiveMaterial(selected.item.kind, selected.item.resourceId, selected.title)}
            archiveDisabled={projectBusy || !!deletingProjectId} />
        : <EmptyMaterialPane key={selected.key} project={selected.project} title={selected.title}
            isTarget={uploadOpen && targetProject?.id === selected.project.id}
            locked={locked}
            onUpload={trigger => openUpload("project", selected.project, false, trigger)}
            onArchive={() => void archiveMaterial("project", selected.project.id, selected.title)}
            archiveDisabled={projectBusy || !!deletingProjectId} />)}
      </aside>
      </div>

    </div>
  );
}





