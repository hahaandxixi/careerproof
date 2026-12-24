import type { UserRole } from "./api/client";
import type { Enterprise } from "./api/domain";
import { isApplicationTracking, TRACKING_HREF } from "./notification-session";

export type SiteLink = {
  href: string;
  label: string;
  icon: "desk" | "search" | "compass" | "radar" | "report" | "chart" | "mic" | "clock" | "folder" | "send"
    | "briefcase" | "plus" | "bell" | "people" | "calendar" | "score" | "results" | "feedback" | "archive";
};
export type SiteGroup = { title?: string; expandWhenActive?: boolean; links: readonly SiteLink[] };

const discovery: SiteLink = { href: "/jobs", label: "岗位发现", icon: "search" };
const workbench: SiteLink = { href: "/applications", label: "工作台", icon: "desk" };
const portfolio: SiteLink = { href: "/portfolio", label: "我的材料", icon: "folder" };
const recommendations: SiteLink = { href: "/recommendations", label: "推荐岗位", icon: "compass" };
const tracking: SiteLink = { href: TRACKING_HREF, label: "投递记录", icon: "send" };
const skills: SiteLink = { href: "/skills", label: "技能全景", icon: "radar" };
const reports: SiteLink = { href: "/reports", label: "我的报告", icon: "report" };
const interview: SiteLink = { href: "/interview", label: "面试练习", icon: "mic" };
const studentGroups: SiteGroup[] = [
  { links: [workbench] },
  { links: [portfolio] },
  { links: [tracking] },
  { title: "岗位中心", links: [discovery, recommendations] },
  { title: "能力中心", links: [skills, reports] },
  { links: [interview] },
];
const studentLinks = studentGroups.flatMap(group => group.links);
function studentLink(href: string) {
  const link = studentLinks.find(item => item.href === href);
  if (!link) throw new Error(`Missing student navigation link: ${href}`);
  return link;
}
export const studentCompactPrimary: readonly SiteLink[] = ["/applications", "/portfolio", "/recommendations", TRACKING_HREF].map(studentLink);
export const studentCompactMore: readonly SiteLink[] = ["/jobs", "/skills", "/interview", "/reports"].map(studentLink);

const dashboard: SiteGroup = { links: [{ href: "/", label: "工作台", icon: "desk" }] };
const jobs: SiteGroup = { title: "岗位管理", links: [
  { href: "/jobs/mine", label: "我的岗位", icon: "briefcase" },
  { href: "/jobs/new", label: "发布岗位", icon: "plus" },
  discovery,
] };
const hrJobs: SiteGroup = { title: "岗位管理", expandWhenActive: true, links: [
  { href: "/jobs/mine", label: "岗位列表", icon: "briefcase" },
  { href: "/jobs/mine#assignments", label: "岗位分工", icon: "people" },
] };
// Global scheduling bypasses the saved roster selection. In-detail links keep their own scope.
const scheduleQueue = "/recruitment?queue=all#schedule";
const recruitment: SiteGroup = { title: "招聘管理", expandWhenActive: true, links: [
  { href: "/recruitment", label: "候选人", icon: "people" },
  { href: scheduleQueue, label: "面试预约", icon: "calendar" },
  { href: "/recruitment#score", label: "面试评分", icon: "score" },
  { href: "/recruitment#results", label: "结果与反馈", icon: "results" },
  { href: "/recruitment#archive", label: "归档查询", icon: "archive" },
] };
export const reviewerLinks: readonly SiteLink[] = [
  { href: "/", label: "候选人核验", icon: "people" },
  { href: "/#interviews", label: "面试安排", icon: "calendar" },
  { href: "/#rating", label: "面试评分", icon: "score" },
];
const notifications: SiteGroup = { links: [{ href: "/notifications", label: "通知", icon: "bell" }] };

export function enterpriseAccess(memberships: readonly Pick<Enterprise, "role">[]) {
  const identity = memberships.length === 1 ? memberships[0].role : null;
  if (identity === "hr" || identity === "reviewer" || identity === "owner") return identity;
  return "member";
}

export function siteNavigation(role: UserRole, access?: ReturnType<typeof enterpriseAccess>, canManageTeam = false) {
  if (role === "student") return { label: "求职者端", groups: studentGroups };
  if (role === "admin") return {
    label: "管理员",
    groups: [dashboard, jobs, { title: "报告管理", links: [
      { href: "/reports", label: "岗位报告", icon: "report" },
      { href: "/admin/matching", label: "求职转化", icon: "chart" },
    ] }] satisfies SiteGroup[],
  };
  const team: SiteGroup = { links: [
    { href: "/hr-team", label: "团队成员与分工", icon: "people" },
    { href: "/hr-team#invite", label: "成员邀请", icon: "plus" },
  ] };
  if (access === "hr") return { label: "HR", groups: [recruitment, hrJobs, ...(canManageTeam ? [team] : []), notifications] };
  if (access === "owner") return { label: "企业管理员", groups: [team] };
  if (access === "reviewer") return { label: "用人部门", groups: [
    { links: reviewerLinks }, notifications,
  ] satisfies SiteGroup[] };
  return { label: "企业空间", groups: [dashboard] };
}

/** Match the same tab filters and deep links that the destination pages read. */
export function currentSiteHref(path: string, query: Pick<URLSearchParams, "has" | "get">, hash: string, access?: ReturnType<typeof enterpriseAccess>) {
  if (path === "/applications") return isApplicationTracking(query, hash) ? TRACKING_HREF : path;
  if (path === "/growth" || path.startsWith("/growth/")) return "/reports";
  if (path === "/recruitment") {
    if (hash === "#feedback") return "/recruitment#results";
    if (hash === "#schedule" || (!hash && query.has("requestId"))) return scheduleQueue;
    return recruitment.links.find(link => link.href === path + hash)?.href ?? recruitment.links[0].href;
  }
  if (path === "/hr-team" && (hash === "#invite" || hash === "#codes")) return "/hr-team#invite";
  if (access === "reviewer" && (path === "/" || path === "/jobs/mine" || path === "/jobs/manage" || /^\/jobs\/[^/]+\/applications$/.test(path)
    || (/^\/jobs\/[^/]+$/.test(path) && query.has("review")))) {
    const section = (query.get("queue") ?? query.get("review") ?? hash.slice(1)).replace(/^job-/, "");
    if (section === "interviews" || section === "rating") return `/#${section}`;
    return "/";
  }
  if (path === "/jobs/mine" && hash === "#assignments") return path + hash;
  if (path === "/jobs/new") return access === "hr" ? "/jobs/mine" : path;
  if (path === "/jobs/manage" || path === "/jobs/mine" || /^\/jobs\/[^/]+\/(applications|edit)$/.test(path)) return "/jobs/mine";
  if (/^\/jobs\/[^/]+$/.test(path)) return query.has("manage") ? "/jobs/mine" : "/jobs";
  if (path.startsWith("/materials/")) return "/portfolio";
  if (path.startsWith("/tasks/")) return "/reports";
  return path.match(/^\/(applications|reports|skills|interview)(?=\/)/)?.[0] ?? path;
}
