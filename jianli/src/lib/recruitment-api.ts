import { api, ApiError, bindApiSession, request, type ApplicationView } from "./api/client";
import {
  canExportScores, displayEntry, finalResultOptions, type FinalResultKind, type RecruitmentEntry,
} from "./recruitment";

export type RecruitmentAction =
  | { kind: "view" }
  | { kind: "schedule"; roundNumber: number; startsAt: string; location: string }
  | { kind: "score"; roundNumber: number; scores: (number | null)[]; submit: boolean }
  | { kind: "reply"; replyKind: string; text: string }
  | { kind: "result"; resultKind: FinalResultKind; confirmed: true }
  | { kind: "export" }
  | { kind: "archive" };

type AccessVersions = Record<string, number>;
export type BoardAccess = { versions: AccessVersions; canTransfer: boolean };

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

export async function boardAccess(userId: string, jobId: string, signal: AbortSignal) {
  const session = bindApiSession(userId, "enterprise");
  const data = await request<BoardAccess>(`/jobs/${encodeURIComponent(jobId)}/applications/access`,
    { signal, cache: "no-store" }, true, "json", session);
  session.assertCurrent();
  return data;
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

export async function recruitmentAccess(userId: string, signal: AbortSignal) {
  const session = bindApiSession(userId, "enterprise");
  const data = await request<{ versions: Record<string, number> }>("/recruitment?scope=access",
    { signal, cache: "no-store" }, true, "json", session);
  session.assertCurrent();
  return data.versions;
}

export class RecruitmentRefreshError extends Error {}

export async function updateRecruitment(userId: string, entry: RecruitmentEntry, action: RecruitmentAction):
Promise<{ entry: RecruitmentEntry; roster?: RecruitmentEntry[]; application?: ApplicationView; file?: Blob }> {
  const session = bindApiSession(userId, "enterprise");
  const id = encodeURIComponent(entry.applicationId);
  const mismatch = () => new ApiError("投递或授权已变更，请重新读取名单。", 403);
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
    await session.confirmLiveSession();
    const application = action.kind === "view"
      ? await api.openApplication(id)
      : await api.replyApplication(id, action.replyKind, action.text);
    session.assertCurrent();
    if (application.id !== entry.applicationId || application.jobId !== entry.jobId ||
        application.candidateId !== entry.candidateId || application.status === "withdrawn") throw mismatch();
    if (application.workflowVersion === undefined || application.transferredToHr !== true) throw mismatch();
    // ApplicationView has no HR scores or archive flag. Never attach its new
    // workflowVersion to earlier HR data, even after a successful reply.
    try {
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
  const headers = { "Content-Type": "application/json" };
  const version = entry.version;
  if (action.kind === "result") {
    if (action.confirmed !== true || !finalResultOptions(entry).includes(action.resultKind)) {
      throw new ApiError("请重新核对面试记录并确认招聘结果。", 409);
    }
    const updated = await request<RecruitmentEntry>(`/applications/${id}/result`, {
      method: "POST", headers, body: JSON.stringify({ version, kind: action.resultKind, confirmed: true }),
    }, true, "json", session);
    session.assertCurrent();
    if (updated.applicationId !== entry.applicationId || updated.jobId !== entry.jobId ||
        updated.candidateId !== entry.candidateId || updated.version !== version + 1 ||
        updated.finalResult?.kind !== action.resultKind || !Number.isFinite(Date.parse(updated.finalResult.at))) {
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
          method: "PUT", headers, body: JSON.stringify({ version, scores: action.scores, submit: action.submit }),
        }, true, "json", session);
  if (updated.applicationId !== entry.applicationId || updated.jobId !== entry.jobId ||
      updated.candidateId !== entry.candidateId) throw mismatch();
  return { entry: displayEntry(updated) };
}
