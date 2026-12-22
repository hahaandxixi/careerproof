"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";
import type { ResumeHistory } from "@/lib/api/client";
import { filterResumeMaterials } from "@/lib/resume-picker";
import { displayMaterialTitle, displayOriginalFilename, hideOriginalResumeFilename } from "@/lib/demo-display-identity.js";
import { portfolioJobReturnHref } from "@/lib/job-return.js";
import cases from "@/app/demo/samples.json";
import { MaterialName, versionDetails } from "./RecommendationMaterialInfo";

const DEMO_TITLES = cases.map(item => item.resumeName);
const resumeDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const GROUPS = [
  { key: "personal", label: "我的其他简历" },
  { key: "demo", label: "材料库简历" },
  { key: "history", label: "历史简历" },
] as const;

export default function ResumeVersionPicker({ resumes, selectedId, onChange, returnJob = "", jobTitle = "", projectVersionIds, compact = false }: {
  resumes: ResumeHistory[];
  selectedId: string;
  onChange: (id: string) => void;
  returnJob?: string;
  jobTitle?: string;
  projectVersionIds?: string[];
  compact?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [includeHistory, setIncludeHistory] = useState(false);
  const chooser = useRef<HTMLDetailsElement>(null);
  const radioName = useId();
  const all = filterResumeMaterials(resumes, "", true, DEMO_TITLES);
  const visible = filterResumeMaterials(resumes, query, includeHistory, DEMO_TITLES);
  const selectedResume = all.find(resume => resume.versions.some(version => version.id === selectedId));
  const selected = selectedResume?.versions.find(version => version.id === selectedId);
  const historyCount = all.filter(resume => resume.category === "history").length;
  const titleCounts = new Map<string, number>();
  for (const resume of all) {
    const title = displayMaterialTitle(resume.title, resume.versions[0].id);
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }

  function choose(id: string) {
    onChange(id);
    if (chooser.current) {
      chooser.current.open = false;
      chooser.current.querySelector("summary")?.focus();
    }
  }

  if (compact && !all.length) return <p className="rec-empty">还没有可用的简历。<Link className="underline" href={returnJob ? portfolioJobReturnHref(returnJob, jobTitle, projectVersionIds) : "/portfolio"}>去上传简历</Link></p>;
  if (compact) return <details ref={chooser} className="rec-picker" name="rec-materials">
    <summary className="rec-summary"><span>简历</span>
      <strong title={selected && versionDetails(selected, true)}>{selected && selectedResume
        ? <>{displayMaterialTitle(selectedResume.title, selected.id)} <small className="rec-version">第 {selected.versionNumber} 版</small></>
        : "尚未选择简历"}</strong>
      <span className="rec-action"><span>{selected ? "更换" : "选择"}</span><span>收起</span><i /></span>
    </summary>
    <div className="rec-resumes"><div className="rec-tools"><h3>可选简历</h3>
      <input type="search" name="resumeSearch" aria-label="搜索简历名称或文件名" placeholder="搜索简历" value={query} onChange={e => setQuery(e.target.value)} />
      {historyCount > 0 && <label><input type="checkbox" name="includeHistory" checked={includeHistory} onChange={e => setIncludeHistory(e.target.checked)} />含历史简历</label>}
      {selected && <button type="button" onClick={() => choose("")}>清除选择</button>}
    </div><ul className="rec-list" aria-label="简历版本">{visible.flatMap(resume => resume.versions.map(v => {
      const name = displayMaterialTitle(resume.title, v.id);
      const action = `${selectedId === v.id ? "已选" : "选用"}第 ${v.versionNumber} 版`;
      return <li key={v.id}>
        <button type="button" className="rec-resume-pick" aria-label={`${name} · ${action}`}
          aria-pressed={selectedId === v.id} title={versionDetails(v, true)} onClick={() => choose(v.id)}>
          <span className="rec-name">{name}</span><span className="rec-version">{action}</span>
        </button>
        <MaterialName name={name} versions={[v]} resume detailLabel={`${name} 第 ${v.versionNumber} 版`} />
      </li>;
    }))}</ul>{!visible.length && <p className="rec-empty" role="status">没有找到匹配的简历。</p>}</div>
  </details>;

  return <section aria-label="简历版本选择" className="material-picker">
    {all.length ? <details ref={chooser} className="material-picker-row">
      <summary className="material-row material-row-summary">
        <span className="material-chip">简历</span>
        <span className="material-row-main">
          {selected && selectedResume ? <>
            <span className="material-row-title">
              {displayMaterialTitle(selectedResume.title, selected.id)} <span className="material-row-version">· 第 {selected.versionNumber} 版</span>
              {dateForDuplicate(selectedResume.title, selectedResume.versions[0].id, selected.createdAt)}
            </span>
            {selected.materialRole === "reference" && <span className="material-row-note">第三方参考，不计评级</span>}
          </> : <span className="material-row-title material-row-empty">尚未选择简历版本</span>}
        </span>
        <span className="material-row-action">{selected ? "更换" : "选择"} <span className="material-chevron" aria-hidden="true" /></span>
      </summary>
      <div className="material-picker-panel">
        <div className="material-picker-tools">
          <label className="material-search">搜索简历名称或文件名
            <input className="field" type="search" name="resumePickerSearch" value={query} placeholder="输入简历名称或文件名" onChange={event => setQuery(event.target.value)} />
          </label>
          {historyCount > 0 && <label className="material-history">
            <input type="checkbox" name="includeHistory" checked={includeHistory} onChange={event => setIncludeHistory(event.target.checked)} />
            <span>显示历史简历（{historyCount} 份）</span>
          </label>}
          {selected && <button type="button" className="material-clear" onClick={() => {
            onChange("");
            if (chooser.current) {
              chooser.current.open = false;
              chooser.current.querySelector("summary")?.focus();
            }
          }}>清除当前简历</button>}
        </div>
        <div className="material-option-list">
          {GROUPS.map(group => {
            const rows = visible.filter(resume => resume.category === group.key);
            if (group.key === "demo") rows.sort((left, right) => left.title.localeCompare(right.title));
            return rows.length ? <section key={group.key} aria-label={group.label} className="material-option-group">
              <h3 className="material-option-head">{group.label} · {rows.length} 份</h3>
              {rows.map(resume => <div key={resume.id} className="material-option-project">
                <p className="material-option-name">{displayMaterialTitle(resume.title, resume.versions[0].id)}</p>
                {resume.versions.length === 1 ? renderVersion(resume.versions[0], resume.title, resume.versions[0].id) : <details className="material-version-details">
                  <summary>展开 {resume.versions.length} 个版本{resume.versions.some(version => version.id === selectedId) ? " · 包含已选版本" : ""}</summary>
                  <div className="material-option-versions">{resume.versions.map(version => renderVersion(version, resume.title, resume.versions[0].id))}</div>
                </details>}
              </div>)}
            </section> : null;
          })}
          {!visible.length && <p role="status" className="material-option-empty">没有找到匹配的简历，请更换关键词。</p>}
        </div>
      </div>
    </details> : <div className="material-picker-empty">
      <p>还没有可用简历。上传第一份简历并完成解析后，就能回到这个岗位生成报告。</p>
      {returnJob
        ? <Link className="btn inline-flex" href={portfolioJobReturnHref(returnJob, jobTitle, projectVersionIds)}>上传第一份简历并回到此岗位</Link>
        : <p>请先<Link href="/portfolio" className="underline">上传并完成解析</Link>，也可从<Link href="/demo" className="underline">材料库</Link>下载示例。</p>}
    </div>}
  </section>;

  function dateForDuplicate(title: string, latestId: string, createdAt: string) {
    return (titleCounts.get(displayMaterialTitle(title, latestId)) ?? 0) > 1
      ? ` · ${resumeDate.format(new Date(createdAt))}`
      : "";
  }

  function renderVersion(version: ResumeHistory["versions"][number], title: string, latestId: string) {
    const date = dateForDuplicate(title, latestId, version.createdAt);
    const filename = date && !hideOriginalResumeFilename(version.id) ? displayOriginalFilename(version.originalFilename) : "";
    const versionName = `第 ${version.versionNumber} 版${date}`;
    return <label key={version.id} className="material-choice" data-selected={selectedId === version.id || undefined}>
      <input type="radio" name={radioName} aria-label={[displayMaterialTitle(title, version.id), versionName, filename].filter(Boolean).join(" ")} checked={selectedId === version.id} onChange={() => choose(version.id)} />
      <span className="material-choice-main">
        <span className="material-choice-title">{versionName}</span>
        {filename && <span className="material-choice-meta">{filename}</span>}
        {version.materialRole === "reference" && <span className="material-choice-meta">第三方参考，不计评级</span>}
      </span>
    </label>;
  }
}
