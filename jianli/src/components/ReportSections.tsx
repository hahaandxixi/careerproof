"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { navigateEvidenceFragment, revealEvidenceAnchor } from "@/lib/evidence-anchor";

type Section = { id: string; label: string; content: ReactNode; defer?: boolean; renderSource?: (anchor: string) => ReactNode };

/** Report-level navigation is independent of requirement selection and source disclosures.
 * Opened panels remain mounted to preserve drafts and file selection.
 * The shared paper header stays outside the hidden sections so all four views retain identity. */
export default function ReportSections({ sections, versions, header }: {
  sections: Section[]; versions?: ReactNode; header?: ReactNode;
}) {
  const [active, setActive] = useState(sections[0].id);
  const [materialSource, setMaterialSource] = useState("");
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const root = useRef<HTMLDivElement>(null);
  const directory = useRef<HTMLElement>(null);
  const sharing = useRef<HTMLDialogElement>(null);
  const sharingOrigin = useRef<string | null>(null);
  const dismissSharing = () => {
    if (sharingOrigin.current !== null) {
      window.history.back();
    } else {
      // A direct link must close onto this report, even when the prior page is elsewhere.
      window.history.replaceState(window.history.state, "", "#" + sections[0].id);
      window.dispatchEvent(new Event("hashchange"));
    }
  };
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const scrollFrame = useRef(0);
  const recoverReadingStart = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    const track = directory.current;
    if (!track) return;
    const syncIndicator = () => {
      const current = track.querySelector<HTMLAnchorElement>(':scope > a[aria-current="location"]');
      if (!current) return;
      track.style.setProperty("--report-section-indicator-width", `${current.offsetWidth}px`);
      track.style.setProperty("--report-section-indicator-x", `${current.offsetLeft}px`);
      track.dataset.indicatorReady = "";
    };
    syncIndicator();

    // An earlier link can shift the current link when its font or width changes.
    const observer = new ResizeObserver(syncIndicator);
    observer.observe(track);
    track.querySelectorAll(":scope > a").forEach(link => observer.observe(link));
    return () => observer.disconnect();
  }, [active, sections.length]);

  useEffect(() => {
    if (sectionsRef.current.some(section => section.id === active && section.defer)) {
      setVisited(previous => previous.has(active) ? previous : new Set([...previous, active]));
    }
  }, [active]);

  useEffect(() => {
    const rootElement = root.current;
    const siteHeader = document.querySelector<HTMLElement>(".site-header");
    if (!rootElement || !siteHeader) return;
    const syncOffset = () => {
      rootElement.style.setProperty(
        "--report-sticky-offset",
        `${Math.ceil(siteHeader.getBoundingClientRect().height + 16)}px`,
      );
    };
    syncOffset();
    window.addEventListener("resize", syncOffset);
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(syncOffset) : null;
    observer?.observe(siteHeader);
    return () => {
      window.removeEventListener("resize", syncOffset);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    const reportRoot = root.current;
    const stickyOffset = () => {
      const measured = root.current
        ? Number.parseFloat(getComputedStyle(root.current).getPropertyValue("--report-sticky-offset"))
        : Number.NaN;
      if (Number.isFinite(measured)) return measured;
      return (document.querySelector<HTMLElement>(".site-header")?.getBoundingClientRect().height ?? 0) + 16;
    };
    const paper = () => reportRoot?.querySelector<HTMLElement>("[data-report-paper]");

    const scrollReadingStart = () => {
      const track = directory.current;
      // The capsule is the reading start on reports with an inline directory.
      const element = track && getComputedStyle(track).position !== "sticky" ? track : paper();
      if (!element) return;
      const offset = stickyOffset();
      const top = element.getBoundingClientRect().top;
      // Keep the existing position if the beginning is already visible.
      if (top >= offset - 1) return;
      const y = Math.max(0, window.scrollY + top - offset);
      window.scrollTo({ top: y, behavior: "auto" });
    };
    recoverReadingStart.current = scrollReadingStart;

    const focusTarget = (target: HTMLElement) => {
      const heading = target.id.startsWith("requirement-")
        ? target.querySelector<HTMLElement>("h3") : null;
      const node = heading ?? target;
      if (!heading) target.tabIndex = -1;
      node.focus({ preventScroll: true });
    };

    const scrollDeepTarget = (target: HTMLElement) => {
      // A source citation is a deep child of its requirement. Keep the
      // requirement title and judgment in view; scrolling to the code node
      // alone hides the context under the fixed header.
      const context = target.closest<HTMLElement>('[id^="requirement-"]') ?? target;
      const offset = stickyOffset();
      const contextTop = context.getBoundingClientRect().top;
      const targetBox = target.getBoundingClientRect();
      // Keep the requirement heading when the source fits beneath it. A long
      // heading on a short or narrow viewport can push the source off-screen.
      const showSource = target !== context && target.classList.contains("report-source-reader") &&
        targetBox.top - contextTop + Math.min(targetBox.height, 160) > window.innerHeight - offset;
      const y = Math.max(0, window.scrollY + (showSource ? targetBox.top : contextTop) - offset);
      window.scrollTo({ top: y, behavior: "auto" });
      if (target !== context && target.classList.contains("report-source-reader")) {
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };

    const revealAndPosition = (id: string, attempt = 0) => {
      const target = revealEvidenceAnchor(id);
      if (!target) return;
      const panel = target.closest<HTMLElement>("[data-report-section]");
      if (panel) flushSync(() => setActive(panel.id));
      if (!target.getClientRects().length && attempt < 3) {
        scrollFrame.current = requestAnimationFrame(() => revealAndPosition(id, attempt + 1));
        return;
      }
      if (id === "report-comparison" && target.contains(document.activeElement)) return;
      if (target.closest("dialog[open]")) target.scrollIntoView({ block: "nearest" });
      else scrollDeepTarget(target);
      focusTarget(target);
    };

    let currentHash = window.location.hash;
    let sourceReturn: { link: HTMLAnchorElement; scrollY: number | null; hash: string } | null = null;
    const restore = () => {
      cancelAnimationFrame(scrollFrame.current);
      const previousHash = currentHash;
      currentHash = window.location.hash;
      let id: string;
      try { id = decodeURIComponent(window.location.hash.slice(1)); } catch { return; }
      const dialog = sharing.current;
      if (dialog && (id === "report-sharing" || id === "application-submit")) {
        if (!dialog.open) {
          sharingOrigin.current = previousHash === currentHash ? null : previousHash;
          flushSync(() => setVisited(previous => new Set([...previous, "report-sharing"])));
          dialog.showModal();
          dialog.scrollTop = 0;
        }
        return;
      }
      if (dialog?.open) {
        dialog.close();
        const origin = sharingOrigin.current;
        sharingOrigin.current = null;
        if (origin === currentHash) return;
      }
      const material = id.startsWith("report-materials/") &&
        sectionsRef.current.find(item => item.id === "report-materials" && item.renderSource);
      if (material) {
        const link = Array.from(reportRoot?.querySelectorAll<HTMLAnchorElement>("a.report-source-link") ?? [])
          .find(node => node.hash === window.location.hash);
        if (!link) sourceReturn = null;
        else if (sourceReturn?.link !== link) {
          const visible = link.getClientRects().length && !link.closest("[inert]");
          sourceReturn = { link, scrollY: visible ? window.scrollY : null, hash: previousHash };
        }
        flushSync(() => { setMaterialSource(id); setActive(material.id); });
        scrollFrame.current = requestAnimationFrame(() => {
          scrollReadingStart();
          if (!document.activeElement?.closest("#report-materials")) {
            reportRoot?.querySelector<HTMLElement>("#report-materials .fixed-project-return")?.focus({ preventScroll: true });
          }
        });
        return;
      }
      if (sourceReturn && (!id || id === "report-matching" || currentHash === sourceReturn.hash)) {
        const { link, scrollY } = sourceReturn;
        sourceReturn = null;
        flushSync(() => setActive("report-matching"));
        scrollFrame.current = requestAnimationFrame(() => {
          const details = link.closest("details");
          if (details) details.open = true;
          link.focus({ preventScroll: true });
          if (scrollY === null) link.scrollIntoView({ block: "center" });
          else window.scrollTo({ top: scrollY, behavior: "instant" });
        });
        return;
      }
      sourceReturn = null;
      if (!id) {
        flushSync(() => setActive(sectionsRef.current[0].id));
        return;
      }
      const section = sectionsRef.current.find(item => item.id === id);
      if (section) {
        const priorPanel = document.activeElement?.closest<HTMLElement>("[data-report-section]");
        flushSync(() => {
          if (section.id === "report-materials") setMaterialSource("");
          setActive(section.id);
        });
        if (priorPanel && priorPanel.id !== id && reportRoot?.contains(priorPanel)) {
          directory.current?.querySelector<HTMLElement>(':scope > a[aria-current="location"]')?.focus({ preventScroll: true });
        }
        scrollFrame.current = requestAnimationFrame(scrollReadingStart);
        return;
      }
      let target = document.getElementById(id);
      if (!target && id.startsWith("supplement-")) {
        // A later manual review can leave a saved reply without an active supplement.
        target = document.getElementById(`requirement-${id.slice("supplement-".length)}`);
        if (target) id = target.id;
      }
      const panel = target?.closest<HTMLElement>("[data-report-section]");
      if (panel) flushSync(() => setActive(panel.id));
      // Let the newly active panel render before measuring the deep anchor;
      // hidden source/article states are retried inside revealAndPosition.
      scrollFrame.current = requestAnimationFrame(() => revealAndPosition(id));
    };

    const reveal = (event: Event) => {
      const target = (event as CustomEvent<HTMLElement>).detail;
      const panel = target?.closest<HTMLElement>("[data-report-section]");
      if (panel && reportRoot?.contains(panel)) flushSync(() => setActive(panel.id));
    };

    window.addEventListener("careerproof:reveal-evidence", reveal);
    window.addEventListener("hashchange", restore);
    // Native fragment scrolling runs after hydration on a full refresh. Re-apply
    // the report's measured offset once load/pageshow has settled.
    window.addEventListener("load", restore);
    window.addEventListener("pageshow", restore);
    const frame = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(scrollFrame.current);
      window.removeEventListener("careerproof:reveal-evidence", reveal);
      window.removeEventListener("hashchange", restore);
      window.removeEventListener("load", restore);
      window.removeEventListener("pageshow", restore);
      recoverReadingStart.current = () => {};
    };
  }, []);

  return <div ref={root} className="report-document-grid" data-report-sections>
    <aside ref={directory} className="report-section-directory" aria-label="本报告目录">
      <p>本报告</p>
      <span className="report-section-directory-indicator" aria-hidden="true" />
      {sections.map(section => <a key={section.id} href={`#${section.id}`} aria-current={active === section.id ? "location" : undefined} aria-controls={section.id} className={active === section.id ? "report-section-active" : undefined} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const nextHash = `#${section.id}`;
        if (window.location.hash === nextHash) {
          flushSync(() => setActive(section.id));
          recoverReadingStart.current();
        }
        else navigateEvidenceFragment(nextHash);
      }}>{section.label}</a>)}
      {versions && <div className="report-directory-versions">{versions}</div>}
    </aside>
    <div className="report-paper min-w-0" data-report-paper>
      {header}
      {sections.map(section => section.id === "report-sharing" ? (
        <dialog id={section.id} ref={sharing} key={section.id} className="applicant-consent-dialog"
          aria-label={section.label} onCancel={event => { event.preventDefault(); dismissSharing(); }}>
          <button type="button" className="consent-close" aria-label="关闭投递授权" onClick={dismissSharing}>×</button>
          {(!section.defer || visited.has(section.id)) && section.content}
        </dialog>
      ) : <section key={section.id} id={section.id} data-report-section="" tabIndex={-1} aria-label={section.label} hidden={active !== section.id} className="report-content-section">
        {section.renderSource && materialSource
          ? active === section.id && section.renderSource(materialSource)
          : (!section.defer || active === section.id || visited.has(section.id)) && section.content}
      </section>)}
    </div>
  </div>;
}
