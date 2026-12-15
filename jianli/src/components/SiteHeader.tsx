"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "./AuthProvider";
import NotificationLink from "./NotificationLink";
import StudentAccountMenu from "./StudentAccountMenu";
import AccountMenu, { type AccountMoreLink } from "./AccountMenu";
import LoginLink from "./LoginLink";
import { errorMessage } from "@/lib/api/client";
import { identityLabel } from "@/lib/demo-display-identity.js";
import QuickCommandPalette from "./QuickCommandPalette";
import styles from "./SiteHeader.module.css";

const discoveryLink = ["/jobs", "岗位发现"];
const reportLink = ["/reports", "岗位报告"];
const reviewLink = ["/jobs/mine", "企业对照"];
const publishLink = ["/jobs/new", "发布岗位"];
const publicLinks = [discoveryLink];
const primaryByRole = {
  student: [
    ["/applications", "工作台"],
    discoveryLink,
    ["/skills", "技能全景"],
    ["/interview", "模拟面试"],
  ],
  enterprise: [reviewLink, discoveryLink, publishLink],
  admin: [reportLink, reviewLink, discoveryLink, publishLink],
};
const otherByRole = {
  student: [
    ["/demo/enterprise-scenario", "企业对照示例"],
  ],
  enterprise: [["/hr-team", "HR 成员与邀请"]],
  // Admin renders no account capsule, so its extra destinations stay in the
  // primary row instead of disappearing with the retired hamburger menu.
  admin: [],
};

export default function SiteHeader({ workspaceTools, compactLinks = [] }: {
  workspaceTools?: ReactNode;
  compactLinks?: AccountMoreLink[];
} = {}) {
  const { user, status, logout, reload } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const current = (href: string) => pathname === href ||
    (href === "/applications" && /^\/(?:portfolio|materials|reports|recommendations)(?:\/|$)/.test(pathname)) ||
    (href === "/jobs/mine" && /^\/jobs\/[^/]+\/(?:applications|edit)$/.test(pathname)) ||
    (["/reports", "/applications", "/skills", "/interview"].includes(href) && pathname.startsWith(`${href}/`)) ||
    (href === "/jobs" && ((user?.role !== "student" && pathname === "/recommendations") || /^\/jobs\/(?!new$|mine$|manage$)[^/]+$/.test(pathname))) ? "page" as const : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const publicHome = pathname === "/" && !user;
  const primaryLinks = user ? primaryByRole[user.role] : publicHome ? [discoveryLink, ["/demo", "示例材料库"]] : publicLinks;
  const otherLinks = user ? otherByRole[user.role] : [];
  const moreLinks = [...compactLinks, ...otherLinks.map(([href, label]) => ({ href, label, current: current(href) }))];
  const hasSidebar = Boolean(workspaceTools);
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
  }, [pathname, user?.role, hasSidebar]);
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
          {primaryLinks.map(([href, label]) => <Link href={href} aria-current={current(href)} key={href}>{label}</Link>)}
        </nav>
      </>}
      <div className={styles.account}>
        <QuickCommandPalette />
        {status === "loading" ? <span className={styles.sessionStatus} role="status">确认会话中…</span> :
          status === "error" ? <button onClick={() => void reload()} className={`min-h-11 ${styles.connection}`}>连接异常 · 重试</button> :
          user?.role === "student" ? <NotificationLink render={count => <StudentAccountMenu name={user.displayName} identityId={user.id} unreadCount={count} busy={busy} moreLinks={moreLinks} onLogout={() => void handleLogout()} />} /> :
          user?.role === "enterprise" ? <NotificationLink render={count => <AccountMenu role="enterprise" name={user.displayName} identityId={user.id} unreadCount={count} busy={busy} moreLinks={moreLinks} onLogout={() => void handleLogout()} />} /> :
          user ? <><span className={`${styles.adminName} truncate`} title={identityLabel(user.displayName, user.id)}>{identityLabel(user.displayName, user.id)}</span><button className="min-h-11" disabled={busy} onClick={handleLogout}>{busy ? "退出中…" : "退出"}</button></> :
          <><LoginLink className={styles.login}>登录</LoginLink>{!publicHome && <LoginLink register className={styles.register}>注册</LoginLink>}</>}
      </div>
    </div>
    {error && <p role="alert" className={`site-frame ${styles.error}`}>{error}</p>}
  </header>;
}


