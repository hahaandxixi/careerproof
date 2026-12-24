import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { transform } from "sucrase";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

registerHooks({ resolve: (id, context, next) => next(id === "./notification-session" ? "./notification-session.ts" : id, context) });
const navigation = await import("../src/lib/site-navigation.ts");
const { readWorkspace, saveWorkspace } = await import("../src/lib/workspace.ts");
const { currentSiteHref, enterpriseAccess, siteNavigation } = navigation;
const require = createRequire(import.meta.url);
const links = (...args) => siteNavigation(...args).groups.flatMap(group => group.links);
const hrefs = (...args) => links(...args).map(link => link.href);
const groupHrefs = groups => groups.flatMap(group => group.links.map(link => link.href));
function current(href) {
  const url = new URL(href, "https://test.invalid");
  return currentSiteHref(url.pathname, url.searchParams, url.hash);
}

test("求职者投递记录紧跟我的材料独立展示，子页只匹配一项", () => {
  const groups = siteNavigation("student").groups;
  assert.deepEqual(groups.map(group => group.title ?? group.links[0].label),
    ["工作台", "我的材料", "投递记录", "岗位中心", "能力中心", "面试练习"]);
  assert.deepEqual(hrefs("student"), ["/applications", "/portfolio", "/applications?tab=tracking", "/jobs", "/recommendations",
    "/skills", "/reports", "/interview"]);
  assert.equal(groups[1].title, undefined);
  assert.equal(groups[2].title, undefined);
  assert.deepEqual(groups[2].links.map(link => link.label), ["投递记录"]);
  assert.deepEqual(groups[3].links.map(link => link.label), ["岗位发现", "推荐岗位"]);
  assert.equal(current("/portfolio?match=1"), "/portfolio");
  for (const [url, active] of [
    ["/applications#workbench-reports", "/applications"], ["/applications?messages=1", "/applications"],
    ["/applications#application-abc01234-dead-beef-dada-abc01234abcd", "/applications?tab=tracking"],
    ["/applications?page=2", "/applications?tab=tracking"], ["/interview?practiceSkill=Java&practiceStatus=completed", "/interview"],
    ["/interview/practice-1", "/interview"], ["/materials/project/one", "/portfolio"], ["/reports/fixed", "/reports"],
    ["/tasks/one", "/reports"], ["/growth", "/reports"], ["/growth/task", "/reports"], ["/jobs/one", "/jobs"],
  ]) assert.deepEqual(hrefs("student").filter(href => href === current(url)), [active], url);
});

