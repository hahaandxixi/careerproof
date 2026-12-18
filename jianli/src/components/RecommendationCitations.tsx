"use client";

import { useEffect, useRef, useState } from "react";
import type { JobRecommendation, JobRecommendationResult } from "@/lib/api/domain";
import { displayFixtureText } from "@/lib/demo-display-identity.js";
import { sourceLabel, sourceRelativePath } from "@/lib/source-label";
import EvidenceSnippet from "./EvidenceSnippet";
import ProjectFileReader from "./ProjectFileReader";
import styles from "./RecommendationResults.module.css";

type Evidence = JobRecommendation["evidence"][number];
type Materials = JobRecommendationResult["materials"];

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A skill may appear in several requirements. Only an unambiguous saved ID can
// identify the one cited here. Older plans can still open the material itself.
export function citationScope(job: JobRecommendation, evidence: Evidence) {
  const id = evidence.requirementId;
  if (typeof id !== "string" || !UUID.test(id)) return null;
  if (evidence.citationId && job.evidence.some(other =>
    other !== evidence && other.citationId === evidence.citationId)) return null;
  const matches = job.requirements?.filter(row =>
    typeof row.requirementId === "string" && row.requirementId.toLowerCase() === id.toLowerCase());
  if (matches?.length !== 1) return null;
  const row = matches[0];
  if (row.skill !== evidence.skill || !["supported", "partial"].includes(row.ruleVerdict)) return null;
  const title = displayFixtureText(row.text)?.trim();
  if (!title) return null;
  return `${title} · ${row.ruleVerdict === "partial" ? "部分支持" : "项目里有依据"}`;
}

export function citationPath(item: Evidence, materials: Materials) {
  if (item.projectVersionId && !materials.some(m => m.kind === "project" && m.id === item.projectVersionId)) return null;
  return sourceRelativePath(item);
}

export default function RecommendationCitations({ job, materials, returnLabel, close }: {
  job: JobRecommendation; materials: Materials; returnLabel: string; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(0);
  const [showFile, setShowFile] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const scopes = job.evidence.map(item => citationScope(job, item));
  const unbound = scopes.filter(scope => !scope).length;
  useEffect(() => {
    const panel = dialog.current!;
    const trigger = document.activeElement;
    panel.showModal();
    return () => {
      panel.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, []);

  const current = job.evidence[selected];
  const fixedVersion = current && materials.find(m => m.kind === "project" && m.id === current.projectVersionId);
  const reading = !!(showFile && fixedVersion && current?.projectFileId);
  function returnToSources() {
    setShowFile(false);
    requestAnimationFrame(() => opener.current?.focus());
  }

  return <dialog ref={dialog} className={styles.drawer} data-reading={reading}
    aria-labelledby="recommendation-citations-title" onCancel={event => {
      event.preventDefault();
      if (reading) returnToSources();
      else close();
    }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className={styles.drawerBody}>
      <div className={styles.closeLine}>
        {reading ? <button type="button" className={styles.textButton} onClick={returnToSources}>← 返回岗位引用</button>
          : <span className={styles.meta}>岗位材料引用</span>}
        <button className={styles.close} aria-label="关闭岗位材料引用" type="button" onClick={close}>×</button>
      </div>
      <p className={styles.company}>{job.companyName}</p>
      <h2 id="recommendation-citations-title">{job.jobTitle}</h2>
      {reading && fixedVersion && current.projectFileId ? <>
        <p className={styles.notice}>{sourceLabel(current, materials)} · 第 {current.lineStart}–{current.lineEnd} 行</p>
        <ProjectFileReader id={fixedVersion.id} initialFileId={current.projectFileId}
          initialLineStart={current.lineStart} initialLineEnd={current.lineEnd} />
      </> : <>
        {unbound > 0 && <p className={styles.notice}>{unbound === scopes.length ? "这" : "其中"} {unbound} 条引用属于该岗位，尚未关联到具体要求。</p>}
        {job.evidenceTruncated && <p className={styles.meta}>本次推荐仅列出部分材料引用。</p>}
        <div className={styles.citations}>
          {job.evidence.map((item, index) => {
            const expanded = selected === index;
            const path = citationPath(item, materials);
            if (path === null) return <p className={styles.notice} key={index}>引用的项目版本不在本次推荐材料中。</p>;
            const lines = item.snippet?.split("\n").length ?? 0;
            return <section key={index} data-citation-id={item.citationId ?? undefined}>
              <h3>
                <button type="button" aria-expanded={expanded} aria-controls={`recommendation-source-${index}`}
                  onClick={() => setSelected(expanded ? -1 : index)}>
                  <strong>{displayFixtureText(item.skill) || "岗位引用"}</strong>
                  <span className={styles.meta}>{path} · 第 {item.lineStart}–{item.lineEnd} 行</span>
                  <span aria-hidden="true">{expanded ? "−" : "+"}</span>
                </button>
              </h3>
              <div id={`recommendation-source-${index}`} hidden={!expanded} className={styles.excerpt}>
                {expanded && <>
                  {scopes[index] && <p>{scopes[index]}</p>}
                  <p className={styles.meta}>{item.citationId && `${item.citationId} · `}{sourceLabel(item, materials)}</p>
                  {item.snippet && <EvidenceSnippet theme="dark" showContextNote={false}
                    evidence={{ ...item, snippet: item.snippet }} materials={materials} />}
                  {lines < item.lineEnd - item.lineStart + 1 && <p className={styles.meta}>{lines
                    ? "本次推荐只返回了部分原文。" : "本次推荐没有附带原文片段。"}</p>}
                  {fixedVersion && item.projectFileId && <button type="button" ref={opener} className={styles.textButton}
                    onClick={() => setShowFile(true)}>打开原始文件并定位行号</button>}
                </>}
              </div>
            </section>;
          })}
        </div>
        <button type="button" className={styles.sourceButton} onClick={close}>{returnLabel}</button>
      </>}
    </div>
  </dialog>;
}
