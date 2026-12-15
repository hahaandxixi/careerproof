import Link from "next/link";
import { useId, useRef, useState } from "react";
import type { MaterialVersion, ProjectHistory } from "@/lib/api/client";
import { displayMaterialTitle, displayOriginalFilename } from "@/lib/demo-display-identity.js";
import { filterMaterialProjects, projectDisplayCategory, toggleMaterialVersion } from "@/lib/material-picker";
import { isListedMaterialProject, materialVersionTime } from "@/lib/material-upload";
import { MaterialName, versionDetails } from "./RecommendationMaterialInfo";
import styles from "./RecommendationProjectPicker.module.css";

type Selection = {
  selectedIds: string[];
  onChange: (ids: string[]) => void;
};

type Project = Pick<ProjectHistory, "id" | "name" | "versions">;
type Replacement = { id: string; label: string };
const LIMIT = 10;
const FILTERS = ["全部", "已选", "未选"] as const;

function versionLabels(projects: Project[]) {
  const labels = new Map<string, { label: string; meta: string; identity: string }>();
  const peers = new Map<string, Project[]>();
  for (const project of projects) {
    const group = peers.get(project.name) ?? [];
    group.push(project);
    peers.set(project.name, group);
  }
  // Use each project's latest completed upload before filtering. Changing
  // versions or searching for an older filename leaves the row identity intact.
  for (const [name, group] of peers) {
    const dates = group.length > 1 ? group.map(p => materialVersionTime(p.versions[0].createdAt) ?? "") : [];
    const showYear = new Set(dates.map(date => date.slice(0, 4))).size > 1;
    group.forEach((project, index) => {
      const stamp = dates[index] ?? "";
      const [day, time] = stamp.split(" ");
      const sameDay = dates.filter(date => date.split(" ")[0] === day).length > 1;
      const date = [showYear ? day : day.slice(5), sameDay ? time : ""].filter(Boolean).join(" ");
      const collision = dates.filter(value => value === stamp).length > 1;
      const identity = [name, date, collision && `同名项目 ${index + 1}`].filter(Boolean).join(" · ");
      for (const version of project.versions) {
        const meta = collision
          ? [date, displayOriginalFilename(version.originalFilename), `同名项目 ${index + 1}`].filter(Boolean).join(" · ")
          : date;
        const label = [name, meta, `v${version.versionNumber}`].filter(Boolean).join(" ");
        labels.set(version.id, { label, meta, identity });
      }
    });
  }
  return labels;
}

