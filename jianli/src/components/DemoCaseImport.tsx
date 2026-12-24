"use client";
import Link from "next/link";
import { useRef, useState } from "react";
import { api, bindApiSession, errorMessage } from "@/lib/api/client";
import { isSampleProjectDescription, sampleProjectDescription } from "@/lib/demo-display-identity.js";
import { useAuth } from "./AuthProvider";

type Sample = { resumeName: string; resumeFilename: string; projectName: string; projectFilename: string };

async function sampleFile(name: string, mime: string) {
  const response = await fetch(`/demo-assets/cases/${encodeURIComponent(name)}`, { cache: "no-store" });
  if (!response.ok) throw new Error("材料文件暂不可用");
  return new File([await response.blob()], name, { type: mime });
}

export default function DemoCaseImport({ sample }: { sample: Sample }) {
  const { user } = useAuth();
  return user?.role === "student" ? <AccountDemoCaseImport key={user.id} userId={user.id} sample={sample} /> : null;
}

function AccountDemoCaseImport({ sample, userId }: { sample: Sample; userId: string }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const locked = useRef(false);

  async function run() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice("正在导入材料…");
    const session = bindApiSession(userId, "student");
    try {
      session.assertCurrent();
      const [resumes, projects] = await Promise.all([api.listResumes(true), api.listProjects(true)]);
      // Preserve previously imported versions, including archived ones, under their original titles.
      const matchingResumes = resumes.filter(value => value.title === sample.resumeName ||
        (value.title === sample.resumeName.replace(/｜样例简历$/, "｜测试简历") &&
          value.versions.some(version => version.originalFilename === sample.resumeFilename)));
      const matchingProjects = projects.filter(value => value.name === sample.projectName ||
        (value.name === sample.projectName.replace(/｜样例项目$/, "｜测试项目") &&
          value.versions.some(version => version.originalFilename === sample.projectFilename)));
      if (matchingResumes.length > 1 || matchingProjects.length > 1) throw new Error("存在同名材料，请先在「我的材料」中核对；不会覆盖已有版本。");
      const [resume] = matchingResumes;
      const [existingProject] = matchingProjects;
      const resumeVersions = resume?.versions.filter(value => value.originalFilename === sample.resumeFilename) ?? [];
      const projectVersions = existingProject?.versions.filter(value => value.originalFilename === sample.projectFilename) ?? [];
      if (resume && (resumeVersions.length !== 1 || resumeVersions[0].status !== "completed")) throw new Error("同名简历尚未解析成功或版本冲突，请先核对再重试。");
      if (existingProject && !isSampleProjectDescription(existingProject.description)) throw new Error("同名项目的说明不同，请核对；不会覆盖已有作品。");
      if (projectVersions.length && (projectVersions.length !== 1 || projectVersions[0].status !== "completed")) throw new Error("项目正在解析或版本冲突，请稍后检查。");

      const [resumeFile, projectFile] = await Promise.all([sampleFile(sample.resumeFilename, "text/plain"), sampleFile(sample.projectFilename, "application/zip")]);
      // Each bound write confirms the live cookie after the preceding awaits.
      if (!resume) await api.uploadResume(sample.resumeName, resumeFile, undefined, session);
      else if (resume.isArchived) await api.archiveMaterial("resume", resume.id, false, session);

      const project = existingProject ?? await api.createProject({ name: sample.projectName, description: sampleProjectDescription, requestId: crypto.randomUUID() }, session);
      if (existingProject?.isArchived) await api.archiveMaterial("project", project.id, false, session);

      if (!projectVersions.length) await api.uploadProjectVersion(project.id, projectFile, crypto.randomUUID(), "portfolio", session);
      session.assertCurrent();
      setNotice("材料已导入。解析完成后，可在岗位页选择这份简历和项目。");
    } catch (reason) {
      setNotice(errorMessage(reason));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return <div className="mt-3 space-y-2"><button type="button" disabled={busy} className="case-import-button" onClick={() => void run()}>{busy ? "正在导入…" : "导入到我的材料"}</button>{notice && <><p role="status" className="text-xs leading-6 text-slate-600">{notice}</p><Link href="/portfolio" className="btn-secondary">查看我的材料</Link></>}</div>;
}