test("单角色企业身份按角色开放对应入口，多角色与失效选择不会获得招聘权限", () => {
  assert.equal(enterpriseAccess([{ role: "hr" }]), "hr");
  assert.equal(enterpriseAccess([{ role: "owner" }]), "owner");
  assert.equal(enterpriseAccess([{ role: "reviewer" }]), "reviewer");
  for (const memberships of [
    [], [{ role: "member" }],
    [{ role: "owner" }, { role: "hr" }],
    [{ role: "hr" }, { role: "reviewer" }],
    [{ role: "owner" }, { role: "hr" }, { role: "reviewer" }],
  ]) assert.equal(enterpriseAccess(memberships), "member");
  const hr = enterpriseAccess([{ role: "hr" }]);
  const stages = ["/recruitment", "/recruitment?queue=all#schedule", "/recruitment#score", "/recruitment#results", "/recruitment#archive"];
  assert.deepEqual(hrefs("enterprise", hr).filter(href => href.startsWith("/recruitment")), stages);
  for (const url of stages) assert.equal(current(url), url);
  assert.deepEqual(hrefs("enterprise", hr), [...stages, "/jobs/mine", "/jobs/mine#assignments", "/notifications"]);
  for (const url of ["/hr-team#invite", "/jobs/mine#assignments"]) assert.equal(current(url), url);
  assert.equal(current("/hr-team#codes"), "/hr-team#invite");
  assert.equal(current("/recruitment#feedback"), "/recruitment#results");
  assert.equal(currentSiteHref("/jobs/new", new URLSearchParams(), "", "hr"), "/jobs/mine");
  assert.equal(current("/jobs/new"), "/jobs/new");
  const owner = enterpriseAccess([{ role: "owner" }]);
  assert.equal(siteNavigation("enterprise", owner).label, "企业管理员");
  assert.deepEqual(hrefs("enterprise", owner), ["/hr-team", "/hr-team#invite"]);
  const reviewer = enterpriseAccess([{ role: "reviewer" }]);
  assert.equal(siteNavigation("enterprise", reviewer).label, "用人部门");
  assert.deepEqual(hrefs("enterprise", reviewer), ["/", "/#interviews", "/#rating", "/notifications"]);
  for (const scope of [undefined, enterpriseAccess([]), enterpriseAccess([{ role: "owner" }, { role: "hr" }])]) {
    assert.equal(siteNavigation("enterprise", scope).label, "企业空间");
    assert.deepEqual(hrefs("enterprise", scope), ["/"]);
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

test("用人部门按核验、面试安排、面试评分区分入口和岗位回链，其他身份不变", () => {
  const path = "/jobs/id/applications";
  const query = new URLSearchParams("applicationId=abc");
  for (const hash of ["", "#application-abc", "#technical-handoff", "#technical-history"]) {
    assert.equal(currentSiteHref(path, query, hash, "reviewer"), "/");
  }
  assert.equal(currentSiteHref(path, query, "#technical-score", "reviewer"), "/");
  for (const section of ["interviews", "rating"]) {
    const href = "/#" + section;
    assert.equal(currentSiteHref("/", new URLSearchParams(), "#" + section, "reviewer"), href);
    assert.equal(currentSiteHref(path, new URLSearchParams("queue=job-" + section), "#technical-score", "reviewer"), href);
    assert.equal(currentSiteHref("/jobs/id", new URLSearchParams("review=" + section), "", "reviewer"), href);
  }
  assert.equal(currentSiteHref(path, new URLSearchParams(), "", "reviewer"), "/");
  assert.equal(currentSiteHref("/jobs/mine", new URLSearchParams(), "", "reviewer"), "/");
  assert.equal(currentSiteHref("/jobs/id", new URLSearchParams("review=mine"), "", "reviewer"), "/");
  assert.equal(currentSiteHref(path, query, "#application-abc"), "/jobs/mine");
});

const source = readFileSync(new URL("../src/components/SiteSidebar.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
function shell({ role, status = "authenticated", desktop = true, previous = false, error = "", hash = "#score", search = "" }) {
  const user = role && { role, id: "current" };
  const state = [false, { access: "hr", subject: previous ? { role, id: "previous" } : user }];
  const modules = {
    react: { ...React, useState: initial => [state.length ? state.shift() : initial, () => {}],
      useSyncExternalStore: subscribe => subscribe.name === "subscribeToViewport" ? desktop : hash },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({href,children,prefetch,...rest}) => React.createElement("a", {href,...rest,"data-spa":"1"}, children) },
    "next/navigation": { usePathname: () => "/recruitment", useSearchParams: () => new URLSearchParams(search) },
    "@/lib/api/client": { api: { listEnterprises: async () => [] }, errorMessage: String },
    "@/lib/workspace": { readWorkspace, saveWorkspace },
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

test("求职者侧栏保留我的报告短标题，右侧提示与直达链接分开", () => {
  const html = shell({ role: "student" });
  const link = html.match(/<a [^>]*href="\/reports"[^>]*>.*?<\/a>/)?.[0];
  assert.ok(link);
  assert.match(link, /<span>我的报告<\/span><\/a>$/);
  assert.doesNotMatch(link, /title=|aria-haspopup|我的职业匹配报告/);
  const id = link.match(/aria-describedby="([^"]+)"/)?.[1];
  assert.ok(id && html.includes(`id="${id}" role="tooltip">我的职业匹配报告</span>`));
  for (const opts of [{ role: "admin" }, { role: "student", desktop: false }]) {
    assert.doesNotMatch(shell(opts), /我的职业匹配报告/);
  }
  const css = readFileSync(new URL("../src/components/SiteSidebar.module.css", import.meta.url), "utf8");
  assert.match(css, /\.reportTip\s*\{[^}]*position: fixed;[^}]*anchor\(right\)[^}]*visibility: hidden;/);
  assert.match(css, /:is\(:hover, :focus-visible\) \+ \.reportTip\s*\{[^}]*visibility: visible;[^}]*300ms/);
  assert.match(css, /:focus-visible \+ \.reportTip\s*\{[^}]*transition-delay: 0s;/);
});

test("HR 侧栏从结果、归档和单人详情进入完整约面队列，详情与通知保留高亮", () => {
  for (const [search, hash, active] of [
    ["", "#results", false], ["?applicationId=previous", "#archive", false],
    ["?applicationId=previous", "#schedule", true], ["?requestId=current", "", true],
    ["", "#schedule", true], ["?queue=all", "#schedule", true],
  ]) {
    const html = shell({ role: "enterprise", search, hash });
    const link = html.match(/<a [^>]*title="面试预约"[^>]*>/)?.[0];
    assert.ok(link);
    assert.match(link, /href="\/recruitment\?queue=all#schedule"/);
    assert.doesNotMatch(link, /applicationId|requestId|data-spa/);
    assert.equal(link.includes('aria-current="page"'), active);
    assert.equal(html.match(/aria-current="page"/g)?.length, 1);
  }
});

test("侧栏和窄屏账户菜单不沿用其他账户的 HR 身份，公共页保持原布局", () => {
  const html = shell({ role: "enterprise" });
  assert.match(html, /href="\/recruitment#score"[^>]*aria-current="page"/);
  assert.equal(html.match(/aria-current="page"/g)?.length, 1);
  // Returning from a fragment must also notify the desk when the hash becomes empty.
  assert.doesNotMatch(html, /href="\/recruitment"[^>]*data-spa/);
  assert.equal(navigation.currentSiteHref("/recruitment", new URLSearchParams("requestId=r"), ""), "/recruitment?queue=all#schedule");
  assert.match(html, /aria-controls="site-navigation"/);
  assert.match(html, /aria-label="招聘管理" aria-expanded="true" aria-controls="[^"]+"/);
  assert.match(html, /aria-label="岗位管理" aria-expanded="false"/);
  assert.doesNotMatch(html, /inert=""[^>]*><div[^>]*><a[^>]*href="\/recruitment"/);
  assert.match(shell({ role: "enterprise", desktop: false }), /<header>\/recruitment<\/header>/);
  assert.match(shell({ role: "student", desktop: false }), /\/reports/);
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
  const tracking = 'href="/applications?tab=tracking"';
  assert.equal(html.split(tracking).length, 2);
  assert.ok(html.indexOf('href="/applications"') < html.indexOf('href="/portfolio"'));
  assert.ok(html.indexOf('href="/portfolio"') < html.indexOf(tracking));
  assert.ok(html.indexOf(tracking) < html.indexOf('aria-label="岗位中心"'));
});

function sidebarText(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(sidebarText).join("");
  if (!React.isValidElement(node)) return "";
  return sidebarText(node.props?.children);
}

function findElements(node, predicate, out = []) {
  if (Array.isArray(node)) { for (const item of node) findElements(item, predicate, out); return out; }
  if (!React.isValidElement(node)) return out;
  if (predicate(node)) out.push(node);
  findElements(node.props?.children, predicate, out);
  return out;
}

function withSessionWorkspace(userId, saved) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const store = new Map();
  if (saved) store.set(`careerproof-workspace:${userId}`, JSON.stringify(saved));
  globalThis.sessionStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
  };
  return () => {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  };
}

