"use client";

import Link from "next/link";
import { useLayoutEffect, useRef } from "react";
import { workbenchCounts } from "@/lib/applicant-workbench";
import { TRACKING_HREF } from "@/lib/notification-session";
import styles from "./ApplicantWorkbench.module.css";

const sections = {
  overview: ["/applications", "总览"],
  materials: ["/portfolio", "我的材料"],
  tracking: [TRACKING_HREF, "投递记录"],
  jobs: ["/jobs", "岗位发现"],
  recommendations: ["/recommendations", "推荐岗位"],
  skills: ["/skills", "技能全景"],
  reports: ["/reports", "我的报告"],
  growth: ["/growth", "成长记录"],
} as const;

export type WorkbenchSection = keyof typeof sections;

function navigation(active: WorkbenchSection): { label: string; tabs: WorkbenchSection[] } {
  switch (active) {
    case "overview": return { label: "工作台页面", tabs: ["overview", "tracking"] };
    case "jobs": case "recommendations": return { label: "岗位中心", tabs: ["jobs", "recommendations"] };
    case "skills": case "reports": case "growth": return { label: "能力中心", tabs: ["skills", "reports", "growth"] };
    case "materials": case "tracking": return { label: "我的资产", tabs: ["materials", "tracking"] };
  }
}

// The tab bar remounts between page routes. Remember the last active tab so a
// client navigation (or browser history) can glide from it instead of jumping.
let previousWorkbenchSection: WorkbenchSection | null = null;

export function WorkbenchTabLinks({ active, counts, recommendationsHref, jobsHref }: {
  active: WorkbenchSection;
  counts?: Partial<ReturnType<typeof workbenchCounts>>;
  recommendationsHref?: string;
  jobsHref?: string;
}) {
  const group = navigation(active);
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
  return <nav ref={tabBar} className={styles.tabBar} aria-label={group.label}>
    <span className={styles.tabIndicator} aria-hidden="true" />
    {group.tabs.map(id => {
      const [href, label] = sections[id];
      const target = id === "recommendations" ? recommendationsHref : id === "jobs" ? jobsHref : undefined;
      const count = id === "materials" || id === "reports" || id === "recommendations" ? counts?.[id] : undefined;
      return <Link key={id} className={active === "overview" && id === "tracking" ? `${styles.tab} ${styles.tracking}` : styles.tab}
        data-workbench-tab={id} href={target ?? href} aria-current={active === id ? "page" : undefined}>
        {label}{count !== undefined && <span className={styles.count}>{count}</span>}
      </Link>;
    })}
  </nav>;
}
