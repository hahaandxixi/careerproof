import { useEffect, useMemo, useState } from "react";
import { api } from "./api/client";
import { watchJobReturns } from "./job-visible-refresh";

// Recheck public IDs only. Never resubmit materials or reuse AI consent on return.
export function useOpenJobs<T extends {jobId: string}>(jobs: T[]) {
  const key = jobs.map(job => job.jobId).join(",");
  const [checked, setChecked] = useState<{key: string; ids: Set<string>; error?: boolean}>();
  useEffect(() => {
    if (!key) return;
    let seq = 0;
    const check = async () => {
      if (document.hidden) return;
      const n = ++seq;
      try {
        const ids = await api.openJobIds(key.split(","));
        if (n === seq) setChecked({key, ids: new Set(ids)});
      } catch {
        if (n === seq) setChecked({key, ids: new Set(), error: true});
      }
    };
    void check();
    const stop = watchJobReturns(check);
    const poll = window.setInterval(check, 30000);
    return () => { ++seq; stop?.(); window.clearInterval(poll); };
  }, [key]);
  const current = checked?.key === key ? checked : undefined;
  return {
    rows: useMemo(() => current ? jobs.filter(job => current.ids.has(job.jobId)) : jobs, [current, jobs]),
    error: current?.error,
  };
}
