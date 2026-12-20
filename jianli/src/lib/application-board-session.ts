import type { ApplicationView } from "./api/client";
import type { ApplicationEvidenceCounts } from "./application-evidence-counts";
import { unpackList, type ListPage, type PaginationInfo } from "./list-pagination.js";

export interface ApplicationBoardState {
  items: ApplicationView[];
  selected: ApplicationView | null;
  loading: boolean;
  error: string;
  notice: string;
  pagination?: PaginationInfo;
  evidenceCounts?: ApplicationEvidenceCounts;
  comparison?: ApplicationView[];
  paused?: boolean;
  loadingScope?: "list" | "detail";
  errorScope?: "list" | "detail";
}

export const initialApplicationBoardState: ApplicationBoardState = {
  items: [], selected: null, loading: true, error: "", notice: "",
};

type CandidateList = ApplicationView[] | (ListPage<ApplicationView> & {
  evidenceCounts?: ApplicationEvidenceCounts;
  onAccepted?: () => void;
});

interface Dependencies {
  list(): Promise<CandidateList>;
  open(id: string): Promise<ApplicationView>;
  detail?(id: string): Promise<ApplicationView>;
  download(id: string): Promise<{ blob: Blob; filename: string }>;
  reply(id: string, kind: string, text: string, references: ApplicationView["replyReferences"]): Promise<ApplicationView>;
  errorMessage(error: unknown): string;
}

export interface ApplicationBoardResume {
  authorizedIds: string[];
  selectedId: string | null;
  canReply: boolean;
}

export interface ApplicationReplyResult {
  write: "confirmed" | "rejected" | "unknown" | "not_sent";
  refresh: "complete" | "failed" | "not_attempted";
  applied: boolean;
  accessLost: boolean;
}

const noReply: ApplicationReplyResult = { write: "not_sent", refresh: "not_attempted", applied: false, accessLost: false };
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const accessDenied = (error: unknown) => [401, 403, 404].includes(statusOf(error) ?? 0);
const availableApplication = (id: string, row: ApplicationView) => row.id === id && row.status !== "withdrawn";
const unpackCandidates = (response: CandidateList) => ({
  ...unpackList(response), evidenceCounts: Array.isArray(response) ? undefined : response.evidenceCounts,
});
const matchingReport = (saved: ApplicationView, fresh: ApplicationView) => saved.jobId === fresh.jobId &&
  saved.reportId === fresh.reportId && saved.report?.id === fresh.reportId;
// The score baselines are a projection of the same immutable report. A metadata
// read omits both, so retain them together only for the still-authorized reviewer.
function withOpenedReport(fresh: ApplicationView, saved?: ApplicationView) {
  const result = { ...fresh, report: saved?.report };
  if (fresh.canTransfer && saved?.technicalAxes && matchingReport(saved, fresh)) {
    result.technicalAxes = saved.technicalAxes;
  }
  return result;
}
const replyReceiptMatches = (saved: ApplicationView, receipt: ApplicationView) => receipt.id === saved.id &&
  receipt.jobId === saved.jobId && receipt.reportId === saved.reportId && receipt.status === "replied";
const replyRefreshStatus = (
  refreshed: boolean, send: (() => Promise<ApplicationView>) | undefined, write: ApplicationReplyResult["write"],
): ApplicationReplyResult["refresh"] => refreshed ? "complete" : send && write !== "confirmed" ? "not_attempted" : "failed";

function authorizedComparison(id: string, fresh: ApplicationView | undefined, saved: ApplicationView | undefined) {
  if (!fresh || !availableApplication(id, fresh) || (saved && saved.jobId !== fresh.jobId)) return;
  if (saved?.report && !matchingReport(saved, fresh)) return;
  return withOpenedReport(fresh, saved);
}

function replyRejected(error: unknown) {
  const { status, code } = (error ?? {}) as { status?: number; code?: number };
  // Only structured API rejections issued before commit establish non-delivery.
  // A timeout, 5xx, malformed success or unrecognized conflict remains unknown.
  return [401, 403, 404, 409, 422].includes(status ?? 0) && typeof code === "number" && Math.floor(code / 10) === status;
}

