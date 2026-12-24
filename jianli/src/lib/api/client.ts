import { readWorkspace } from "../workspace.ts";
import type { NotificationPage } from "./domain";
import type { ApplicationEvidenceCounts } from "../application-evidence-counts";
import { displayOriginalFilename } from "../demo-display-identity.js";
import type { ReportComparison, Page, JobOptions, Enterprise, JobSummary, JobDetail, JobInput, JobDraftResult, ResumePreview, ProjectFileSummary, ProjectFileContent, ReportSummary, MatchReport, JobRecommendationResult, CareerPlanResult, ApplicationVerificationTask } from "./domain";

const API_PREFIX = "/backend/api/v1";
import type { VisualReview } from "./domain";
import type { EnterpriseReplyContext, GrowthPlan, GrowthTask, InterviewSession, InterviewSessionSummary, PrivateAnswerDraft, PrivateAnswerReferenceOption, PrivateAnswerSave } from "./domain";
import type { SupplementFile, SavedSupplement } from "../report-supplements";

export type UserRole = "student" | "enterprise" | "admin";
export type TaskStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface ApiEnvelope<T> {
  code: number;
  message: string;
  data: T;
  requestId: string;
}

interface ValidationDetail {
  loc?: Array<string | number>;
  msg?: string;
  type?: string;
}

export interface CurrentUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  isActive: boolean;
}

export interface AuthData {
  user: CurrentUser;
  accessTokenExpiresIn: number;
}

export interface SessionStatus {
  authenticated: boolean;
  hasRefreshSession: boolean;
  user: CurrentUser | null;
}

export interface ResumeUploadData {
  resumeId: string;
  versionId: string;
  taskId: string;
  status: TaskStatus;
}

export interface ProjectView {
  id: string;
  name: string;
  description: string;
  version: number;
}

export interface MaterialVersion {
  id: string;
  versionNumber: number;
  materialRole?: "portfolio" | "reference" | null;
  originalFilename: string | null;
  sizeBytes: number | null;
  createdAt: string;
  status: string;
  taskId: string | null;
  progress: number | null;
  currentStep: string | null;
  errorMessage: string | null;
}

export interface ResumeHistory {
  id: string;
  title: string;
  createdAt: string;
  versions: MaterialVersion[];
  isArchived?: boolean;
}

export interface ProjectHistory extends ProjectView {
  createdAt: string;
  versions: MaterialVersion[];
  isArchived?: boolean;
}

export interface ProjectVersionUploadData {
  projectId: string;
  versionId: string;
  taskId: string;
  status: TaskStatus;
}

export interface AgentStep {
  step: number;
  eventType: string;
  name: string;
  detail: string;
  payload: Record<string, unknown>;
}

export interface AnalysisTask {
  id: string;
  taskType: string;
  status: TaskStatus;
  progress: number;
  currentStep: string | null;
  errorMessage: string | null;
  totalCostRmb: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  reportId: string | null;
  explanationSourceReportId?: string | null;
  matchJobId?: string | null;
  matchExternalAiConsent?: boolean | null;
  // Async career-plan tasks expose the generated business result on completion.
  resultId?: string | null;
  steps: AgentStep[];
}

export interface TaskAccepted {
  taskId: string;
  status: TaskStatus;
}

export interface CareerPlanRequest {
  resumeVersionId: string;
  projectVersionIds: string[];
  limit?: number;
  externalAiConsent: boolean;
  idempotencyKey?: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: number;
  readonly requestId?: string;
  readonly details?: unknown;

  constructor(
    message: string,
    status: number,
    code?: number,
    requestId?: string,
    details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

async function readEnvelope<T>(response: Response): Promise<ApiEnvelope<T> | null> {
  try {
    return (await response.json()) as ApiEnvelope<T>;
  } catch {
    return null;
  }
}

interface ApiSession {
  userId: string | null | undefined;
  controller: AbortController;
}

let activeSession: ApiSession = { userId: undefined, controller: new AbortController() };
let changingSession = false;

function invalidateSession(userId: ApiSession["userId"]) {
  const previous = activeSession;
  activeSession = { userId, controller: new AbortController() };
  clearReadCache();
  previous.controller.abort();
}

export function currentSessionSignal() { return activeSession.controller.signal; }

export function setApiSessionUser(userId: string | null) {
  if (userId !== activeSession.userId) invalidateSession(userId);
}

function sessionChangedError() {
  return new ApiError("登录账号已切换，请刷新页面后重试", 409);
}

function assertCurrentSession(session: ApiSession | null) {
  if (session && (session !== activeSession || changingSession)) throw sessionChangedError();
}

function rejectSessionChange(): never {
  setApiSessionUser(null);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("careerproof:session-expired"));
  throw sessionChangedError();
}

/** Keep a flow with several awaited operations tied to the session that started it. */
export function bindApiSession(userId: string, role: UserRole) {
  const session = activeSession;
  const assertCurrent = () => {
    assertCurrentSession(session);
    if (session.userId !== userId) throw sessionChangedError();
  };
  return {
    signal: session.controller.signal,
    assertCurrent,
    async confirmLiveSession() {
      assertCurrent();
      const live = await api.getSession().catch((reason: unknown) => {
        if (reason instanceof ApiError && reason.status === 401) return null;
        throw reason;
      });
      assertCurrent();
      if (!live?.authenticated || live.user?.id !== userId || live.user.role !== role) rejectSessionChange();
    },
  };
}

type ApiSessionBinding = ReturnType<typeof bindApiSession>;

async function withSessionLock<T>(run: (shared: boolean) => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return await navigator.locks.request("careerproof-refresh", () => run(true));
  }
  return run(false);
}

