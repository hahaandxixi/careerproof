import { api, ApiError, bindApiSession, request, type ApplicationView } from "./api/client";
import {
  canClaimFeedback, canExportScores, displayEntry, finalResultOptions, readyToArchive, recruitmentPageSize,
  type FinalResultKind, type HrLevel, type RecruitmentAccessPageInfo, type RecruitmentEntry,
  type RecruitmentJobOption, type RecruitmentPageInfo, type RecruitmentPageQuery,
} from "./recruitment";

export type RecruitmentAction =
  | { kind: "view" }
  | { kind: "schedule"; roundNumber: number; startsAt: string; location: string }
  | { kind: "score"; roundNumber: number; levels: (HrLevel | null)[]; ratingNote: string; submit: boolean }
  | { kind: "reply"; replyKind: string; text: string }
  | { kind: "claim-feedback" }
  | { kind: "result"; resultKind: FinalResultKind; message?: string; confirmed: true }
  | { kind: "export" }
  | { kind: "archive" };

type AccessVersions = Record<string, number>;
export type BoardAccess = { versions: AccessVersions; canTransfer: boolean };

export interface RecruitmentPageResult extends RecruitmentPageInfo {
  entries: RecruitmentEntry[];
  jobs?: RecruitmentJobOption[];
}

type AccessWatchOptions = { intervalMs?: number; timeoutMs?: number; immediate?: boolean };

/**
 * Cancel overdue checks even if the request is still waiting for a session lock.
 * Callers that need a prompt revocation check can shorten the interval; the
 * default keeps the original 15s reconciliation cadence for other screens.
 */
export function watchRecruitmentAccess<T>(
  read: (signal: AbortSignal) => Promise<T>,
  accept: (result: T) => void,
  unavailable: () => void,
  options: AccessWatchOptions = {},
) {
  const intervalMs = options.intervalMs ?? 15_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  let active: AbortController | undefined;
  let stopped = false;
  async function check() {
    if (stopped || document.visibilityState !== "visible" || active) return;
    const request = new AbortController();
    active = request;
    let timedOut = false;
    const deadline = window.setTimeout(() => {
      if (stopped || active !== request) return;
      timedOut = true;
      active = undefined;
      request.abort();
      unavailable();
    }, timeoutMs);
    let result: T | undefined;
    let failed = false;
    try {
      result = await read(request.signal);
    } catch {
      failed = true;
    }
    window.clearTimeout(deadline);
    if (active === request) active = undefined;
    if (stopped || timedOut || request.signal.aborted) return;
    if (document.visibilityState !== "visible") return;
    if (failed) {
      unavailable();
      return;
    }
    accept(result as T);
  }
  const interval = window.setInterval(() => void check(), intervalMs);
  if (options.immediate === true) void check();
  return () => {
    stopped = true;
    active?.abort();
    active = undefined;
    window.clearInterval(interval);
  };
}

export async function boardAccess(userId: string, jobId: string, signal: AbortSignal, applicationId?: string) {
  const session = bindApiSession(userId, "enterprise");
  const query = applicationId ? "?application_id=" + encodeURIComponent(applicationId) : "";
  const data = await request<BoardAccess>(`/jobs/${encodeURIComponent(jobId)}/applications/access` + query,
    { signal, cache: "no-store" }, true, "json", session);
  session.assertCurrent();
  return data;
}

function pageQueryString(query: RecruitmentPageQuery, access: boolean) {
  const pageSize = query.pageSize ?? recruitmentPageSize;
  if (!Number.isInteger(query.page) || query.page < 1) throw new Error("无效的招聘名单页码。");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error("无效的招聘名单分页大小。");
  }
  const params = new URLSearchParams();
  if (access) params.set("scope", "access");
  params.set("page", String(query.page));
  params.set("page_size", String(pageSize));
  const text = query.q?.trim();
  if (text) params.set("q", text);
  const jobId = query.jobId?.trim();
  if (jobId) params.set("job_id", jobId);
  if (query.stage) params.set("stage", query.stage);
  if (query.mine) params.set("mine", "true");
  if (query.applicationId) params.set("application_id", query.applicationId);
  return { search: params.toString(), page: query.page, pageSize };
}

