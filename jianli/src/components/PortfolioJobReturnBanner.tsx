import { jobReturnHref, latestReadyResumeVersion, safeJobTitle, safeReturnJob } from "@/lib/job-return.js";
import { displayJobTitle } from "@/lib/demo-display-identity.js";
import type { ResumeHistory } from "@/lib/api/client";
import { useSearchParams } from "next/navigation";
import Link from "next/link";

/**
 * Round 10: keeps a first-run visitor attached to the job they picked. Reads the
 * return hint from the query, validates it, and only offers the way back once a
 * parsed resume version exists. Rendered inside <Suspense> by the portfolio page.
 */
export default function PortfolioJobReturnBanner({ resumes }: { resumes: readonly ResumeHistory[] }) {
  const query = useSearchParams();
  const returnJob = safeReturnJob(query.get("returnJob"));
  if (!returnJob) return null;
  const jobTitle = displayJobTitle(safeJobTitle(query.get("jobTitle")), returnJob) || "原岗位";
  const readyVersionId = latestReadyResumeVersion(resumes);
  return <section className="panel portfolio-job-return space-y-3 text-sm" aria-label={`回到${jobTitle}`}>
    <p className="leading-6 text-slate-700">正在为「{jobTitle}」准备材料：上传并解析完成后，可直接回到同一岗位生成报告。</p>
    {readyVersionId
      ? <div className="flex flex-wrap items-center gap-2">
        <Link className="btn" href={jobReturnHref(returnJob, readyVersionId, query.getAll("projectVersionId"))}>回到「{jobTitle}」生成报告 →</Link>
        <span className="text-xs text-slate-600">将预选最新的已解析简历版本，回到岗位后请自行核对再生成。</span>
      </div>
      : <p role="status" className="text-slate-600">还没有解析完成的简历。上传后等这里出现回到岗位的按钮，再生成报告。</p>}
  </section>;
}
