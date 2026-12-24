"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuth } from "./AuthProvider";
import NotificationLink from "./NotificationLink";
import RoleGuide from "./RoleGuide";
import StudentAccountMenu from "./StudentAccountMenu";
import AccountMenu, { type AccountMoreLink } from "./AccountMenu";
import LoginLink from "./LoginLink";
import { errorMessage } from "@/lib/api/client";
import { identityLabel } from "@/lib/demo-display-identity.js";
import { currentSiteHref, reviewerLinks, studentCompactMore, studentCompactPrimary } from "@/lib/site-navigation";
import QuickCommandPalette from "./QuickCommandPalette";
import type { AssistantMembership } from "@/lib/bubble-assistant";
import styles from "./SiteHeader.module.css";

const discoveryLink: readonly [string, string] = ["/jobs", "岗位发现"];
const reportLink: readonly [string, string] = ["/reports", "岗位报告"];
const reviewLink: readonly [string, string] = ["/jobs/mine", "企业对照"];
const publishLink: readonly [string, string] = ["/jobs/new", "发布岗位"];
const publicLinks: readonly (readonly [string, string])[] = [discoveryLink];
const primaryByRole: Record<"student" | "enterprise" | "admin", readonly (readonly [string, string])[]> = {
  student: studentCompactPrimary.map(link => [link.href, link.label] as const),
  enterprise: [["/", "工作台"], ["/hr-team", "团队成员与分工"]],
  admin: [reportLink, ["/admin/matching", "求职转化"], reviewLink, discoveryLink, publishLink],
};
const otherByRole: Record<"student" | "enterprise" | "admin", readonly (readonly [string, string])[]> = {
  student: [],
  enterprise: [["/?switch=1", "切换企业和身份"]],
  // Admin renders no account capsule, so its extra destinations stay in the
  // primary row instead of disappearing with the retired hamburger menu.
  admin: [],
};

function subscribeToLocation(update: () => void) {
  window.addEventListener("popstate", update);
  window.addEventListener("hashchange", update);
  const navigation = "navigation" in window && window.navigation instanceof EventTarget ? window.navigation : null;
  navigation?.addEventListener("currententrychange", update);
  return () => {
    window.removeEventListener("popstate", update);
    window.removeEventListener("hashchange", update);
    navigation?.removeEventListener("currententrychange", update);
  };
}

function useLocationSuffix() {
  return useSyncExternalStore(subscribeToLocation, () => window.location.search + window.location.hash, () => "");
}

