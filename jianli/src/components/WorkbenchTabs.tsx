"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { api, bindApiSession, type ProjectHistory, type ResumeHistory } from "@/lib/api/client";
import { createWorkbenchSummary, emptyWorkbenchSummary, workbenchMaterials } from "@/lib/applicant-workbench";
import { useAuth } from "./AuthProvider";
import { WorkbenchTabLinks, type WorkbenchSection } from "./WorkbenchTabLinks";

type MaterialHistory = { resumes: ResumeHistory[]; projects: ProjectHistory[] };
type SummaryOptions = Partial<MaterialHistory> & { readReportTotal?: boolean };
const summaries = new WeakMap<AbortSignal, ReturnType<typeof createWorkbenchSummary>>();
const getEmptySummary = () => emptyWorkbenchSummary;
const subscribeToNothing = () => () => {};

type Selection = { resumeVersionId: string; projectVersionIds: string[] };
export type RecommendationOpener = { y: number; url: string; picker?: number };
type FileReturn = {
  planId: string; jobId: string; citationId: string; source: string; projectPath: string;
  search: string; opener?: RecommendationOpener; draft: Selection; expandedAdvice: string[];
};

// One in-flight file visit per authenticated tab. Only the public plan handle
// and anchor go in the URL, never the response, editor draft or AI consent.
const fileReturns = new WeakMap<AbortSignal, FileReturn & { clear: () => void }>();

function useStudentSession() {
  const { user, status } = useAuth();
  return status === "authenticated" && user?.role === "student"
    ? bindApiSession(user.id, user.role).signal : null;
}

function fileReturnFor(signal: AbortSignal | null) {
  const saved = signal && !signal.aborted && fileReturns.get(signal);
  if (!saved || location.pathname !== "/recommendations") return;
  const query = new URLSearchParams(location.search);
  if (query.has("returnTask") || query.getAll("returnPlan").length !== 1 || query.get("returnPlan") !== saved.planId) return;
  // The file page drops selection IDs but keeps the original navigation context.
  const origin = new URLSearchParams(saved.search);
  for (const key of ["from", "jobsContext", "resumeVersionId", "projectVersionId"]) {
    if ((key === "resumeVersionId" || key === "projectVersionId") && !query.has(key)) continue;
    if (JSON.stringify(query.getAll(key)) !== JSON.stringify(origin.getAll(key))) return;
  }
  const fragment = saved.citationId ? `#plan-citation-${encodeURIComponent(saved.citationId)}` : "";
  if (location.hash === fragment) return saved;
}

export function useRecommendationFileReturn() {
  const signal = useStudentSession();
  const [visit] = useState(() => ({ signal, incoming: fileReturnFor(signal) }));
  useEffect(() => {
    if (signal) fileReturns.get(signal)?.clear();
  }, [signal]);
  return {
    incoming: signal && !signal.aborted && signal === visit.signal ? visit.incoming : undefined,
    remember(value: FileReturn) {
      if (!signal || signal.aborted) return;
      fileReturns.get(signal)?.clear();
      // Keep the same project open for as long as it takes to read. Switching
      // files inside the preview preserves its original recommendation link.
      const navigation = "navigation" in window && window.navigation instanceof EventTarget ? window.navigation : null;
      const clear = () => {
        fileReturns.delete(signal);
        signal.removeEventListener("abort", clear);
        navigation?.removeEventListener("currententrychange", checkRoute);
      };
      const checkRoute = () => {
        const query = new URLSearchParams(location.search);
        if (location.pathname === value.projectPath && query.get("from") === "recommendations" &&
          query.get("planId") === value.planId && query.get("planCitation") === value.citationId) return;
        if (!fileReturnFor(signal)) clear();
      };
      fileReturns.set(signal, { ...value, clear });
      signal.addEventListener("abort", clear, { once: true });
      navigation?.addEventListener("currententrychange", checkRoute);
    },
  };
}

export function useWorkbenchSummary(
  { resumes, projects, readReportTotal = true }: SummaryOptions = {}, skipMaterialRefresh = false,
) {
  const signal = useStudentSession();
  let store = signal ? summaries.get(signal) : undefined;
  if (signal && !store) {
    store = createWorkbenchSummary(api, signal);
    summaries.set(signal, store);
  }
  const summary = useSyncExternalStore(store?.subscribe ?? subscribeToNothing, store?.getSnapshot ?? getEmptySummary, getEmptySummary);
  useEffect(() => {
    if (readReportTotal) void store?.refreshReports();
  }, [store, readReportTotal]);
  useEffect(() => {
    if (skipMaterialRefresh) return;
    if (resumes && projects) void store?.setMaterials(resumes, projects);
    else void store?.refreshMaterials();
  }, [store, resumes, projects, skipMaterialRefresh]);
  return { summary, retryMaterials: store?.refreshMaterials, retryRecommendations: store?.retryRecommendations };
}

export { WorkbenchTabLinks };
export type { WorkbenchSection };

export default function WorkbenchTabs({ active, materialHistory, recommendationsHref, jobsHref }: {
  active: WorkbenchSection;
  materialHistory?: MaterialHistory;
  recommendationsHref?: string;
  jobsHref?: string;
}) {
  const signal = useStudentSession();
  useEffect(() => {
    if (signal && active !== "recommendations") fileReturns.get(signal)?.clear();
  }, [signal, active]);
  if (!signal) return null;
  // Section navigation should never fetch summaries or start matching.
  const materials = materialHistory && workbenchMaterials(materialHistory.resumes, materialHistory.projects).total;
  return <WorkbenchTabLinks active={active} counts={{ materials }} recommendationsHref={recommendationsHref} jobsHref={jobsHref} />;
}