async function changeApiSession<T>(run: () => Promise<T>, userId: (value: T) => string | null): Promise<T> {
  if (changingSession) throw sessionChangedError();
  changingSession = true;
  invalidateSession(activeSession.userId);
  try {
    // Auth and refresh both set the shared cookies. Let the earlier rotation settle first.
    const result = await withSessionLock(run);
    setApiSessionUser(userId(result));
    return result;
  } finally {
    changingSession = false;
  }
}

type RefreshedSession = { userId?: string } | null;
let refreshInFlight: { session: ApiSession; pending: Promise<RefreshedSession> } | null = null;

async function sharedSessionUser(): Promise<CurrentUser | null> {
  const response = await fetch(`${API_PREFIX}/users/me`, {
    credentials: "include", cache: "no-store",
  });
  if (response.status === 401) return null;
  if (!response.ok) {
    const envelope = await readEnvelope<unknown>(response);
    throw new ApiError(envelope?.message ?? "暂时无法确认会话，请稍后重试。", response.status);
  }
  return (await readEnvelope<CurrentUser>(response))?.data ?? null;
}

function refreshSession(session: ApiSession): Promise<RefreshedSession> {
  if (refreshInFlight?.session !== session) {
    const rotate = async (): Promise<RefreshedSession> => {
      assertCurrentSession(session);
      const response = await fetch(`${API_PREFIX}/auth/refresh`, {
        method: "POST", credentials: "include", cache: "no-store",
      });
      assertCurrentSession(session);
      if (response.status === 401) {
        const envelope = await readEnvelope<unknown>(response);
        const current = await sharedSessionUser();
        if (current) return { userId: current.id };
        if (envelope?.code === 4015) {
          // Another response may still be delivering the winner's cookie.
          // Never infer logout or token theft from this ambiguous rejection.
          throw new ApiError("会话正在其他窗口恢复，请稍后重试。", 409, 4015);
        }
        return null;
      }
      if (!response.ok) {
        const envelope = await readEnvelope<unknown>(response);
        throw new ApiError(envelope?.message ?? "暂时无法恢复会话，请稍后重试。", response.status, envelope?.code, envelope?.requestId);
      }
      return session.userId ? { userId: (await sharedSessionUser())?.id } : {};
    };
    const pending = withSessionLock(async shared => {
      assertCurrentSession(session);
      if (shared) {
        // Same-origin tabs share cookies, including those set by an earlier lock holder.
        const current = await sharedSessionUser();
        if (current) return { userId: current.id };
      }
      return rotate();
    }).catch((reason) => {
      if (reason instanceof ApiError) throw reason;
      throw new Error("无法连接服务以确认会话，请检查网络后重试。");
    }).finally(() => { if (refreshInFlight?.pending === pending) refreshInFlight = null; });
    refreshInFlight = { session, pending };
  }
  return refreshInFlight.pending;
}

const READ_CACHE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const LONG_REQUEST_TIMEOUT_MS = 180_000;
const READ_CACHE_PATHS = new Set(["/resumes", "/projects", "/match-reports", "/jobs"]);
const PUBLIC_READ_PATHS = new Set(["/jobs", "/jobs/options"]);
const LONG_RUNNING_PATHS = new Set(["/career-plans", "/job-recommendations", "/jobs/ai-draft", "/draft-requirements", "/assistant/answer"]);
const LONG_RUNNING_PATTERNS = [
  /^\/applications\/[^/]+\/rounds\/\d+\/rating-comment$/,
  /^\/applications\/[^/]+\/verification$/,
  /^\/growth-tasks\/[^/]+\/analyze$/,
  /^\/interview-sessions\/[^/]+\/(?:start|turns\/\d+\/(?:answers|retry))$/,
];

interface ReadCacheEntry { value: unknown; expiresAt: number }
const readCache = new Map<string, ReadCacheEntry>();
const inFlightReads = new Map<string, Promise<unknown>>();

/**
 * Drop cached and shared in-flight GETs. Without a pathname, writes invalidate
 * all reads. A pathname invalidates every query for that exact endpoint.
 */
