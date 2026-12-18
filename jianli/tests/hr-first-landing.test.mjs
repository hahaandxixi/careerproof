import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";
import {
  checkedReturnPath, registrationDefaultRole, roleReturnPath, safeReturnPath,
} from "../src/lib/auth-return.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function loadComponent(sourcePath, modules) {
  const source = readFileSync(new URL(sourcePath, import.meta.url), "utf8");
  const { code } = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports.default;
}

function homeModules({ react, api, user, router }) {
  return {
    react,
    "@/lib/demo-display-identity.js": identity,
    "next/navigation": { useRouter: () => router },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/api/client": {
      api,
      errorMessage: reason => reason instanceof Error ? reason.message : String(reason),
    },
    "./IdentityName": { __esModule: true, default: ({ name }) => name },
    "./AuthProvider": { useAuth: () => ({ user, status: "authenticated", reload() {} }) },
  };
}

const enterpriseUser = { id: "account-1", displayName: "当前用户", role: "enterprise" };
const plannedJobs = [{ id: "job-owned", title: "后端开发", companyName: "合成企业", status: "published" }];

function renderHome({ role = "enterprise", work, user } = {}) {
  let cursor = 0;
  const values = [work, [], false, 0];
  const react = {
    ...React,
    useState: () => [values[cursor++], () => {}],
    useEffect: () => {},
  };
  const component = loadComponent("../src/components/HomeWorkspace.tsx", homeModules({
    react,
    api: new Proxy({}, { get() { throw new Error("SSR must not request data"); } }),
    user: user ?? (role ? { ...enterpriseUser, role } : null),
    router: { replace() {} },
  }));
  return renderToStaticMarkup(React.createElement(component, null, "公共介绍"));
}

function createHomeInteraction({ api, router, user = enterpriseUser }) {
  const cells = [];
  let cursor = 0;
  let dirty = false;
  const same = (left, right) => Boolean(left && right) &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    ...React,
    useState(initial) {
      const index = cursor++;
      const cell = cells[index] ??= {
        kind: "state", value: typeof initial === "function" ? initial() : initial,
      };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) {
          cell.value = value;
          dirty = true;
        }
      }];
    },
    useEffect(run, deps) {
      const index = cursor++;
      const cell = cells[index] ??= { kind: "effect" };
      if (!same(cell.deps, deps)) {
        cell.deps = deps;
        cell.pending = run;
      }
    },
  };
  const component = loadComponent("../src/components/HomeWorkspace.tsx", homeModules({
    react, api, user, router,
  }));
  async function settle() {
    let html = "";
    for (let round = 0; round < 24; round++) {
      cursor = 0;
      dirty = false;
      html = renderToStaticMarkup(React.createElement(component, null, "公共介绍"));
      for (const cell of cells) {
        if (cell.kind !== "effect" || !cell.pending) continue;
        const run = cell.pending;
        cell.pending = null;
        const cleanup = run();
        if (typeof cleanup === "function") cell.cleanup = cleanup;
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!dirty && cells.every(cell => cell.kind !== "effect" || !cell.pending)) return html;
    }
    return html;
  }
  return { settle };
}

test("verified HR gets the recruitment desk as the enterprise role default without overriding explicit deep links", async () => {
  const hr = [{ role: "owner" }, { role: "hr" }];
  const calls = [];
  const api = {
    listEnterprises: async () => { calls.push("memberships"); return hr; },
    jobApplications: async (...args) => { calls.push(["jobApplications", ...args]); },
  };
  assert.equal(await checkedReturnPath(null, "enterprise", api), "/recruitment");
  assert.equal(await checkedReturnPath("", "enterprise", api), "/recruitment");
  assert.deepEqual(calls, ["memberships", "memberships"]);

  calls.length = 0;
  assert.equal(await checkedReturnPath("/jobs/mine", "enterprise", api), "/jobs/mine");
  assert.equal(await checkedReturnPath("/jobs/owned/applications", "enterprise", api), "/jobs/owned/applications");
  assert.equal(await checkedReturnPath(null, "student", api), "/portfolio");
  assert.deepEqual(calls, [["jobApplications", "owned", 1, 1]]);
});

test("only HR memberships open the recruitment deep link; other roles and failed reads keep their defaults", async () => {
  for (const memberships of [[], [{ role: "reviewer" }], [{ role: "member" }]]) {
    assert.equal(await checkedReturnPath(null, "enterprise", { listEnterprises: async () => memberships }), "/jobs/mine");
  }
  const offline = { listEnterprises: async () => { throw new Error("offline"); } };
  const owner = { listEnterprises: async () => [{ role: "owner" }] };
  assert.equal(await checkedReturnPath(null, "enterprise", owner), "/");
  assert.equal(await checkedReturnPath("/jobs/mine", "enterprise", owner), "/jobs/mine");
  assert.equal(await checkedReturnPath("/admin/matching", "admin", {}), "/admin/matching");
  assert.equal(await checkedReturnPath("/admin/matching", "student", {}), "/portfolio");
  assert.equal(await checkedReturnPath("/admin/matching", "enterprise", owner), "/jobs/mine");
  assert.equal(await checkedReturnPath(null, "enterprise", offline), "/jobs/mine");
  assert.equal(await checkedReturnPath(null, "enterprise", {}), "/jobs/mine");

  const hrApi = { listEnterprises: async () => [{ role: "hr" }] };
  assert.equal(await checkedReturnPath("/recruitment#score", "enterprise", hrApi), "/recruitment#score");
  assert.equal(await checkedReturnPath("/recruitment#results", "enterprise", { listEnterprises: async () => [{ role: "owner" }] }), "/jobs/mine");
  assert.equal(await checkedReturnPath("/recruitment#score", "student", hrApi), "/portfolio");
  assert.equal(await checkedReturnPath(null, "student", hrApi), "/portfolio");
  assert.equal(await checkedReturnPath("/recruitment#score", "admin", hrApi), "/jobs");
  assert.equal(roleReturnPath("/recruitment#archive", "student"), "/portfolio");
  assert.equal(roleReturnPath("/recruitment#archive", "admin"), "/jobs");
  assert.equal(roleReturnPath("/recruitment#archive", "enterprise"), "/recruitment#archive");
  assert.equal(registrationDefaultRole("/recruitment#preview"), "enterprise");
  assert.equal(safeReturnPath("/recruitment#preview"), "/recruitment#preview");
  assert.equal(safeReturnPath("//evil.test/recruitment"), null);
});