function parsePageInfo(data: Record<string, unknown>, requested: { page: number; pageSize: number }) {
  const { total, page, page_size: pageSize } = data;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0 ||
      typeof page !== "number" || !Number.isInteger(page) || page !== requested.page ||
      typeof pageSize !== "number" || pageSize !== requested.pageSize) {
    throw new Error("招聘名单分页信息已变化，请重新读取。");
  }
  return { total, page, pageSize: requested.pageSize };
}

function parseRecruitmentPage(
  data: unknown,
  requested: { page: number; pageSize: number },
): RecruitmentPageResult {
  if (!data || typeof data !== "object") throw new Error("招聘名单响应无效，请重新读取。");
  const value = data as Record<string, unknown>;
  if (!Array.isArray(value.items)) throw new Error("招聘名单响应无效，请重新读取。");
  const info = parsePageInfo(value, requested);
  if (value.items.length > info.pageSize) throw new Error("招聘名单响应无效，请重新读取。");
  let jobs: RecruitmentJobOption[] | undefined;
  if (value.jobs !== undefined) {
    if (!Array.isArray(value.jobs)) throw new Error("招聘岗位列表响应无效，请重新读取。");
    jobs = value.jobs.map(item => {
      if (!item || typeof item !== "object") throw new Error("招聘岗位列表响应无效，请重新读取。");
      const job = item as { id?: unknown; title?: unknown };
      if (typeof job.id !== "string" || typeof job.title !== "string") {
        throw new Error("招聘岗位列表响应无效，请重新读取。");
      }
      return { id: job.id, title: job.title };
    });
  }
  const { visibleMaterialCount } = value;
  if (visibleMaterialCount !== undefined && (typeof visibleMaterialCount !== "number" ||
      !Number.isInteger(visibleMaterialCount) || visibleMaterialCount < 0 || visibleMaterialCount > info.total)) {
    throw new Error("可查看的材料数已变化，请刷新名单。");
  }
  return { entries: (value.items as RecruitmentEntry[]).map(displayEntry), ...info, visibleMaterialCount, jobs };
}

function parseAccessPage(
  data: unknown,
  requested: { page: number; pageSize: number },
): RecruitmentAccessPageInfo {
  if (!data || typeof data !== "object") throw new Error("招聘名单响应无效，请重新读取。");
  const value = data as Record<string, unknown>;
  const info = parsePageInfo(value, requested);
  if (!value.versions || typeof value.versions !== "object" || Array.isArray(value.versions)) {
    throw new Error("招聘名单响应无效，请重新读取。");
  }
  const versions: Record<string, number> = {};
  for (const [id, version] of Object.entries(value.versions as Record<string, unknown>)) {
    if (typeof version !== "number" || !Number.isFinite(version)) {
      throw new Error("招聘名单响应无效，请重新读取。");
    }
    versions[id] = version;
  }
  return { versions, ...info };
}

export async function readRecruitment(userId: string, signal?: AbortSignal) {
  const session = bindApiSession(userId, "enterprise");
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(20_000);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const memberships = await api.listEnterprises();
  session.assertCurrent();
  signal?.throwIfAborted();
  if (!memberships.some(member => member.role === "hr")) return null;
  const data = await request<{ items: RecruitmentEntry[] }>("/recruitment", {
    signal: merged, cache: "no-store",
  }, true, "json", session);
  session.assertCurrent();
  signal?.throwIfAborted();
  return data.items.map(displayEntry);
}

