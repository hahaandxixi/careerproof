// Render the actual header with controlled identities; no network, effects or browser claims.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as demoDisplay from "../src/lib/demo-display-identity.js";
const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/SiteHeader.tsx", import.meta.url), "utf8");
function loadLib(file, dependencies = {}) {
  const libSource = readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");
  const { code } = transform(libSource, { transforms: ["typescript", "imports"], production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in dependencies, `unexpected dependency: ${id}`);
    return dependencies[id];
  }, mod, mod.exports);
  return mod.exports;
}
const notifications = loadLib("notification-session.ts");
const siteNavigation = loadLib("site-navigation.ts", { "./notification-session": notifications });

function render(role, status = role ? "authenticated" : "anonymous", pathname = "/jobs") {
  const Link = ({ children, ...props }) => React.createElement("a", props, children);
  // Round 9: secondary pages live inside the single account capsule, so the stub
  // renders whatever the header hands over instead of a second hamburger menu.
  const accountStub = label => function AccountStub({ moreLinks = [] }) {
    return React.createElement("span", null,
      label,
      moreLinks.length > 0 && React.createElement("nav", { "aria-label": "更多页面" },
        moreLinks.map(link => React.createElement("a", { key: link.href, href: link.href, "aria-current": link.current }, link.label))));
  };
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: Link },
    "next/navigation": { usePathname: () => pathname, useRouter: () => ({}) },
    "./AuthProvider": { useAuth: () => ({ user: role ? { role, displayName: "林晓（合成演示）", id: crypto.randomUUID() } : null, status, logout() {}, reload() {} }) },
    "./QuickCommandPalette": { __esModule: true, default: () => null },
    "./NotificationLink": { __esModule: true, default: ({ render }) => render(2) },
    "./StudentAccountMenu": { __esModule: true, default: accountStub("求职者账户") },
    "./AccountMenu": { __esModule: true, default: accountStub("企业账户") },
    "./LoginLink": { __esModule: true, default: ({ register, children, ...props }) => React.createElement("a", { ...props, href: register ? "/register" : "/login" }, children) },
    "./SiteHeader.module.css": { __esModule: true, default: { toggle: "site-nav-toggle", location: "site-nav-location" } },
    "@/lib/api/client": { errorMessage: String },
    "@/lib/demo-display-identity.js": demoDisplay,
    "@/lib/site-navigation": siteNavigation,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code)(id => {
    assert.ok(id in modules, id); return modules[id];
  }, mod, mod.exports);
  return renderToStaticMarkup(React.createElement(mod.exports.default));
}

function navigation(html, label) {
  return html.match(new RegExp(`<nav aria-label="${label}"[^>]*>([\\s\\S]*?)<\\/nav>`))?.[1] ?? "";
}

function links(html, label) {
  return Array.from(navigation(html, label).matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g), ([, href, text]) => [href, text]);
}

test("public header keeps job discovery and the authentication entry points", () => {
  const anonymous = render(null);
  assert.ok(anonymous.includes('href="/login"') && anonymous.includes('href="/register"'));
  assert.match(anonymous, /aria-label="职证 CareerProof"/);
  assert.match(anonymous, /<span>CAREERPROOF<\/span>/);
  assert.doesNotMatch(anonymous, /\bV2(?:\.4)?\b/);
  assert.ok(!anonymous.includes("交互示例") && !anonymous.includes('href="/growth"'));
  assert.deepEqual(links(anonymous, "主导航"), [["/jobs", "岗位发现"]]);
  assert.doesNotMatch(anonymous, /site-nav-toggle/);
  assert.ok(render(null, "error").includes("连接异常 · 重试"));
});

