"use client";

import { displayJobTitle } from "@/lib/demo-display-identity.js";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { api, errorMessage } from "@/lib/api/client";
import type { MatchReport } from "@/lib/api/domain";
import type { UploadedMaterial } from "@/lib/material-upload";
import { reportFollowUpContext, reportJobHref, reportReanalysisHref } from "@/lib/report-follow-up";

interface UploadStatus {
  kind: "resume" | "project";
  versionId: string;
  status: string;
  resourceId: string;
}

export default function ReportUploadReturn({ uploaded, uploads = [], onMaterials }: {
  uploaded?: UploadedMaterial | null;
  uploads?: UploadStatus[];
  onMaterials?: (materials: MatchReport["materials"] | undefined) => void;
}) {
  const query = useSearchParams();
  const context = reportFollowUpContext(query);
  const growthTask = query.get("growthTask");
  const sourceProjectVersion = query.get("sourceProjectVersion");
  const reportId = context?.reportId, requirementId = context?.requirementId;
  const [entry, setEntry] = useState<{ reportId: string; report: MatchReport | null; error: string } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!reportId || !requirementId || growthTask) return;
    let active = true;
    setEntry(null);
    void api.getReport(reportId).then(report => {
      if (active) setEntry({ reportId, report, error: "" });
    }).catch(reason => {
      if (active) setEntry({ reportId, report: null, error: errorMessage(reason) });
    });
    return () => { active = false; };
  }, [reportId, requirementId, growthTask, revision]);
  const current = context && !growthTask && entry?.reportId === reportId ? entry : null;
  const report = current?.report;
  const item = report?.items.find(value => value.requirementId === requirementId);
  const materials = item ? report?.materials : undefined;
  useEffect(() => { onMaterials?.(materials); }, [materials, onMaterials]);
  // The parent owns the material-history polling and passes its current list
  // here; this return panel only derives the selected version from that state.
  const uploadedVersion = uploaded ? uploads.find(value => value.versionId === uploaded.versionId) : undefined;
  const currentUploadState = !uploaded || !report ? null : !uploadedVersion
    ? { ready: false, message: "当前账号材料列表中尚未找到本次上传版本，尚不能重新分析。" }
    : uploadedVersion.status === "completed"
      ? {
        ready: true,
        message: "新版材料已解析。回到原岗位后，请核对材料再生成报告。",
        projectVersionIds: uploaded.kind === "project"
          ? uploads.filter(value => value.kind === "project" && value.resourceId === uploadedVersion.resourceId).map(value => value.versionId)
          : undefined,
      }
      : {
        ready: false,
        message: uploadedVersion.status === "failed" || uploadedVersion.status === "cancelled"
          ? "本次上传处理失败或已取消，暂不能重新分析。请先修正或重新上传。"
          : "正在解析新版材料，完成后可回到原岗位核对。",
      };
  const reanalysisHref = uploaded && report && currentUploadState?.ready
    ? reportReanalysisHref(report, uploaded, currentUploadState.projectVersionIds
      ? { versionIds: currentUploadState.projectVersionIds, sourceVersionId: sourceProjectVersion }
      : undefined, requirementId)
    : null;
  // The existing growth-task return path keeps its original fixed-baseline contract.
  if (!context || growthTask) return null;
  return <section className="material-followup space-y-3 text-sm" aria-label="补充项目证明">
    <h2 className="font-semibold text-slate-950">要补充的岗位要求</h2>
    {!current ? <p role="status">正在核对原报告…</p> : current.error ? <div role="alert"><p>原报告暂不可读取：{current.error}</p><button type="button" className="btn-secondary mt-2" onClick={() => setRevision(value => value + 1)}>重试读取原报告</button></div> : !item ? <p role="alert">原报告中未找到对应要求。请从报告重新进入，不会自动关联材料。</p> : <>
      <p className="break-words font-medium text-slate-900">{item.requirementTitle}</p>
      <p className="break-words text-slate-600">{displayJobTitle(report!.jobTitle, report!.jobId)}</p>
      <p className="leading-6 text-slate-600">原报告和已投递的材料保持不变。</p>
      {uploaded && <p role="status" className={`leading-6 ${currentUploadState?.ready ? "text-brand-ink" : "text-amber-900"}`}>{currentUploadState?.message || "正在核对本次上传状态…"}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Link className="action-link" href={`/reports/${reportId}#requirement-${requirementId}`}>返回原报告这项要求</Link>
        {reanalysisHref
          ? <Link className="btn inline-flex min-h-11 items-center" href={reanalysisHref}>使用新版材料重新分析 →</Link>
          : <Link className="action-link" href={reportJobHref(report!, requirementId)}>到原岗位手动选择版本</Link>}
      </div>
    </>}
  </section>;
}