export default function RecommendationProjectPicker({ projects, demoNames, selectedIds, onChange }: Selection & {
  projects: Project[];
  demoNames: string[];
}) {
  const [query, setQuery] = useState("");
  const [includeHistory, setIncludeHistory] = useState(false);
  const [filter, setFilter] = useState<typeof FILTERS[number]>("全部");
  const [incoming, setIncoming] = useState<Replacement>();
  const dialog = useRef<HTMLDialogElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLUListElement>(null);
  const emptyAction = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const full = selectedIds.length >= LIMIT;
  const search = query.trim().toLocaleLowerCase();
  const choices = projects.flatMap(project => {
    // Previously saved, unlisted versions must still be removable.
    const available = isListedMaterialProject(project.id) ? project.versions : project.versions.filter(v => selectedIds.includes(v.id));
    const versions = search ? available.map(v => ({ ...v, originalFilename: displayOriginalFilename(v.originalFilename) })) : available;
    if (!versions.length) return [];
    const name = displayMaterialTitle(project.name, versions[0].id);
    return [{ id: project.id, name, versions, checked: versions.some(v => selectedIds.includes(v.id)),
      history: projectDisplayCategory(project.name, demoNames) === "history" }];
  });
  // Search the name the user actually sees. A filename match suggests its version
  // without replacing a selection until the user explicitly changes it.
  const matches = new Map(filterMaterialProjects(choices, search).map(row => [row.id, row.versions]));
  const found = choices.filter(project => matches.has(project.id) && (
    !project.history || includeHistory || query.trim() || project.checked
  ));
  const picked = found.filter(project => project.checked).length;
  const counts = { 全部: found.length, 已选: picked, 未选: found.length - picked };
  const selectedProjects = choices.filter(project => project.checked).length;
  const labels = versionLabels(choices);
  const visible = found.filter(project => filter === "全部" || project.checked === (filter === "已选"));
  const matchingFilter = picked ? "已选" : "未选";

  function recoverSearch() {
    if (!found.length) {
      setQuery("");
      searchInput.current?.focus();
      return;
    }
    setFilter(matchingFilter);
    requestAnimationFrame(() => {
      const list = results.current;
      if (list && list.ownerDocument.activeElement === list.ownerDocument.body) {
        // A full selection disables unchecked boxes. In that case focus the first available row control.
        list.querySelector<HTMLElement>("input:enabled, select:enabled, button:enabled")?.focus();
      }
    });
  }

  function changeSelection(ids: string[]) {
    const active = filters.current?.ownerDocument.activeElement;
    onChange(ids);
    if (active) requestAnimationFrame(() => {
      if (!active.isConnected && active.ownerDocument.activeElement === active.ownerDocument.body) {
        const target = emptyAction.current ?? filters.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
        target?.focus({ preventScroll: true });
      }
    });
  }

  function startReplacement(version: Replacement) {
    setIncoming(version);
    dialog.current?.showModal();
  }

  return <details className="rec-picker" name="rec-materials">
    <summary className="rec-summary">
      <span>项目</span>
      <strong aria-live="polite">已选 {selectedIds.length} / {LIMIT} 个版本{selectedProjects < selectedIds.length && ` · ${selectedProjects} 个项目`}</strong>
      <span className="rec-action"><span>调整</span><span>收起</span><i /></span>
    </summary>
    <div className={styles.panel}>
      <div className={styles.tools}>
        <input ref={searchInput} type="search" aria-label="搜索项目名称或文件名" placeholder="搜索项目名称或文件名"
          value={query} onChange={event => setQuery(event.target.value)} />
        {choices.some(project => project.history) && <label>
          <input type="checkbox" checked={includeHistory} onChange={event => setIncludeHistory(event.target.checked)} />
          含历史项目
        </label>}
        {full && <p role="status" className={styles.meta}>已选满，可直接换版或替换项目。</p>}
        <div ref={filters} className={styles.filters} role="group" aria-label="按项目筛选">
          {FILTERS.map(value => <button type="button" key={value} aria-pressed={filter === value}
            aria-label={`${value} ${counts[value]} 个项目`} onClick={() => setFilter(value)}>
            {value === "全部" ? "全部项目" : value} {counts[value]}
          </button>)}
        </div>
      </div>
      {visible.length ? <ul ref={results} className={styles.list} aria-label="项目版本">
        {visible.map(project => <ProjectRow key={project.id} project={project} search={search}
          matches={matches.get(project.id)!} labels={labels} startReplacement={startReplacement}
          selectedIds={selectedIds} onChange={changeSelection} />)}
      </ul> : search && choices.length > 0 ? <p className="rec-empty">
        <span role="status">{found.length
          ? `匹配的 ${found.length} 个项目${found.length > 1 ? "都" : ""}${matchingFilter}。`
          : "没有找到匹配的项目。"}</span>
        <button type="button" ref={emptyAction} className="ml-2 min-h-8 text-brand-primary underline underline-offset-2"
          onClick={recoverSearch}>{found.length ? `查看${matchingFilter}项目` : "清除搜索"}</button>
      </p> : choices.length ? <p className="rec-empty" role="status">{found.length
        ? `没有${filter}项目。` : "勾选“含历史项目”可查看历史项目。"}</p>
        : <p className="rec-empty">还没有可选项目。<Link className="underline" href="/portfolio">上传材料</Link></p>}
      <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId} onClose={() => setIncoming(undefined)}>
        <header><h3 id={titleId}>要替换哪一项？</h3>
          <button type="button" onClick={() => dialog.current?.close()}>取消替换</button>
        </header>
        {incoming && <>
          <p>换入 {incoming.label}，请选择要移出的版本。</p>
          {choices.flatMap(project => project.versions.filter(v => selectedIds.includes(v.id)).map(v =>
            <button key={v.id} type="button" className={styles.replace} onClick={() => {
              dialog.current?.close();
              onChange(selectedIds.map(id => id === v.id ? incoming.id : id));
              filters.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
            }}>
              <span>{labels.get(v.id)!.label}</span><span>移出并替换</span>
            </button>))}
        </>}
      </dialog>
    </div>
  </details>;
}

