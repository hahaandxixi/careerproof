"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import { interviewHref } from "@/lib/report-navigation";

/** Lightweight entry from one saved report requirement into the shared practice page.
 * Opening a session never calls the model; consent is collected on that page. */
export default function PracticeEntry({ reportId, requirementId, quick = false, skillReturn }: {
  reportId: string;
  requirementId: string;
  quick?: boolean;
  skillReturn?: { origin: string; jobId: string };
}) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "opening">("idle");
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const open = async () => {
    setState("opening");
    setError("");
    try {
      const { session } = await api.createInterviewSession(reportId, { requirementId });
      if (!mounted.current) return;
      if (skillReturn && (session.reportId !== reportId || session.requirementId !== requirementId || session.jobId !== skillReturn.jobId)) {
        setError("练习与原报告不一致，请重新打开这项要求。");
        setState("idle");
        return;
      }
      router.push(interviewHref(session.id, skillReturn?.origin));
    } catch (reason) {
      if (!mounted.current) return;
      setError(errorMessage(reason));
      setState("idle");
    }
  };
  return <div className="mt-2 flex flex-wrap items-center gap-2">
    <button type="button" className={quick ? "btn interview-start-submit" : "btn-secondary btn-compact"} disabled={!requirementId || state === "opening"} onClick={() => void open()}>
      {state === "opening" ? "正在打开练习…" : quick ? "开始练习" : "模拟面试 · 练这一项"}
    </button>
    {error && <span role="alert" className="text-xs text-rose-700">{error}</span>}
  </div>;
}
