// Student navigation clarity: one source of nav groups, compact primary row and
// account overflow on narrow screens, untouched enterprise/public permissions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function loadSource(path, modules) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "imports"], production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

const notifications = loadSource("../src/lib/notification-session.ts", {});
const navigation = loadSource("../src/lib/site-navigation.ts", { "./notification-session": notifications });
const {
  currentSiteHref, siteNavigation, studentCompactMore, studentCompactPrimary,
} = navigation;
const { TRACKING_HREF } = notifications;
const { displayIdentity, identityLabel } = await import("../src/lib/demo-display-identity.js");

const headerSource = readFileSync(new URL("../src/components/SiteHeader.tsx", import.meta.url), "utf8");
const headerCode = transform(headerSource, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;

function accountStub(label) {
  return function AccountStub({ moreLinks = [] }) {
    return React.createElement("span", null,
      label,
      moreLinks.length > 0 && React.createElement("nav", { "aria-label": "更多页面" },
        moreLinks.map(link => React.createElement("a", {
          key: link.href, href: link.href, "aria-current": link.current,
        }, link.label))));
  };
}

function renderHeader({ role = null, status = role ? "authenticated" : "anonymous", pathname = "/jobs", props = {} }) {
  const user = role ? { id: "test-user", role, displayName: "林晓（合成演示）" } : null;
  const Link = ({ children, ...rest }) => React.createElement("a", rest, children);
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: Link },
    "next/navigation": { usePathname: () => pathname, useRouter: () => ({}) },
    "./AuthProvider": { useAuth: () => ({ user, status, logout() {}, reload() {} }) },
    "./QuickCommandPalette": { __esModule: true, default: () => null },
    "./NotificationLink": { __esModule: true, default: ({ render }) => render(2) },
    "./StudentAccountMenu": { __esModule: true, default: accountStub("求职者账户") },
    "./AccountMenu": { __esModule: true, default: accountStub("企业账户") },
    "./LoginLink": { __esModule: true, default: ({ register, children, ...rest }) => React.createElement("a", { ...rest, href: register ? "/register" : "/login" }, children) },
    "./SiteHeader.module.css": { __esModule: true, default: {} },
    "@/lib/api/client": { errorMessage: String },
    "@/lib/demo-display-identity.js": { displayIdentity, identityLabel },
    "@/lib/site-navigation": navigation,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", headerCode)(id => {
    assert.ok(id in modules, `unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return renderToStaticMarkup(React.createElement(mod.exports.default, props));
}

function navigationHtml(html, label) {
  return html.match(new RegExp(`<nav aria-label="${label}"[^>]*>([\\s\\S]*?)<\\/nav>`))?.[1] ?? "";
}

function links(html, label) {
  return Array.from(navigationHtml(html, label).matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g), ([, href, text]) => [href, text]);
}

function current(href) {
  const url = new URL(href, "https://test.invalid");
  return currentSiteHref(url.pathname, url.searchParams, url.hash);
}

test("student compact navigation derives from the shared groups with exact labels and destinations", () => {
  assert.deepEqual(studentCompactPrimary.map(({ href, label }) => [href, label]), [
    ["/applications", "工作台"],
    ["/portfolio", "我的材料"],
    ["/recommendations", "推荐岗位"],
    [TRACKING_HREF, "投递记录"],
  ]);
  assert.deepEqual(studentCompactMore.map(({ href, label }) => [href, label]), [
    ["/jobs", "岗位发现"],
    ["/skills", "技能全景"],
    ["/interview", "模拟面试"],
    ["/reports", "我的报告"],
    ["/growth", "材料完善记录"],
    ["/interview?practiceStatus=completed", "练习记录"],
  ]);
  assert.equal(TRACKING_HREF, "/applications?tab=tracking");
  const all = siteNavigation("student").groups.flatMap(group => group.links);
  assert.equal(all.find(link => link.href === "/growth")?.label, "材料完善记录");
  assert.ok(!all.some(link => link.label === "成长记录"));
  for (const [url, active] of [
    ["/applications", "/applications"],
    ["/portfolio?match=1", "/portfolio"],
    ["/materials/project/one", "/portfolio"],
    ["/recommendations?from=workbench", "/recommendations"],
    ["/applications?tab=tracking", TRACKING_HREF],
    ["/applications?page=2", TRACKING_HREF],
    ["/reports/saved-report", "/reports"],
    ["/growth/task", "/growth"],
    ["/interview?practiceStatus=completed", "/interview?practiceStatus=completed"],
  ]) assert.equal(current(url), active, url);
});

test("narrow student header keeps four primary links and six account overflow links without the demo example", () => {
  const html = renderHeader({ role: "student", pathname: "/portfolio" });
  assert.deepEqual(links(html, "主导航"), [
    ["/applications", "工作台"],
    ["/portfolio", "我的材料"],
    ["/recommendations", "推荐岗位"],
    [TRACKING_HREF, "投递记录"],
  ]);
  assert.deepEqual(links(html, "更多页面"), [
    ["/jobs", "岗位发现"],
    ["/skills", "技能全景"],
    ["/interview", "模拟面试"],
    ["/reports", "我的报告"],
    ["/growth", "材料完善记录"],
    ["/interview?practiceStatus=completed", "练习记录"],
  ]);
  assert.match(navigationHtml(html, "主导航"), /href="\/portfolio" aria-current="page">我的材料<\/a>/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.doesNotMatch(html, /\/demo\/enterprise-scenario|企业对照示例|成长记录|历史补证记录/);

  const reports = renderHeader({ role: "student", pathname: "/reports/saved-report" });
  assert.match(navigationHtml(reports, "更多页面"), /href="\/reports" aria-current="page">我的报告<\/a>/);
  assert.doesNotMatch(navigationHtml(reports, "主导航"), /aria-current="page"/);
  assert.equal((reports.match(/aria-current="page"/g) || []).length, 1);
});

test("desktop sidebar layout suppresses duplicate student primary and account overflow links", () => {
  const html = renderHeader({
    role: "student", pathname: "/portfolio",
    props: { workspaceTools: React.createElement("div", null, "侧栏工具") },
  });
  assert.match(html, /侧栏工具/);
  assert.equal(navigationHtml(html, "主导航"), "");
  assert.equal(links(html, "更多页面").length, 0);
  assert.doesNotMatch(html, /href="\/portfolio"|href="\/recommendations"/);
});

test("enterprise workspace menu, admin and public navigation remain intact", () => {
  const enterprise = renderHeader({
    role: "enterprise", pathname: "/jobs/mine",
    props: { compactLinks: [{ href: "/recruitment", label: "招聘管理" }] },
  });
  assert.deepEqual(links(enterprise, "主导航"), [
    ["/", "工作台"],
    ["/hr-team", "团队成员与分工"],
  ]);
  assert.deepEqual(links(enterprise, "更多页面"), [
    ["/recruitment", "招聘管理"],
    ["/?switch=1", "切换企业和身份"],
  ]);
  assert.doesNotMatch(navigationHtml(enterprise, "主导航"), /aria-current="page"/);
  assert.equal((enterprise.match(/aria-current="page"/g) || []).length, 0);
  assert.doesNotMatch(enterprise, /企业对照|HR 成员与邀请|岗位发现|发布岗位/);

  const enterpriseTeam = renderHeader({
    role: "enterprise", pathname: "/hr-team",
    props: { compactLinks: [{ href: "/recruitment", label: "招聘管理" }] },
  });
  assert.match(navigationHtml(enterpriseTeam, "主导航"), /href="\/hr-team"[^>]*aria-current="page">团队成员与分工<\/a>/);
  assert.equal((enterpriseTeam.match(/aria-current="page"/g) || []).length, 1);

  const admin = renderHeader({ role: "admin", pathname: "/reports" });
  assert.deepEqual(links(admin, "主导航"), [
    ["/reports", "岗位报告"],
    ["/admin/matching", "求职转化"],
    ["/jobs/mine", "企业对照"],
    ["/jobs", "岗位发现"],
    ["/jobs/new", "发布岗位"],
  ]);
  assert.equal(links(admin, "更多页面").length, 0);

  const publicHome = renderHeader({ role: null, pathname: "/" });
  assert.deepEqual(links(publicHome, "主导航"), [
    ["/jobs", "岗位发现"],
    ["/demo", "示例材料库"],
  ]);
  assert.ok(publicHome.includes('href="/login"'));
  assert.ok(!publicHome.includes('href="/register"'));

  const publicJobs = renderHeader({ role: null, pathname: "/jobs" });
  assert.deepEqual(links(publicJobs, "主导航"), [["/jobs", "岗位发现"]]);
  assert.ok(publicJobs.includes('href="/login"') && publicJobs.includes('href="/register"'));
  assert.doesNotMatch(publicJobs, /工作台|我的材料|企业对照/);
});

test("growth history uses the unified material improvement wording", () => {
  const source = readFileSync(new URL("../src/components/GrowthHistory.tsx", import.meta.url), "utf8");
  assert.match(source, /材料完善记录/);
  assert.doesNotMatch(source, /成长记录|历史补证记录/);
});

test("report and application lists no longer duplicate the cross-page workbench tabs", () => {
  for (const file of ["ApplicationList.tsx", "ReportList.tsx"]) {
    const source = readFileSync(new URL(`../src/components/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /WorkbenchTabs|active="(?:tracking|reports)"/, file);
  }
  const application = readFileSync(new URL("../src/components/ApplicationList.tsx", import.meta.url), "utf8");
  assert.match(application, /<EditorialPageHeader kicker="职证 \/ 求职者端" title="求职工作台"/);
  assert.match(application, /className="workbench-grid"/);
  const reports = readFileSync(new URL("../src/components/ReportList.tsx", import.meta.url), "utf8");
  assert.match(reports, /className="report-searchbar"/);
  assert.match(reports, /<ListPagination/);
});
