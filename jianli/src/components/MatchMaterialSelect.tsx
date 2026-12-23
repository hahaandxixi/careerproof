"use client";

import Link from "next/link";
import type { ProjectHistory, ResumeHistory } from "@/lib/api/client";
import { displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { isListedMaterialProject } from "@/lib/material-upload";
import { toggleMaterialVersion } from "@/lib/material-picker";

export type MaterialSelection = {
  resumeVersionId: string;
  projectVersionIds: string[];
};

type VersionOption = {
  id: string;
  name: string;
  versionNumber: number;
  createdAt: string;
  listed: boolean;
};

function versionTimeDesc(left: { createdAt: string; versionNumber: number }, right: { createdAt: string; versionNumber: number }) {
  const leftTime = Date.parse(left.createdAt);
  const rightTime = Date.parse(right.createdAt);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return rightTime - leftTime;
  return right.versionNumber - left.versionNumber;
}

export function readyResumeOptions(resumes: ResumeHistory[]): VersionOption[] {
  return resumes.filter(resume => !resume.isArchived).flatMap(resume => resume.versions
    .filter(version => version.status === "completed")
    .map(version => ({
      id: version.id,
      name: displayMaterialTitle(resume.title, version.id),
      versionNumber: version.versionNumber,
      createdAt: version.createdAt,
      listed: true,
    }))).sort(versionTimeDesc);
}

export function readyProjectOptions(projects: ProjectHistory[], selectedIds: readonly string[]): VersionOption[] {
  return projects.filter(project => !project.isArchived).flatMap(project => {
    const listed = isListedMaterialProject(project.id);
    return project.versions
      .filter(version => version.status === "completed" && (listed || selectedIds.includes(version.id)))
      .map(version => ({
        id: version.id,
        name: displayMaterialTitle(project.name, version.id),
        versionNumber: version.versionNumber,
        createdAt: version.createdAt,
        listed,
      }));
  }).sort(versionTimeDesc);
}

export default function MatchMaterialSelect({ resumes, projects, resumeVersionId, projectVersionIds, onChange, disabled = false }: {
  resumes: ResumeHistory[];
  projects: ProjectHistory[];
  resumeVersionId: string;
  projectVersionIds: string[];
  onChange: (next: MaterialSelection) => void;
  disabled?: boolean;
}) {
  const resumeOptions = readyResumeOptions(resumes);
  const projectOptions = readyProjectOptions(projects, projectVersionIds);
  const selectedResume = resumeOptions.find(option => option.id === resumeVersionId);
  const selectedCount = projectVersionIds.length;
  const selectedLabel = [
    selectedResume ? `${selectedResume.name} 第 ${selectedResume.versionNumber} 版` : "未选简历",
    selectedCount ? `${selectedCount} 个项目版本` : "未选项目",
  ].join(" · ");

  return <details className="rec-picker" name="match-materials">
    <summary className="rec-summary">
      <span>本次材料</span>
      <strong title={selectedLabel}>{selectedLabel}</strong>
      <span className="rec-action"><span>更换版本</span><span>收起</span><i /></span>
    </summary>
    <div className="rec-columns">
      <section aria-label="简历版本">
        <div className="rec-tools"><h3>简历版本</h3>
          {selectedResume && <button type="button" aria-label="取消选用简历" disabled={disabled} onClick={() => onChange({ resumeVersionId: "", projectVersionIds })}>取消选用简历</button>}
        </div>
        {resumeOptions.length ? <ul className="rec-list" aria-label="可选简历版本">
          {resumeOptions.map(option => {
            const checked = option.id === resumeVersionId;
            const action = `${checked ? "已选" : "选用"}第 ${option.versionNumber} 版`;
            return <li key={option.id}>
              <button type="button" className="rec-resume-pick" aria-pressed={checked} disabled={disabled}
                aria-label={`${option.name} · ${action}`}
                title={`${option.name} 第 ${option.versionNumber} 版`}
                onClick={() => {
                  if (!checked) onChange({ resumeVersionId: option.id, projectVersionIds });
                }}>
                <span className="rec-name">{option.name}</span><span className="rec-version">{action}</span>
              </button>
            </li>;
          })}
        </ul> : <p className="rec-empty">还没有解析完成的简历。<Link className="underline" href="/portfolio">去上传简历</Link></p>}
      </section>
      <section aria-label="项目版本">
        <div className="rec-tools"><h3>项目版本</h3><span>已选 {selectedCount} 个，最多 5 个</span></div>
        {projectOptions.length ? <ul className="rec-list" aria-label="可选项目版本">
          {projectOptions.map(option => {
            const checked = projectVersionIds.includes(option.id);
            const action = `${checked ? "取消" : "选用"}第 ${option.versionNumber} 版`;
            const full = !checked && selectedCount >= 5;
            return <li key={option.id}>
              <span className="rec-name" title={`${option.name} 第 ${option.versionNumber} 版`}>
                {option.name}{!option.listed ? "（历史链接）" : ""}
              </span>
              <button type="button" className="rec-version" aria-pressed={checked}
                disabled={disabled || full}
                aria-label={`${action} · ${option.name}`}
                title={full ? "最多选择 5 个项目版本，先取消一个再添加。" : `${option.name} 第 ${option.versionNumber} 版`}
                onClick={() => onChange({
                  resumeVersionId,
                  projectVersionIds: toggleMaterialVersion(projectVersionIds, option.id, !checked),
                })}>{action}</button>
            </li>;
          })}
        </ul> : <p className="rec-empty">还没有解析完成的项目。<Link className="underline" href="/portfolio">上传项目</Link></p>}
      </section>
    </div>
  </details>;
}
