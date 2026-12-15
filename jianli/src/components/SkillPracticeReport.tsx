"use client";

import { useSearchParams } from "next/navigation";
import type { MatchReport } from "@/lib/api/domain";
import { skillPracticeOrigin } from "@/lib/report-navigation";
import { skillPracticeTarget } from "@/lib/skill-evidence";
import { useAuth } from "./AuthProvider";
import PracticeEntry from "./PracticeEntry";
import ReportDetail from "./ReportDetail";

/** A skill deep link gets one action on its selected requirement. Reuse the
 * authorized report already loaded by the reader, including historical versions. */
export default function SkillPracticeReport({ id }: { id: string }) {
  const { user, status } = useAuth();
  const origin = skillPracticeOrigin(useSearchParams().get("from"), id);
  if (!origin || status !== "authenticated" || user?.role !== "student") return <ReportDetail id={id} />;

  const renderSelectedAction = (report: MatchReport, requirementId: string) => {
    const target = skillPracticeTarget(report, user.id, origin);
    if (!target || target.requirementId !== requirementId) return null;
    return <PracticeEntry key={target.origin} reportId={report.id} requirementId={requirementId} skillReturn={target} />;
  };
  return <ReportDetail id={id} renderSelectedAction={renderSelectedAction} />;
}
