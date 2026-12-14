"use client";

import { useEffect, useState } from "react";
import type { MatchReport, ReportEvidence, ReportItem } from "@/lib/api/domain";
import { adoptedReportExplanation, type WorkspaceFilter } from "@/lib/report-workspace";
import { materialReportContext } from "@/lib/material-report-link";
import { compactSourceLabel, sourceLocationId, sourceRelativePath } from "@/lib/source-label";
import EvidenceSnippet, { evidenceFocusLines } from "./EvidenceSnippet";
import { sourceLimit } from "@/lib/source-limits";
import { invalidNarrativeCitations } from "@/lib/report-citations";

// Older reports sometimes saved an excerpt without a project file ID.
export function SavedMaterialExcerpt({ report, source }: { report: MatchReport; source?: ReportEvidence }) {
  const label = source && compactSourceLabel(source, report.materials);
  const reference = source?.provenance === "reference" || report.materials.some(material =>
    material.id === source?.projectVersionId && material.materialRole === "reference");
  return <div className="panel space-y-2">
    <a className="fixed-project-return" href="#report-matching">← 返回岗位对照</a>
    {source && label && sourceLimit(report, source)?.readable !== false ? <>
      <h3 className="text-lg font-semibold">{label.fileName} · {label.material} · 第 {source.lineStart}–{source.lineEnd} 行</h3>
      <p>仅显示本报告保存的原文片段。{reference && "第三方参考，不证明本人实践。"}</p>
      <EvidenceSnippet evidence={source} materials={report.materials} theme="dark" />
    </> : <p role="status">无法定位这条引用，请返回岗位对照，按文件和行号选择来源。</p>}
  </div>;
}

function revealFocusedLine(code: HTMLPreElement) {
  const line = code.querySelector<HTMLElement>('[data-evidence-line="focus"]');
  if (!line || !code.clientHeight) return;
  // Prefer the code scrollport so a visible judgment stays in place.
  const bounds = code.getBoundingClientRect();
  const hit = line.getBoundingClientRect();
  if (hit.top < bounds.top || hit.bottom > bounds.bottom) {
    code.scrollTop += hit.top - bounds.top - Math.max(0, (code.clientHeight - hit.height) / 2);
  }
  return line;
}

