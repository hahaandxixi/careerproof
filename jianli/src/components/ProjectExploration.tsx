"use client";
import { useOpenJobs } from "@/lib/use-open-jobs";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, request, type ProjectHistory } from "@/lib/api/client";
import { CATEGORY_LABELS, type JobRecommendationResult } from "@/lib/api/domain";
import { displayFixtureText, displayJobCompany, displayJobTitle, displayMaterialTitle } from "@/lib/demo-display-identity.js";
import { jobAnalysisHref, resolveInitialMaterialSelection } from "@/lib/recommendation-selection";
import { sourceLabel } from "@/lib/source-label";
import ProjectVersionPicker from "./ProjectVersionPicker";
import EvidenceSnippet from "./EvidenceSnippet";
import styles from "./ProjectExploration.module.css";

type Preview = JobRecommendationResult & {
  scannedCount: number;
  candidateCount: number;
  resultCount: number;
  skippedProjects: { projectVersionId: string; reason: string }[];
};

export default function ProjectExploration({ initialIds }: { initialIds: string[] }) {
  const [projects, setProjects] = useState<ProjectHistory[] | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [preview, setResult] = useState<Preview | null>(null);
  const live = useOpenJobs(preview?.recommendations ?? []);
  const result = preview && {...preview, recommendations: live.rows, resultCount: live.rows.length,
    primaryDirection: live.rows[0]?.category,
    summary: live.error ? "暂时无法核对在招状态，请刷新重试。" : preview.summary};
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, reload] = useState(0);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    let current = true;
    setError("");
    api.listProjects().then(rows => {
      if (!current) return;
      const ready = rows.flatMap(p => p.versions.filter(v => v.status === "completed").map(v => v.id));
      // Next can restore an older server tree when returning from a job.
      const query = new URLSearchParams(location.search);
      const requested = query.get("explore") === "projects" ? query.getAll("projectVersionId") : initialIds;
      const selected = resolveInitialMaterialSelection([], ready, "", requested).projectVersionIds;
      setProjects(rows);
      setIds(selected);
      if (selected.length !== requested.length) setError("部分项目版本不可用，请重新核对选择。");
    }).catch(e => { if (current) setError(errorMessage(e)); });
    return () => { current = false; pending.current?.abort(); };
  }, [initialIds, revision]);

  function select(next: string[]) {
    setIds(next);
    setResult(null);
    setError("");
    // Keep only version IDs for browser Back. Recheck ownership on every preview.
    const url = new URL(location.href);
    url.searchParams.delete("projectVersionId");
    next.forEach(id => url.searchParams.append("projectVersionId", id));
    window.history.replaceState(null, "", url);
  }

  async function explore() {
    if (!ids.length || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const data = await request<Preview>("/project-job-previews", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectVersionIds: ids }), signal: controller.signal,
      });
      if (!controller.signal.aborted) setResult(data);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const versions = new Map(projects?.flatMap(project => project.versions.map(v =>
    [v.id, `${displayMaterialTitle(project.name, v.id)} · 第 ${v.versionNumber} 版`] as const)));
  const ready = projects?.some(p => p.versions.some(v => v.status === "completed"));
  return <section className={styles.sheet} aria-labelledby="explore-heading">
    <header>
      <h1 id="explore-heading">用项目探索岗位</h1>
      <p>选择 1–10 个个人项目版本，无需简历。只在站内核对项目证据，不调用 AI、不收费，也不会生成报告或投递。</p>
    </header>
    {error && <p role="alert" className={styles.warning}>{error}</p>}
    {!projects ? error
      ? <button type="button" className="btn-secondary" onClick={() => reload(n => n + 1)}>重新加载项目</button>
      : <p role="status">正在读取项目…</p>
      : !ready ? <p>还没有解析完成的项目。<Link href="/portfolio">上传项目或查看进度</Link></p>
      : <>
        <fieldset disabled={busy} className={styles.picker}>
          <ProjectVersionPicker compact projects={projects} selectedIds={ids} onChange={select} />
        </fieldset>
        <div className={styles.actions}>
          <p>仅看最近发布的 100 个可见岗位，最多展示 5 个有依据的结果。参考材料与图片不计入。</p>
          <button className="btn" type="button" disabled={!ids.length || busy} onClick={explore}>
            {busy ? "正在核对项目…" : error && ids.length ? "重新预览" : "预览岗位方向"}
          </button>
          {busy && <button className="btn-secondary" type="button" onClick={() => {
            pending.current?.abort(); pending.current = null; setBusy(false);
          }}>取消</button>}
        </div>
      </>}
    {result && <section aria-label="岗位方向">
      <div className={styles.scope} role="status">
        <strong>{result.primaryDirection ? CATEGORY_LABELS[result.primaryDirection] ?? result.primaryDirection : "暂无匹配方向"}</strong>
        <span>扫描 {result.scannedCount} 个岗位 · 去重后 {result.candidateCount} 个 · 展示 {result.resultCount} 个</span>
      </div>
      <p>{result.summary}</p>
      {result.skippedProjects.map(row => <p className={styles.warning} key={row.projectVersionId}>
        已跳过「{versions.get(row.projectVersionId)}」 · {row.reason}
      </p>)}
      {!result.resultCount && <p>可以更换项目版本，或<Link href="/jobs">浏览全部岗位</Link>。</p>}
      {result.recommendations.map(job => <article key={job.jobId} className={styles.job}>
        <header>
          <div><h2>{displayJobTitle(job.jobTitle, job.jobId)}</h2>
            <p>{displayJobCompany(job.companyName, job.jobId)} · {job.city} · {CATEGORY_LABELS[job.category] ?? job.category}</p></div>
          <Link className="btn-secondary" prefetch={false}
            href={jobAnalysisHref(job.jobId, "", result.materials.map(m => m.id)) + "#job-match"}>选择简历，进入正式匹配 →</Link>
        </header>
        <p>共 {job.requirementCount} 项要求 · 项目里有依据 {job.supportedCount} 项 · 还需补充 {job.partialCount} 项 · 暂未自动识别 {job.requirementCount - job.assessedCount} 项</p>
        {job.gaps.length > 0 && <p>还需说明　{job.gaps.map(text => displayFixtureText(text)).join("、")}</p>}
        {job.evidence.map(source => {
          const rows = job.requirements?.filter(r => r.requirementId === source.requirementId);
          if (!source.requirementId || rows?.length !== 1 || !source.snippet ||
              !result.materials.some(m => m.id === source.projectVersionId)) return null;
          return <details key={source.requirementId} className={styles.source}>
            <summary>{rows[0].ruleVerdict === "supported" ? "项目里有依据" : "部分支持"} · {displayFixtureText(rows[0].text)}
              <span>{sourceLabel(source, result.materials)} · 第 {source.lineStart}–{source.lineEnd} 行</span>
            </summary>
            <EvidenceSnippet theme="dark" showContextNote={false} materials={result.materials}
              evidence={{ ...source, snippet: source.snippet }} />
          </details>;
        })}
        {(job.evidenceTruncated || job.requirementsTruncated) && <p>仅展示部分依据，统计覆盖全岗要求。</p>}
      </article>)}
    </section>}
  </section>;
}
