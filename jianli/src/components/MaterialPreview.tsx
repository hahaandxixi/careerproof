"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { lazy, Suspense } from "react";
import type { ProjectFileSummary } from "@/lib/api/domain";
import ProjectFileReader from "./ProjectFileReader";
import VisualEvidencePanel from "./VisualEvidencePanel";
import { useAuth } from "./AuthProvider";

const ProjectPreviewIdentity = lazy(() => import("./ProjectPreviewIdentity"));

function supportsSingleFileVisualPanel(files: readonly ProjectFileSummary[]) {
  // Single-document or image uploads serialize to one normalized `document.txt`
  // artifact; multi-file source archives never qualify for visual image review.
  return files.length === 1 && files[0]?.relativePath === "document.txt" && files[0]?.language === "Document";
}

export default function MaterialPreview({ id, reportReturnHref }: { id: string; reportReturnHref?: string }) {
  const query = useSearchParams();
  const { user } = useAuth();
  const fromPortfolio = !reportReturnHref || reportReturnHref.startsWith("/portfolio?");
  const owner = user?.role === "student" && fromPortfolio ? user.id : undefined;
  const lineStart = query.has("lineStart") ? Number(query.get("lineStart")) : undefined;
  const lineEnd = query.has("lineEnd") ? Number(query.get("lineEnd")) : lineStart;
  // A line without a file must never be applied to an inferred source.
  const fileId = query.get("fileId") ?? (lineStart !== undefined || lineEnd !== undefined ? "" : undefined);
  function openFile(fileId: string) {
    if (query.get("fileId") === fileId && lineStart === undefined && lineEnd === undefined) return;
    const url = new URL(window.location.href);
    url.searchParams.set("fileId", fileId);
    url.searchParams.delete("lineStart");
    url.searchParams.delete("lineEnd");
    window.history.pushState(null, "", url);
  }
  return <div className="space-y-6">
    <nav aria-label="返回">
      <Link href={reportReturnHref ?? "/portfolio"} className="btn-secondary btn-compact"
        tabIndex={reportReturnHref?.startsWith("/reports/") ? 0 : undefined}>← {reportReturnHref?.startsWith("/portfolio?") ? "返回材料列表" : reportReturnHref?.startsWith("/recommendations") ? "返回推荐依据" : reportReturnHref?.includes("#report-materials") ? "返回报告材料" : reportReturnHref ? "返回报告 · 这项要求" : "前往我的材料"}</Link>
    </nav>
    <div><h1 className="text-2xl font-bold">项目 / 作品文本预览</h1></div>
    <ProjectFileReader key={JSON.stringify([user?.id, id])} id={id} previewOwnerId={owner} initialFileId={fileId}
      initialLineStart={lineStart} initialLineEnd={lineEnd} onChooseFile={openFile}
      beforeFiles={files => <>
        {/* The reader calls this only after the server authorizes this version's directory. */}
        {owner && reportReturnHref?.startsWith("/portfolio?") && <Suspense fallback={null}>
          <ProjectPreviewIdentity ownerId={owner} versionId={id} />
        </Suspense>}
        {supportsSingleFileVisualPanel(files) && <VisualEvidencePanel key={id} versionId={id} />}
      </>} />
  </div>;
}