export function clearReadCache(pathname?: string): void {
  if (pathname === undefined) {
    readCache.clear();
    inFlightReads.clear();
    return;
  }
  const queryPrefix = `${pathname}?`;
  for (const cache of [readCache, inFlightReads]) {
    for (const key of cache.keys()) {
      if (key === pathname || key.startsWith(queryPrefix)) cache.delete(key);
    }
  }
}

function requestMethod(init: RequestInit): string {
  return (init.method ?? "GET").toUpperCase();
}

function readCacheKey(path: string, init: RequestInit, responseKind: "json" | "file"): string | null {
  if (responseKind !== "json" || requestMethod(init) !== "GET" || init.signal) return null;
  const [pathname, search = ""] = path.split("?");
  return READ_CACHE_PATHS.has(pathname) ? `${pathname}?${search}` : null;
}

function inFlightKey(path: string, init: RequestInit, responseKind: "json" | "file"): string | null {
  // A caller-provided signal owns cancellation, so its request must stay private.
  if (responseKind !== "json" || requestMethod(init) !== "GET" || init.signal) return null;
  const pathname = path.split("?")[0];
  // Session identity and live task state are never shared between callers.
  if (pathname === "/users/me" || pathname === "/users/me/guide" || pathname.startsWith("/auth/") || pathname.startsWith("/analysis-tasks/")) return null;
  return path;
}

function isLongRunningRequest(path: string, init: RequestInit, responseKind: "json" | "file"): boolean {
  if (responseKind === "file") return true;
  if (typeof FormData !== "undefined" && init.body instanceof FormData) return true;
  const pathname = path.split("?")[0];
  return LONG_RUNNING_PATHS.has(pathname) || LONG_RUNNING_PATTERNS.some(pattern => pattern.test(pathname));
}

