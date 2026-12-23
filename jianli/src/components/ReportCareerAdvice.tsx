"use client";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { CareerPlanResult, MatchReport } from "@/lib/api/domain";
import { planMatchesReport } from "@/lib/career-plan-report";
import CareerSupplementRoute from "./CareerSupplementRoute";

export default function ReportCareerAdvice({ report, planId, jobId }: { report: MatchReport; planId: string; jobId: string }) {
  const [plan, setPlan] = useState<CareerPlanResult | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setPlan(null); setError("");
    api.getCareerPlan(planId).then(value => {
      if (!active) return;
      if (!value || value.planId !== planId || !planMatchesReport(value, report, jobId)) {
        setError("这份规划与本报告的岗位或材料版本不一致。");
      }
      else setPlan(value);
    }, reason => { if (active) setError(errorMessage(reason)); });
    return () => { active = false; };
  }, [planId, jobId, report]);
  if (error) return <p role="alert">{error}</p>;
  if (!plan) return <p role="status">正在读取已选记录…</p>;
  const advice = plan.aiFallbackUsed ? undefined : plan.aiPlan?.advice.find(item => item.jobId === jobId);
  const job = plan.recommendations.find(item => item.jobId === jobId);
  // Only an explicit legacy report link can have a saved proof assignment.
  if (!advice?.taskPlan || !job || !plan.planId) return null;
  return <details>
    <summary className="disclosure">查看当时的补证建议</summary>
    <CareerSupplementRoute advice={advice} job={job} planId={plan.planId} report={report} />
  </details>;
}
