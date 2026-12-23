import type { ComparisonFilter } from "./report-comparison-display";

type ReportListState = { q: string; jobId: string; page: number; includeHistory: boolean; candidateId?: string; cardFocus?: string; versions?: string };

export type ReportComparisonSelection = { filter: ComparisonFilter; requirementId: string; side: "A" | "B" };
type ReportComparisonScope = { ownerId: string; candidateId: string; jobId: string; reportId: string };
export type ReportComparisonReturn = ReportComparisonSelection & { baseId: string; targetId: string; hash: string };
type ComparisonHistory = Pick<Window, "history" | "location">;
const comparisonFilters: readonly ComparisonFilter[] = ["changed", "all", "evidence", "status", "needs", "unchanged"];
const isReportNavigationId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,200}$/.test(value);

export function readReportComparisonReturn(scope: ReportComparisonScope, view: ComparisonHistory = window): ReportComparisonReturn | undefined {
  const saved = view.history.state?.reportComparisonReturn as Partial<ReportComparisonScope & ReportComparisonReturn> | undefined;
  if (!scope.ownerId || view.location.pathname !== `/reports/${scope.reportId}` ||
      !saved || saved.ownerId !== scope.ownerId || saved.candidateId !== scope.candidateId ||
      saved.jobId !== scope.jobId || saved.reportId !== scope.reportId || saved.hash !== view.location.hash) return;
  const { baseId, targetId, hash, filter, requirementId, side } = saved;
  if (!isReportNavigationId(baseId) || !isReportNavigationId(targetId) || baseId === targetId ||
      !isReportNavigationId(requirementId) || !filter || !comparisonFilters.includes(filter) || (side !== "A" && side !== "B")) return;
  return { baseId, targetId, hash, filter, requirementId, side };
}

export function writeReportComparisonReturn(
  scope: ReportComparisonScope, selection: Omit<ReportComparisonReturn, "hash"> | null, view: ComparisonHistory = window,
) {
  if (!scope.ownerId || view.location.pathname !== `/reports/${scope.reportId}`) return;
  if (!selection && !readReportComparisonReturn(scope, view)) return;
  const { ownerId, candidateId, jobId, reportId } = scope;
  const saved = selection && {
    ownerId, candidateId, jobId, reportId, hash: view.location.hash,
    baseId: selection.baseId, targetId: selection.targetId,
    filter: selection.filter, requirementId: selection.requirementId, side: selection.side,
  };
  view.history.replaceState({ ...view.history.state, reportComparisonReturn: saved }, "");
}

export function reportCardFocusId(value: unknown) {
  return typeof value === "string" && /^report-card-(title|open|compare)-[\w-]{1,200}$/.test(value) ? value : undefined;
}

export function readReportListState(params: Pick<URLSearchParams, "get">): ReportListState {
  const jobId = params.get("jobId") ?? "";
  const page = Number(params.get("page"));
  const candidateId = params.get("candidateId");
  const cardFocus = reportCardFocusId(params.get("focus"));
  const versions = params.get("versions");
  return {
    ...(cardFocus ? { cardFocus } : {}),
    ...(isReportNavigationId(versions) ? { versions } : {}),
    q: (params.get("q") ?? "").trim().slice(0, 200),
    jobId: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(jobId) ? jobId : "",
    ...(candidateId && /^[\w-]{1,200}$/.test(candidateId) ? { candidateId } : {}),
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    includeHistory: params.get("history") === "1",
  };
}

export function reportListQuery(state: ReportListState) {
  const params = new URLSearchParams();
  if (state.q) params.set("q", state.q);
  if (state.jobId) {
    params.set("jobId", state.jobId);
    if (state.candidateId) params.set("candidateId", state.candidateId);
  }
  if (state.page > 1) params.set("page", String(state.page));
  if (state.includeHistory) params.set("history", "1");
  if (isReportNavigationId(state.versions)) params.set("versions", state.versions);
  if (state.cardFocus) params.set("focus", state.cardFocus);
  return params;
}

export function reportListHref({ cardFocus, ...state }: ReportListState) {
  const query = reportListQuery(state).toString();
  return (query ? `/reports?${query}` : "/reports") + (cardFocus ? `#${cardFocus}` : "");
}