test("applicant primary navigation keeps the four compact workflows and overflow keeps secondary pages", () => {
  const html = render("student", "authenticated", "/reports/saved-report");
  assert.deepEqual(links(html, "主导航"), [
    ["/applications", "工作台"],
    ["/portfolio", "我的材料"],
    ["/recommendations", "推荐岗位"],
    ["/applications?tab=tracking", "投递记录"],
  ]);
  assert.deepEqual(links(html, "更多页面"), [
    ["/jobs", "岗位发现"],
    ["/skills", "技能全景"],
    ["/interview", "模拟面试"],
    ["/reports", "我的报告"],
    ["/growth", "材料完善记录"],
    ["/interview?practiceStatus=completed", "练习记录"],
  ]);
  assert.doesNotMatch(navigation(html, "主导航"), /aria-current="page"/);
  assert.match(navigation(html, "更多页面"), /href="\/reports" aria-current="page">我的报告<\/a>/);
  assert.doesNotMatch(html, /href="\/jobs\/mine"|href="\/jobs\/new"/);
  assert.doesNotMatch(html, /\/demo\/enterprise-scenario|企业对照示例/);
  assert.doesNotMatch(html, /class="site-nav-location"/);
});

test("enterprise keeps workbench, team and switch destinations; admin keeps its existing grouping", () => {
  const enterprise = render("enterprise");
  assert.deepEqual(links(enterprise, "主导航"), [
    ["/", "工作台"],
    ["/hr-team", "团队成员与分工"],
  ]);
  assert.deepEqual(links(enterprise, "更多页面"), [
    ["/?switch=1", "切换企业和身份"],
  ]);
  assert.doesNotMatch(enterprise, /site-nav-toggle|href="\/(?:portfolio|reports|demo\/enterprise-scenario)"/);
  assert.doesNotMatch(enterprise, /企业对照|岗位发现|发布岗位|面试评分/);
  const admin = render("admin");
  assert.deepEqual(links(admin, "主导航"), [
    ["/reports", "岗位报告"],
    ["/admin/matching", "求职转化"],
    ["/jobs/mine", "企业对照"],
    ["/jobs", "岗位发现"],
    ["/jobs/new", "发布岗位"],
  ]);
  assert.match(admin, /title="林晓">林晓<\/span>/);
  assert.doesNotMatch(admin, /合成演示/);
  assert.equal(navigation(admin, "更多页面"), "", "管理员没有账户胶囊，次级页面并入主导航");
});

test("primary navigation marks one destination for both indexes and their related pages", () => {
  for (const [role, path, expected] of [
    ["student", "/materials/project/version", "/portfolio"],
    ["student", "/portfolio", "/portfolio"],
    ["student", "/recommendations", "/recommendations"],
    ["student", "/reports/one", "/reports"],
    ["student", "/skills", "/skills"],
    ["student", "/interview", "/interview"],
    ["student", "/interview/session-1", "/interview"],
    ["student", "/applications/one", "/applications"],
    ["enterprise", "/", "/"],
    ["enterprise", "/hr-team", "/hr-team"],
    ["admin", "/admin/matching", "/admin/matching"],
  ]) {
    const html = render(role, "authenticated", path);
    const current = Array.from(html.matchAll(/href="([^"]+)" aria-current="page"/g), match => match[1]);
    assert.deepEqual(current, [expected], path);
    assert.equal((html.match(/aria-current="page"/g) || []).length, 1, path);
  }
  for (const path of ["/jobs/one", "/jobs/one/applications", "/jobs/one/edit", "/jobs/new", "/jobs/mine"]) {
    const html = render("enterprise", "authenticated", path);
    const current = Array.from(html.matchAll(/href="([^"]+)" aria-current="page"/g), match => match[1]);
    assert.deepEqual(current, [], path);
    assert.equal((html.match(/aria-current="page"/g) || []).length, 0, path);
  }
});

test("the applicant capsule drops the example link and the header renders one menu", () => {
  const html = render("student", "authenticated", "/demo/enterprise-scenario");
  assert.doesNotMatch(html, /site-nav-toggle|id="site-more-navigation"|aria-expanded=/);
  assert.doesNotMatch(html, /\/demo\/enterprise-scenario|企业对照示例/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 0);
  assert.deepEqual(links(html, "更多页面"), [
    ["/jobs", "岗位发现"],
    ["/skills", "技能全景"],
    ["/interview", "模拟面试"],
    ["/reports", "我的报告"],
    ["/growth", "材料完善记录"],
    ["/interview?practiceStatus=completed", "练习记录"],
  ]);
  assert.doesNotMatch(navigation(html, "更多页面"), /aria-current="page"/);
});