export async function readRecruitmentPage(
  userId: string,
  query: RecruitmentPageQuery,
  signal?: AbortSignal,
): Promise<RecruitmentPageResult | null> {
  const session = bindApiSession(userId, "enterprise");
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(20_000);
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const memberships = await api.listEnterprises();
  session.assertCurrent();
  signal?.throwIfAborted();
  if (!memberships.some(member => member.role === "hr")) return null;
  const { search, page, pageSize } = pageQueryString(query, false);
  const data = await request<unknown>(`/recruitment?${search}`, {
    signal: merged, cache: "no-store",
  }, true, "json", session);
  session.assertCurrent();
  signal?.throwIfAborted();
  return parseRecruitmentPage(data, { page, pageSize });
}

export async function recruitmentAccess(userId: string, signal: AbortSignal) {
  const session = bindApiSession(userId, "enterprise");
  const data = await request<{ versions: Record<string, number> }>("/recruitment?scope=access",
    { signal, cache: "no-store" }, true, "json", session);
  session.assertCurrent();
  return data.versions;
}

export async function recruitmentAccessPage(
  userId: string,
  query: RecruitmentPageQuery,
  signal: AbortSignal,
): Promise<RecruitmentAccessPageInfo> {
  const session = bindApiSession(userId, "enterprise");
  signal.throwIfAborted();
  const { search, page, pageSize } = pageQueryString(query, true);
  const data = await request<unknown>(`/recruitment?${search}`,
    { signal, cache: "no-store" }, true, "json", session);
  session.assertCurrent();
  signal.throwIfAborted();
  return parseAccessPage(data, { page, pageSize });
}

export class RecruitmentRefreshError extends Error {}