export function reportOrigin(value?: string | null) {
  return readReportListState(new URLSearchParams(value ?? ""));
}

export const WORKBENCH_REPORTS = "workbench-reports";
export const WORKBENCH_RECOMMENDATIONS = "workbench-recommendations";
export const WORKBENCH_GAPS = "workbench-gaps";

export function applicationWorkspaceHref(q: string, view: string, page: number, anchor = "") {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim().slice(0, 200));
  if (["waiting", "action", "withdrawn"].includes(view)) params.set("view", view);
  if (Number.isSafeInteger(page) && page > 1) params.set("page", String(page));
  const section = [WORKBENCH_REPORTS, WORKBENCH_RECOMMENDATIONS, WORKBENCH_GAPS].includes(anchor);
  const gap = /^workbench-gaps\/[\w-]{1,200}\/[\w-]{1,200}$/.test(anchor);
  const fragment = section || gap || /^(application-[\w-]+|workspace-recent-report|workspace-career-plan)$/.test(anchor) ? "#" + anchor : "";
  return "/applications" + (params.size ? "?" + params : "") + fragment;
}

export function applicationWorkspaceOrigin(value?: string | null) {
  if (!value || value.length > 2048 || !/^\/applications(?:[?#]|$)/.test(value)) return null;
  const url = new URL(value, "https://careerproof.invalid");
  return applicationWorkspaceHref(url.searchParams.get("q") ?? "", url.searchParams.get("view") ?? "",
    Number(url.searchParams.get("page")), url.hash.slice(1));
}
export function recommendationWorkbenchOrigin(value: unknown) {
  if (value === "workbench") return value;
  const origin = typeof value === "string" ? applicationWorkspaceOrigin(value) : null;
  return origin?.endsWith("#workspace-career-plan") || origin?.endsWith(`#${WORKBENCH_RECOMMENDATIONS}`) ? origin : "";
}

export function skillEvidenceReturnHref(params: Pick<URLSearchParams, "get">) {
  const report = params.get("report");
  const requirement = params.get("requirement");
  if (params.get("action") === "map") {
    const left = params.get("left");
    const right = params.get("right");
    const id = /^[\w-]{1,200}$/;
    if (!left || !id.test(left) || (right && (!id.test(right) || right === left))
      || !report || (report !== left && report !== right) || !requirement || !id.test(requirement)) return null;
    const query = new URLSearchParams({ action: "map", left, report, requirement });
    if (right) query.set("right", right);
    const pages = Number(params.get("pages"));
    if (Number.isInteger(pages) && pages > 1) query.set("pages", String(Math.min(pages, 25)));
    return `/skills?${query}`;
  }
  const skill = params.get("skill");
  if (!report || !/^[\w-]{1,200}$/.test(report) || !requirement || !/^[\w-]{1,200}$/.test(requirement) || skill === null || skill.length > 200) return null;
  const filter = params.get("filter");
  const pages = Number(params.get("pages"));
  const query = new URLSearchParams({ report, requirement, skill });
  if (params.get("action") === "overview") query.set("action", "overview");
  if (params.get("action") === "table") query.set("action", "table");
  if (filter && ["supported", "claimed_only", "gap"].includes(filter)) query.set("filter", filter);
  if (Number.isInteger(pages) && pages > 1) query.set("pages", String(Math.min(pages, 25)));
  const source = params.get("source");
  if (source && /^[1-9]\d*$/.test(source) && Number.isSafeInteger(Number(source))) query.set("source", source);
  return `/skills?${query}`;
}

function skillReportOrigin(value?: string | null) {
  if (!value || value.length > 2048 || !value.startsWith("/skills?")) return null;
  return skillEvidenceReturnHref(new URL(value, "https://careerproof.invalid").searchParams);
}

/** Practice accepts only the exact drawer URL for this report, never a free-form return path. */
export function skillPracticeOrigin(value: string | null | undefined, reportId: string, requirementId?: string) {
  const origin = skillReportOrigin(value);
  if (!origin || origin !== value || origin.startsWith("/skills?action=map&")) return null;
  const params = new URLSearchParams(origin.slice("/skills?".length));
  if (params.get("report") !== reportId || (requirementId !== undefined && params.get("requirement") !== requirementId)) return null;
  return origin;
}

export function interviewHref(sessionId: string, origin?: string | null) {
  return `/interview/${encodeURIComponent(sessionId)}` + (origin ? "?" + new URLSearchParams({ from: origin }) : "");
}

function recommendationReportOrigin(value?: string | null) {
  if (!value?.startsWith("/recommendations?") || value.length > 4096) return null;
  const { hash, searchParams } = new URL(value, "https://careerproof.invalid");
  const plan = /^#plan-job-[\w-]{1,200}$/.test(hash);
  if (!plan && !/^#recommendation-job-[\w-]{1,200}$/.test(hash)) return null;
  const handles = [...searchParams.getAll("returnPlan"), ...searchParams.getAll("returnTask")];
  if (plan ? handles.length !== 1 || !isReportNavigationId(handles[0]) : handles.length > 0) return null;
  const resumes = searchParams.getAll("resumeVersionId");
  const projects = searchParams.getAll("projectVersionId");
  if (resumes.length !== 1 || projects.length > 10 || ![...resumes, ...projects].every(isReportNavigationId)) return null;
  const allowed = ["resumeVersionId", "projectVersionId", "returnPlan", "returnTask", "jobsContext", "from"];
  if ([...searchParams.keys()].some(key => !allowed.includes(key))) return null;
  if (searchParams.has("from") && !recommendationWorkbenchOrigin(searchParams.get("from"))) return null;
  return `/recommendations?${searchParams}${hash}`;
}

export function reportReturnOrigin(value?: string | null) {
  return applicationWorkspaceOrigin(value) ?? skillReportOrigin(value) ?? recommendationReportOrigin(value)
    ?? reportListQuery(reportOrigin(value)).toString();
}

export function reportBackLink(origin: string) {
  const recommendation = recommendationReportOrigin(origin);
  if (recommendation) return { href: recommendation, label: "推荐岗位" };
  const skill = skillReportOrigin(origin);
  if (skill) return { href: skill, label: "技能全景" };
  const workspace = applicationWorkspaceOrigin(origin);
  return workspace ? { href: workspace, label: "求职工作台" }
    : { href: reportListHref(reportOrigin(origin)), label: "我的报告" };
}

export function reportVersionHref(id: string, origin?: string | null, hash = "") {
  const query = reportReturnOrigin(origin);
  return `/reports/${id}${query ? "?" + new URLSearchParams({ from: query }) : ""}${hash}`;
}

// The browser restores the original entry on Back. The breadcrumb creates a
// new entry, so keep its last focus and offset in memory for that route too.
type ReportVisit = { focus: string; y: number; list: string; pair?: { baseId: string; targetId: string } };
let lastVisit: ReportVisit | undefined;

export function reportCardLink(id: string, action: "title" | "open" | "compare", origin?: string, baseId?: string) {
  const focus = `report-card-${action}-${id}`;
  const from = new URLSearchParams(origin);
  from.set("focus", focus);
  const url = new URL(reportVersionHref(id, from.toString()), "https://careerproof.invalid");
  if (action === "compare" && baseId) {
    url.searchParams.set("compareBase", baseId);
    url.hash = "report-comparison";
  }
  return {
    id: focus, href: url.pathname + url.search + url.hash,
    onNavigate() {
      const pair = action === "compare" && baseId ? { baseId, targetId: id } : undefined;
      lastVisit = { focus, y: window.scrollY, list: location.pathname + location.search, pair };
      history.replaceState({ ...history.state, reportVisit: lastVisit }, "");
    },
  };
}

export function readReportVisit() {
  const anchor = reportCardFocusId(location.hash.slice(1));
  const visit: ReportVisit | undefined = history.state?.reportVisit ??
    (anchor && anchor === lastVisit?.focus ? lastVisit : undefined);
  if (visit?.list === location.pathname + location.search && reportCardFocusId(visit.focus)) return visit;
  return anchor ? { focus: anchor, y: undefined, pair: undefined } : undefined;
}

export function reportGroupEntries(rows: readonly { id: string; jobId: string; candidateId: string }[]) {
  const groups = new Set<string>();
  const entries = new Set<string>();
  for (const report of rows) {
    const key = JSON.stringify([report.jobId, report.candidateId]);
    if (groups.has(key)) continue;
    groups.add(key);
    entries.add(report.id);
  }
  return entries;
}
