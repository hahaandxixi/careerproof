import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { transform } from "sucrase";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

registerHooks({ resolve: (id, context, next) => next(id === "./notification-session" ? "./notification-session.ts" : id, context) });
const navigation = await import("../src/lib/site-navigation.ts");
const { currentSiteHref, enterpriseAccess, siteNavigation } = navigation;
const require = createRequire(import.meta.url);
const links = (...args) => siteNavigation(...args).groups.flatMap(group => group.links);
const hrefs = (...args) => links(...args).map(link => link.href);
function current(href) {
  const url = new URL(href, "https://test.invalid");
  return currentSiteHref(url.pathname, url.searchParams, url.hash);
}

test("求职者端五组入口使用现有工作台筛选和已完成练习，子页只匹配一项", () => {
  assert.deepEqual(siteNavigation("student").groups.map(group => group.title ?? group.links[0].label),
    ["工作台", "我的材料", "岗位中心", "能力中心", "面试中心"]);
  assert.deepEqual(hrefs("student"), ["/applications", "/portfolio", "/jobs", "/recommendations", "/applications?tab=tracking",
    "/skills", "/reports", "/growth", "/interview", "/interview?practiceStatus=completed"]);
  assert.equal(siteNavigation("student").groups[1].title, undefined);
  assert.equal(current("/portfolio?match=1"), "/portfolio");
  for (const [url, active] of [
    ["/applications#workbench-reports", "/applications"], ["/applications?messages=1", "/applications"],
    ["/applications#application-abc01234-dead-beef-dada-abc01234abcd", "/applications?tab=tracking"],
    ["/applications?page=2", "/applications?tab=tracking"], ["/interview?practiceSkill=Java&practiceStatus=completed", "/interview?practiceStatus=completed"],
    ["/interview/practice-1", "/interview"], ["/materials/project/one", "/portfolio"], ["/reports/fixed", "/reports"],
    ["/tasks/one", "/reports"], ["/growth/task", "/growth"], ["/jobs/one", "/jobs"],
  ]) assert.deepEqual(hrefs("student").filter(href => href === current(url)), [active], url);
});

test("岗位管理保留授权投递回程，只有企业 HR 会员具有六个招聘入口", () => {
  const hr = enterpriseAccess([{ role: "owner" }, { role: "hr" }]);
  const stages = ["preview", "schedule", "score", "results", "feedback", "archive"].map(id => "/recruitment#" + id);
  assert.deepEqual(hrefs("enterprise", hr).filter(href => href.startsWith("/recruitment")), stages);
  for (const url of stages) assert.equal(current(url), url);
  for (const scope of [undefined, enterpriseAccess([]), enterpriseAccess([{ role: "owner" }]), enterpriseAccess([{ role: "reviewer" }])]) {
    assert.deepEqual(hrefs("enterprise", scope), ["/", "/jobs/mine", "/jobs/new", "/jobs", "/notifications"]);
  }
  assert.deepEqual(hrefs("admin", hr), ["/", "/jobs/mine", "/jobs/new", "/jobs", "/reports", "/admin/matching"]);
  const adminNavigation = siteNavigation("admin");
  assert.deepEqual(adminNavigation.groups.map(group => group.title ?? group.links[0].label),
    ["工作台", "岗位管理", "报告管理"]);
  assert.equal(adminNavigation.groups.flatMap(group => group.links).find(link => link.href === "/admin/matching")?.label, "求职转化");
  assert.deepEqual(hrefs("student", hr), hrefs("student"));
  for (const url of ["/jobs/manage", "/jobs/id/edit", "/jobs/id/applications", "/jobs/id?manage="]) {
    assert.equal(current(url), "/jobs/mine");
  }
});

const source = readFileSync(new URL("../src/components/SiteSidebar.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
function shell({ role, status = "authenticated", desktop = true, previous = false, error = "" }) {
  const user = role && { role, id: "current" };
  const state = [false, { access: "hr", subject: previous ? { role, id: "previous" } : user }];
  const modules = {
    react: { ...React, useState: initial => [state.length ? state.shift() : initial, () => {}],
      useSyncExternalStore: subscribe => subscribe.name === "subscribeToViewport" ? desktop : "#score" },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({href,children}) => React.createElement("a", {href}, children) },
    "next/navigation": { usePathname: () => "/recruitment", useSearchParams: () => new URLSearchParams() },
    "@/lib/api/client": {},
    "@/lib/site-navigation": navigation,
    "./SiteSidebar.module.css": { __esModule: true, default: {} },
    "./AuthProvider": { useAuth: () => ({ user, status, error }) },
    "./SiteHeader": { __esModule: true, default: ({workspaceTools,compactLinks}) => workspaceTools ??
      React.createElement("header", null, compactLinks?.map(link => link.href).join(" ")) },
  };
  const compiled = { exports: {} };
  new Function("require","module","exports",code)(id => { assert.ok(id in modules, id); return modules[id]; },compiled,compiled.exports);
  return renderToStaticMarkup(React.createElement(compiled.exports.default, null, "页面内容"));
}

test("侧栏和窄屏账户菜单不沿用其他账户的 HR 身份，公共页保持原布局", () => {
  const html = shell({ role: "enterprise" });
  assert.match(html, /href="\/recruitment#score"[^>]*aria-current="page"/);
  assert.equal(html.match(/aria-current="page"/g)?.length, 1);
  assert.match(html, /aria-controls="site-navigation"/);
  assert.match(shell({ role: "enterprise", desktop: false }), /<header>\/recruitment<\/header>/);
  assert.match(shell({ role: "student", desktop: false }), /\/growth/);
  for (const options of [{previous:true}, {error:"offline"}, {desktop:false,previous:true}, {role:"admin"}, {role:"student"}]) {
    assert.doesNotMatch(shell({ role: "enterprise", ...options }), /\/recruitment|面试评分/);
  }
  for (const status of ["unauthenticated", "loading", "error"]) {
    assert.doesNotMatch(shell({ role: "enterprise", status }), /<aside|\/recruitment/);
  }
});

test("父菜单默认关闭，链接从键盘移除，工作台仍可直接进入", () => {
  const html = shell({role: "student"});
  for (const group of siteNavigation("student").groups.filter(item => item.title)) {
    const trigger = html.match(new RegExp('aria-label="' + group.title + '" aria-expanded="false" aria-controls="([^"]+)"'));
    assert.ok(trigger, group.title);
    assert.ok(html.includes('id="' + trigger[1] + '" inert=""'));
  }
  assert.ok(html.indexOf('href="/applications"') < html.indexOf('aria-label="岗位中心"'));
});
