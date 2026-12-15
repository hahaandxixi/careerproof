"use client";

import type { ReactNode } from "react";
import { navigateEvidenceFragment, revealEvidenceAnchor } from "@/lib/evidence-anchor";

type Target = { citationId: string; targetId?: never } | { targetId: string; citationId?: never };
export default function EvidenceLink({ citationId, targetId, children, className, active }: Target & { children: ReactNode; className?: string; active?: boolean }) {
  const anchor = targetId ?? `citation-${citationId}`;
  const hash = `#${anchor}`;
  return <a href={hash} className={className} aria-current={active ? "true" : undefined} onClick={event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const target = revealEvidenceAnchor(anchor);
    const reportOwnsNavigation = !!target?.closest?.("[data-report-sections]");
    // A repeated citation click may need to reopen a collapsed source before focus.
    if (reportOwnsNavigation && window.location.hash === hash) window.dispatchEvent(new Event("hashchange"));
    else navigateEvidenceFragment(hash);
    if (!reportOwnsNavigation) {
      target?.scrollIntoView({ block: "start" });
      if (target) { target.tabIndex = -1; target.focus({ preventScroll: true }); }
    }
  }}>{children}</a>;
}
