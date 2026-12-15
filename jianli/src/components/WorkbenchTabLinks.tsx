"use client";

import Link from "next/link";
import { useLayoutEffect, useRef } from "react";
import { workbenchCounts } from "@/lib/applicant-workbench";
import { TRACKING_HREF } from "@/lib/notification-session";
import styles from "./ApplicantWorkbench.module.css";

const workbenchSections = [
  { id: "overview", href: "/applications", label: "总览" },
  { id: "materials", href: "/portfolio", label: "我的材料" },
  { id: "reports", href: "/reports", label: "我的报告" },
  { id: "recommendations", href: "/recommendations", label: "推荐岗位" },
] as const;

export type WorkbenchSection = (typeof workbenchSections)[number]["id"];

// The tab bar remounts between page routes. Remember the last active tab so a
// client navigation (or browser history) can glide from it instead of jumping.
let previousWorkbenchSection: WorkbenchSection | "tracking" | null = null;

export function WorkbenchTabLinks({ active, counts, recommendationsHref }: {
  active: WorkbenchSection | "tracking";
  counts: ReturnType<typeof workbenchCounts>;
  recommendationsHref?: string;
}) {
  const tabBar = useRef<HTMLElement>(null);
  const glidePending = useRef(false);
  useLayoutEffect(() => {
    const track = tabBar.current;
    if (!track) return;
    const previous = previousWorkbenchSection;
    previousWorkbenchSection = active;
    const position = (link: HTMLElement) => {
      track.style.setProperty("--tab-active-x", `${link.offsetLeft}px`);
      track.style.setProperty("--tab-active-y", `${link.offsetTop + link.offsetHeight - 2}px`);
      track.style.setProperty("--tab-active-width", `${link.offsetWidth}px`);
      track.dataset.indicatorReady = "";
    };
    const positionActive = () => {
      const current = track.querySelector<HTMLElement>(':scope > a[aria-current="page"]');
      if (!current) {
        delete track.dataset.indicatorReady;
        return false;
      }
      position(current);
      return true;
    };
    const previousLink = previous && previous !== active
      ? track.querySelector<HTMLElement>(`:scope > a[data-workbench-tab="${previous}"]`) : null;
    if (previousLink) {
      // Paint once where the previous route left the underline, then glide.
      glidePending.current = true;
      position(previousLink);
      requestAnimationFrame(() => {
        if (!track.isConnected) return;
        glidePending.current = false;
        track.dataset.indicatorAnimated = "";
        positionActive();
      });
    } else if (!glidePending.current) {
      positionActive();
      // Never animate the first paint; same-route/history changes glide afterwards.
      requestAnimationFrame(() => {
        if (track.isConnected) track.dataset.indicatorAnimated = "";
      });
    }
    const observer = new ResizeObserver(() => {
      if (!glidePending.current) positionActive();
    });
    observer.observe(track);
    track.querySelectorAll(":scope > a").forEach(link => observer.observe(link));
    return () => {
      // Do not cancel the pending frame: React StrictMode re-runs this effect on
      // mount, and the first frame is what starts the glide from the old tab.
      observer.disconnect();
    };
  }, [active]);
  return <nav ref={tabBar} className={styles.tabBar} aria-label="工作台页面">
    <span className={styles.tabIndicator} aria-hidden="true" />
    {workbenchSections.map(({ id, href, label }) => <Link key={id} className={styles.tab} data-workbench-tab={id}
      href={id === "recommendations" ? recommendationsHref ?? href : href} aria-current={active === id ? "page" : undefined}>
      {label}
      {id !== "overview" && counts[id] !== undefined && <span className={styles.count}>{counts[id]}</span>}
    </Link>)}
    <Link className={`${styles.tab} ${styles.tracking}`} href={TRACKING_HREF} data-workbench-tab="tracking" aria-current={active === "tracking" ? "page" : undefined}>
      投递记录
    </Link>
  </nav>;
}
