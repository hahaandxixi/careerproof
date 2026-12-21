"use client";

import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { ProjectHistory, ResumeHistory } from "@/lib/api/client";
import { displayMaterialTitle } from "@/lib/demo-display-identity.js";

type UploadIntent =
  | { kind: "project"; project?: ProjectHistory }
  | { kind: "resume"; resumeId?: string; title?: string }
  | { kind: null };

// A navigation hint only opens a form. Owned history resolves the target; no upload or analysis runs.
export default function MaterialUploadIntent({ projects, resumes, ready, onOpen }: {
  projects: ProjectHistory[];
  resumes: ResumeHistory[];
  ready: boolean;
  onOpen(intent: UploadIntent): boolean;
}) {
  const query = useSearchParams();
  const add = query.get("add");
  const version = query.get(add === "resume" ? "sourceResumeVersion" : "sourceProjectVersion");
  const plan = query.get("recommendationPlan"), job = query.get("recommendationJob");
  const handled = useRef("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!ready || (add !== "project" && add !== "resume" && add !== "material")) return;
    const key = `${add}:${version || ""}`;
    if (handled.current === key) return;
    let intent: UploadIntent = { kind: null };
    if (add === "project") {
      const project = projects.find(value => value.versions.some(item => item.id === version));
      if (version && !project) { setNotice("原项目不在当前材料库，请核对账号或选择其他上传目标。"); return; }
      intent = { kind: "project", project };
    }
    if (add === "resume") {
      const resume = resumes.find(value => value.versions.some(item => item.id === version));
      if (version && !resume) { setNotice("原简历不在当前材料库，请核对账号或选择其他上传目标。"); return; }
      intent = { kind: "resume", resumeId: resume?.id, title: resume ? displayMaterialTitle(resume.title, version) : undefined };
    }
    if (!onOpen(intent)) {
      setNotice("当前有未完成的上传，请先处理后再切换目标。");
      return;
    }
    handled.current = key;
    setNotice("");
  }, [add, version, ready, projects, resumes, onOpen]);
  return <>
    {notice && <p role="status" className="text-sm text-amber-800">{notice}</p>}
    {plan && job && <Link className="action-link"
      href={`/recommendations?returnPlan=${encodeURIComponent(plan)}#plan-job-${encodeURIComponent(job)}`}>返回原岗位建议</Link>}
  </>;
}