test("enterprise home shows HR members and invitations only for a verified owner membership", () => {
  const owner = renderHome({ work: { notifications: [], jobs: plannedJobs, memberships: [{ role: "owner" }] } });
  assert.ok(owner.includes('href="/hr-team"'));
  assert.ok(owner.includes("HR 成员与邀请"));
  assert.ok(owner.includes('href="/jobs/mine"'));
  assert.ok(owner.includes('href="/jobs/new"'));

  for (const memberships of [[], [{ role: "reviewer" }], [{ role: "member" }], undefined]) {
    const html = renderHome({ work: { notifications: [], jobs: plannedJobs, memberships } });
    assert.ok(!html.includes('href="/hr-team"'));
  }
  const reviewer = renderHome({ work: { notifications: [], jobs: plannedJobs, memberships: [{ role: "reviewer" }] } });
  assert.ok(!reviewer.includes('href="/hr-team"'));
  assert.ok(reviewer.includes("企业工作台"));
});

test("HR landing skips the saved-job desk and redirects once; non-HR and failed reads stay on the saved desk", async () => {
  const hrCalls = [];
  const hrRouter = { replaced: [], replace(path) { this.replaced.push(path); } };
  const hr = createHomeInteraction({
    router: hrRouter,
    api: {
      listEnterprises: async () => { hrCalls.push("memberships"); return [{ role: "hr" }]; },
      listJobs: async () => { hrCalls.push("jobs"); return { items: plannedJobs }; },
      notifications: async () => { hrCalls.push("notifications"); return { items: [] }; },
    },
  });
  const hrHtml = await hr.settle();
  assert.deepEqual(hrRouter.replaced, ["/recruitment"]);
  assert.deepEqual(hrCalls, ["memberships"], "HR redirect must not preload the saved-job desk");
  assert.match(hrHtml, /正在打开招聘工作台/);
  assert.match(hrHtml, /href="\/recruitment"/);
  assert.doesNotMatch(hrHtml, /企业工作台|\/jobs\/job-owned\/applications/);

  const ownerRouter = { replaced: [], replace(path) { this.replaced.push(path); } };
  const ownerCalls = [];
  const owner = createHomeInteraction({
    router: ownerRouter,
    api: {
      listEnterprises: async () => { ownerCalls.push("memberships"); return [{ role: "owner" }]; },
      listJobs: async () => { ownerCalls.push("jobs"); return { items: plannedJobs }; },
      notifications: async () => { ownerCalls.push("notifications"); return { items: [] }; },
    },
  });
  const ownerHtml = await owner.settle();
  assert.deepEqual(ownerRouter.replaced, []);
  assert.deepEqual(ownerCalls, ["memberships", "jobs", "notifications"]);
  assert.match(ownerHtml, /href="\/hr-team"/);
  assert.match(ownerHtml, /href="\/jobs\/job-owned\/applications"/);

  const reviewerRouter = { replaced: [], replace(path) { this.replaced.push(path); } };
  const reviewer = createHomeInteraction({
    router: reviewerRouter,
    api: {
      listEnterprises: async () => [{ role: "reviewer" }],
      listJobs: async () => ({ items: [] }),
      notifications: async () => ({ items: [] }),
    },
  });
  const reviewerHtml = await reviewer.settle();
  assert.deepEqual(reviewerRouter.replaced, []);
  assert.doesNotMatch(reviewerHtml, /href="\/hr-team"|\/recruitment/);
  assert.match(reviewerHtml, /企业工作台/);

  const offlineRouter = { replaced: [], replace(path) { this.replaced.push(path); } };
  const offline = createHomeInteraction({
    router: offlineRouter,
    api: {
      listEnterprises: async () => { throw new Error("offline"); },
      listJobs: async () => ({ items: [] }),
      notifications: async () => ({ items: [] }),
    },
  });
  const offlineHtml = await offline.settle();
  assert.deepEqual(offlineRouter.replaced, []);
  assert.match(offlineHtml, /企业成员身份读取失败/);
  assert.match(offlineHtml, /重试读取/);
  assert.doesNotMatch(offlineHtml, /href="\/hr-team"/);
});

test("HR desk keeps paged access checks and exposes management links", () => {
  const source = readFileSync(new URL("../src/components/RecruitmentDesk.tsx", import.meta.url), "utf8");
  assert.match(source, /<Link[^>]*href="\/jobs\/mine"[^>]*>岗位管理<\/Link>/);
  assert.match(source, /canManageTeam && <a[^>]*href="\/hr-team"[^>]*>HR 成员与邀请<\/a>/);
  assert.match(source, /readRecruitmentPage/);
  assert.doesNotMatch(source, /\breadRecruitment\s*\(/);
  assert.match(source, /ACCESS_POLL_INTERVAL_MS = 700/);
  assert.match(source, /setCanManageTeam\(false\)/);
  const css = readFileSync(new URL("../src/components/RecruitmentDesk.module.css", import.meta.url), "utf8");
  assert.match(css, /\.topActions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.topActions\s*\{[^}]*gap:\s*8px/);
});