function defaultTimeoutSignal(path: string, init: RequestInit, responseKind: "json" | "file"): AbortSignal | null {
  if (init.signal) return null;
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") return null;
  return AbortSignal.timeout(isLongRunningRequest(path, init, responseKind) ? LONG_REQUEST_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
}

async function performRequest<T>(
  path: string,
  init: RequestInit,
  allowRefresh: boolean,
  responseKind: "json" | "file",
  session: ApiSession | null,
  confirmSession?: () => Promise<void>,
): Promise<T> {
  assertCurrentSession(session);
  init.signal?.throwIfAborted();
  const fetchInit: RequestInit = { ...init, credentials: "include", cache: "no-store" };
  const timeout = defaultTimeoutSignal(path, init, responseKind);
  if (timeout) fetchInit.signal = timeout;
  if (session && session.userId !== undefined) {
    const signal = session.controller.signal;
    fetchInit.signal = fetchInit.signal ? AbortSignal.any([fetchInit.signal, signal]) : signal;
  }
  const send = async () => {
    assertCurrentSession(session);
    try {
      return await fetch(`${API_PREFIX}${path}`, fetchInit);
    } catch (reason) {
      assertCurrentSession(session);
      if (reason instanceof DOMException && reason.name === "TimeoutError") {
        throw new Error("请求超时，请检查网络后重试。");
      }
      if (reason instanceof DOMException && reason.name === "AbortError") throw reason;
      throw new Error("无法连接服务，请确认网络和后端运行状态后重试。");
    }
  };
  // Other tabs on this origin use the same lock to replace shared cookies.
  // Release it before handling a 401, since refresh also takes the lock.
  const response = confirmSession
    ? await withSessionLock(async () => {
      await confirmSession();
      return send();
    })
    : await send();
  assertCurrentSession(session);

  if (response.status === 401 && allowRefresh && session && !init.signal?.aborted) {
    const refreshed = await refreshSession(session);
    assertCurrentSession(session);
    if (refreshed) {
      if (path !== "/users/me" && session.userId && session.userId !== refreshed.userId) {
        rejectSessionChange();
      }
      // The refresh lock has been released. Recheck under the lock that sends
      // the write so a login queued during refresh cannot change its account.
      const confirmRetry = confirmSession ?? (requestMethod(init) !== "GET" && session.userId ? async () => {
        const live = await sharedSessionUser();
        assertCurrentSession(session);
        if (live?.id !== session.userId) rejectSessionChange();
      } : undefined);
      return performRequest<T>(path, init, false, responseKind, session, confirmRetry);
    }
  }

  if (response.ok && responseKind === "file") {
    const disposition = response.headers.get("Content-Disposition") ?? "";
    let filename = "resume.txt";
    try { filename = decodeURIComponent(disposition.match(/filename\*=UTF-8''(.+)$/i)?.[1] ?? filename).replace(/[\\/]/g, "_"); } catch { /* Keep a safe download name. */ }
    const blob = await response.blob();
    assertCurrentSession(session);
    return { blob, filename } as T;
  }

  const envelope = await readEnvelope<T>(response);
  assertCurrentSession(session);
  if (response.status === 401 && path !== "/users/me" && !path.startsWith("/auth/") && typeof window !== "undefined") {
    window.dispatchEvent(new Event("careerproof:session-expired"));
  }
  if (!response.ok || !envelope) {
    throw new ApiError(
      envelope?.message ?? `请求失败（HTTP ${response.status}）`,
      response.status,
      envelope?.code,
      envelope?.requestId,
      (envelope?.data as { details?: unknown } | undefined)?.details
    );
  }
  return envelope.data;
}

export async function request<T>(
  path: string,
  init: RequestInit = {},
  allowRefresh = true,
  responseKind: "json" | "file" = "json",
  binding?: ApiSessionBinding,
): Promise<T> {
  binding?.assertCurrent();
  const method = requestMethod(init);
  const publicRead = method === "GET" && PUBLIC_READ_PATHS.has(path.split("?")[0]);
  const session = path.startsWith("/auth/") || publicRead ? null : activeSession;
  assertCurrentSession(session);
  if (method !== "GET") {
    if (session?.userId === null) throw new ApiError("请先登录后再操作。", 401);
    // Any write invalidates every read: uploads, archive/withdraw and review
    // actions must be visible on the next list load, never a 30s-old snapshot.
    clearReadCache();
  }

  // Scope business requests and their in-flight cache by the selected grant.
  // Identity discovery must still work if a remembered grant has been removed.
  const pathname = path.split("?")[0];
  const workspace = session?.userId && /^\/(?:applications|interview-requests|workspace|recruitment|notifications|jobs|enterprises|analysis-tasks)(?:\/|$)/.test(pathname)
    && !["/enterprises", "/enterprises/me", "/enterprises/resolve", "/enterprises/join", "/enterprises/join/preview"].includes(pathname)
    ? readWorkspace(session.userId) : null;
  if (workspace) {
    const headers = new Headers(init.headers);
    headers.set("X-Enterprise-Id", workspace.id);
    headers.set("X-Enterprise-Role", workspace.role);
    init = { ...init, headers };
  }
  const cacheKey = readCacheKey(path, init, responseKind);
  if (cacheKey) {
    const cached = readCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value as T;
    if (cached) readCache.delete(cacheKey);
  }

  const sharedKey = inFlightKey(path, init, responseKind);
  const dedupeKey = sharedKey && workspace ? `${sharedKey}#${workspace.id}:${workspace.role}` : sharedKey;
  if (dedupeKey) {
    const shared = inFlightReads.get(dedupeKey);
    if (shared) return shared as Promise<T>;
  }

  const pending: Promise<T> = performRequest<T>(path, init, allowRefresh, responseKind, session, binding?.confirmLiveSession).then(value => {
    assertCurrentSession(session);
    // An invalidated read still resolves for its original caller, but only
    // the current shared request may populate the cache.
    if (cacheKey && dedupeKey && inFlightReads.get(dedupeKey) === pending) {
      readCache.set(cacheKey, { value, expiresAt: Date.now() + READ_CACHE_TTL_MS });
    }
    return value;
  }).finally(() => {
    if (dedupeKey && inFlightReads.get(dedupeKey) === pending) inFlightReads.delete(dedupeKey);
  });
  if (dedupeKey) inFlightReads.set(dedupeKey, pending);
  return pending;
}

function jsonBody(value: unknown): Pick<RequestInit, "body" | "headers"> {
  return {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}

export interface McpGrant {
  token: string; grantId: string; expiresAt: string; reportIds: string[]; tools: string[];
}

export interface ApplicationView {
  interviewRounds?: { number: number; ratings: import("../scheduling").TeamRatings }[];
  directResume?: boolean;
  screening?: "pending" | "passed" | "declined";
  technicalAxes?: import("../scheduling").TechnicalAxis[];
  id: string; jobId: string; jobTitle: string; companyName: string; candidateId: string; candidateName: string;
  jobAcceptingApplications?: boolean;
  workflowVersion?: number;
  canTransfer?: boolean;
  sharedMaterialIds?: string[];
  canDownloadResume?: boolean;
  finalResult?: { kind: "passed" | "declined" | "closed_without_interview"; at: string; message?: string } | null;
  reviewDecision?: "closed_without_interview" | "passed" | "declined" | null;
  canRecommend?: boolean;
  transferredToHr?: boolean;
  appointments?: {
    roundNumber: number;
    startsAt: string;
    location: string;
    status: "pending" | "draft" | "submitted" | "cancelled";
  }[];
  reportId: string; status: string; createdAt: string; overallScore: number | null;
  consentAt?: string | null;
  consentVersion: string; replyKind: string | null; replyText: string | null;
  replyReferences: { requirementId: string; citationIds: string[] }[];
  comparisonBasis: string;
  requirementComparison?: {status:"same"|"changed"|"unknown";changes:string[];missingFields:string[]};
  fixedRequirementBasisComplete?: boolean;
  events: { type: string; at: string; detail: string }[];
  dimensions: { requirementId: string; title: string; skill: string; score: number | null; verdict: string; weight: number; evidenceLevel: number | null; evidenceLevelSource: string | null; evidenceLevelVersion: string | null; formulaVersion: string | null }[];
  report?: MatchReport;
}

function applicationEvent<T>(result: Promise<T>) {
  return result.then(value => { if (typeof window !== "undefined") window.dispatchEvent(new Event("notifications-changed")); return value; });
}

export const api = {
  guideCompleted() { return request<boolean>("/users/me/guide", { cache: "no-store" }); },
  completeGuide(scope: string) {
    return request<boolean>("/users/me/guide?scope=" + encodeURIComponent(scope), { method: "PUT", keepalive: true });
  },
  notifications(page = 1, unreadOnly = false, pageSize = 20) { return request<NotificationPage>(`/notifications?page=${page}&pageSize=${pageSize}&unread_only=${unreadOnly}`); },
  notificationCount() { return request<{ unreadCount: number }>("/notifications/unread-count"); },
  readNotification(id: string) { return request<{ unreadCount: number }>(`/notifications/${id}/read`, { method: "POST" }); },
  readAllNotifications() { return request<{ unreadCount: number }>("/notifications/read-all", { method: "POST" }); },
  notificationTarget(id: string) { return request<{ href: string }>(`/notifications/${id}/target`); },
  submitReviewDecision(id: string, version: number, kind: NonNullable<ApplicationView["reviewDecision"]>) {
    return applicationEvent(request<ApplicationView>(`/applications/${encodeURIComponent(id)}/review-decision`, {
      method: "POST", ...jsonBody({ version, kind, confirmed: true }),
    }));
  },
  retryResumeAnalysis(id: string) {
    return request<{state: string}>(`/applications/${encodeURIComponent(id)}/resume-analysis`, {method: "POST"});
  },
  submitResume(jobId: string, requirementIds: string[], resumeVersionId: string, projectVersionIds: string[], externalAiConsent: boolean) {
    return applicationEvent(request<ApplicationView>("/applications/resume", {
      method: "POST", ...jsonBody({ jobId, requirementIds, resumeVersionId, projectVersionIds, confirmedMaterialIds: [resumeVersionId, ...projectVersionIds], shareConsent: true, externalAiConsent }),
    }));
  },
  createApplication(reportId: string, expectedReviewRevision: number, consent: { confirmedMaterialIds: string[] }) {
    if (!Array.isArray(consent?.confirmedMaterialIds) || !consent.confirmedMaterialIds.length) throw new Error("请刷新页面后重新核对完整报告授权");
    return applicationEvent(request<ApplicationView>("/applications", {
      method: "POST", ...jsonBody({ reportId, shareConsent: true, includeHr: true, expectedReviewRevision, confirmedMaterialIds: consent.confirmedMaterialIds }),
    }));
  },
  applicationDetail(id: string) { return request<ApplicationView>(`/applications/${id}?scope=product`); },
  myApplications(page = 1, pageSize = 20, jobId?: string, filters: { q?: string; view?: string } = {}) {
    const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize),
      scope: jobId && filters.view === "active" ? "all" : "product" });
    if (jobId) query.set("jobId", jobId);
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<Page<ApplicationView>>(`/applications/mine?${query}`, { cache: "no-store" });
  },
  jobApplications(jobId: string, page = 1, pageSize = 20, filters: { q?: string; status?: string; requirementId?: string; verdict?: string } = {}) { const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) }); for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value); return request<Page<ApplicationView>>(`/jobs/${jobId}/applications?${query}`); },
  jobApplicationEvidenceCounts(jobId: string, filters: { q?: string; status?: string; requirementId?: string; verdict?: string }) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    return request<ApplicationEvidenceCounts>(`/jobs/${jobId}/applications/evidence-counts?${query}`);
  },
  openApplication(id: string) { return applicationEvent(request<ApplicationView>(`/applications/${id}/view`, { method: "POST" })); },
  replyApplication(id: string, kind: string, text: string, references: ApplicationView["replyReferences"] = []) { return applicationEvent(request<ApplicationView>(`/applications/${id}/reply`, { method: "POST", ...jsonBody({ kind, text, references }) })); },
  withdrawApplication(id: string) { return applicationEvent(request<ApplicationView>(`/applications/${id}/withdraw`, { method: "POST" })); },
  async downloadApplicationResume(id: string) {
    const file = await applicationEvent(request<{ blob: Blob; filename: string }>(
      `/applications/${id}/resume-download`, { method: "POST" }, true, "file",
    ));
    return { ...file, filename: displayOriginalFilename(file.filename) || "resume.txt" };
  },
  createApplicationVerification(id: string, signal?: AbortSignal) {
    return request<ApplicationVerificationTask>(`/applications/${encodeURIComponent(id)}/verification`, { method: "POST", signal, ...jsonBody({ externalAiConsent: true }) });
  },
  applicationVerification(id: string, taskId?: string, signal?: AbortSignal) {
    const suffix = taskId ? `/${encodeURIComponent(taskId)}` : "";
    return request<ApplicationVerificationTask | null>(`/applications/${encodeURIComponent(id)}/verification${suffix}`, { signal });
  },
  archiveMaterial(kind: "resume" | "project", id: string, archived: boolean, binding?: ApiSessionBinding) {
    return request<{ archived: boolean }>(`/materials/${kind}/${id}/archive`, { method: "PATCH", ...jsonBody({ archived }) }, true, "json", binding);
  },
  issueMcpGrant(reportIds: string[]) {
    return request<McpGrant>("/mcp-tools/grants", { method: "POST", ...jsonBody({ report_ids: reportIds, external_client_consent: true }) });
  },
  revokeMcpGrant(id: string) { return request<{ revoked: boolean }>(`/mcp-tools/grants/${id}`, { method: "DELETE" }); },
  getVisualReview(id: string) { return request<VisualReview | null>(`/project-versions/${id}/visual-review`); },
  observeImage(id: string) { return request<VisualReview>(`/project-versions/${id}/visual-review`, { method: "POST", ...jsonBody({ externalImageConsent: true }) }); },
  reviewVisual(id: string, status: VisualReview["reviewStatus"], note: string) { return request<VisualReview>(`/visual-reviews/${id}`, { method: "PATCH", ...jsonBody({ status, note }) }); },
  listJobs(filters: Record<string, string | number> = {}, mine = false) {
    const query = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => { if (value !== "") query.set(key, String(value)); });
    return request<Page<JobSummary>>(`/jobs${mine ? "/mine" : ""}?${query}`);
  },
  openJobIds(ids: string[]) {
    const query = new URLSearchParams();
    ids.forEach(id => query.append("id", id));
    return request<string[]>(`/jobs/open-ids?${query}`);
  },
  jobOptions() { return request<JobOptions>("/jobs/options"); },
  getJob(id: string) { return request<JobDetail>(`/jobs/${id}`); },
  createJob(payload: JobInput) { return request<JobDetail>("/jobs", { method: "POST", ...jsonBody(payload) }); },
  askProductAssistant(question: string, externalAiConsent: true) {
    return request<{ answer: string }>("/assistant/answer", { method: "POST", ...jsonBody({ question, externalAiConsent }) });
  },
  draftJobRequirements(payload: { description: string; externalAiConsent: boolean }) {
    return request<JobDraftResult>("/jobs/ai-draft", { method: "POST", ...jsonBody(payload) });
  },
  updateJob(id: string, payload: Partial<Omit<JobInput, "enterpriseId" | "companyName">>) {
    return request<JobDetail>(`/jobs/${id}`, { method: "PATCH", ...jsonBody(payload) });
  },
  listEnterprises() { return request<Enterprise[]>("/enterprises/me"); },
  createEnterprise(payload: { name: string; description: string; startAsHr?: boolean }) {
    return request<Enterprise & { identityKey?: string | null }>("/enterprises", { method: "POST", ...jsonBody(payload) });
  },
  createMatch(payload: { jobId: string; resumeVersionId: string; projectVersionIds: string[]; externalAiConsent: boolean; usePreviousReport?: boolean }) {
    return request<{ taskId: string; status: TaskStatus }>("/matches", { method: "POST", ...jsonBody(payload) });
  },
  recommendJobs(payload: { resumeVersionId: string; projectVersionIds: string[]; limit?: number }) {
    return request<JobRecommendationResult>("/job-recommendations", { method: "POST", ...jsonBody(payload) });
  },
  createCareerPlan(payload: { resumeVersionId: string; projectVersionIds: string[]; limit?: number; externalAiConsent: boolean }) {
    return request<CareerPlanResult>("/career-plans", { method: "POST", ...jsonBody(payload) });
  },
  createCareerPlanAsync(payload: CareerPlanRequest, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.idempotencyKey) headers["X-Idempotency-Key"] = options.idempotencyKey;
    return request<TaskAccepted>("/career-plans/async", {
      method: "POST",
      headers,
      signal: options.signal,
      body: JSON.stringify(options.idempotencyKey ? { ...payload, idempotencyKey: options.idempotencyKey } : payload),
    });
  },
  lastValidCareerPlanId(before?: string) {
    const query = before ? "?before=" + encodeURIComponent(before) : "";
    return request<string | null>("/career-plans/last-valid" + query);
  },
  latestCareerPlan() { return request<CareerPlanResult | null>("/career-plans/latest"); },
  getCareerPlan(id: string) { return request<CareerPlanResult>(`/career-plans/${id}`); },
  listReports(page = 1, pageSize = 20, filters: { q?: string; jobId?: string; candidateId?: string; scope?: "product" | "all"; view?: "reports" | "jobs" } = {}) { const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) }); for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value); return request<Page<ReportSummary>>(`/match-reports?${query}`); },
  compareReports(baseId: string, targetId: string) { return request<ReportComparison>(`/match-reports/${baseId}/comparison/${targetId}`); },
  previousComparison(id: string) { return request<ReportComparison | null>(`/match-reports/${id}/previous-comparison`); },
  reportSupplements(reportId: string) {
    return request<SavedSupplement[]>(`/match-reports/${reportId}/supplements`, { cache: "no-store" });
  },
  addReportSupplements(reportId: string, files: SupplementFile[], binding: ApiSessionBinding) {
    return request<SavedSupplement[]>(`/match-reports/${reportId}/supplements`,
      { method: "POST", ...jsonBody({ files }) }, true, "json", binding);
  },
  existingGrowthTask(reportId: string, requirementId: string) { return request<GrowthTask | null>(`/match-reports/${reportId}/growth-tasks/${requirementId}`); },
  enterpriseReplyContext(reportId: string, requirementId: string) { return request<EnterpriseReplyContext | null>(`/match-reports/${reportId}/enterprise-replies/${requirementId}`); },
  createGrowthTask(reportId: string, plan: GrowthPlan) { return request<GrowthTask>(`/match-reports/${reportId}/growth-tasks`, { method: "POST", ...jsonBody(plan) }); },
  listGrowthTasks(page = 1, pageSize = 20, q = "") {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (q) params.set("q", q);
    return request<Page<GrowthTask> & { unavailableCount: number }>(`/growth-tasks?${params}`);
  },
  growthTask(id: string) { return request<GrowthTask>(`/growth-tasks/${id}`); },
  growthMaterials(id: string, payload: { resumeVersionId: string; projectVersionIds: string[]; targetJobId?: string }) {
    // 可省略 targetJobId=沿用原岗位；undefined 不会被 JSON 序列化。
    const { targetJobId, ...materials } = payload;
    return request<GrowthTask>(`/growth-tasks/${id}/materials`, { method: "PUT", ...jsonBody(targetJobId ? { ...materials, targetJobId } : materials) });
  },
  analyzeGrowth(id: string, expectedSelection: false | {
    targetJobId: string; resumeVersionId: string; projectVersionIds: string[];
  }) {
    const payload = expectedSelection
      ? { externalAiConsent: true, expectedSelection }
      : { externalAiConsent: false };
    return request<GrowthTask>(`/growth-tasks/${id}/analyze`, { method: "POST", ...jsonBody(payload) });
  },
  // PRODUCT-01 私人回答草稿：只读写本人草稿与可选引用，不触发分析、通知或任何外发。
  getAnswerDraft(taskId: string) { return request<PrivateAnswerDraft | null>(`/growth-tasks/${taskId}/answer-draft`); },
  saveAnswerDraft(taskId: string, payload: PrivateAnswerSave) { return request<PrivateAnswerDraft>(`/growth-tasks/${taskId}/answer-draft`, { method: "PUT", ...jsonBody(payload) }); },
  listAnswerDraftReferences(taskId: string) { return request<PrivateAnswerReferenceOption[]>(`/growth-tasks/${taskId}/answer-draft/references`); },
  getReport(id: string) { return request<MatchReport>(`/match-reports/${id}?scope=product`); },
  // 文字模拟面试：创建不调用模型；同意外发后才生成首问。
  createInterviewSession(reportId: string, payload: { requirementId: string; restart?: boolean }) {
    return request<{ session: InterviewSession; resumed: boolean }>(`/match-reports/${reportId}/interview-sessions`, { method: "POST", ...jsonBody(payload) });
  },
  listInterviewSessions(page = 1, pageSize = 12, status: "all" | "pending" | "completed" = "all", skill = "") {
    const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize), status });
    if (skill) query.set("skill", skill);
    return request<Page<InterviewSessionSummary> & { skills: string[] }>(`/interview-sessions?${query}`);
  },
  getInterviewSession(id: string) { return request<InterviewSession>(`/interview-sessions/${id}`); },
  startInterviewSession(id: string, externalAiConsent: boolean) {
    return request<InterviewSession>(`/interview-sessions/${id}/start`, { method: "POST", ...jsonBody({ externalAiConsent }) });
  },
  submitInterviewAnswer(id: string, turnIndex: number, payload: { answerText: string; clientToken: string }) {
    return request<InterviewSession>(`/interview-sessions/${id}/turns/${turnIndex}/answers`, { method: "POST", ...jsonBody(payload) });
  },
  retryInterviewFeedback(id: string, turnIndex: number) {
    return request<InterviewSession>(`/interview-sessions/${id}/turns/${turnIndex}/retry`, { method: "POST" });
  },
  reviewEvidence(reportId: string, requirementId: string, status: "pending" | "accepted" | "rejected" | "corrected", note?: string) {
    return request<MatchReport["items"][number]>(`/match-reports/${reportId}/items/${requirementId}/review`, {
      method: "PATCH",
      ...jsonBody({ status, note: note || null }),
    });
  },
  retryTask(id: string) { return request<{ taskId: string; status: TaskStatus }>(`/analysis-tasks/${id}/retry`, { method: "POST" }); },
  previewResume(id: string, binding?: ApiSessionBinding) {
    return request<ResumePreview>(`/resume-versions/${id}/preview`, { cache: "no-store" }, true, "json", binding);
  },
  listProjectFiles(id: string) { return request<ProjectFileSummary[]>(`/project-versions/${id}/files`); },
  getProjectFile(id: string) { return request<ProjectFileContent>(`/project-files/${id}`); },
  register(payload: {
    email: string;
    password: string;
    displayName: string;
    role: Exclude<UserRole, "admin">;
  }) {
    return changeApiSession(() => request<AuthData & { identityKey?: string }>("/auth/register", {
      method: "POST",
      ...jsonBody(payload),
    }), data => data.user.id);
  },

  previewRejoin(payload: { email: string; password: string; code: string }) {
    return request<Pick<Enterprise, "name" | "role" | "departmentName">>("/auth/rejoin/preview", {
      method: "POST", ...jsonBody(payload), cache: "no-store",
    }, false);
  },

  rejoin(payload: { email: string; password: string; code: string }) {
    return request<Enterprise & { identityKey: string }>("/auth/rejoin", {
      method: "POST", ...jsonBody(payload), cache: "no-store",
    }, false);
  },

  login(payload: { email: string; password: string; identityKey?: string }) {
    return changeApiSession(() => request<AuthData>("/auth/login", {
      method: "POST",
      ...jsonBody(payload),
    }), data => data.user.id);
  },

  getMe() {
    return request<CurrentUser>("/users/me");
  },

  getSession() {
    return request<SessionStatus>("/auth/session", {}, false);
  },

  async logout() {
    await changeApiSession(() => request<Record<string, never>>("/auth/logout", { method: "POST" }, false), () => null);
  },

  uploadResume(title: string, file: File, requestId?: string, binding?: ApiSessionBinding) {
    const form = new FormData();
    form.append("title", title);
    if (requestId) form.append("requestId", requestId);
    form.append("file", file);
    return request<ResumeUploadData>("/resumes", { method: "POST", body: form }, true, "json", binding);
  },

  uploadResumeVersion(resumeId: string, file: File, requestId: string, binding?: ApiSessionBinding) {
    const form = new FormData();
    form.append("requestId", requestId);
    form.append("file", file);
    return request<ResumeUploadData>(`/resumes/${resumeId}/versions`, { method: "POST", body: form }, true, "json", binding);
  },

  listResumes(includeArchived = false) {
    return request<ResumeHistory[]>(`/resumes${includeArchived ? "?includeArchived=true" : ""}`);
  },

  listProjects(includeArchived = false) {
    return request<ProjectHistory[]>(`/projects${includeArchived ? "?includeArchived=true" : ""}`);
  },

  listResumeVersions(id: string) {
    return request<MaterialVersion[]>(`/resumes/${id}/versions`);
  },

  listProjectVersions(id: string) {
    return request<MaterialVersion[]>(`/projects/${id}/versions`);
  },

  createProject(payload: { name: string; description: string; requestId?: string }, binding?: ApiSessionBinding) {
    return request<ProjectView>("/projects", {
      method: "POST",
      ...jsonBody(payload),
    }, true, "json", binding);
  },

  uploadProjectVersion(projectId: string, file: File, requestId?: string, materialRole: "portfolio" | "reference" = "portfolio", binding?: ApiSessionBinding) {
    const form = new FormData();
    form.append("file", file);
    if (requestId) form.append("requestId", requestId);
    form.append("materialRole", materialRole);
    return request<ProjectVersionUploadData>(`/projects/${projectId}/versions`, {
      method: "POST",
      body: form,
    }, true, "json", binding);
  },

  getAnalysisTask(taskId: string) {
    return request<AnalysisTask>(`/analysis-tasks/${taskId}`);
  },
  analysisTaskEventsUrl(taskId: string) {
    return `${API_PREFIX}/analysis-tasks/${encodeURIComponent(taskId)}/events`;
  },
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const details = Array.isArray(error.details) ? error.details as ValidationDetail[] : [];
    const first = details[0];
    const field = first?.loc?.at(-1);
    const friendly = field === "email"
      ? "邮箱格式不正确，请检查后重试"
      : field === "password"
        ? "密码格式不符合要求，请检查长度和字符"
        : field === "displayName"
          ? "姓名或昵称格式不正确"
          : first?.msg
            ? `${String(field ?? "参数")}：${first.msg}`
            : error.message;
    return friendly;
  }
  if (error instanceof Error) return error.message;
  return "操作失败，请稍后重试";
}


