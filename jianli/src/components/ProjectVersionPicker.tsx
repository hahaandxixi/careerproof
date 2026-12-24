"use client";

import Link from "next/link";
import { useState } from "react";
import type { ProjectHistory } from "@/lib/api/client";
import { isListedMaterialProject, materialVersionTime } from "@/lib/material-upload";
import { filterMaterialProjects, groupMaterialProjects, projectDisplayCategory, toggleMaterialVersion } from "@/lib/material-picker";
import { displayMaterialTitle, displayOriginalFilename } from "@/lib/demo-display-identity.js";
import cases from "@/app/demo/samples.json";
import { MaterialName, versionDetails } from "./RecommendationMaterialInfo";
import RecommendationProjectPicker from "./RecommendationProjectPicker";

const DEMO_NAMES = cases.map(item => item.projectName);
const GROUPS = [
  { key: "personal", label: "我的其他项目与作品" },
  { key: "demo", label: "材料库项目" },
  { key: "history", label: "历史项目" },
] as const;

export default function ProjectVersionPicker({ projects, selectedIds, onChange, highlightedVersionId, compact = false, limitId = "rec-project-limit", recommendation = false }: {
  projects: ProjectHistory[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  highlightedVersionId?: string;
  compact?: boolean;
  limitId?: string;
  recommendation?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [includeHistory, setIncludeHistory] = useState(false);
  const completedProjects = filterMaterialProjects(projects, "");
  if (recommendation) return <RecommendationProjectPicker projects={completedProjects} demoNames={DEMO_NAMES}
    selectedIds={selectedIds} onChange={onChange} />;
  const selectableProjects = completedProjects.filter(project => isListedMaterialProject(project.id) ||
    project.versions.some(version => version.id === highlightedVersionId));
  const visibleProjects = groupMaterialProjects(selectableProjects, query, includeHistory, DEMO_NAMES);
  // Make just the returned project's completed versions discoverable, without
  // opening every old acceptance fixture or changing the user's selection.
  if (!query.trim() && highlightedVersionId) {
    const returned = selectableProjects.find(project => project.versions.some(version => version.id === highlightedVersionId));
    if (returned && !visibleProjects.some(project => project.id === returned.id)) {
      visibleProjects.push(...groupMaterialProjects([returned], "", true, DEMO_NAMES));
    }
  }
  const displayNames = new Map(selectableProjects.map(project => [project.id, displayMaterialTitle(project.name, project.versions[0].id)]));
  const nameCounts = new Map<string, number>();
  for (const name of displayNames.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const historyCount = selectableProjects.filter(project => projectDisplayCategory(project.name, DEMO_NAMES) === "history").length;
  const selected = completedProjects.flatMap(project => project.versions
    .filter(version => selectedIds.includes(version.id)).map(version => {
      const name = displayMaterialTitle(project.name, version.id);
      return { ...version, name, duplicateName: (nameCounts.get(name) ?? 0) > 1 };
    }));

  if (compact) return <details className="rec-picker" name="rec-materials">
    <summary className="rec-summary"><span>项目</span><strong>已选 {selectedIds.length} 个版本</strong>
      <span className="rec-action"><span>调整</span><span>收起</span><i /></span>
    </summary>
    <div className="rec-columns">
      <section><div className="rec-tools"><h3>已选版本</h3>
        <button type="button" popoverTarget={limitId} aria-label={`已选 ${selectedIds.length} 个版本，查看数量限制`}>已选 {selectedIds.length} 个</button>
        <p className="rec-pop" popover="auto" id={limitId}>最多可选 5 个版本。选满后，可在左侧移除一个版本，再选新版本。</p></div>
        <ul className="rec-list" aria-label="已选项目版本">{selected.map(v => <li key={v.id}>
          <MaterialName name={v.name} versions={[v]} />
          <button className="rec-version rec-remove" type="button" aria-label={`移除第 ${v.versionNumber} 版 · ${v.name}`} title="移除这个版本"
            onClick={() => onChange(toggleMaterialVersion(selectedIds, v.id, false))}>移除第 {v.versionNumber} 版</button>
        </li>)}</ul>
        {!selected.length && <p className="rec-empty">还没选项目</p>}
      </section>
      <section><div className="rec-tools"><h3>可选项目</h3>
        <input type="search" aria-label="搜索项目名称或文件名" placeholder="搜索项目" value={query} onChange={e => setQuery(e.target.value)} />
        {historyCount > 0 && <label><input type="checkbox" checked={includeHistory} onChange={e => setIncludeHistory(e.target.checked)} />含历史项目</label>}
      </div>
      <ul className="rec-list" aria-label="可选项目">{visibleProjects.map(project => {
        const name = displayNames.get(project.id) ?? project.name;
        return <li key={project.id}><MaterialName name={name} versions={project.versions} />
          <span className="rec-versions">{project.versions.map(v => {
            const checked = selectedIds.includes(v.id);
            const full = !checked && selectedIds.length >= 5;
            const action = `${checked ? "取消" : "选用"}第 ${v.versionNumber} 版`;
            return <button type="button" key={v.id} className="rec-version" aria-pressed={checked}
              aria-label={`${action} · ${name}`} disabled={full}
              title={full ? "最多选择 5 个版本，先移除再添加。" : versionDetails(v)}
              onClick={() => onChange(toggleMaterialVersion(selectedIds, v.id, !checked))}>{action}</button>;
          })}</span></li>;
      })}</ul>
      {!visibleProjects.length && (selectableProjects.length ? <p className="rec-empty" role="status">没有找到匹配的项目。</p> :
        <p className="rec-empty">还没有可选项目。<Link href="/portfolio">上传材料</Link></p>)}
      </section>
    </div>
  </details>;

  return <section aria-label="项目或作品版本选择" className="material-picker">
    <details key={highlightedVersionId || "projects"} open={!!highlightedVersionId} className="material-picker-row">
      <summary className="material-row material-row-summary">
        <span className="material-chip">项目</span>
        <span className="material-row-main">
          <span className="material-row-title">已选 {selectedIds.length}/10</span>
          <span className="material-row-note">{selected.length
            ? `${selected.length} 项已选：${selected.slice(0, 2).map(version => version.name).join("、")}${selected.length > 2 ? " 等" : ""}`
            : "最多 10 项，可不选"}</span>
          <span className="sr-only">选择或更换项目版本 · {selectableProjects.length} 个项目</span>
        </span>
        <span className="material-row-action">
          <span className="material-action-open">查看与调整</span>
          <span className="material-action-close">收起</span>
        </span>
      </summary>
      <div className="material-picker-panel">
        {selected.length > 0 ? <ul aria-label="已选项目版本" className="material-checklist">
          {selected.map(version => <li key={version.id} className="material-checklist-row">
            <input type="checkbox" checked onChange={() => onChange(toggleMaterialVersion(selectedIds, version.id, false))} aria-label={`已选择 ${version.name} 第 ${version.versionNumber} 版`} />
            <span className="material-checklist-main">
              <span className="material-checklist-title">{version.name} · 第 {version.versionNumber} 版</span>
              {(version.createdAt || version.duplicateName) && <span className="material-checklist-meta">
                {[version.duplicateName ? displayOriginalFilename(version.originalFilename) : "", version.createdAt ? materialVersionTime(version.createdAt) : ""].filter(Boolean).join(" · ")}
              </span>}
              {version.materialRole === "reference" && <span className="material-checklist-meta">第三方参考，不计评级</span>}
            </span>
            <button type="button" className="material-remove" aria-label={`移除 ${version.name} 第 ${version.versionNumber} 版`} onClick={() => onChange(toggleMaterialVersion(selectedIds, version.id, false))}>移除</button>
          </li>)}
        </ul> : <p className="material-selected-empty">尚未选择项目，可在下方勾选版本。</p>}
        <div className="material-picker-tools">
          <label className="material-search">搜索项目名称或文件名
            <input className="field" type="search" value={query} placeholder="输入项目名称或文件名" onChange={event => setQuery(event.target.value)} />
          </label>
          {historyCount > 0 && <label className="material-history">
            <input type="checkbox" checked={includeHistory} onChange={event => setIncludeHistory(event.target.checked)} />
            <span>显示历史项目（{historyCount} 个）</span>
          </label>}
          {selectedIds.length >= 10 && <p role="status" className="material-limit">已选满 10 项，请先移除一项再添加。</p>}
        </div>
        <div className="material-option-list">
          {GROUPS.map(group => {
            const rows = visibleProjects.filter(project => project.category === group.key);
            if (group.key === "demo") rows.sort((left, right) => left.name.localeCompare(right.name));
            return rows.length ? <section key={group.key} aria-label={group.label} className="material-option-group">
              <h3 className="material-option-head">{group.label} · {rows.length} 个项目</h3>
              {rows.map(project => <details key={project.id} open={project.versions.some(version => version.id === highlightedVersionId)} className="material-option-project material-version-details">
                <summary>
                  <span className="material-option-name">{displayMaterialTitle(project.name, project.versions[0].id)}</span>
                  <span className="material-option-count">{project.versions.length} 个版本 · 已选 {project.versions.filter(version => selectedIds.includes(version.id)).length}</span>
                </summary>
                <div className="material-option-versions">
                  {project.versions.map(version => <label key={version.id} className="material-choice" data-selected={selectedIds.includes(version.id) || undefined} data-highlighted={version.id === highlightedVersionId || undefined}>
                    <input type="checkbox" checked={selectedIds.includes(version.id)} disabled={!selectedIds.includes(version.id) && selectedIds.length >= 10} onChange={event => onChange(toggleMaterialVersion(selectedIds, version.id, event.target.checked))} />
                    <span className="material-choice-main">
                      <span className="material-choice-title">第 {version.versionNumber} 版</span>
                      <span className="material-choice-meta">
                        {[(nameCounts.get(displayNames.get(project.id) ?? project.name) ?? 0) > 1 ? displayOriginalFilename(version.originalFilename) : "", materialVersionTime(version.createdAt)].filter(Boolean).join(" · ")}
                      </span>
                      {version.materialRole === "reference" && <span className="material-choice-meta">第三方参考，不计评级</span>}
                      {version.id === highlightedVersionId && <span className="material-choice-note">刚上传 · {selectedIds.includes(version.id) ? "已加入当前选择，保存后生效" : "尚未选择"}</span>}
                    </span>
                  </label>)}
                </div>
              </details>)}
            </section> : null;
          })}
          {!visibleProjects.length && <p role="status" className="material-option-empty">没有找到匹配的项目，请更换关键词。</p>}
        </div>
        {!selectableProjects.length && <p className="material-option-empty">暂无完成解析的项目或作品，可以先<Link className="text-brand-primary underline" href="/portfolio">上传材料</Link>。</p>}
      </div>
    </details>
  </section>;
}
