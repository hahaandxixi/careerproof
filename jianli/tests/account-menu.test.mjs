import test from "node:test";
import * as demoIdentity from "../src/lib/demo-display-identity.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
let user = null;
let count = 1200;
function loadLib(file, dependencies = {}) {
  const source = readFileSync(new URL(`../src/lib/${file}`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "imports"], production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in dependencies, `unexpected dependency: ${id}`);
    return dependencies[id];
  }, mod, mod.exports);
  return mod.exports;
}
const notifications = loadLib("notification-session.ts");
const navigation = loadLib("site-navigation.ts", { "./notification-session": notifications });
const modules = {
  "@/lib/demo-display-identity.js": demoIdentity,
  "@/lib/site-navigation": navigation,
  react: React,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: props => React.createElement("a", props) },
  "./StudentMessages":{openStudentMessages:()=>{}},
  "./RoleGuide": { __esModule: true, default: () => null },
  "./QuickCommandPalette": { __esModule: true, default: () => null },
  "next/navigation": { usePathname: () => "/jobs/mine", useRouter: () => ({}) },
  "./AuthProvider": { useAuth: () => ({ user, status: "authenticated", logout() {}, reload() {} }) },
  "./NotificationLink": { __esModule: true, default: ({ render }) => user && ["student", "enterprise"].includes(user.role) ? render(count) : null },
  "./LoginLink": { __esModule: true, default: ({ register, children, ...props }) => React.createElement("a", { ...props, href: register ? "/register" : "/login" }, children) },
  "./SiteHeader.module.css": { __esModule: true, default: {} },
  "@/lib/api/client": { errorMessage: String },
};
function load(name) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected dependency: ${id}`); return modules[id];
  }, mod, mod.exports);
  modules[`./${name}`] = mod.exports;
  return mod.exports.default;
}
const Menu = load("AccountMenu");
load("StudentAccountMenu");
const Header = load("SiteHeader");
const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));

test("enterprise menu preserves exact unread count and identity without student-only routes", () => {
  const name = "很长的合成企业名称".repeat(10);
  const html = render(Menu, { role: "enterprise", name, unreadCount: 1200, busy: true, onLogout() {} });
  assert.match(html, /1200 条未读通知/);
  assert.match(html, /99\+/);
  assert.match(html, /通知（1200 未读）/);
  assert.ok(html.includes(name));
  assert.match(html, /disabled=""/);
  assert.match(html, /退出中…/);
  assert.match(html, /href="\/notifications"/);
  assert.doesNotMatch(html, /工作台|\/portfolio|\/growth|\/reports/);
});

test("unknown and zero unread counts do not fabricate a badge", () => {
  for (const unreadCount of [null, 0]) {
    const html = render(Menu, { role: "enterprise", name: "企业", unreadCount, busy: false, onLogout() {} });
    assert.doesNotMatch(html, /条未读通知|99\+/);
    assert.equal(html.includes("通知（0 未读）"), unreadCount === 0);
    assert.match(html, /退出登录/);
  }
});

test("header keeps each role's original navigation, including admin logout without notification support", () => {
  for (const role of ["student", "enterprise", "admin", null]) {
    user = role ? { id: role, role, displayName: `${role}-identity` } : null;
    count = 7;
    const html = render(Header);
    if (role === "enterprise") {
      assert.match(html, /企业账户/); assert.match(html, /通知（7 未读）/);
      assert.match(html, /href="\/"[^>]*>工作台/);
      assert.match(html, /href="\/hr-team"[^>]*>团队成员与分工/);
      assert.match(html, /href="\/\?switch=1"[^>]*>切换企业和身份/);
      assert.doesNotMatch(html, /aria-current="page"/);
      assert.doesNotMatch(html, /我的材料|岗位报告|企业对照|面试评分/);
    } else if (role === "student") {
      assert.match(html, /求职者账户/); assert.match(html, /href="\/applications"[^>]*>工作台/); assert.match(html, /href="\/applications\?messages=1"[^>]*>消息/); assert.doesNotMatch(html, /求职概览/);
      assert.doesNotMatch(html, /岗位管理|发布岗位/);
    } else if (role === "admin") {
      assert.match(html, /admin-identity/); assert.match(html, />退出<\/button>/);
      assert.match(html, /href="\/admin\/matching"[^>]*>求职转化/);
      assert.match(html, /企业对照/); assert.match(html, /岗位报告/);
    } else {
      assert.match(html, /href="\/login"/); assert.match(html, /href="\/register"/);
      assert.doesNotMatch(html, /退出|我的材料|岗位管理/);
    }
  }
});

test("the applicant header keeps four compact workflows and hands secondary pages to one identity capsule",()=>{
 user={id:"student",role:"student",displayName:"合成学生"};
 const html=render(Header),primary=html.match(/<nav aria-label="主导航"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
 assert.ok(primary);
 // Round 9: secondary pages are handed to the single capsule, not a second menu.
 assert.doesNotMatch(html,/site-nav-toggle|id="site-more-navigation"|aria-expanded=/);
 assert.deepEqual([...primary.matchAll(/href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(match=>[match[1],match[2]]),[
   ["/applications","工作台"],["/portfolio","我的材料"],["/recommendations","推荐岗位"],
   ["/applications?tab=tracking","投递记录"],
 ]);
 const more=html.match(/<nav aria-label="更多页面"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
 assert.ok(more);
 assert.deepEqual([...more.matchAll(/href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(match=>[match[1],match[2]]),[
   ["/jobs","岗位发现"],["/skills","技能全景"],["/interview","模拟面试"],
   ["/reports","我的报告"],
 ]);
 assert.doesNotMatch(html,/\/demo\/enterprise-scenario|企业对照示例/);
 assert.ok(!html.includes("补证任务"));
 const customMore=render(Menu,{role:"student",name:"学生",unreadCount:0,busy:false,onLogout(){},moreLinks:[
   {href:"/skills",label:"技能全景"},{href:"/reports",label:"我的报告"},
 ]}).match(/<nav aria-label="更多页面"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
 assert.ok(customMore);
 assert.deepEqual([...customMore.matchAll(/href="([^"]+)"/g)].map(value=>value[1]),["/skills","/reports"]);
 const menu=render(Menu,{role:"student",name:"学生",unreadCount:0,busy:false,onLogout(){}});
 assert.doesNotMatch(menu,/href="\/growth"|历史补证记录/);
 assert.doesNotMatch(menu,/aria-label="更多页面"/,"没有次级页面时不渲染空分组");
});

test("student avatar has a number only for unread messages and keeps the exact count in its menu", () => {
  const props = { role: "student", name: "林晓", busy: false, onLogout() {} };
  const empty = render(Menu, { ...props, unreadCount: 0 });
  assert.match(empty, /求职者端 · <\/span>林晓/);
  assert.match(empty, /消息（0 未读）/);
  assert.doesNotMatch(empty, /account-unread/);
  assert.doesNotMatch(render(Menu, { ...props, unreadCount: null }), /account-unread|消息（0 未读）/);
  const unread = render(Menu, { ...props, unreadCount: 7 });
  assert.match(unread, /7 条未读通知/);
  assert.match(unread, /aria-hidden="true">林<\/span>.*account-unread[^>]+>7<\/span>/);
  const many = render(Menu, { ...props, unreadCount: 120 });
  assert.match(many, /account-unread[^>]+>99\+<\/span>/);
  assert.match(many, /消息（120 未读）/);
});

test("registered identity keeps a natural name and usable account actions",()=>{
 const saved={id:"3e1e80a0-c7e0-4203-9aa9-f770b7ba3fe3",role:"student",displayName:"首页验收学生（合成）"};
 for(const current of [saved,JSON.parse(JSON.stringify(saved))]){
  user=current;const html=render(Header);const summary=html.match(/<summary[^>]*>[\s\S]*?<\/summary>/)[0];
  assert.match(summary,/陈同学/);assert.doesNotMatch(summary,/示例|演示/);assert.doesNotMatch(summary,/首页验收/);
  assert.doesNotMatch(html,/数据说明|虚构资料/);assert.match(html,/陈同学 · 求职者/);assert.match(html,/消息/);assert.match(html,/退出登录/);assert.doesNotMatch(html,/首页验收学生（合成）/);
 }
 assert.equal(saved.displayName,"首页验收学生（合成）");
 user={id:"unknown",role:"student",displayName:"小江"};const actual=render(Header);assert.match(actual,/小江/);assert.doesNotMatch(actual,/示例账号原名/);
});