export async function updateRecruitment(
  userId: string,
  entry: RecruitmentEntry,
  action: RecruitmentAction,
  query?: RecruitmentPageQuery,
): Promise<{
  entry: RecruitmentEntry;
  roster?: RecruitmentEntry[];
  page?: RecruitmentPageResult;
  application?: ApplicationView;
  file?: Blob;
}> {
  const session = bindApiSession(userId, "enterprise");
  const id = encodeURIComponent(entry.applicationId);
  const mismatch = () => new ApiError("投递或授权已变更，请重新读取名单。", 403);
  const headers = { "Content-Type": "application/json" };
  const version = entry.version;
  if (action.kind === "claim-feedback") {
    if (!canClaimFeedback(entry)) throw mismatch();
    const updated = await request<RecruitmentEntry>(`/applications/${id}/claim-feedback`, {
      method: "POST", headers, body: JSON.stringify({ version }),
    }, true, "json", session);
    session.assertCurrent();
    if (updated.applicationId !== entry.applicationId || updated.jobId !== entry.jobId ||
        updated.version !== version + 1 || !updated.candidateId || !updated.teamReview ||
        updated.managedByAnotherHr || updated.awaitingHrClaim || updated.archived || updated.stage !== "feedback") {
      throw new RecruitmentRefreshError("暂时无法确认认领结果，请刷新名单核对负责人。");
    }
    return { entry: displayEntry(updated) };
  }
  if (entry.managedByAnotherHr || entry.awaitingHrClaim) throw mismatch();
  if ((entry.finalResult || entry.archived) &&
      (action.kind === "schedule" || action.kind === "score" || action.kind === "reply" || action.kind === "result")) {
    throw new ApiError("招聘流程已结束，请刷新名单核对。", 409);
  }
  if (action.kind === "export") {
    if (!canExportScores(entry)) throw mismatch();
    const file = await request<{ blob: Blob }>(`/applications/${id}/archive/export`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: entry.version }),
    }, true, "file", session);
    session.assertCurrent();
    return { entry, file: file.blob };
  }
  if (action.kind === "view" || action.kind === "reply") {
    if (action.kind === "reply" && entry.teamReview && action.replyKind !== "continue") {
      throw new ApiError("请在结果与反馈中发送正式结果。", 409);
    }
    await session.confirmLiveSession();
    const application = action.kind === "view"
      ? await api.openApplication(id)
      : await api.replyApplication(id, action.replyKind, action.text);
    session.assertCurrent();
    if (application.id !== entry.applicationId || application.jobId !== entry.jobId ||
        application.candidateId !== entry.candidateId || application.status === "withdrawn") throw mismatch();
    if (application.workflowVersion === undefined ||
        (application.consentVersion !== "application-team-v3" && application.transferredToHr !== true)) throw mismatch();
    // ApplicationView has no HR scores or archive flag. Never attach its new
    // workflowVersion to earlier HR data, even after a successful reply.
    try {
      if (query) {
        const freshPage = await readRecruitmentPage(userId, query);
        session.assertCurrent();
        const fresh = freshPage?.entries.find(row => row.applicationId === entry.applicationId);
        if (!freshPage || !fresh || fresh.jobId !== entry.jobId || fresh.candidateId !== entry.candidateId ||
            fresh.version < application.workflowVersion) throw mismatch();
        return { entry: fresh, page: freshPage, application };
      }
      const roster = await readRecruitment(userId);
      session.assertCurrent();
      const fresh = roster?.find(row => row.applicationId === entry.applicationId);
      if (!roster || !fresh || fresh.jobId !== entry.jobId || fresh.candidateId !== entry.candidateId ||
          fresh.version < application.workflowVersion) throw mismatch();
      return { entry: fresh, roster, application };
    } catch {
      const message = action.kind === "reply" && application.status === "replied"
        ? "站内回复已发送。暂时无法核对最新权限和面试记录，请刷新名单，无需再次发送。"
        : "暂时无法核对最新权限和面试记录，请刷新名单。";
      throw new RecruitmentRefreshError(message);
    }
  }
  if (action.kind === "archive" && entry.teamReview && !readyToArchive(entry)) {
    throw new ApiError("请先发送招聘结果，再核对归档。", 409);
  }
  if (action.kind === "result") {
    if (action.confirmed !== true || !finalResultOptions(entry).includes(action.resultKind)) {
      throw new ApiError("请重新核对面试记录并确认招聘结果。", 409);
    }
    const message = action.message?.trim() ?? "";
    if ([...message].length > 500) throw new ApiError("留言不能超过 500 字。", 422);
    const updated = await request<RecruitmentEntry>(`/applications/${id}/result`, {
      method: "POST", headers, body: JSON.stringify({ version, kind: action.resultKind, confirmed: true, message: message || undefined }),
    }, true, "json", session);
    session.assertCurrent();
    if (updated.applicationId !== entry.applicationId || updated.jobId !== entry.jobId ||
        updated.candidateId !== entry.candidateId || updated.version !== version + 1 ||
        updated.managedByAnotherHr || updated.awaitingHrClaim ||
        updated.finalResult?.kind !== action.resultKind || !Number.isFinite(Date.parse(updated.finalResult.at)) ||
        (updated.finalResult.message ?? "") !== message) {
      throw new RecruitmentRefreshError("暂时无法核对最终结果，请刷新名单确认后再继续。");
    }
    return { entry: displayEntry(updated) };
  }
  const updated = action.kind === "archive"
    ? await request<RecruitmentEntry>(`/applications/${id}/archive`, {
        method: "POST", headers, body: JSON.stringify({ version }),
      }, true, "json", session)
    : action.kind === "schedule"
      ? await request<RecruitmentEntry>(`/applications/${id}/rounds/${action.roundNumber}`, {
          method: "PUT", headers, body: JSON.stringify({ version, startsAt: action.startsAt, location: action.location }),
        }, true, "json", session)
      : await request<RecruitmentEntry>(`/applications/${id}/rounds/${action.roundNumber}/scores`, {
          method: "PUT", headers, body: JSON.stringify({ version, levels: action.levels, ratingNote: action.ratingNote, submit: action.submit }),
        }, true, "json", session);
  if (updated.applicationId !== entry.applicationId || updated.jobId !== entry.jobId ||
      updated.candidateId !== entry.candidateId) throw mismatch();
  return { entry: displayEntry(updated) };
}