async function renderSidebar({
  role = "enterprise", id = "current", status = "authenticated", error = "",
  desktop = true, memberships = [], saved = null, reject = false,
} = {}) {
  const restore = withSessionWorkspace(id, saved);
  const apiCalls = [];
  const cells = [];
  let cursor = 0;
  const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    ...React,
    useState(initial) {
      const index = cursor++;
      const cell = cells[index] ??= { kind: "state", value: typeof initial === "function" ? initial() : initial };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) cell.value = value;
      }];
    },
    useEffect(run, deps) {
      const index = cursor++;
      const cell = cells[index] ??= { kind: "effect" };
      if (!sameDeps(cell.deps, deps)) { cell.deps = deps; cell.pending = run; }
    },
    useSyncExternalStore(subscribe) {
      return subscribe.name === "subscribeToViewport" ? desktop : "";
    },
    useId() { return `test-id-${cursor++}`; },
    useRef(initial) {
      const index = cursor++;
      const cell = cells[index] ??= { kind: "ref", value: { current: initial } };
      return cell.value;
    },
  };
  const user = role ? { id, role, displayName: "合成用户" } : null;
  const LinkStub = ({ href, children, ...rest }) => React.createElement("a", { href, ...rest }, children);
  function SiteHeaderStub() { return null; }
  const modules = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: LinkStub },
    "next/navigation": { usePathname: () => "/recruitment", useSearchParams: () => new URLSearchParams() },
    "@/lib/api/client": {
      api: {
        listEnterprises: async () => {
          apiCalls.push("memberships");
          if (reject) throw new Error("offline");
          return memberships;
        },
      },
      errorMessage: String,
    },
    "@/lib/workspace": { readWorkspace, saveWorkspace },
    "@/lib/site-navigation": navigation,
    "./SiteSidebar.module.css": { __esModule: true, default: {} },
    "./AuthProvider": { useAuth: () => ({ user, status, error, reload() {} }) },
    "./SiteHeader": { __esModule: true, default: SiteHeaderStub },
  };
  const compiled = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, compiled, compiled.exports);
  let tree;
  for (let round = 0; round < 12; round++) {
    cursor = 0;
    tree = compiled.exports.default({ children: "页面内容" });
    const pending = cells.filter(cell => cell.kind === "effect" && cell.pending);
    if (!pending.length) break;
    for (const cell of pending) {
      const run = cell.pending;
      cell.pending = null;
      const cleanup = run();
      if (typeof cleanup === "function") cell.cleanup = cleanup;
    }
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  const header = findElements(tree, node => node.type === SiteHeaderStub)[0];
  const nav = findElements(tree, node => Array.isArray(node.props?.groups))[0];
  const workspaceTools = header?.props?.workspaceTools;
  const workspaceAnchors = findElements(workspaceTools, node => node.type === LinkStub || node.type === "a")
    .map(node => ({ href: node.props.href, text: sidebarText(node.props.children) }));
  return {
    apiCalls,
    groups: nav?.props?.groups ?? [],
    workspaceText: sidebarText(workspaceTools),
    workspaceAnchors,
    restore,
  };
}

