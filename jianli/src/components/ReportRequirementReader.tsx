"use client";

import { Children, createContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { MatchReport, ReportItem } from "@/lib/api/domain";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { initialReportRequirement, reportAnchorId, reportEntryRequirement, requirementForReportAnchor } from "@/lib/report-reader";
import { effectiveReportStatus, evidenceWorkspace, nextReportGap, reportStatusTone } from "@/lib/evidence-workspace";
import { COMPLETE_REQUIREMENT_LIST, filterForRequirement, initialWorkspaceFilter, requirementEntries, workspaceRequirements, workspaceStatusLabel, type WorkspaceFilter } from "@/lib/report-workspace";
import { reportRequirementLabels } from "@/lib/skill-radar";

import EvidenceLink from "./EvidenceLink";
import { followUpGuidance, verifiedItemAdvice } from "@/lib/report-follow-up";

type ReaderEntry = { selected: string | null; anchor: string | null; revision: number; filter: WorkspaceFilter };

const HOVER_BROWSE_DELAY_MS = 90;

/** Keep a partial match distinct from a missing reference in the applicant's list. */
export function applicantStatusLabel(item: ReportItem) {
  const status = effectiveReportStatus(item);
  if (status === "partial") return "部分支持";
  if (status === "gap") return "证据不足";
  if (status === "unsupported") return "未评估";
  return workspaceStatusLabel(item);
}

function briefInstruction(text?: string | null) {
  const value = text?.trim();
  return value && value.length <= 48 && !/[\r\n`{}]|[a-f\d]{8}-[a-f\d-]{27}|(?:\.py|\.sql|\.tsx?)\b/i.test(value) ? value : null;
}

function FirstStep({ report, item }: { report: MatchReport; item: ReportItem }) {
  const { action, plan } = followUpGuidance(report, item);
  const verified = verifiedItemAdvice(report, item);
  const aiText = verified && (plan?.deliverable || verified.suggestion);
  const saved = action?.source !== "ai_suggestion" ? action?.action : null;
  const short = briefInstruction(aiText) || briefInstruction(saved);
  const fromAI = Boolean(short && short === aiText?.trim());
  const subject = item.skill || item.requirementTitle;
  return <div className="report-first-step">
    <span><strong>先补 {subject}</strong>
      {short && short !== subject && <span>{fromAI ? "AI 建议 · " : ""}{short}</span>}
    </span>
    <EvidenceLink className="report-first-action" targetId={`supplement-${item.requirementId}`}>去补证 →</EvidenceLink>
  </div>;
}

function accordionHeightTransition(body: Element | null) {
  return body?.getAnimations().find(animation =>
    "transitionProperty" in animation && animation.transitionProperty === "grid-template-rows");
}

export const RequirementAccordionContext = createContext<{
  active: boolean;
  sourceExpanded: boolean;
  onSourceExpandedChange?: (id: string, expanded: boolean) => void;
} | null>(null);

/** All saved articles remain mounted, including their source anchors and private drafts.
 * When the report workspace owns the current requirement (selectedRequirementId is
 * defined) this reader mirrors it and never writes a second copy back. Without a
 * parent it keeps the standalone hash navigation used by the reader's own tests. */
export default function ReportRequirementReader({
  items, report, children, overview, footer, selectedRequirementId, onRequirementChange, filter: sharedFilter, onFilterChange,
  hoverBrowseUnlocked = false, onRequirementHover, openSourceRequirementId = null, onSourceExpandedChange, bonusIds,
}: {
  items: ReportItem[]; report?: MatchReport; children: ReactNode; overview?: ReactNode; footer?: ReactNode;
  selectedRequirementId?: string | null;
  onRequirementChange?: (id: string | null) => void;
  filter?: WorkspaceFilter;
  onFilterChange?: (filter: WorkspaceFilter) => void;
  hoverBrowseUnlocked?: boolean;
  onRequirementHover?: (id: string) => void;
  openSourceRequirementId?: string | null;
  onSourceExpandedChange?: (id: string, expanded: boolean) => void;
  /** Requirement ids the job marks as bonus; everything else stays required. */
  bonusIds?: ReadonlySet<string>;
}) {
  const [entry, setEntry] = useState<ReaderEntry>(() => ({
    selected: initialReportRequirement(items), anchor: null, revision: 0,
    filter: items.length <= 8 ? "all" : initialWorkspaceFilter(items),
  }));
  const [hoveredRequirement, setHoveredRequirement] = useState<string | null>(null);
  const [visibleSourceId, setVisibleSourceId] = useState(openSourceRequirementId);
  const allFilter = useRef<HTMLButtonElement>(null);
  const firstMatch = useRef<HTMLButtonElement>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const pendingHover = useRef<{ row: HTMLLIElement; timer: ReturnType<typeof setTimeout> } | null>(null);
  const hoverTarget = useRef<{ id: string; row: HTMLLIElement; top: number; precedingBody: Element | null } | null>(null);
  const controlled = selectedRequirementId !== undefined;
  const selected = controlled ? selectedRequirementId : entry.selected;
  const sourceLocked = openSourceRequirementId !== null && openSourceRequirementId === selected;
  const canBrowse = hoverBrowseUnlocked && selected !== null;
  const filter = sharedFilter ?? entry.filter;

  // Standalone rendering keeps hash/back-forward/link selection. The product report
  // supplies a controlled id and owns these listeners once.
  useEffect(() => {
    if (controlled) return;
    const select = (hash: string, search = "") => {
      const next = reportEntryRequirement(items, hash, search);
      if (!next) return false;
      const anchor = reportAnchorId(hash);
      setEntry(previous => ({ filter: filterForRequirement(items, previous.filter, next), selected: next, anchor: requirementForReportAnchor(items, anchor) ? anchor : null, revision: previous.revision + 1 }));
      return true;
    };
    const fromLocation = () => {
      const { hash, search } = window.location;
      if (select(hash, search)) return;
      if (!hash && !new URLSearchParams(search).get("enterpriseReply")) {
        setEntry(previous => ({ selected: initialReportRequirement(items), filter: items.length <= 8 ? "all" : initialWorkspaceFilter(items), anchor: null, revision: previous.revision + 1 }));
      }
    };
    const fromLink = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const href = link?.getAttribute("href");
      // Capture the original destination: selecting can rerender index links
      // before the browser reads their default-action href.
      if (href?.startsWith("#") && reportEntryRequirement(items, href)) {
        event.preventDefault();
        navigateEvidenceFragment(href);
        select(href);
      }
    };
    const fromFilter = (event: Event) => {
      const next = (event as CustomEvent<{ filter?: WorkspaceFilter }>).detail?.filter;
      if (!next) return;
      const list = workspaceRequirements(items, next);
      const first = list[0]?.requirementId ?? null;
      setEntry(previous => ({ ...previous, filter: next, selected: first, anchor: null, revision: previous.revision + 1 }));
      if (first) window.history.replaceState(null, "", `#requirement-${first}`);
    };
    fromLocation();
    window.addEventListener("hashchange", fromLocation);
    window.addEventListener("popstate", fromLocation);
    document.addEventListener("click", fromLink, true);
    window.addEventListener("careerproof:filter-requirements", fromFilter);
    return () => {
      window.removeEventListener("hashchange", fromLocation);
      window.removeEventListener("popstate", fromLocation);
      document.removeEventListener("click", fromLink, true);
      window.removeEventListener("careerproof:filter-requirements", fromFilter);
    };
  }, [items, controlled]);

  // A deep link may point outside the active filter. Only the filter adapts; the
  // parent remains the single owner of the requirement itself.
  useEffect(() => {
    if (sharedFilter !== undefined || !controlled || !selected) return;
    if (workspaceRequirements(items, entry.filter).some(item => item.requirementId === selected)) return;
    setEntry(previous => ({ ...previous, filter: filterForRequirement(items, previous.filter, selected), anchor: null, revision: previous.revision + 1 }));
  }, [controlled, selected, items, entry.filter, sharedFilter]);

  // Standalone readers still report their selection; controlled use has no loop.
  useEffect(() => { if (!controlled) onRequirementChange?.(entry.selected); }, [controlled, entry.selected, onRequirementChange]);

  useLayoutEffect(() => {
    if (visibleSourceId === openSourceRequirementId) return;
    if (!visibleSourceId || openSourceRequirementId || visibleSourceId === selected) {
      setVisibleSourceId(openSourceRequirementId);
      return;
    }
    // The closing body is already inert. Keep its full height and code visible
    // until the grid has finished shrinking, including on interrupted closes.
    const transition = accordionHeightTransition(document.getElementById(`report-accordion-body-${visibleSourceId}`));
    if (!transition) {
      setVisibleSourceId(null);
      return;
    }
    let current = true;
    const finish = () => { if (current) setVisibleSourceId(null); };
    void transition.finished.then(finish, finish);
    return () => { current = false; };
  }, [openSourceRequirementId, selected, visibleSourceId]);

  useLayoutEffect(() => () => {
    if (pendingHover.current) clearTimeout(pendingHover.current.timer);
    pendingHover.current = null;
  }, [canBrowse, sourceLocked, selected, filter]);

  useLayoutEffect(() => {
    const target = hoverTarget.current;
    hoverTarget.current = null;
    if (!target || target.id !== selected) return;
    const { row, precedingBody } = target;
    const holdRowPosition = () => {
      if (!row.isConnected || !row.getClientRects().length) return;
      const top = row.getBoundingClientRect().top - target.top;
      if (Math.abs(top) >= 1) window.scrollBy({ top, behavior: "instant" });
    };
    holdRowPosition();
    const transition = accordionHeightTransition(precedingBody);
    if (!precedingBody || !transition) return;

    // The previous body shrinks over several frames. Keep the stationary row
    // under the mouse without fighting scrolling initiated by the reader.
    const observer = new ResizeObserver(holdRowPosition);
    let watching = true;
    const stop = () => {
      watching = false;
      observer.disconnect();
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
    };
    observer.observe(precedingBody);
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    void transition.finished.then(() => {
      if (watching) holdRowPosition();
      stop();
    }, stop);
    return stop;
  }, [selected]);

  const articles = Children.toArray(children);
  if (!items.length) return <><section className="panel text-sm text-slate-600">本报告尚无逐项要求，请核对处理记录。</section>{footer}</>;
  const state = evidenceWorkspace(items);
  const visible = workspaceRequirements(items, filter);
  const preview = overview && selected && !visible.some(item => item.requirementId === selected)
    ? items.find(item => item.requirementId === selected) : undefined;
  const labels = reportRequirementLabels(items);
  const nextGap = nextReportGap(state.gaps, selected);
  const filters: { key: WorkspaceFilter; label: string; count: number }[] = [
    { key: "priority", label: "优先处理", count: state.priorities.length + state.other.length },
    { key: "all", label: "全部要求", count: items.length },
    { key: "supported", label: "有证据支持", count: state.supported.length },
    { key: "gaps", label: "待补或仅声明", count: state.gaps.length },
    { key: "other", label: "未覆盖或需复核", count: state.other.length },
  ];
  const selectRequirement = (event: ReactMouseEvent<HTMLAnchorElement>, requirementId: string) => {
    if (!controlled || !onRequirementChange || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onRequirementChange(requirementId);
  };
  const cancelHoverBrowse = () => {
    if (pendingHover.current) clearTimeout(pendingHover.current.timer);
    pendingHover.current = null;
  };
  const returnToFilter = () => {
    cancelHoverBrowse();
    setHoveredRequirement(null);
    onRequirementChange?.(null);
    (firstMatch.current ?? allFilter.current)?.focus();
  };
  const changeFilter = (filter: WorkspaceFilter) => {
    cancelHoverBrowse();
    setHoveredRequirement(null);
    if (onFilterChange) { onFilterChange(filter); return; }
    const list = workspaceRequirements(items, filter);
    const next = list.some(item => item.requirementId === selected) ? selected : list[0]?.requirementId ?? null;
    setEntry(previous => ({ ...previous, filter, selected: next, anchor: null, revision: previous.revision + 1 }));
    if (controlled) {
      onRequirementChange?.(next);
      // A zero-result filter must clear the old requirement, radar highlight and
      // source instead of leaving the previous article visible.
      window.history.pushState(window.history.state, "", next ? `#requirement-${next}` : "#report-matching");
    } else if (next && next !== selected) {
      window.history.pushState(null, "", `#requirement-${next}`);
    }
  };
  const browseRequirement = (event: ReactPointerEvent<HTMLLIElement>, id: string) => {
    if (event.pointerType !== "mouse") return;
    const { clientX: x, clientY: y } = event;
    const previous = lastPointer.current;
    lastPointer.current = { x, y };
    // Collapsing the previous row can move another row under the stationary pointer.
    if (previous?.x === x && previous?.y === y) return;
    if (event.buttons !== 0 || !canBrowse || sourceLocked || selected === id || !onRequirementHover) return;
    const row = event.currentTarget;
    if (pendingHover.current?.row === row) return;
    cancelHoverBrowse();
    // Allow the pointer to cross neighboring titles without opening each one.
    const timer = setTimeout(() => {
      pendingHover.current = null;
      const point = lastPointer.current;
      if (!point || !row.contains(document.elementFromPoint(point.x, point.y))) return;
      const activeRow = row.parentElement?.querySelector('.report-accordion-item[data-expanded="true"]');
      const activeBody = activeRow?.querySelector(".report-accordion-body") ?? null;
      const precedingBody = activeRow && (activeRow.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) ? activeBody : null;
      hoverTarget.current = { id, row, top: row.getBoundingClientRect().top, precedingBody };
      if (activeBody?.contains(document.activeElement) || (preview && activeRow?.contains(document.activeElement))) {
        row.querySelector<HTMLButtonElement>(".report-accordion-trigger")?.focus({ preventScroll: true });
      }
      onRequirementHover(id);
    }, HOVER_BROWSE_DELAY_MS);
    pendingHover.current = { row, timer };
  };
  const filterButtons = <div className="report-index-filters" role="group" aria-label="按已保存的材料支持状态筛选">
        {filters.map(option => <button key={option.key} type="button" aria-pressed={filter === option.key} data-status={option.key}
          onClick={() => changeFilter(option.key)} className={filter === option.key ? "is-active" : ""}>
          {option.label} <strong>{option.count}</strong>
        </button>)}
      </div>;
  // The figures double as filters. The counts always describe the saved
  // report, while the next step only refers to a visible requirement.
  const pending = state.other.filter(item => ["unsupported", "not_evaluated"].includes(effectiveReportStatus(item))).length;
  const otherLabel = pending === state.other.length ? "未评估" : pending ? "未评估或需核对" : "待核对";
  const scan = [
    { key: "all", label: "全部", count: items.length },
    { key: "supported", label: "有证据", count: state.supported.length },
    { key: "gaps", label: "待补证", count: state.gaps.length },
    { key: "other", label: otherLabel, count: state.other.length },
  ] as const;
  const firstGap = state.priorities.find(item => visible.includes(item) && !bonusIds?.has(item.requirementId))
    ?? state.priorities.find(item => visible.includes(item));

  // Long lists keep their authored numbers while required items read before bonus.
  const entries = requirementEntries(items, bonusIds);
  const firstCheck = entries.find(({ item }) => visible.includes(item) && state.other.includes(item))?.item;
  const checkText = report && !firstGap && firstCheck && ["unsupported", "not_evaluated"].includes(effectiveReportStatus(firstCheck))
    ? briefInstruction(verifiedItemAdvice(report, firstCheck)?.suggestion) : null;
  const firstVisible = entries.find(entry => visible.includes(entry.item))?.item;
  const hiddenCount = items.length - visible.length - (preview ? 1 : 0);
  const revealAll = items.length > COMPLETE_REQUIREMENT_LIST && filter !== "all" && hiddenCount > 0
    ? <p className="report-accordion-more">
      <button type="button" className="btn-secondary" onClick={() => changeFilter("all")}>
        另有 {hiddenCount} 项未显示，显示全部 {items.length} 项要求
      </button>
    </p> : null;
  if (overview) return <section id="evidence-workspace-title" aria-labelledby="report-requirement-heading" className="report-reading-desk min-w-0 scroll-mt-24"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (preview) returnToFilter();
      else return;
      event.preventDefault();
    }}>
    <div className="report-accordion min-w-0">
      <div className="report-accordion-heading">
        <h2 id="report-requirement-heading">岗位要求与证据</h2>
        <div className="report-counts" role="group" aria-label="按材料支持情况筛选">
          {scan.filter(option => option.count || filter === option.key).map(({ key, label, count }) =>
            <button key={key} type="button" ref={key === "all" ? allFilter : undefined}
              aria-pressed={filter === key} data-status={key} onClick={() => changeFilter(key)}>
              {label} <strong>{count}</strong>
            </button>)}
          {filter === "priority" && <span>已筛选优先项</span>}
        </div>
        {report && firstGap && <FirstStep report={report} item={firstGap} />}
        {report && !firstGap && firstCheck && <div className="report-first-step">
          <span>{checkText ? <>AI 建议 · {checkText}</>
            : pending === state.other.length ? "未评估的要求需人工核对" : "部分要求仍需核对"}</span>
          <EvidenceLink className="report-first-action" targetId={`requirement-${firstCheck.requirementId}`}>核对第 {String(items.indexOf(firstCheck) + 1).padStart(2, "0")} 项 →</EvidenceLink>
        </div>}
      </div>
      {!preview && visible.length === 0 && <p className="report-index-empty">当前没有这一类要求。<button type="button" className="btn-secondary btn-compact ml-2" onClick={() => changeFilter("all")}>查看全部要求</button></p>}
      <ol className="report-accordion-list" data-hover-browse-unlocked={canBrowse} data-source-locked={sourceLocked}
        onPointerDown={cancelHoverBrowse}
        onPointerLeave={event => {
          if (event.pointerType !== "mouse") return;
          cancelHoverBrowse();
          setHoveredRequirement(null);
          if (lastPointer.current?.x !== event.clientX || lastPointer.current?.y !== event.clientY) lastPointer.current = null;
        }}>
        {entries.map(({ item, index }) => {
          const id = item.requirementId;
          const isExpanded = selected === id;
          const temporary = item === preview;
          const showHint = !canBrowse && !sourceLocked && !isExpanded && hoveredRequirement === id;
          const bodyId = `report-accordion-body-${id}`;
          const status = effectiveReportStatus(item);
          const tone = status === "partial" ? "partial" : status === "claimed_only" ? "claimed" : reportStatusTone(item);
          return <li key={id} className="report-accordion-item" hidden={!temporary && !visible.includes(item)} data-filter-preview={temporary || undefined} data-expanded={isExpanded} data-hover-hint={showHint || undefined} data-tone={tone}
            onMouseEnter={() => {
              if (!canBrowse && !sourceLocked && !isExpanded) setHoveredRequirement(id);
            }}
            onPointerLeave={event => {
              if (event.pointerType !== "mouse") return;
              if (pendingHover.current?.row === event.currentTarget) cancelHoverBrowse();
              setHoveredRequirement(previous => previous === id ? null : previous);
            }}
            onPointerMove={event => browseRequirement(event, id)}>
            {temporary && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-700">
              <span id="report-filter-preview" role="status">第 {String(index + 1).padStart(2, "0")} 项不在当前筛选中，已临时展开。</span>
              <button type="button" className="btn-secondary btn-compact" data-filter-return onClick={returnToFilter}>
                {visible.length ? `回到刚才 ${visible.length} 项` : "返回筛选结果"}
              </button>
            </div>}
            <div className="report-accordion-surface">
              <h3 className="report-accordion-label">
                <button type="button" className="report-accordion-trigger" ref={item === firstVisible ? firstMatch : undefined}
                  aria-describedby={temporary ? "report-filter-preview" : undefined} aria-expanded={isExpanded} aria-controls={bodyId} onClick={() => {
                  setHoveredRequirement(null);
                  if (temporary) returnToFilter();
                  else onRequirementChange?.(isExpanded ? null : id);
                }}>
                  <span className="report-accordion-number" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                  <span className="report-accordion-title">{item.requirementTitle || item.skill}</span>
                  <span className="report-accordion-status">{applicantStatusLabel(item)}</span>
                  <span className="report-accordion-hint" aria-hidden="true">点击查看详情</span>
                  <span className="report-accordion-chevron" aria-hidden="true" />
                </button>
              </h3>
              <div id={bodyId} className="report-accordion-body" data-expanded={isExpanded} inert={!isExpanded}>
                <div className="report-accordion-content">
                  <RequirementAccordionContext.Provider value={{ active: isExpanded, sourceExpanded: visibleSourceId === id, onSourceExpandedChange }}>
                    {articles[index]}
                  </RequirementAccordionContext.Provider>
                </div>
              </div>
            </div>
          </li>;
        })}
      </ol>
      {revealAll}
    </div>
    {overview}
    {footer}
  </section>;
  return <section id="evidence-workspace-title" aria-label="岗位要求与证据" className="report-reading-desk min-w-0 scroll-mt-24">
    <div className="report-requirement-controls min-w-0" role="group" aria-label="要求筛选与选择">
      {filterButtons}
      {visible.length === 0 && <p className="report-index-empty">当前没有这一类要求。<button type="button" className="btn-secondary btn-compact ml-2" onClick={() => changeFilter("all")}>查看全部要求</button></p>}
      {visible.length > 0 && <nav aria-label="报告中的岗位要求" className="report-index-strip min-w-0">
        <ol className="report-index-chips">{visible.map(item => {
          const isSelected = selected === item.requirementId;
          return <li key={item.requirementId} className="min-w-0"><a href={`#requirement-${item.requirementId}`} aria-current={isSelected ? "true" : undefined} title={`${item.requirementTitle} · ${workspaceStatusLabel(item)}`}
            className="report-index-chip" onClick={event => selectRequirement(event, item.requirementId)}>
            <span className={`report-index-dot tone-${reportStatusTone(item)}`} aria-hidden="true" />
            <span className="report-index-chip-name">{labels.get(item.requirementId)?.label}</span>
            <span className="sr-only">，{workspaceStatusLabel(item)}</span>
          </a></li>;
        })}</ol>
      </nav>}
    </div>
    <div className="report-requirement-main min-w-0">
      {items.map((item, index) => <div key={item.requirementId} hidden={selected !== item.requirementId}>{articles[index]}</div>)}
      {visible.length > 0 && nextGap && <aside className="report-next-requirement"><p className="text-sm font-medium text-amber-800">下一项待核对</p><h3 className="mt-1 text-xl font-semibold">{nextGap.requirementTitle}</h3><a href={`#requirement-${nextGap.requirementId}`} className="btn mt-3" onClick={event => {
        selectRequirement(event, nextGap.requirementId);
        if (event.defaultPrevented) requestAnimationFrame(() => {
          const heading = document.getElementById(`requirement-${nextGap.requirementId}`)?.querySelector<HTMLElement>("h3[tabindex]");
          heading?.focus({ preventScroll: true });
          heading?.closest("article")?.scrollIntoView({ block: "start" });
        });
      }}>核对 {nextGap.skill || "这项要求"} →</a></aside>}
    </div>
    {footer}
  </section>;
}
