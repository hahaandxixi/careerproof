import type { UserRole } from "./api/client";
import type { Enterprise } from "./api/domain";
import { isApplicationTracking, TRACKING_HREF } from "./notification-session";

const completedPractice = "/interview?practiceStatus=completed";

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
const growth: SiteLink = { href: "/growth", label: "材料完善记录", icon: "chart" };
const interview: SiteLink = { href: "/interview", label: "模拟面试", icon: "mic" };
const practiceHistory: SiteLink = { href: completedPractice, label: "练习记录", icon: "clock" };
const studentGroups: SiteGroup[] = [
  { links: [workbench] },
  { links: [portfolio] },
  { links: [tracking] },
  { title: "岗位中心", links: [discovery, recommendations] },
  { title: "能力中心", links: [skills, reports, growth] },
  { title: "面试中心", links: [interview, practiceHistory] },
];
const studentLinks = studentGroups.flatMap(group => group.links);
function studentLink(href: string) {
  const link = studentLinks.find(item => item.href === href);
  if (!link) throw new Error(`Missing student navigation link: ${href}`);
  return link;
}
export const studentCompactPrimary: readonly SiteLink[] = ["/applications", "/portfolio", "/recommendations", TRACKING_HREF].map(studentLink);
export const studentCompactMore: readonly SiteLink[] = ["/jobs", "/skills", "/interview", "/reports", "/growth", completedPractice].map(studentLink);

const dashboard: SiteGroup = { links: [{ href: "/", label: "工作台", icon: "desk" }] };
const jobs: SiteGroup = { title: "岗位管理", links: [
  { href: "/jobs/mine", label: "我的岗位", icon: "briefcase" },
  { href: "/jobs/new", label: "发布岗位", icon: "plus" },
  discovery,
] };
const hrJobs: SiteGroup = { title: "岗位管理", expandWhenActive: true, links: [
  { href: "/jobs/mine", label: "岗位列表", icon: "briefcase" },
  { href: "/jobs/mine#assignments", label: "岗位分工", icon: "people" },
  ...jobs.links.slice(1),
] };
const recruitment: SiteGroup = { title: "招聘管理", expandWhenActive: true, links: [
  { href: "/recruitment", label: "候选人", icon: "people" },
  { href: "/recruitment#schedule", label: "面试预约", icon: "calendar" },
  { href: "/recruitment#score", label: "面试评分", icon: "score" },
  { href: "/recruitment#results", label: "面试结果", icon: "results" },
  { href: "/recruitment#feedback", label: "反馈与汇报", icon: "feedback" },
  { href: "/recruitment#archive", label: "材料归档", icon: "archive" },
] };
const notifications: SiteGroup = { links: [{ href: "/notifications", label: "通知", icon: "bell" }] };

export function enterpriseAccess(memberships: readonly Pick<Enterprise, "role">[]) {
  const identity = memberships.length === 1 ? memberships[0].role : null;
  if (identity === "hr" || identity === "reviewer" || identity === "owner") return identity;
  return "member";
}

export function siteNavigation(role: UserRole, access?: ReturnType<typeof enterpriseAccess>) {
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
    { href: "/hr-team#invite", label: "邀请成员", icon: "plus" },
    { href: "/hr-team#codes", label: "加入码管理", icon: "folder" },
  ] };
  const review: SiteGroup = { links: [{ href: "/jobs/mine", label: "负责的岗位", icon: "briefcase" }] };
  if (access === "hr") return { label: "HR", groups: [recruitment, hrJobs, notifications] };
  if (access === "owner") return { label: "企业管理员", groups: [team] };
  if (access === "reviewer") return { label: "用人部门", groups: [
    { links: [
      { href: "/", label: "部门待办", icon: "desk" },
      { href: "/#mine", label: "我负责的", icon: "people" },
      { href: "/#rating", label: "待评分", icon: "score" },
    ] }, review, notifications,
  ] satisfies SiteGroup[] };
  return { label: "企业空间", groups: [dashboard] };
}

/** Match the same tab filters and deep links that the destination pages read. */
export function currentSiteHref(path: string, query: Pick<URLSearchParams, "has" | "get">, hash: string, reviewer = false) {
  if (path === "/" && (hash === "#rating" || hash === "#mine")) return path + hash;
  if (path === "/applications") return isApplicationTracking(query, hash) ? TRACKING_HREF : path;
  if (path === "/interview" && query.get("practiceStatus") === "completed") return completedPractice;
  if (path === "/recruitment") {
    const target = path + (hash || (query.has("requestId") ? "#schedule" : ""));
    return recruitment.links.find(link => link.href === target)?.href ?? recruitment.links[0].href;
  }
  if (path === "/hr-team" && (hash === "#invite" || hash === "#codes")) return path + hash;
  if (path === "/jobs/mine" && hash === "#assignments") return path + hash;
  if (reviewer && query.get("applicationId") && /^\/jobs\/[^/]+\/applications$/.test(path)) {
    return hash === "#technical-score" ? "/#rating" : "/#mine";
  }
  if (path === "/jobs/new") return path;
  if (path === "/jobs/manage" || path === "/jobs/mine" || /^\/jobs\/[^/]+\/(applications|edit)$/.test(path)) return "/jobs/mine";
  if (/^\/jobs\/[^/]+$/.test(path)) return query.has("manage") ? "/jobs/mine" : "/jobs";
  if (path.startsWith("/materials/")) return "/portfolio";
  if (path.startsWith("/tasks/")) return "/reports";
  return path.match(/^\/(applications|reports|skills|interview|growth)(?=\/)/)?.[0] ?? path;
}