test("侧栏采用当前账号已选且仍有效的企业工作台，切换失效选择不会保留旧 HR 权限", async () => {
  const savedHr = { id: "ent-hr", name: "云栈科技", role: "hr", code: "YUNZ1234" };
  const active = [
    savedHr,
    { id: "ent-owner", name: "青禾科技", role: "owner", code: "QING2222" },
  ];
  const selected = await renderSidebar({ memberships: active, saved: savedHr });
  try {
    assert.deepEqual(selected.apiCalls, ["memberships"]);
    assert.match(selected.workspaceText, /云栈科技/);
    assert.match(selected.workspaceText, /HR/);
    assert.deepEqual(selected.workspaceAnchors, [{ href: "/?switch=1", text: "切换身份" }]);
    assert.deepEqual(groupHrefs(selected.groups), hrefs("enterprise", "hr"));
  } finally {
    selected.restore();
  }

  const stale = await renderSidebar({
    memberships: active,
    saved: { id: "ent-revoked", name: "旧企业", role: "hr", code: "OLD" },
  });
  try {
    assert.deepEqual(groupHrefs(stale.groups), ["/"]);
    assert.match(stale.workspaceText, /企业空间/);
    assert.doesNotMatch(stale.workspaceText, /旧企业|HR/);
    assert.deepEqual(stale.workspaceAnchors, [{ href: "/?switch=1", text: "切换身份" }]);
  } finally {
    stale.restore();
  }

  const wrongRole = await renderSidebar({
    memberships: [
      { id: "ent-1", name: "云栈科技", role: "owner", code: "A" },
      { id: "ent-2", name: "青禾科技", role: "reviewer", code: "B" },
    ],
    saved: { id: "ent-1", name: "云栈科技", role: "hr", code: "A" },
  });
  try {
    assert.deepEqual(groupHrefs(wrongRole.groups), ["/"]);
    assert.match(wrongRole.workspaceText, /企业空间/);
    assert.doesNotMatch(wrongRole.workspaceText, /云栈科技|HR/);
  } finally {
    wrongRole.restore();
  }

  const singleOwner = await renderSidebar({
    memberships: [{ id: "ent-1", name: "云栈科技", role: "owner", code: "A" }],
    saved: { id: "ent-1", name: "云栈科技", role: "hr", code: "A" },
  });
  try {
    assert.deepEqual(groupHrefs(singleOwner.groups), ["/hr-team", "/hr-team#invite"]);
    assert.match(singleOwner.workspaceText, /云栈科技/);
    assert.match(singleOwner.workspaceText, /企业管理员/);
    assert.doesNotMatch(singleOwner.workspaceText, /HR/);
  } finally {
    singleOwner.restore();
  }

  const offline = await renderSidebar({ memberships: active, saved: savedHr, reject: true });
  try {
    assert.deepEqual(groupHrefs(offline.groups), ["/"]);
    assert.match(offline.workspaceText, /企业空间/);
    assert.match(offline.workspaceText, /重试读取企业身份/);
    assert.doesNotMatch(offline.workspaceText, /云栈科技|HR/);
  } finally {
    offline.restore();
  }
});
