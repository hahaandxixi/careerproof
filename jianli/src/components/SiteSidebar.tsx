"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { readWorkspace } from "@/lib/workspace";
import { api, type CurrentUser } from "@/lib/api/client";
import type { AssistantMembership } from "@/lib/bubble-assistant";
import { currentSiteHref, enterpriseAccess, siteNavigation, type SiteGroup, type SiteLink } from "@/lib/site-navigation";
import { useAuth } from "./AuthProvider";
import SiteHeader from "./SiteHeader";
import styles from "./SiteSidebar.module.css";

const desktopQuery = "(min-width: 1024px)";
function subscribeToViewport(update: () => void) {
  const media = window.matchMedia(desktopQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

function subscribeToHash(update: () => void) {
  window.addEventListener("hashchange", update);
  window.addEventListener("popstate", update);
  return () => {
    window.removeEventListener("hashchange", update);
    window.removeEventListener("popstate", update);
  };
}

// Bind the result to this exact session read. A tab switch, failed refresh or
// account change must never carry the previous user's HR links into the next one.
function useMembership(subject: CurrentUser | null) {
  const [result, setResult] = useState<{ subject: CurrentUser; company?: string; canManageTeam?: boolean; access?: ReturnType<typeof enterpriseAccess>; identity?: AssistantMembership }>();
  useEffect(() => {
    if (!subject) return;
    let active = true;
    void api.listEnterprises().then(rows => {
      const saved = readWorkspace(subject.id);
      const selected = rows.find(row => row.id === saved?.id && row.role === saved.role)
        ?? (rows.length === 1 ? rows[0] : undefined);
      if (active) setResult({ subject, access: enterpriseAccess(selected ? [selected] : []), company: selected?.name, canManageTeam: selected?.canManageTeam,
        identity: selected && { id: selected.id, role: selected.role } });
    }, () => {
      if (active) setResult({ subject });
    });
    return () => { active = false; };
  }, [subject]);
  return result?.subject === subject ? result : undefined;
}

const paths: Record<SiteLink["icon"], string> = {
  desk: "M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2.2 5.3L21 21",
  compass: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM16 8l-2.5 5.5L8 16l2.5-5.5Z",
  radar: "M12 2 22 9l-4 12H6L2 9zM12 7l5 4-2 6H9l-2-6zM12 2v5M2 9l5 2m10 0 5-2M6 21l3-4m6 0 3 4",
  report: "M5 2.5h9l5 5v14H5zM14 3v5h5M9 12h6m-6 4h4",
  chart: "M3 3v17h18M7 14l4-5 3 3 6-7m-5 0h5v5",
  mic: "M9 5a3 3 0 1 1 6 0v6a3 3 0 0 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1m-7 8v4m-3 0h6",
  clock: "M3 12a9 9 0 1 0 2-5.65L3 9m0-5v5h5m4-2v5l3 2",
  folder: "M2.5 5a1 1 0 0 1 1-1h6l2.5 3h8.5a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-17a1 1 0 0 1-1-1zM3 10h18",
  send: "M21 3 3 10l8 3 3 8zM11 13 21 3",
  briefcase: "M3 7h18v13H3zM9 7V4h6v3M3 12c6 2 12 2 18 0m-9 0v3",
  plus: "M3 3h18v18H3zM8 12h8m-4-4v8",
  bell: "M12 3a6 6 0 0 0-6 6v3l-2 5h16l-2-5V9a6 6 0 0 0-6-6Zm-2 17a2.5 2.5 0 0 0 4 0",
  people: "M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 20a7 6 0 0 1 14 0m0-16a4 4 0 0 1 0 8m2 3a6 6 0 0 1 4 5",
  calendar: "M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M8 15l3 3 5-5",
  score: "M8 4H5v17h14V4h-3M8 3h8v4H8zM9 16v-2m3 2v-5m3 5v-3",
  results: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6",
  feedback: "M3 4h18v13H9l-6 4zM8 9h8m-8 4h5",
  archive: "M3 4h18v5H3zM5 9v11h14V9m-9 4h4",
};

function SidebarIcon({ icon }: { icon: SiteLink["icon"] }) {
  return <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[icon]} />
  </svg>;
}

function SidebarGroup({ title, icon, active, defaultOpen, children }: {
  title: string; icon: SiteLink["icon"]; active: boolean; defaultOpen: boolean; children: ReactNode;
}) {
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const cancelHover = () => window.clearTimeout(hoverTimer.current);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  const [pinned, setPinned] = useState(defaultOpen);
  const [hovered, setHovered] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const open = pinned || hovered || focusInside;
  return <div className={styles.group} data-active={active || undefined}
    onPointerEnter={event => {
      // Crossing another parent on the way down should not move the target.
      if (event.pointerType === "mouse") hoverTimer.current = window.setTimeout(() => setHovered(true), 120);
    }}
    onPointerLeave={() => { cancelHover(); setHovered(false); }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      cancelHover();
      setPinned(false);
      setHovered(false);
      trigger.current?.focus();
    }}>
    <button ref={trigger} type="button" className={styles.trigger} title={title} aria-label={title}
      aria-expanded={open} aria-controls={panelId} onClick={() => {
        cancelHover();
        setHovered(false);
        setPinned(value => !value);
      }}>
      <SidebarIcon icon={icon} />
      <span>{title}</span>
      <svg className={styles.chevron} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m6 3.5 4.5 4.5L6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
      </svg>
    </button>
    <div className={styles.panel} id={panelId} inert={!open}
      onFocus={() => setFocusInside(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false); }}>
      <div className={styles.inner}>{children}</div>
    </div>
  </div>;
}

