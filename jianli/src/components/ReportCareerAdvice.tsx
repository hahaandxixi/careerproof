"use client";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { CareerPlanResult, MatchReport } from "@/lib/api/domain";
import { planMatchesReport } from "@/lib/career-plan-report";
import CareerSupplementRoute from "./CareerSupplementRoute";

export default function ReportCareerAdvice({ report, planId, jobId }: { report: MatchReport; planId?: string; jobId: string }) {
  const [plan, setPlan] = useState<CareerPlanResult | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setPlan(null); setError("");
    (planId ? api.getCareerPlan(planId) : api.latestCareerPlan()).then(value => {
      if (!active) return;
      if (!value || (planId && value.planId !== planId) || !planMatchesReport(value, report, jobId)) {
        if (planId) setError("这份规划与本报告的岗位或材料版本不一致。");
      }
      else setPlan(value);
    }, reason => { if (active) setError(planId ? errorMessage(reason) : "暂时无法读取已保存的职业规划。"); });
    return () => { active = false; };
  }, [planId, jobId, report]);
  if (error) return <p role="alert">{error}</p>;
  if (!plan) return planId ? <p role="status">正在读取职业规划建议…</p> : null;
  const advice = plan.aiFallbackUsed ? undefined : plan.aiPlan?.advice.find(item => item.jobId === jobId);
  const job = plan.recommendations.find(item => item.jobId === jobId);
  if (!advice || !job || !plan.planId) return planId ? <p>该规划没有可采用的岗位建议。</p> : null;
  return <section aria-label="职业规划建议">
    <p className="text-sm text-slate-600">{plan.aiStatus === "validated" && plan.aiModel?.trim()
      ? "AI 解释 · 来自已保存的职业规划" : "来自已保存的职业规划"}</p>
    <CareerSupplementRoute advice={advice} job={job} planId={plan.planId} report={report} />
  </section>;
}
