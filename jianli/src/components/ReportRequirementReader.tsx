"use client";

import { Children, createContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { ReportItem } from "@/lib/api/domain";
import { navigateEvidenceFragment } from "@/lib/evidence-anchor";
import { initialReportRequirement, reportAnchorId, reportEntryRequirement, requirementForReportAnchor } from "@/lib/report-reader";
import { effectiveReportStatus, evidenceWorkspace, nextReportGap, reportStatusTone } from "@/lib/evidence-workspace";
import { COMPLETE_REQUIREMENT_LIST, filterForRequirement, initialWorkspaceFilter, requirementEntries, workspaceRequirements, workspaceStatusLabel, type WorkspaceFilter } from "@/lib/report-workspace";
import { reportRequirementLabels } from "@/lib/skill-radar";

type ReaderEntry = { selected: string | null; anchor: string | null; revision: number; filter: WorkspaceFilter };

const HOVER_BROWSE_DELAY_MS = 90;

/** Keep a partial match distinct from a missing reference in the applicant's list. */
export function applicantStatusLabel(item: ReportItem) {
  const status = effectiveReportStatus(item);
  if (status === "partial") return "部分支持";
  if (status === "gap") return "证据不足";
  if (status === "unsupported") return "暂未自动识别";
  return workspaceStatusLabel(item);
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

type JobComparison = {
  anchor: string | null;
  advice: ReactNode;
  highlight: string | null;
  onHighlight: (id: string | null) => void;
};

function shortStatus(item: ReportItem) {
  switch (effectiveReportStatus(item)) {
    case "supported": return "有依据";
    case "claimed_only": return "简历提及";
    case "gap": return "待佐证";
    case "rejected": case "corrected": return "需复核";
    default: return applicantStatusLabel(item);
  }
}

/** Keep every citation mounted. A section link temporarily leaves the dialog,
 * and Back from a file returns to the exact source link in the same article. */
function RequirementDialog({ selected, anchor, onDismiss, children }: {
  anchor: string | null;
  selected?: ReportItem; onDismiss: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const inComparison = !anchor || anchor === "report-matching" || dialog.contains(document.getElementById(anchor));
    if (!selected || !inComparison) {
      if (dialog.open) dialog.close();
      return;
    }
    if (!dialog.open) {
      dialog.showModal();
      dialog.scrollTop = 0;
    }
  }, [selected, anchor]);
  return <dialog ref={ref} className="job-requirement-dialog report-accordion" aria-labelledby="job-detail-heading"
    onCancel={event => { event.preventDefault(); onDismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) onDismiss(); }}>
    <div>
      <header>
        <h2 id="job-detail-heading">{selected?.skill || "岗位要求"}</h2>
        <button type="button" aria-label="关闭要求详情" onClick={onDismiss}>×</button>
      </header>
      {children}
    </div>
  </dialog>;
}

/** All saved articles remain mounted, including their source anchors and private drafts.
 * When the report workspace owns the current requirement (selectedRequirementId is
 * defined) this reader mirrors it and never writes a second copy back. Without a
 * parent it keeps the standalone hash navigation used by the reader's own tests. */