function ProjectRow({ project, matches, search, labels, startReplacement, selectedIds, onChange }: Selection & {
  project: Project;
  matches: MaterialVersion[];
  search: string;
  labels: ReturnType<typeof versionLabels>;
  startReplacement: (version: Replacement) => void;
}) {
  const [previewId, setPreviewId] = useState("");
  const { name, versions } = project;
  const selected = selectedIds.flatMap(id => versions.filter(version => version.id === id));
  const checked = selected.length > 0;
  const full = selectedIds.length >= LIMIT;
  // A title hit keeps every option available. Only an exact filename or version
  // in that title also identifies particular uploads.
  const hits = !search ? [] : name.toLocaleLowerCase().includes(search)
    ? matches.filter(v => v.originalFilename?.toLocaleLowerCase() === search || `第 ${v.versionNumber} 版` === search)
    : matches;
  const preview = matches.find(version => version.id === previewId) ?? hits[0] ?? matches[0];
  const displayed = checked ? selected : [preview];
  const options = checked ? versions : matches;
  const alternatives = options.filter(version => !selectedIds.includes(version.id));
  // A search describes the project once, even when several of its versions occupy slots.
  const matchIds = new Set(hits.map(v => v.id));
  const details = [...hits, ...displayed.filter(v => !matchIds.has(v.id))];
  const onlyHitSelected = hits.length === 1 && selected.length === 1 && hits[0].id === selected[0].id;
  const numbers = (items: MaterialVersion[]) => items.map(v => `v${v.versionNumber}`).join("、");
  const hint = hits.length > 0 && `匹配 ${numbers(hits)} · ${checked ? `已选 ${numbers(selected)}` : "未选"}`;

  function changeVersion(current: MaterialVersion, value: string) {
    if (value.startsWith("add:")) {
      onChange(toggleMaterialVersion(selectedIds, value.slice(4), true));
    } else if (checked) {
      // Replace the slot in place, including when all ten slots are occupied.
      onChange(selectedIds.map(id => id === current.id ? value : id));
    } else {
      setPreviewId(value);
    }
  }

  return <li>
    {displayed.map((version, slot) => {
      const { label, meta, identity } = labels.get(version.id)!;
      const canSwitch = options.length > 1 && alternatives.length > 0;
      return <div key={slot} className={styles.row} data-checked={checked}>
        <div className={styles.choice}>
          <label>
            <input type="checkbox" checked={checked} disabled={!checked && full} aria-label={label}
              onChange={event => {
                setPreviewId(version.id);
                onChange(toggleMaterialVersion(selectedIds, version.id, event.target.checked));
              }} />
            <span className={styles.name}>{name}{meta && <span className={styles.meta}> · {meta}</span>}</span>
            {version.materialRole === "reference" && <span className={styles.meta}>第三方参考，不计评级</span>}
          </label>
          {hint && !onlyHitSelected && slot === 0 && <span className={styles.match}>{hint}</span>}
        </div>
        {canSwitch ? <select aria-label={`${label}，${checked && !full ? "更换或加选版本" : "更换版本"}`}
          value={version.id} onChange={event => changeVersion(version, event.target.value)}>
          {options.filter(v => v === version || !selectedIds.includes(v.id)).map(v =>
            <option key={v.id} value={v.id} title={versionDetails(v)}>v{v.versionNumber}</option>)}
          {checked && !full && <optgroup label="保留已选版本">
            {alternatives.map(v => <option key={v.id} value={`add:${v.id}`}>加选 v{v.versionNumber}</option>)}
          </optgroup>}
        </select> : <span className={styles.version}>v{version.versionNumber}</span>}
        <div className={styles.actions}>
          {!checked && full && <button type="button" aria-label={`用${label}替换一个已选版本`}
            onClick={() => startReplacement({ id: version.id, label })}>替换…</button>}
          {hint ? slot === 0 && <MaterialName name={identity} versions={details}
            detailLabel={`${identity}，${hint}`} search={{ matchIds, selectedIds }} />
            : <MaterialName name={name} versions={[version]} detailLabel={label} />}
        </div>
      </div>;
    })}
  </li>;
}
