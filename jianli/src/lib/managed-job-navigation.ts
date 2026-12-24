import { CATEGORY_LABELS, EMPLOYMENT_LABELS } from "./api/domain";

export const EMPTY_MANAGED_FILTER = { q: "", category: "", city: "", employmentType: "", departmentId: "" };

export function managedJobListState(search: string) {
  const params = new URLSearchParams(search);
  const category = params.get("category") ?? "";
  const employmentType = params.get("employmentType") ?? "";
  const departmentId = params.get("departmentId") ?? "";
  const page = Number(params.get("page"));
  return {
    filter: {
      q: (params.get("q") ?? "").slice(0, 200),
      departmentId: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(departmentId) ? departmentId : "",
      category: Object.hasOwn(CATEGORY_LABELS, category) ? category : "",
      city: (params.get("city") ?? "").slice(0, 100),
      employmentType: Object.hasOwn(EMPLOYMENT_LABELS, employmentType) ? employmentType : "",
    },
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  };
}

export function managedJobListQuery(filter: typeof EMPTY_MANAGED_FILTER, page: number) {
  const params = new URLSearchParams();
  for (const key of ["q", "category", "city", "employmentType", "departmentId"] as const) {
    if (filter[key]) params.set(key, filter[key]);
  }
  if (page > 1) params.set("page", String(page));
  return params.toString();
}

export function managedJobListHref(search: string) {
  const { filter, page } = managedJobListState(search);
  const query = managedJobListQuery(filter, page);
  return query ? `/jobs/mine?${query}` : "/jobs/mine";
}

type ListWindow = Pick<Window, "location" | "history" | "scrollY">;
type ReturnTarget = { jobId: string; scrollY: number };

// The cached page can still carry the original initialQuery after client-side filtering.
// Resolve the current history entry before the first request for this account.
export function readManagedJobEntry(ownerId: string, initialQuery: string, view?: ListWindow) {
  if (view?.location.pathname !== "/jobs/mine") return { ...managedJobListState(initialQuery), target: undefined };
  const saved = view.history.state?.managedJobs;
  if (!saved) return { ...managedJobListState(view.location.search), target: undefined };
  if (!ownerId || saved.ownerId !== ownerId || typeof saved.query !== "string") {
    return { ...managedJobListState(""), target: undefined };
  }
  const { jobId, scrollY } = saved;
  const target: ReturnTarget | undefined = typeof jobId === "string" && /^[\w-]{1,100}$/.test(jobId)
    && Number.isFinite(scrollY) && scrollY >= 0 ? { jobId, scrollY } : undefined;
  return { ...managedJobListState(saved.query), target };
}

export function saveManagedJobEntry(ownerId: string, filter: typeof EMPTY_MANAGED_FILTER, page: number,
  jobId?: string, view: ListWindow = window) {
  if (!ownerId || view.location.pathname !== "/jobs/mine") return;
  const managedJobs = {
    ownerId, query: managedJobListQuery(filter, page),
    ...(jobId && { jobId, scrollY: view.scrollY }),
  };
  // Free text stays in this tab's list entry. No candidate or job text is needed on the board URL.
  const publicQuery = managedJobListQuery({ ...filter, q: "", city: "" }, page);
  view.history.replaceState({ ...view.history.state, managedJobs }, "", managedJobListHref(publicQuery));
}
