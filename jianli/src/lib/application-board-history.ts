export interface ApplicationBoardFilters {
  q: string;
  status: string;
  requirementId: string;
  verdict: string;
}

export interface ApplicationBoardNavigation {
  page: number;
  filters: ApplicationBoardFilters;
  comparisonIds: string[];
  pairIds?: string[];
}

const key = "careerproofApplicationBoard";
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";

// Only navigation metadata belongs in the browser history entry. Report bodies,
// names, source code and reply drafts remain in the existing mounted session.
export function readApplicationBoardHistory(historyState: unknown, ownerId: string, jobId: string): ApplicationBoardNavigation {
  const saved = record(record(historyState)[key]);
  const valid = saved.version === 1 && saved.ownerId === ownerId && saved.jobId === jobId && !!ownerId;
  const filters = valid ? record(saved.filters) : {};
  const verdict = filters.verdict === "supported" ? "supported_only" : filters.verdict === "gap" ? "needs_material" : filters.verdict;
  const comparisonIds = valid && Array.isArray(saved.comparisonIds)
    ? [...new Set(saved.comparisonIds.filter((id): id is string => typeof id === "string" && !!id && id.length <= 100))].slice(0, 4) : [];
  const pair = saved.pairIds;
  // An empty slot records that the user must select a replacement after reauthorization.
  const pairIds = valid && Array.isArray(pair) && pair.length === 2 && (pair[0] === "" || pair[0] !== pair[1])
    && pair.every(id => id === "" || typeof id === "string" && comparisonIds.includes(id)) ? pair as string[] : undefined;
  return {
    page: valid && Number.isSafeInteger(saved.page) && (saved.page as number) > 0 ? saved.page as number : 1,
    filters: {
      q: text(filters.q, 200),
      status: ["submitted", "viewed", "downloaded", "replied"].includes(String(filters.status)) ? String(filters.status) : "",
      requirementId: text(filters.requirementId, 100),
      verdict: ["supported_only", "claimed_only", "needs_material", "unsupported"].includes(String(verdict)) ? String(verdict) : "",
    },
    comparisonIds,
    ...(pairIds ? { pairIds } : {}),
  };
}

export function applicationBoardHistoryState(previous: unknown, ownerId: string, jobId: string, navigation: ApplicationBoardNavigation) {
  const saved = { version: 1, ownerId, jobId, ...navigation };
  return { ...record(previous), [key]: { version: 1, ownerId, jobId,
    ...readApplicationBoardHistory({ [key]: saved }, ownerId, jobId) } };
}
