"use client";

import "../../styles/job-match.css";
import { Suspense, use, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import AccessGate from "@/components/AccessGate";
import TaskView from "@/components/TaskView";
import { api } from "@/lib/api/client";
import { directMatchReportHref } from "@/lib/task-navigation";

const AUTO_OPEN_INTERVAL_MS = 1500;

function DirectMatchAutoOpen({ id }: { id: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const openReport = searchParams.get("openReport") === "1";
  const compareTo = searchParams.get("compareTo") || "";
  const requirementId = searchParams.get("sourceRequirement") || "";
  const openedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!openReport || openedFor.current === id) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      try {
        const task = await api.getAnalysisTask(id);
        if (cancelled || openedFor.current === id || !task) return;
        // Only a task created by this direct submission may move to its report.
        if (task.taskType !== "job_match") return;
        const href = directMatchReportHref(task, { routeId: id, openReport: "1", compareTo, requirementId });
        if (href) {
          openedFor.current = id;
          router.replace(href);
          return;
        }
        if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") return;
      } catch {
        // Keep the existing manual report/retry link as fallback; never guess a destination.
        return;
      }
      if (!cancelled) timer = setTimeout(() => { void check(); }, AUTO_OPEN_INTERVAL_MS);
    }
    void check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [compareTo, id, openReport, requirementId, router]);

  return null;
}

export default function TaskPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <AccessGate roles={["student", "admin"]}>
    <Suspense fallback={null}><DirectMatchAutoOpen id={id} /></Suspense>
    <TaskView id={id} />
  </AccessGate>;
}