function Navigation({ groups, access }: { groups: SiteGroup[]; access?: ReturnType<typeof enterpriseAccess> }) {
  const path = usePathname();
  const query = useSearchParams();
  const reportTipId = useId();
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash, () => "");
  const current = currentSiteHref(path, query, hash, access);
  return <nav className={styles.navigation} aria-label="主导航" id="site-navigation">
    {groups.map(({ title, links, expandWhenActive }) => {
      const items = links.map(({ href, label, icon }) => {
        const tip = label === "我的报告" ? reportTipId : undefined;
        const props = { href, title: tip ? undefined : label, className: styles.link, "aria-describedby": tip,
          "aria-current": current === href ? "page" as const : undefined };
        const content = <><SidebarIcon icon={icon} /><span>{label}</span></>;
        // Native fragments drive the recruitment page's hashchange / Back cycle.
        return <Fragment key={href}>
          {href.includes("#") || (href === path && !!hash) ? <a {...props}>{content}</a>
            : <Link {...props} prefetch={false}>{content}</Link>}
          {tip && <span id={tip} role="tooltip" className={styles.reportTip}>我的职业匹配报告</span>}
        </Fragment>;
      });
      const first = links[0];
      const active = links.some(link => link.href === current);
      const defaultOpen = !!expandWhenActive && active;
      return title && links.length > 1
        ? <SidebarGroup key={defaultOpen ? current : title} title={title} icon={first.icon} active={active} defaultOpen={defaultOpen}>
          {items}
        </SidebarGroup>
        : <div key={first.href} className={styles.group}>{items}</div>;
    })}
  </nav>;
}

export default function SiteSidebar({ children }: { children: ReactNode }) {
  const { user, status, error, reload } = useAuth();
  const desktop = useSyncExternalStore(subscribeToViewport, () => window.matchMedia(desktopQuery).matches, () => false);
  const [collapsed, setCollapsed] = useState(false);
  const account = status === "authenticated" ? user : null;
  const membership = useMembership(account?.role === "enterprise" && !error ? account : null);
  const navigation = account ? siteNavigation(account.role, membership?.access, membership?.canManageTeam) : null;
  const sidebar = desktop && navigation;
  const compactLinks = !desktop && account?.role === "student"
    ? navigation?.groups.flatMap(group => group.links).filter(link => !["/applications", "/jobs", "/skills", "/interview"].includes(link.href))
    : !desktop && membership?.access === "hr" ? [{ href: "/recruitment", label: "招聘管理" }] : undefined;

  return <div className={styles.shell} data-sidebar={sidebar ? true : undefined} data-collapsed={collapsed || undefined}>
    {sidebar && <aside className={styles.rail}>
      <Link className={styles.brand} href={account?.role === "student" ? "/applications" : "/"} aria-label="智能捷聘">
        智能捷聘
      </Link>
      <Suspense fallback={null}><Navigation key={account?.id} groups={sidebar.groups} access={membership?.access} /></Suspense>
    </aside>}
    <div className={styles.content}>
      <SiteHeader membership={membership?.identity} compactLinks={compactLinks} workspaceTools={sidebar ? <div className={styles.tools}>
        <button type="button" onClick={() => setCollapsed(value => !value)} aria-controls="site-navigation"
          aria-label={collapsed ? "展开侧栏" : "收起侧栏"} aria-expanded={!collapsed}>
          <svg aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2.5" y="4" width="19" height="16" rx="2" />
            <path d={collapsed ? "M9 4v16m5-11 3 3-3 3" : "M9 4v16m8-11-3 3 3 3"} />
          </svg>
        </button>
        {membership?.company && <span className="max-w-52 truncate" title={membership.company}>{membership.company}</span>}
        <span>{sidebar.label}</span>
        {account?.role === "enterprise" && <Link className="text-sm underline-offset-4 hover:underline" href="/?switch=1">切换身份</Link>}
        {membership && !membership.access && <button type="button" onClick={() => void reload()}>重试读取企业身份</button>}
      </div> : undefined} />
      {children}
    </div>
  </div>;
}
