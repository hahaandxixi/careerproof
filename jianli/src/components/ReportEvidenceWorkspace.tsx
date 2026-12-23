"use client";

import { useCallback, useContext, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { effectiveReportStatus, reportStatusTone } from "@/lib/evidence-workspace";
import { additionalReportText, applicantGuidance, repeatsRequestedMaterial, specificAdvice } from "@/lib/applicant-guidance";
import type { ApplicantBrief } from "@/lib/applicant-brief";
import { requirementConclusion } from "@/lib/report-workspace";
import { followUpGuidance } from "@/lib/report-follow-up";
import { reportAnchorId } from "@/lib/report-reader";
import { sourceLocationId } from "@/lib/source-label";
import ReportRequirementReader, { RequirementAccordionContext } from "./ReportRequirementReader";

export type WorkbenchPreset = "44-56" | "35-65" | "100-0";
export type WorkbenchMobilePane = "report" | "source";

const WORKBENCH_PRESETS: readonly { key: WorkbenchPreset; label: string; short: string }[] = [
  { key: "44-56", label: "44:56 默认审阅", short: "44:56" },
  { key: "35-65", label: "35:65 代码优先", short: "35:65" },
  { key: "100-0", label: "100:0 专注报告", short: "100:0" },
];

export default function ReportEvidenceWorkspace({ report, ...reader }: {
  report: MatchReport;
} & Omit<React.ComponentProps<typeof ReportRequirementReader>, "items">) {
  return <ReportRequirementReader items={report.items} {...reader} />;
}

export function RequirementActionPanel({ report, item, continuousReading = false, narrowReading = false, explanationVisible = false, explanationPanel, sourceLinks, evidenceVerification, sourcePanel, brief, detailLabel }: {
  report: MatchReport; item: ReportItem; explanationVisible?: boolean;
  continuousReading?: boolean;
  brief?: ApplicantBrief | null;
  detailLabel?: string;
  narrowReading?: boolean;
  explanationPanel?: ReactNode; sourceLinks?: ReactNode; evidenceVerification?: ReactNode; sourcePanel?: ReactNode;
}) {
  const accordion = useContext(RequirementAccordionContext);
  const inAccordion = accordion !== null;
  const accordionActive = accordion?.active;
  const onSourceExpandedChange = accordion?.onSourceExpandedChange;
  const [preset, setPreset] = useState<WorkbenchPreset>("44-56");
  const [customLeftPct, setCustomLeftPct] = useState<number | null>(null);
  const [mobilePane, setMobilePane] = useState<WorkbenchMobilePane | null>(null);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [layoutKey, setLayoutKey] = useState<string | null>(null);
  const [standaloneSourceExpanded, setStandaloneSourceExpanded] = useState(false);
  const sourceExpanded = accordion?.sourceExpanded ?? standaloneSourceExpanded;
  const hasInteractiveWorkbench = Boolean(sourcePanel) && item.evidenceList.length > 0;
  const sourceContextId = useId();
  const containerRef = useRef<HTMLElement>(null);
  const setSourceExpanded = useCallback((expanded: boolean) => {
    if (onSourceExpandedChange) onSourceExpandedChange(item.requirementId, expanded);
    else setStandaloneSourceExpanded(expanded);
  }, [item.requirementId, onSourceExpandedChange]);

  useEffect(() => {
    if (accordionActive === false) {
      setLayoutOpen(false);
      setMobilePane(null);
    }
  }, [accordionActive]);

  useEffect(() => {
    if (!continuousReading) return;
    const sourceChanged = (event: Event) => {
      const { requirementId, readingKey } = (event as CustomEvent<{ requirementId: string; readingKey?: string }>).detail;
      if (requirementId !== item.requirementId) return;
      setLayoutKey(readingKey ? "careerproof:split:" + readingKey : null);
      if (!readingKey) {
        setPreset("44-56");
        setCustomLeftPct(null);
        setLayoutOpen(false);
      }
    };
    window.addEventListener("careerproof:source-open", sourceChanged);
    return () => window.removeEventListener("careerproof:source-open", sourceChanged);
  }, [continuousReading, item.requirementId]);

  useEffect(() => {
    if (!layoutKey || narrowReading || !sourceExpanded || accordionActive === false) return;
    let saved: string | null;
    try {
      saved = window.sessionStorage.getItem(layoutKey);
    } catch { return; } // With blocked storage, retain the user's in-page layout.
    const left = Number(saved);
    const custom = Number.isInteger(left) && left >= 30 && left <= 70 ? left : null;
    setPreset(saved === "35-65" ? "35-65" : "44-56");
    setCustomLeftPct(custom);
    setLayoutOpen(saved === "35-65" || saved === "44-56" || custom !== null);
  }, [accordionActive, layoutKey, narrowReading, sourceExpanded]);

  function rememberSplit(value: WorkbenchPreset | number | null) {
    if (!layoutKey || narrowReading) return;
    try {
      if (value === null || value === "100-0") window.sessionStorage.removeItem(layoutKey);
      else window.sessionStorage.setItem(layoutKey, String(value));
    } catch { /* A blocked store should not prevent resizing the reader. */ }
  }

  useEffect(() => {
    if (typeof window === "undefined" || !hasInteractiveWorkbench) return;
    const onHash = () => {
      const anchor = reportAnchorId(window.location.hash);
      if (anchor && item.evidenceList.some((source, index) => sourceLocationId(item.requirementId, source, index) === anchor)) {
        setSourceExpanded(true);
      }
    };
    const onReveal = (event: Event) => {
      const detail = (event as CustomEvent<{ requirementId?: string }>).detail;
      if (detail?.requirementId && detail.requirementId !== item.requirementId) return;
      setSourceExpanded(true);
      setPreset(prev => (prev === "100-0" ? "44-56" : prev));
      setMobilePane(previous => narrowReading && previous === null ? null : "source");
    };
    const onReturn = (event: Event) => {
      const detail = (event as CustomEvent<{ requirementId?: string }>).detail;
      if (detail?.requirementId && detail.requirementId !== item.requirementId) return;
      if (inAccordion && narrowReading && containerRef.current?.dataset.mobilePane === "source") setSourceExpanded(false);
      setMobilePane(previous => narrowReading && previous === null ? null : "report");
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    window.addEventListener("careerproof:workbench-reveal-source", onReveal);
    window.addEventListener("careerproof:workbench-return-requirement", onReturn);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("careerproof:workbench-reveal-source", onReveal);
      window.removeEventListener("careerproof:workbench-return-requirement", onReturn);
    };
  }, [item, narrowReading, setSourceExpanded, inAccordion, hasInteractiveWorkbench]);

  const selectPreset = (next: WorkbenchPreset) => {
    if (next !== "100-0" || accordion) setSourceExpanded(next !== "100-0");
    setPreset(next);
    setCustomLeftPct(null);
    rememberSplit(next);
  };

  // The narrow controls follow the panes they show and hide.
  const keepControlInPlace = (control: HTMLElement | null) => {
    if (!narrowReading || !control || document.activeElement !== control) return;
    const previousTop = control.getBoundingClientRect().top;
    requestAnimationFrame(() => {
      if (document.activeElement === control) {
        window.scrollBy({ top: control.getBoundingClientRect().top - previousTop, behavior: "instant" });
      }
    });
  };
  const selectMobilePane = (pane: WorkbenchMobilePane, button: HTMLButtonElement) => {
    keepControlInPlace(button);
    if (pane === "source" || accordion) setSourceExpanded(pane === "source");
    setMobilePane(pane);
  };

  const handleResizerPointerDown = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0 || preset === "100-0") return;
    const container = containerRef.current;
    if (!container) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const updateFromClientX = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const raw = Math.round(((clientX - rect.left) / rect.width) * 100);
      const left = Math.max(30, Math.min(70, raw));
      setCustomLeftPct(left);
      rememberSplit(left);
    };
    updateFromClientX(event.clientX);
    const onMove = (moveEvent: PointerEvent) => updateFromClientX(moveEvent.clientX);
    const onUp = (upEvent: PointerEvent) => {
      target.releasePointerCapture?.(upEvent.pointerId);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    const step = event.key === "ArrowLeft" ? -5 : event.key === "ArrowRight" ? 5 : 0;
    const next = event.key === "Home" ? 30 : event.key === "End" ? 70 : step ? leftFr + step : null;
    if (next === null) return;
    event.preventDefault();
    const left = Math.max(30, Math.min(70, next));
    setCustomLeftPct(left);
    rememberSplit(left);
  };

  const tone = reportStatusTone(item);
  const supported = tone === "supported";
  const actionable = tone === "gap";
  const status = effectiveReportStatus(item);
  const guidance = actionable ? followUpGuidance(report, item, continuousReading) : null;
  const savedConclusion = guidance?.gap ?? (continuousReading
    ? applicantGuidance(requirementConclusion(item, false))
    : requirementConclusion(item, !supported));
  // Do not replace an absent suggestion with generic instructions. Keep real
  // task details and source links even when the reminder itself is redundant.
  const explanation = explanationVisible ? item.aiExplanation : null;
  const shown = [explanation, brief?.finding, brief?.question, brief?.action];
  const conclusion = continuousReading ? additionalReportText(savedConclusion, ...shown) : savedConclusion;
  const specificConclusion = specificAdvice(conclusion, explanation);
  const savedAction = guidance?.action?.source === "ai_suggestion" && !explanationVisible
    ? null : [guidance?.text?.advice, explanationVisible ? guidance?.plan?.deliverable : null]
      .map(value => continuousReading ? additionalReportText(value, ...shown, conclusion) : value)
      .find(value => specificAdvice(value, explanation, conclusion));
  const gapIsAction = continuousReading && actionable && !savedAction && specificConclusion
    && /^(?:请|建议|核对|补充|添加|提供|上传|提交)/.test(conclusion);
  const nextAction = gapIsAction ? conclusion : savedAction;
  const showConclusion = (actionable || !explanationVisible) && (continuousReading ? specificConclusion && !repeatsRequestedMaterial(conclusion, nextAction)
    : Boolean(conclusion) && conclusion !== "核对候选与要求的对应关系，补充直接相关的材料或经校验的 AI 引用解释。");
  const leftFr = customLeftPct !== null ? customLeftPct : preset === "35-65" ? 35 : 44;
  const rightFr = 100 - leftFr;
  const useSplitControls = hasInteractiveWorkbench && (!continuousReading || (layoutOpen && (!narrowReading || mobilePane !== null)));
  const hasSourceToggle = continuousReading && hasInteractiveWorkbench && !useSplitControls;
  const showSource = accordion && hasInteractiveWorkbench ? sourceExpanded : !hasSourceToggle || sourceExpanded;
  const activeMobilePane = mobilePane ?? (narrowReading ? null : "report");
  const workbenchStyle = useSplitControls && preset !== "100-0"
    ? ({ "--workbench-left-fr": `${leftFr}fr`, "--workbench-right-fr": `${rightFr}fr` } as React.CSSProperties)
    : undefined;

  const layoutControls = <>
      <div className="workbench-preset-bar" role="toolbar" aria-label="审阅台分栏比例">
        <span className="workbench-preset-caption">双域审阅比例</span>
        <div className="workbench-preset-buttons">
          {WORKBENCH_PRESETS.map(option => (
            <button
              key={option.key}
              type="button"
              data-preset-option={option.key}
              aria-pressed={preset === option.key && customLeftPct === null}
              className="workbench-preset-btn"
              onClick={() => selectPreset(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
        {customLeftPct !== null && preset !== "100-0" && (
          <span className="workbench-custom-ratio" data-tabular>已调为 {leftFr}:{rightFr}</span>
        )}
      </div>
      <fieldset className="workbench-mobile-switch min-w-0" aria-label="窄屏视图切换">
        <button
          type="button"
          data-mobile-tab="report"
          aria-pressed={activeMobilePane === "report"}
          className="workbench-mobile-btn"
          onClick={event => selectMobilePane("report", event.currentTarget)}
        >
          报告正文
        </button>
        <button
          type="button"
          data-mobile-tab="source"
          aria-pressed={activeMobilePane === "source"}
          className="workbench-mobile-btn"
          onClick={event => selectMobilePane("source", event.currentTarget)}
        >
          源码证据（{item.evidenceList.length}）
        </button>
      </fieldset>
    </>;
  const layout = hasInteractiveWorkbench && (continuousReading
    ? <details className="report-reading-layout" open={layoutOpen} onToggle={event => {
      const open = event.currentTarget.open;
      if (open !== layoutOpen) rememberSplit(open ? customLeftPct ?? preset : null);
      if (!open && mobilePane !== null) keepControlInPlace(event.currentTarget.querySelector("summary"));
      if (narrowReading) setMobilePane(null);
      if (accordion && open && !narrowReading && preset !== "100-0") setSourceExpanded(true);
      setLayoutOpen(open);
    }}>
      <summary>阅读布局</summary>
      {layoutControls}
    </details>
    : layoutControls);
  const reasoning = <>
    {explanationPanel && <div className="requirement-explanation">{explanationPanel}</div>}
    {showConclusion && !gapIsAction && <div className={actionable ? "report-current-gap" : undefined}><h4 className="text-base font-semibold text-slate-900">{supported ? "判断依据" : actionable ? "当前缺口" : "当前需核对"}</h4>
      <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 text-slate-700">{conclusion}</p>
    </div>}
    {continuousReading && nextAction && <div className="report-next-action">
      <h4>下一步</h4>
      <p className="break-words">{nextAction}</p>
    </div>}
  </>;
  return <section
    ref={containerRef}
    data-continuous={continuousReading && !useSplitControls ? true : undefined}
    data-pane-preset={useSplitControls ? preset : undefined}
    data-mobile-pane={useSplitControls ? activeMobilePane : undefined}
    style={workbenchStyle}
    className={`requirement-document ${supported ? "requirement-with-source" : ""} ${item.evidenceList.length ? "requirement-has-sources" : ""}`}
    aria-label={`${item.skill}的判断与来源`}
  >
    {!narrowReading && !continuousReading && layout}
    <div className="requirement-reading-copy min-w-0 space-y-4">
    {brief ? <>
      <dl className="applicant-facts">
        <div><dt>从代码能看出</dt><dd>{brief.finding}</dd></div>
        {brief.question && <div><dt>还要确认</dt><dd>{brief.question}</dd></div>}
        {brief.action && <div><dt>怎么补</dt><dd>{brief.action}</dd></div>}
      </dl>
      {(explanationVisible || nextAction || (showConclusion && !gapIsAction)) && <details className="applicant-explanation">
        <summary>{detailLabel}</summary>
        {reasoning}
      </details>}
    </> : reasoning}
    {!continuousReading && status === "unsupported" && <p className="text-sm leading-6 text-slate-700">暂未自动识别，请人工核对岗位要求和已保存材料。</p>}
    {!continuousReading && !report.aiFallbackUsed && item.aiStatus && !["validated", "not_used", "not_requested", "rules_only", "skipped"].includes(item.aiStatus) && <p className="text-sm leading-6 text-amber-900">本项未采用 AI 解释。</p>}
    {continuousReading && !item.evidenceList.length && <div id={sourceContextId} className="requirement-source-context min-w-0">{sourcePanel}</div>}
    {sourceLinks}
    {showSource && evidenceVerification}
    {hasSourceToggle && (
      <div className="flex flex-wrap items-center gap-2" hidden={!showSource && Boolean(sourceLinks)}>
        <button
          type="button"
          className="report-source-toggle"
          aria-expanded={showSource}
          aria-controls={sourceContextId}
          onClick={() => setSourceExpanded(!showSource)}
        >
          {showSource ? "收起代码原文" : `查看代码原文（${item.evidenceList.length}）`}
        </button>
      </div>
    )}
    </div>
    {useSplitControls && preset !== "100-0" && (
      <hr
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="拖动调整报告与源码分栏比例"
        aria-valuemin={30}
        aria-valuemax={70}
        aria-valuenow={leftFr}
        className="workbench-resizer h-auto border-0"
        onPointerDown={handleResizerPointerDown}
        onKeyDown={handleResizerKeyDown}
      />
    )}
    {sourcePanel && (!continuousReading || item.evidenceList.length > 0) && <div id={sourceContextId} className="requirement-source-context min-w-0" hidden={!showSource}>{sourcePanel}</div>}
    {(narrowReading || continuousReading) && (showSource || layoutOpen || !sourceLinks) && layout}
  </section>;
}