export default function ReportSourcePanel({ report, item, canOpenMaterial = false, filter, origin }: { report: MatchReport; item: ReportItem; canOpenMaterial?: boolean; filter?: WorkspaceFilter; origin?: string }) {
  const explanation = adoptedReportExplanation(report, item);
  const adopted = !!explanation && invalidNarrativeCitations(item).length === 0;
  const first = adopted ? item.evidenceList.findIndex(source => !!source.citationId && item.aiCitationIds.includes(source.citationId)) : 0;
  const [sourceIndex, setSourceIndex] = useState(Math.max(0, first));
  const [pulseActive, setPulseActive] = useState(false);
  const selected = Math.min(sourceIndex, Math.max(0, item.evidenceList.length - 1));
  // The product endpoint binds candidateId to the signed-in applicant.
  const current = item.evidenceList[selected];
  const readingKey = canOpenMaterial && report.candidateId && report.id && current?.projectVersionId && current.projectFileId
    && report.materials.some(material => material.kind === "project" && material.id === current.projectVersionId)
    ? JSON.stringify([report.candidateId, report.id, current.projectVersionId, current.projectFileId]) : undefined;
  const labels = item.evidenceList.map(source => compactSourceLabel(source, report.materials));
  const names = item.evidenceList.map((source, index) => {
    const label = labels[index];
    const pathNeeded = item.evidenceList.some((other, i) => i !== index && labels[i].fileName === label.fileName
      && labels[i].material === label.material && other.lineStart === source.lineStart && other.lineEnd === source.lineEnd);
    return pathNeeded ? sourceRelativePath(source) : label.fileName;
  });
  const canChooseSource = !adopted && labels.length > 1;

  useEffect(() => {
    const selectAnchor = (anchor: string, triggerPulse = true) => {
      const index = item.evidenceList.findIndex((source, i) => sourceLocationId(item.requirementId, source, i) === anchor);
      if (index >= 0) {
        setSourceIndex(index);
        if (triggerPulse) {
          setPulseActive(true);
          if (typeof window !== "undefined" && typeof CustomEvent === "function") {
            window.dispatchEvent(new CustomEvent("careerproof:workbench-reveal-source", {
              detail: { requirementId: item.requirementId, locationId: anchor },
            }));
          }
        }
      }
    };
    const location = () => {
      try { selectAnchor(decodeURIComponent(window.location.hash.slice(1)), true); }
      catch { /* Invalid historical fragments do not identify a source. */ }
    };
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const href = event.target instanceof Element ? event.target.closest("a[href]")?.getAttribute("href") : null;
      if (href?.startsWith("#")) {
        try { selectAnchor(decodeURIComponent(href.slice(1)), true); }
        catch { /* Keep the current source. */ }
      }
    };
    location();
    window.addEventListener("hashchange", location);
    window.addEventListener("popstate", location);
    document.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("hashchange", location);
      window.removeEventListener("popstate", location);
      document.removeEventListener("click", click, true);
    };
  }, [item]);

  useEffect(() => {
    if (!pulseActive) return;
    const timer = setTimeout(() => setPulseActive(false), 1250);
    return () => clearTimeout(timer);
  }, [pulseActive]);

  // Announce the open source so the explanation's source chips can highlight
  // the file currently shown in this reader. A microtask lets the chips'
  // listeners mount first, so the default source shows as active too.
  useEffect(() => {
    const source = item.evidenceList[selected];
    if (!source || typeof window === "undefined") return;
    const locationId = sourceLocationId(item.requirementId, source, selected);
    queueMicrotask(() => window.dispatchEvent(new CustomEvent("careerproof:source-open", { detail: { requirementId: item.requirementId, locationId, readingKey } })));
  }, [item, selected, readingKey]);

  return <section className="report-source-panel min-w-0" aria-label={item.skill + "的证据来源"}>
    {item.evidenceList.length ? <div>{item.evidenceList.map((source, index) => {
      const label = labels[index];
      const limit = sourceLimit(report, source);
      const locationId = sourceLocationId(item.requirementId, source, index);
      const ownedVersion = report.materials.find(material => material.kind === "project" && material.id === source.projectVersionId);
      const reference = source.provenance === "reference" || ownedVersion?.materialRole === "reference";
      const params = materialReportContext(report.id, item.requirementId, locationId, filter, origin);
      params.set("lineStart", String(source.lineStart));
      params.set("lineEnd", String(source.lineEnd));
      if (source.projectFileId) params.set("fileId", source.projectFileId);
      const fileHref = canOpenMaterial && ownedVersion && source.projectFileId
        ? `/materials/project/${source.projectVersionId}?${params}`
        : null;
      const active = selected === index;
      const focusLines = canOpenMaterial && active && limit?.readable !== false
        ? evidenceFocusLines(source, adopted && source.citationId && item.aiCitationIds.length === 1 && item.aiCitationIds.includes(source.citationId) ? explanation : null)
        : undefined;
      const range = source.lineStart > 0 && source.lineEnd >= source.lineStart ? `第 ${source.lineStart}–${source.lineEnd} 行` : "行号未记录";
      const metadata = <>{label.material} · {range}{reference ? " · 第三方参考，不计评级" : ""}</>;
      return <article
        key={locationId}
        id={locationId}
        hidden={!active}
        aria-label={"来源 " + (index + 1) + "：" + names[index]}
        className="report-source-reader scroll-mt-24"
        data-surface={canOpenMaterial ? "code-dark" : "code-light"}
        data-pulse={active && pulseActive ? "active" : undefined}
        onFocus={event => {
          if (event.target !== event.currentTarget) return;
          const code = event.currentTarget.querySelector("pre");
          if (!code) return;
          const hit = revealFocusedLine(code);
          if (!hit) return;
          // An expanded excerpt can be taller than the page viewport. Wait for
          // the accordion to expose its full height before positioning a late hit.
          const reader = event.currentTarget;
          const body = reader.closest(".report-accordion-body");
          const transitions = body?.getAnimations().map(animation => animation.finished) ?? [];
          void Promise.allSettled(transitions).then(() => {
            if (!hit.isConnected || document.activeElement !== reader) return;
            const rect = hit.getBoundingClientRect();
            if (rect.top < 0 || rect.bottom > window.innerHeight) {
              hit.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            }
          });
        }}
      >
        <header className="source-reader-heading">
          <div className="min-w-0">
            <h4 className="break-words text-lg font-semibold text-slate-900">{names[index]}</h4>
            {active && canChooseSource ? <details className="mt-1 break-words text-sm">
              <summary className="w-fit cursor-pointer hover:underline">{metadata}</summary>
              <ul className="mt-2 space-y-1">
                {item.evidenceList.map((choice, choiceIndex) => {
                  if (choiceIndex === index) return null;
                  const choiceLabel = labels[choiceIndex];
                  const duplicateName = labels.some((other, i) => i !== choiceIndex && other.fileName === choiceLabel.fileName);
                  const choiceId = sourceLocationId(item.requirementId, choice, choiceIndex);
                  return <li key={choiceId}><a href={"#" + choiceId} className="underline underline-offset-2" onClick={event => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    requestAnimationFrame(() => document.getElementById(choiceId)?.querySelector("summary")?.focus({ preventScroll: true }));
                  }}>{names[choiceIndex]}{duplicateName && " · " + choiceLabel.material} · 第 {choice.lineStart}–{choice.lineEnd} 行</a></li>;
                })}
              </ul>
            </details> : <p className="mt-1 break-words text-sm">{metadata}</p>}
            {limit && <p className="source-reader-limit">{limit.label} · {limit.detail}</p>}
          </div>
          <a
            href={`#requirement-${item.requirementId}`}
            className="source-return-link"
            onClick={event => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              if (typeof window !== "undefined" && typeof CustomEvent === "function") {
                window.dispatchEvent(new CustomEvent("careerproof:workbench-return-requirement", {
                  detail: { requirementId: item.requirementId },
                }));
              }
              requestAnimationFrame(() => {
                const heading = document.getElementById?.(`requirement-${item.requirementId}`)?.querySelector?.("h3[tabindex]") as HTMLElement | null;
                heading?.focus?.({ preventScroll: true });
                heading?.scrollIntoView?.({
                  block: "start",
                  behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
                });
              });
            }}
          >
            返回原要求 ↑
          </a>
        </header>
        <div className="source-reader-code">
          {active && limit?.readable !== false && <EvidenceSnippet key={readingKey} readingKey={readingKey} onReflow={revealFocusedLine}
            evidence={source} materials={report.materials} showContextNote={false} theme={canOpenMaterial ? "dark" : "light"} focusLines={focusLines} />}
        </div>
        {fileHref && <div className="source-reader-details"><a href={fileHref} className="action-link" tabIndex={0}>查看完整文件</a></div>}
      </article>;
    })}</div> : <p className="report-source-empty">{item.verdict === "unsupported" ? "当前规则未覆盖此要求，请人工核对保存材料。" : "当前报告没有对应的可定位引用，不能据此认定没有这项能力。"}</p>}
  </section>;
}