// List membership must be rechecked before displaying an opened report. A late
// response from before refresh, tab hiding, or unmount must never restore it.
export function createApplicationBoardSession(
  api: Dependencies, publish: (state: ApplicationBoardState) => void,
) {
  let active = false;
  let generation = 0;
  let state = initialApplicationBoardState;
  // Filtering temporarily clears the rendered report while retaining its selection.
  let selectionTarget: string | undefined;
  let suspended = false;
  let retained: ApplicationView | null = null;
  let resumeWanted = false;
  let comparisonIds: string[] = [];
  let comparisonCache = new Map<string, ApplicationView>();
  let resuming: Promise<ApplicationBoardResume | null> | null = null;
  let replyInFlight = false;
  let pendingReply: { saved: ApplicationView; write: ApplicationReplyResult["write"] } | null = null;
  const set = (next: ApplicationBoardState) => {
    state = { ...next, paused: suspended, comparison: next.loading || suspended ? [] : comparisonIds.flatMap(id => comparisonCache.get(id) ?? []) };
    publish(state);
  };
  const current = (ticket: number) => active && ticket === generation;
  async function recheckComparison(rows: ApplicationView[], ticket: number) {
    const verified = new Map<string, ApplicationView>();
    for (const id of comparisonIds) {
      try {
        const fresh = rows.find(item => item.id === id) ?? await api.detail?.(id);
        if (!current(ticket)) return;
        const accepted = authorizedComparison(id, fresh, comparisonCache.get(id));
        if (accepted) verified.set(id, accepted);
      } catch { if (!current(ticket)) return; }
    }
    comparisonIds = comparisonIds.filter(id => verified.has(id));
    comparisonCache = verified;
  }

  async function resolveRunSelection(
    ticket: number, rows: ApplicationView[], selectedId: string | undefined, opened: ApplicationView | undefined,
  ) {
    let authoritative = rows.find(item => item.id === selectedId);
    // Filter/page absence is not revocation. Recheck the exact application
    // through the permissioned detail endpoint before retaining its snapshot.
    if (!authoritative && selectedId && api.detail) {
      authoritative = await api.detail(selectedId);
      if (!current(ticket)) return { stale: true as const };
      if (authoritative.id !== selectedId) throw new Error("投递授权核对结果不一致");
    }
    if (authoritative && (authoritative.status === "withdrawn" || (opened &&
        (authoritative.jobId !== opened.jobId || authoritative.reportId !== opened.reportId)))) {
      throw Object.assign(new Error("投递授权或固定报告已变化，请重新核对。"), { status: 403 });
    }
    return { stale: false as const, stillAuthorized: !selectedId || !!authoritative, authoritative };
  }

  async function fillResumeAccess(
    ticket: number, requested: string[], allowed: Map<string, ApplicationView>,
    rows: ApplicationView[], rejected: Set<string>,
  ) {
    for (const id of requested) {
      if (allowed.has(id)) continue;
      try {
        const item = await api.detail?.(id);
        if (!current(ticket)) return false;
        if (!item || !availableApplication(id, item)) rejected.add(id);
        else { allowed.set(id, item); rows.push(item); }
      } catch {
        if (!current(ticket)) return false;
        rejected.add(id); // Unconfirmed access is never sufficient for restore.
      }
    }
    return true;
  }

  function reconcileResumedComparison(allowed: Map<string, ApplicationView>, rejected: Set<string>) {
    for (const id of comparisonIds) {
      const accepted = rejected.has(id) ? undefined : authorizedComparison(id, allowed.get(id), comparisonCache.get(id));
      if (!accepted) {
        rejected.add(id); comparisonCache.delete(id);
      } else comparisonCache.set(id, accepted);
    }
    comparisonIds = comparisonIds.filter(id => !rejected.has(id));
  }

  async function resumeAttempt(ticket: number, saved: ApplicationView | null): Promise<ApplicationBoardResume | null | "retry"> {
    const requested = [...new Set([...comparisonIds, ...(saved ? [saved.id] : [])])];
    set({ ...initialApplicationBoardState, loadingScope: "list" });
    try {
      const response = await api.list();
      if (!current(ticket)) return "retry";
      const list = unpackCandidates(response);
      const rows = list.items.filter(item => item.status !== "withdrawn");
      const allowed = new Map(rows.map(item => [item.id, item]));
      const rejected = new Set<string>();
      if (!await fillResumeAccess(ticket, requested, allowed, rows, rejected)) return "retry";
      const authoritative = saved ? allowed.get(saved.id) : undefined;
      const selected = saved?.report && authoritative && matchingReport(saved, authoritative)
        ? withOpenedReport(authoritative, saved) : null;
      if (saved && !selected) rejected.add(saved.id);
      reconcileResumedComparison(allowed, rejected);
      resumeWanted = false;
      retained = null;
      set({ ...list, items: rows.filter(item => !rejected.has(item.id)), selected,
        loading: false, error: "",
        notice: rejected.size ? "部分投递已无法确认授权或固定报告，已清除对应的报告和选中状态。" : "",
      });
      if (current(ticket) && !Array.isArray(response)) response.onAccepted?.();
      return { authorizedIds: requested.filter(id => allowed.has(id) && !rejected.has(id)), selectedId: selected?.id ?? null,
        canReply: !!selected && selected.status !== "replied" };
    } catch (error) {
      if (!current(ticket)) return "retry";
      resumeWanted = false;
      retained = null;
      comparisonCache.clear(); comparisonIds = [];
      set({ items: [], selected: null, loading: false, error: api.errorMessage(error), errorScope: "list",
        notice: saved || requested.length ? "授权未确认，已清除报告和对照。" : "" });
      return { authorizedIds: [], selectedId: null, canReply: false };
    }
  }

  async function run(
    operation: (ticket: number) => Promise<{ selected?: ApplicationView; deliver?: () => void; notice?: string }>,
    selectedId?: string,
    refreshSelectedMetadata = false,
    onFailure?: (error: unknown) => void,
    initialScope: "list" | "detail" = selectedId ? "detail" : "list",
  ) {
    if (!active || suspended) return false;
    selectionTarget = selectedId;
    retained = null;
    resumeWanted = false;
    pendingReply = null;
    const ticket = ++generation;
    let scope = initialScope;
    set({ ...initialApplicationBoardState, loadingScope: scope });
    try {
      const result = await operation(ticket);
      if (!current(ticket)) return false;
      if (result.selected && comparisonIds.includes(result.selected.id)) comparisonCache.set(result.selected.id, result.selected);
      const comparisonCount = comparisonIds.length;
      scope = "list";
      if (state.loadingScope !== scope) set({ ...state, loadingScope: scope });
      const response = await api.list();
      if (!current(ticket)) return false;
      const list = unpackCandidates(response);
      const { items } = list;
      scope = "detail";
      await recheckComparison(items, ticket);
      if (!current(ticket)) return false;
      const verification = await resolveRunSelection(ticket, items, selectedId, result.selected);
      if (verification.stale) return false;
      const { stillAuthorized, authoritative } = verification;
      if (stillAuthorized) result.deliver?.();
      if (!current(ticket)) return false;
      let selected = stillAuthorized ? result.selected ?? null : null;
      if (refreshSelectedMetadata && selected && authoritative) selected = withOpenedReport(authoritative, selected);
      const comparisonNotice = comparisonCount > comparisonIds.length ? "部分对照候选人已无法确认授权，已移出对照。" : "";
      const notice = stillAuthorized ? result.notice ?? comparisonNotice : "该投递已不在当前列表，已清除打开的报告。请刷新或翻页重新核对授权。";
      set({ ...list, selected, loading: false, error: "", notice });
      if (current(ticket) && !Array.isArray(response)) response.onAccepted?.();
      return stillAuthorized;
    } catch (error) {
      if (current(ticket)) {
        onFailure?.(error);
        comparisonCache.clear(); comparisonIds = [];
        set({ items: [], selected: null, loading: false, error: api.errorMessage(error), errorScope: scope, notice: "" });
      }
      return false;
    }
  }

  async function runReply(saved: ApplicationView, write: ApplicationReplyResult["write"], send?: () => Promise<ApplicationView>): Promise<ApplicationReplyResult> {
    let accessLost = false;
    const reading = run(async ticket => {
      if (send) {
        try {
          const receipt = await send();
          if (!replyReceiptMatches(saved, receipt)) {
            throw new Error("回复响应无法确认，请先核对当前回复状态。");
          }
          write = "confirmed";
        } catch (error) {
          write = replyRejected(error) ? "rejected" : "unknown";
          throw error;
        }
      }
      if (!current(ticket)) return {};
      if (!api.detail) throw new Error("回复状态暂时无法读取，请刷新授权投递核对。");
      // GET detail checks access without recording a new viewed event. Only the
      // already opened immutable report may be reused, never stale reply metadata.
      const fresh = await api.detail(saved.id);
      if (!availableApplication(saved.id, fresh) || !matchingReport(saved, fresh)) {
        throw Object.assign(new Error("投递授权或固定报告已变化，请重新核对。"), { status: 403 });
      }
      return { selected: withOpenedReport(fresh, saved) };
    }, saved.id, true, error => { accessLost = accessDenied(error); });
    const ticket = generation;
    const refreshed = await reading;
    const applied = current(ticket);
    if (applied && !refreshed && !accessLost) pendingReply = { saved, write };
    return { write, refresh: replyRefreshStatus(refreshed, send, write), applied, accessLost };
  }

  function resume(ids: string[] = []): Promise<ApplicationBoardResume | null> {
    if (!active) return Promise.resolve(null);
    pendingReply = null;
    suspended = false;
    resumeWanted = true;
    comparisonIds = [...new Set(ids)].slice(0, 4);
    if (resuming) return resuming;
    resuming = (async () => {
      // A second hide invalidates the first authorization read. Share that
      // in-flight request, then make one fresh read for the latest visible state.
      while (active && resumeWanted) {
        const ticket = ++generation;
        retained ??= state.selected;
        const outcome = await resumeAttempt(ticket, retained);
        if (outcome !== "retry") return outcome;
      }
      return null;
    })().finally(() => { resuming = null; });
    return resuming;
  }

  return {
    activate() { active = true; suspended = false; },
    targetsSelection(id: string) { return selectionTarget === id; },
    suspend() {
      if (state.selected) retained = state.selected;
      suspended = true;
      resumeWanted = false;
      ++generation;
      pendingReply = null;
      if (active) set({ items: [], selected: null, loading: false, error: "", notice: "" });
    },
    resume,
    clear() {
      ++generation;
      selectionTarget = undefined;
      retained = null; resumeWanted = false; suspended = false;
      pendingReply = null;
      comparisonCache.clear(); comparisonIds = [];
      if (active) set({ items: [], selected: null, loading: false, error: "", notice: "" });
    },
    dispose() { active = false; ++generation; retained = null; pendingReply = null; resumeWanted = false; comparisonCache.clear(); comparisonIds = []; },
    selectComparison(ids: string[]) {
      if (!active || suspended) return Promise.resolve(false);
      comparisonIds = [...new Set(ids)].slice(0, 4);
      for (const id of comparisonCache.keys()) if (!comparisonIds.includes(id)) comparisonCache.delete(id);
      const selected = state.selected;
      return run(async () => ({ selected: selected ?? undefined }), selected?.id, true);
    },
    openComparison(ids: string[]) {
      if (ids.length !== 2 || ids.some(id => !comparisonIds.includes(id))) return Promise.resolve(false);
      const selected = state.selected;
      return run(async () => {
        const ticket = generation;
        for (const id of ids) {
          if (comparisonCache.get(id)?.report) continue;
          const opened = await api.open(id);
          if (!current(ticket)) return {};
          if (!availableApplication(id, opened)) throw new Error("投递授权核对结果不一致");
          comparisonCache.set(id, opened);
        }
        return { selected: selected ?? undefined };
      }, selected?.id, true);
    },
    refresh() { return run(async () => ({})); },
    filter() {
      const selected = state.selected;
      // Only the immutable report survives filtering. Status, reply, events and
      // other mutable fields come from the fresh authorized row/detail.
      return run(async () => ({ selected: selected ?? undefined }), selected?.id, true);
    },
    open(id: string, expectedReportId?: string) {
      return run(async () => {
        const selected = await api.open(id);
        if (selected.id !== id || (expectedReportId && selected.reportId !== expectedReportId) ||
            selected.report?.id !== selected.reportId) throw new Error("投递与固定报告不一致，请重新核对。");
        return { selected };
      }, id);
    },
    download(deliver: (file: { blob: Blob; filename: string }) => void) {
      const id = state.selected?.id;
      if (!id || state.loading) return Promise.resolve(false);
      return run(async () => {
        const file = await api.download(id);
        const selected = await api.open(id);
        return {
          selected, deliver: () => deliver(file),
          notice: "已收到授权简历文件，已请求浏览器保存。请检查浏览器下载列表；本提示不证明文件已保存到磁盘。",
        };
      }, id);
    },
    async reply(kind: string, text: string, references: ApplicationView["replyReferences"] = []): Promise<ApplicationReplyResult> {
      const saved = state.selected;
      if (!active || suspended || !saved || state.loading || replyInFlight || pendingReply) return noReply;
      replyInFlight = true;
      try { return await runReply(saved, "unknown", () => api.reply(saved.id, kind, text, references)); }
      finally { replyInFlight = false; }
    },
    async refreshReply(): Promise<ApplicationReplyResult> {
      const pending = pendingReply;
      if (!active || suspended || !pending || state.loading || replyInFlight) return noReply;
      return runReply(pending.saved, pending.write);
    },
  };
}
