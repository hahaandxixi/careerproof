"use client";

import Link from "next/link";
import { useEffect, useRef, type ReactNode } from "react";

// This handoff is consumed only by navigation from a home example in this tab.
let enteredFromHome = false;
export function takeHomeDemoEntry() {
  const entered = enteredFromHome;
  enteredFromHome = false;
  return entered;
}

export default function PublicDemoEntryLink({id, className, children}: {id: string; className: string; children: ReactNode}) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const saved = history.state?.homeDemoReturn;
    if (saved?.id !== id) return;
    const frame = requestAnimationFrame(() => {
      const details = link.current?.closest("details");
      if (details) details.open = true;
      if (id === "home-example-compare") {
        const developerSample = document.getElementById("sample-dev");
        if (developerSample instanceof HTMLInputElement) developerSample.checked = true;
      }
      link.current?.focus({preventScroll: true});
      window.scrollTo({top: saved.scrollY, behavior: "instant"});
    });
    // Forward then Back through the same demo should restore again. A new
    // same-tab destination, however, owns the next return to this home entry.
    function clearOnOtherLink(event: MouseEvent) {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(anchor instanceof HTMLAnchorElement) || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return;
      if (anchor.origin === location.origin && (anchor.pathname === "/demo/heatmap" || (anchor.pathname === location.pathname && anchor.search === location.search))) return;
      const state = {...history.state};
      delete state.homeDemoReturn;
      history.replaceState(state, "");
    }
    document.addEventListener("click", clearOnOtherLink, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("click", clearOnOtherLink, true);
    };
  }, [id]);

  return <Link href="/demo/heatmap" id={id} ref={link} className={className} onNavigate={() => {
    history.replaceState({...history.state, homeDemoReturn: {id, scrollY: window.scrollY}}, "");
    enteredFromHome = true;
  }}>{children}</Link>;
}