export default function ReportRequirementReader({
  items, children, overview, footer, comparison, selectedRequirementId, onRequirementChange, filter: sharedFilter, onFilterChange,
  hoverBrowseUnlocked = false, onRequirementHover, openSourceRequirementId = null, onSourceExpandedChange, bonusIds,
}: {
  items: ReportItem[]; children: ReactNode; overview?: ReactNode; footer?: ReactNode; comparison?: JobComparison;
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
  const filterDetails = useRef<HTMLDetailsElement>(null);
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
    { key: "supported", label: "材料里有依据", count: state.supported.length },
    { key: "gaps", label: "待补充或简历写过", count: state.gaps.length },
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
  const closeFilterMenu = () => {
    if (!filterDetails.current?.open) return;
    filterDetails.current.open = false;
    filterDetails.current.querySelector("summary")?.focus();
  };
  const returnToFilter = () => {
    cancelHoverBrowse();
    setHoveredRequirement(null);
    onRequirementChange?.(null);
    (firstMatch.current ?? filterDetails.current?.querySelector("summary"))?.focus();
  };
  const changeFilter = (filter: WorkspaceFilter) => {
    cancelHoverBrowse();
    setHoveredRequirement(null);
    closeFilterMenu();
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
      // Keyboard focus in the detail owns that row, even when the mouse
      // crosses another title while moving toward a source or a link.
      if (activeBody?.contains(document.activeElement)) return;
      const precedingBody = activeRow && (activeRow.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) ? activeBody : null;
      hoverTarget.current = { id, row, top: row.getBoundingClientRect().top, precedingBody };
      if (preview && activeRow?.contains(document.activeElement)) {
        row.querySelector<HTMLButtonElement>(".report-accordion-trigger")?.focus({ preventScroll: true });
      }
      onRequirementHover(id);
    }, HOVER_BROWSE_DELAY_MS);
    pendingHover.current = { row, timer };
  };
  // A small report only needs controls for distinct, nonempty subsets.
  const compact = comparison && items.length <= COMPLETE_REQUIREMENT_LIST;
  const secondaryFilters = compact ? filters.filter(option => {
    if (option.key === "all" || option.key === "gaps") return false;
    if (option.key === filter) return true;
    if (option.count === 0 || option.count === items.length) return false;
    return option.key !== "priority" || (state.gaps.length > 0 && state.other.length > 0);
  }) : filters;
  const filterButtons = <div className="report-index-filters" role="group" aria-label="按已保存的材料支持状态筛选">
        {secondaryFilters.map(option => <button key={option.key} type="button" aria-pressed={filter === option.key} data-status={option.key}
          onClick={() => changeFilter(option.key)} className={filter === option.key ? "is-active" : ""}>
          {option.label} <strong>{option.count}</strong>
        </button>)}
      </div>;
  const currentFilter = filters.find(option => option.key === filter);
  // Long lists keep their authored numbers while required items read before bonus.
  const entries = requirementEntries(items, bonusIds);
  const firstVisible = entries.find(entry => visible.includes(entry.item))?.item;
  const hiddenCount = items.length - visible.length - (preview ? 1 : 0);
  const revealAll = items.length > COMPLETE_REQUIREMENT_LIST && filter !== "all" && hiddenCount > 0
    ? <p className="report-accordion-more">
      <button type="button" className="btn-secondary" onClick={() => changeFilter("all")}>
        另有 {hiddenCount} 项未显示，显示全部 {items.length} 项要求
      </button>
    </p> : null;
  if (comparison) {
    const { highlight, onHighlight, advice } = comparison;
    const counts = new Map<string, number>();
    for (const item of visible) {
      const label = shortStatus(item);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const hasChart = items.length >= 3 && items.length <= 12;
    const current = items.find(item => item.requirementId === selected);
    return <>
      <section id="evidence-workspace-title" className="job-comparison" aria-labelledby="report-requirement-heading">
        <header>
          <div className="job-advice"><h2 id="report-requirement-heading">岗位要求</h2><span>点选查看依据</span>{advice}</div>
          <div role="group" aria-label="筛选岗位要求">
            <button type="button" data-status="all" aria-pressed={filter === "all"} onClick={() => changeFilter("all")}>全部 {items.length}</button>
            <button type="button" data-status="gaps" aria-pressed={filter === "gaps"} onClick={() => changeFilter("gaps")}>待完善 {state.gaps.length}</button>
          </div>
        </header>
        <div className="job-comparison-body" data-chart={hasChart}>
          {hasChart && overview}
          <div className="job-requirements">
            <div className="job-counts">
              <span role="status">{Array.from(counts, ([label, count]) => `${count} 项${label}`).join("　·　") || "0 项"}</span>
              {secondaryFilters.length > 0 && <details ref={filterDetails} onKeyDown={event => { if (event.key === "Escape") closeFilterMenu(); }}>
                <summary>{filter !== "all" && filter !== "gaps" ? currentFilter?.label : compact ?
                  <span className="job-filter-icon" title="更多筛选">
                    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                      <path d="M2 5h16M5 10h10M8 15h4" />
                    </svg>
                    <span className="sr-only">更多筛选</span>
                  </span> : "更多筛选"}</summary>
                {filterButtons}
              </details>}
            </div>
            {!visible.length && <p className="report-index-empty">当前没有这类要求。<button type="button" className="btn-secondary" onClick={() => changeFilter("all")}>查看全部要求</button></p>}
            <ul>{entries.filter(({ item }) => visible.includes(item)).map(({ item }) => {
              const id = item.requirementId;
              const skill = item.skill || labels.get(id)?.chart;
              return <li key={id}>
                <button type="button" className="job-requirement" data-highlight={highlight === id || undefined}
                  aria-haspopup="dialog" onClick={() => onRequirementChange?.(id)}
                  onPointerEnter={() => onHighlight(id)} onPointerLeave={() => onHighlight(null)}
                  onFocus={() => onHighlight(id)} onBlur={() => onHighlight(null)}>
                  <strong>{skill}{bonusIds?.has(id) && <small>加分项</small>}</strong>
                  <span>{skill !== item.requirementTitle && item.requirementTitle}</span>
                  <span data-verdict={effectiveReportStatus(item)}>{shortStatus(item)}</span>
                  <span aria-hidden="true">›</span>
                </button>
              </li>;
            })}</ul>
          </div>
          {!hasChart && overview}
        </div>
      </section>
      <RequirementDialog anchor={comparison.anchor} selected={current} onDismiss={() => onRequirementChange?.(null)}>
        {items.map(({ requirementId: id }, index) => <div key={id} hidden={id !== selected}>
          <RequirementAccordionContext.Provider value={{ active: selected === id, sourceExpanded: openSourceRequirementId === id, onSourceExpandedChange }}>
            {articles[index]}
          </RequirementAccordionContext.Provider>
        </div>)}
      </RequirementDialog>
      {footer}
    </>;
  }
  if (overview) return <section id="evidence-workspace-title" aria-labelledby="report-requirement-heading" className="report-reading-desk min-w-0 scroll-mt-24"
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (filterDetails.current?.open) closeFilterMenu();
      else if (preview) returnToFilter();
      else return;
      event.preventDefault();
    }}>
    <div className="report-accordion min-w-0">
      <div className="report-accordion-heading">
        <h2 id="report-requirement-heading">岗位要求与证据 <span>{filter === "all" ? `共 ${items.length} 项` : `筛选 ${visible.length} / ${items.length}`}</span></h2>
        <details ref={filterDetails} className="report-accordion-filter">
          <summary>{filter === "all" ? "筛选要求" : `${currentFilter?.label} · ${currentFilter?.count}`}</summary>
          {filterButtons}
        </details>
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