export default function SiteHeader({ workspaceTools, compactLinks = [], membership }: {
  workspaceTools?: ReactNode;
  compactLinks?: AccountMoreLink[];
  membership?: AssistantMembership;
} = {}) {
  const { user, status, logout, reload } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const locationSuffix = useLocationSuffix();
  const hashAt = locationSuffix.indexOf("#");
  const hash = hashAt === -1 ? "" : locationSuffix.slice(hashAt);
  const search = locationSuffix.startsWith("?") ? locationSuffix.slice(1, hashAt === -1 ? undefined : hashAt) : "";
  const currentHref = currentSiteHref(pathname, new URLSearchParams(search), hash, membership?.role === "reviewer" ? "reviewer" : undefined);
  const current = (href: string) => href === currentHref ? "page" as const : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const guideRole = status === "authenticated" ? user?.role === "student" ? "student" : user?.role === "enterprise" ? membership?.role : undefined : undefined;
  const guideIdentity = guideRole && user ? [user.id, membership?.id, guideRole].join("/") : null;
  const guide = useRef<(() => void) | null>(null);
  const restart = guideIdentity ? () => guide.current?.() : undefined;
  const publicHome = pathname === "/" && !user;
  const hasSidebar = Boolean(workspaceTools);
  const primaryLinks = guideRole === "reviewer" ? reviewerLinks.map(link => [link.href, link.label] as const)
    : user ? primaryByRole[user.role] : publicHome ? [discoveryLink, ["/demo", "示例材料库"] as const] : publicLinks;
  const otherLinks: readonly (readonly [string, string])[] = user ? otherByRole[user.role] : [];
  const moreLinks: AccountMoreLink[] = user?.role === "student"
    ? (hasSidebar ? [] : studentCompactMore.map(link => ({ href: link.href, label: link.label, current: current(link.href) })))
    : [...compactLinks, ...otherLinks.map(([href, label]) => ({ href, label, current: current(href) }))];
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = header.current;
    if (!publicHome || !element) return;
    const root = document.documentElement;
    const syncHeight = () => {
      root.style.setProperty("--nav-h", `${element.offsetHeight}px`);
    };
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--nav-h");
    };
  }, [publicHome]);
  const primaryNav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const track = primaryNav.current;
    if (!track) return;
    const sync = () => {
      const active = track.querySelector<HTMLElement>(':scope > a[aria-current="page"]');
      if (!active) {
        delete track.dataset.indicatorReady;
        return;
      }
      track.style.setProperty("--rail-active-x", `${active.offsetLeft}px`);
      track.style.setProperty("--rail-active-y", `${active.offsetTop + active.offsetHeight - 2}px`);
      track.style.setProperty("--rail-active-width", `${active.offsetWidth}px`);
      track.dataset.indicatorReady = "";
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(track);
    track.querySelectorAll(":scope > a").forEach(link => observer.observe(link));
    // Keep the first paint static; later pathname/history changes glide.
    const frame = requestAnimationFrame(() => { track.dataset.indicatorAnimated = ""; });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [currentHref, pathname, user?.role, hasSidebar]);
  async function handleLogout() {
    setBusy(true); setError("");
    try { await logout(); router.push("/"); router.refresh(); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <header ref={header} className={`site-header ${styles.header}`} data-public-home={publicHome || undefined} data-public={!user || undefined} data-role={user?.role} data-sidebar={hasSidebar || undefined}>
    <div className={`site-frame ${styles.inner}`}>
      {workspaceTools ?? <>
        <Link href={user?.role === "student" ? "/applications" : "/"} className={styles.brand} aria-label="职证 CareerProof">
          <span className={styles.logo} aria-hidden="true">
            <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" focusable="false">
              <path d="M4.5 3.5h4.3a2.7 2.7 0 0 1 0 5.4H4.5v3.6m4.2-3.6 3.1 3.6" />
            </svg>
          </span>
          <span className={styles.wordmark}>职证 <span>{publicHome ? "CareerProof" : "CAREERPROOF"}</span></span>
        </Link>
        <nav ref={primaryNav} aria-label="主导航" className={styles.primary}>
          <span className={styles.activeIndicator} aria-hidden="true" />
          {primaryLinks.map(([href, label]) => guideRole === "reviewer" ? <a key={href} href={href} aria-current={current(href)}>{label}</a> : <Link href={href} aria-current={current(href)} key={href}>{label}</Link>)}
        </nav>
      </>}
      <div className={styles.account}>
        <QuickCommandPalette membership={membership} />
        {status === "loading" ? <span className={styles.sessionStatus} role="status">确认会话中…</span> :
          status === "error" ? <button onClick={() => void reload()} className={`min-h-11 ${styles.connection}`}>连接异常 · 重试</button> :
          user?.role === "student" ? <NotificationLink render={count => <StudentAccountMenu onGuide={restart} name={user.displayName} identityId={user.id} unreadCount={count} busy={busy} moreLinks={moreLinks} onLogout={() => void handleLogout()} />} /> :
          user?.role === "enterprise" ? <NotificationLink render={count => <AccountMenu role="enterprise" onGuide={restart} name={user.displayName} identityId={user.id} unreadCount={count} busy={busy} moreLinks={moreLinks} onLogout={() => void handleLogout()} />} /> :
          user ? <><span className={`${styles.adminName} truncate`} title={identityLabel(user.displayName, user.id)}>{identityLabel(user.displayName, user.id)}</span><button className="min-h-11" disabled={busy} onClick={handleLogout}>{busy ? "退出中…" : "退出"}</button></> :
          <><LoginLink className={styles.login}>登录</LoginLink>{!publicHome && <LoginLink register className={styles.register}>注册</LoginLink>}</>}
      </div>
    </div>
    {user && guideRole && guideIdentity && <RoleGuide key={guideIdentity} userId={user.id} role={guideRole}
      enterpriseId={membership?.id} ref={guide} />}
    {error && <p role="alert" className={`site-frame ${styles.error}`}>{error}</p>}
  </header>;
}


