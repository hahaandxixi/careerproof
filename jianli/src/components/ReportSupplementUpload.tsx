"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, bindApiSession, errorMessage, type ProjectHistory } from "@/lib/api/client";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { MATERIAL_ACCEPT, MATERIAL_CONSTRAINTS, materialFileError, materialFileSize } from "@/lib/material-upload";
import { newProjectAttempt, submitProjectAttempt, type ProjectAttempt } from "@/lib/portfolio-upload";
import { reportJobHref } from "@/lib/report-follow-up";
import { supplementSelection, toggleRequirement, type SavedSupplement } from "@/lib/report-supplements";
import styles from "./ReportSupplementUpload.module.css";

type Upload = {
  file: File; attempt: ProjectAttempt; requirements: string[];
  versionId?: string; error?: string; uploading?: boolean;
};

function titleFor(file: File) {
  return file.name.replace(/\.[^.]+$/, "").trim().slice(0, 160) || "补充证明";
}

function statusText(status: string) {
  if (status === "completed") return "已解析";
  if (status === "failed" || status === "cancelled") return "未解析，请检查材料";
  return "解析中";
}

export default function ReportSupplementUpload({ report, items, userId, target, renderItem }: {
  report: MatchReport; items: ReportItem[]; userId: string; target?: ReportItem;
  renderItem(item: ReportItem, upload: React.ReactNode): React.ReactNode;
}) {
  const [drafts, setDrafts] = useState<Upload[]>([]);
  const [saved, setSaved] = useState<SavedSupplement[]>([]);
  const [projects, setProjects] = useState<ProjectHistory[]>([]);
  const [revision, reload] = useState(0);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const pickedFor = useRef<ReportItem | undefined>(undefined);

  useEffect(() => {
    let live = true;
    let timer: number;
    const load = async () => {
      try {
        const [rows, history] = await Promise.all([api.reportSupplements(report.id), api.listProjects()]);
        if (!live || lock.current) return;
        setReadError(false);
        setSaved(rows);
        setProjects(history);
        if (rows.some(row => statusText(row.status) === "解析中")) {
          timer = window.setTimeout(load, 3000);
        }
      } catch { if (live) setReadError(true); }
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [report.id, revision]);

  const choices = projects.filter(row => row.versions.some(version =>
    report.materials.some(file => file.kind === "project" && file.id === version.id && file.materialRole !== "reference")));
  const ids = supplementSelection(report.materials.filter(m => m.kind === "project").map(m => m.id), saved, projects);
  const ready = saved.some(file => file.status === "completed");
  const pending = saved.some(file => statusText(file.status) === "解析中");
  const skillCounts = new Map<string, number>();
  for (const { skill } of items) if (skill) skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
  const labels = new Map(report.items.map(item => [item.requirementId,
    item.skill && (skillCounts.get(item.skill) ?? 0) > 1
      ? `${item.skill} · ${item.requirementTitle}` : item.skill || item.requirementTitle]));

  function choose(item?: ReportItem) {
    pickedFor.current = item;
    picker.current?.click();
  }
  function requirement(item: ReportItem) {
    return renderItem(item, <button type="button" className="btn-secondary btn-compact" disabled={busy}
      aria-label={`上传证明 · ${labels.get(item.requirementId)}`} onClick={() => choose(item)}>上传证明</button>);
  }

  function pick(files: File[]) {
    if (!files.length) return;
    const focus = pickedFor.current ?? target ?? (items.length === 1 ? items[0] : undefined);
    if (pickedFor.current) {
      const batch = picker.current?.closest("section");
      batch?.focus({ preventScroll: true });
      batch?.scrollIntoView({ block: "start" });
    }
    pickedFor.current = undefined;
    setNotice("");
    if (files.length + drafts.length > 10) { setProblem("每批最多选 10 份文件。"); return; }
    const accepted: Upload[] = [];
    const errors: string[] = [];
    for (const file of files) {
      const issue = materialFileError("project", file) || (!file.size ? "文件为空" : "");
      if (issue) { errors.push(`${file.name} · ${issue}`); continue; }
      if ([...drafts, ...accepted].some(row => row.file.name === file.name &&
          row.file.lastModified === file.lastModified && row.file.size === file.size)) {
        errors.push(`${file.name} 已选，可直接勾选多个证明项。`); continue;
      }
      accepted.push({ file, attempt: newProjectAttempt(titleFor(file), ""),
        requirements: focus ? [focus.requirementId] : [] });
    }
    setDrafts([...drafts, ...accepted]);
    setProblem(errors.join(" "));
  }
  function edit(index: number, patch: Partial<Upload>) {
    setDrafts(current => current.map((row, i) => i === index ? { ...row, ...patch } : row));
  }

  async function save() {
    if (lock.current || !drafts.length || drafts.some(row => !row.requirements.length)) return;
    lock.current = true;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const binding = bindApiSession(userId, "student");
      await binding.confirmLiveSession();
      const files = [];
      for (const [index, row] of drafts.entries()) {
        let versionId = row.versionId;
        if (!versionId) {
          binding.assertCurrent();
          edit(index, { uploading: true, error: "" });
          try {
            const upload = await submitProjectAttempt({
              createProject: payload => api.createProject(payload, binding),
              uploadProjectVersion: (id, file, key, role) => api.uploadProjectVersion(id, file, key, role, binding),
            }, row.attempt, row.file, attempt => edit(index, { attempt }));
            versionId = upload.versionId;
            edit(index, { versionId, uploading: false });
          } catch (reason) {
            edit(index, { error: errorMessage(reason), uploading: false });
            continue;
          }
        }
        files.push({ projectVersionId: versionId, requirementIds: row.requirements });
      }
      if (files.length) {
        binding.assertCurrent();
        const linked = await api.addReportSupplements(report.id, files, binding);
        binding.assertCurrent();
        setSaved(linked);
        const done = new Set(files.map(file => file.projectVersionId));
        setDrafts(current => current.filter(row => !row.versionId || !done.has(row.versionId)));
        setNotice(`已关联 ${files.length} 份证明。原报告与投递不变。`);
      }
      if (files.length < drafts.length) setProblem("部分文件未上传，请核对后重试。已关联的文件无需重传。");
    } catch (reason) {
      setProblem(`未能确认关联。已上传的文件会保留，重试不会重复上传。${errorMessage(reason)}`);
    } finally {
      lock.current = false;
      setBusy(false);
      reload(value => value + 1);
    }
  }

  return <>
  <section className={styles.box} aria-label="统一上传补充证明" id="supplement-upload" tabIndex={-1}>
    <header className={styles.row}>
      <div><h3>{drafts.length ? "勾选对应要求（可多选）" : "批量上传"}</h3>
        {target && !drafts.length && <p className={styles.target} role="status">当前要求 · {labels.get(target.requirementId)}</p>}
        <p>每批最多 10 份。原报告与投递不变。</p>
      </div>
      <input type="file" ref={picker} multiple accept={MATERIAL_ACCEPT.project} hidden
        aria-label="选择补充证明文件" disabled={busy}
        onChange={event => { pick(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
      <button type="button" className="btn-secondary" disabled={busy}
        onClick={() => choose()}>{drafts.length ? "继续添加" : "选择文件"}</button>
    </header>
    <details className="group">
      <summary className="disclosure before:hidden">支持格式与大小 <span aria-hidden="true" className="inline-block group-open:rotate-90">↗</span></summary>
      <p>{MATERIAL_CONSTRAINTS.project}</p>
    </details>
    {drafts.map(({ file, requirements, attempt, versionId, error, uploading }, index) =>
      <fieldset disabled={busy} key={attempt.uploadRequestId} className={styles.file}>
        <legend>{file.name} · {materialFileSize(file.size)}</legend>
        <div className={styles.row}>
          {choices.length > 0 && !versionId &&
            <label>保存到 <select className="field" value={choices.find(row => row.id === attempt.project?.id)?.id ?? ""}
              disabled={!!attempt.project && !choices.some(row => row.id === attempt.project?.id)}
              onChange={event => {
                const project = choices.find(row => row.id === event.target.value);
                edit(index, { attempt: newProjectAttempt(titleFor(file), "", project ?? null) });
              }}>
              <option value="">单独的项目材料</option>
              {choices.map(row => <option key={row.id} value={row.id}>{row.name} · 上传新版</option>)}
            </select></label>}
          <button type="button" className="action-link" onClick={() => setDrafts(rows => rows.filter((_, i) => i !== index))}>移除</button>
        </div>
        <div className={styles.options}>
          {items.map(item => <label key={item.requirementId} data-target={item === target || undefined}>
            <input type="checkbox" checked={requirements.includes(item.requirementId)}
              onChange={() => edit(index, { requirements: toggleRequirement(requirements, item.requirementId) })} />
            {labels.get(item.requirementId)}
          </label>)}
        </div>
        {error && <p role="alert">{error}</p>}
        {uploading && <p role="status">正在上传…</p>}
        {versionId && <p>已上传，待确认关联</p>}
      </fieldset>)}
    {!!drafts.length && <div className={styles.row}>
      <p>{drafts.some(row => !row.requirements.length) ? "请为每份文件至少勾选一项要求。" : `已选 ${drafts.length} 份文件`}</p>
      <button type="button" className="btn" disabled={busy || drafts.some(row => !row.requirements.length)}
        onClick={() => void save()}>{busy ? "正在保存…" : "上传并关联"}</button>
    </div>}
    {problem && <p role="alert">{problem}</p>}
    {notice && <p role="status">{notice}</p>}
    {readError && <p role="alert">补证记录暂未同步。<button className="action-link" onClick={() => reload(n => n + 1)}>重试读取</button></p>}
    {!!saved.length && <div aria-label="已关联的证明">
      {saved.slice(0, 3).map(row => <Proof key={row.projectVersionId} row={row} labels={labels} />)}
      {saved.length > 3 && <details><summary className="disclosure">其余 {saved.length - 3} 份证明</summary>
        {saved.slice(3).map(row => <Proof key={row.projectVersionId} row={row} labels={labels} />)}
      </details>}
    </div>}
    {ready && !readError && !pending && !drafts.length && (ids.length <= 10
      ? <Link className="btn" href={reportJobHref(report, undefined, undefined, ids)}>核对材料并重新匹配</Link>
      : <Link className="action-link" href={reportJobHref(report)}>项目超过 10 份，前往岗位选择本次材料</Link>)}
  </section>
  {items.slice(0, 3).map(requirement)}
  {items.length > 3 && <details>
    <summary className="disclosure">其余 {items.length - 3} 项要求</summary>
    {items.slice(3).map(requirement)}
  </details>}
  </>;
}

function Proof({ row, labels }: { row: SavedSupplement; labels: Map<string, string> }) {
  return <div className={styles.proof}>
    <div><strong>{row.filename} · 第 {row.versionNumber} 版</strong>
      <p>{row.requirementIds.map(id => labels.get(id)).filter(Boolean).join("、")}</p></div>
    <span>{statusText(row.status)}</span>
  </div>;
}
