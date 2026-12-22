import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";
import {
  checkedReturnPath, registrationDefaultRole, roleReturnPath, safeReturnPath,
} from "../src/lib/auth-return.ts";
import { readWorkspace, saveWorkspace } from "../src/lib/workspace.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };

function loadModule(sourcePath, modules) {
  const source = readFileSync(new URL(sourcePath, import.meta.url), "utf8");
  const { code } = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

function expandTree(node) {
  if (Array.isArray(node)) return node.map(expandTree);
  if (!React.isValidElement(node)) return node;
  if (typeof node.type === "function") return expandTree(node.type(node.props));
  const children = node.props?.children;
  if (children === undefined) return node;
  return React.cloneElement(node, undefined, ...React.Children.toArray(children).map(expandTree));
}

function walkNodes(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(walkNodes)];
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!React.isValidElement(node)) return "";
  return textOf(node.props.children);
}

function installBrowser({ search = "", storage = new Map() } = {}) {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    sessionStorage: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"),
  };
  const navigations = [];
  globalThis.window = {
    location: {
      search,
      replace(path) { navigations.push({ path, replace: true }); },
      assign(path) { navigations.push({ path, replace: false }); },
    },
  };
  globalThis.sessionStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); },
  };
  return {
    navigations,
    storage,
    restore() {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

const enterpriseUser = { id: "account-1", displayName: "当前用户", role: "enterprise" };
const workspaceKey = "careerproof-workspace:account-1";

function createHomeInteraction({
  api = {}, user = enterpriseUser, search = "", storage = new Map(),
  request, errorMessage,
} = {}) {
  const browser = installBrowser({ search, storage });
  const cells = [];
  const reviewQueue = [];
  let cursor = 0;
  let dirty = false;
  let lastTree = null;
  const same = (left, right) => Array.isArray(left) && Array.isArray(right) &&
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
  function ReviewQueueStub({ userId, workspace }) {
    reviewQueue.push({ userId, workspace });
    return React.createElement("section", {
      "data-review-queue-stub": "true",
      "data-enterprise": workspace.id,
      "data-role": workspace.role,
      "data-department": workspace.departmentName ?? "",
      "data-user": userId,
    }, `核验队列占位 · ${workspace.name}`);
  }
  const modules = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/navigation": { useRouter: () => ({ replace() {} }) },
    "@/lib/demo-display-identity.js": identity,
    "@/lib/api/client": {
      api,
      errorMessage: errorMessage ?? (reason => reason instanceof Error ? reason.message : String(reason)),
      request: request ?? (async () => { throw new Error("Unexpected request"); }),
    },
    "@/lib/workspace": { readWorkspace, saveWorkspace },
    "./IdentityKeyReceipt": { __esModule: true, default: () => null },
    "./ReviewQueue": { __esModule: true, default: ReviewQueueStub },
    "./EnterpriseWorkspace.module.css": styleSheet,
    "./IdentityName": { __esModule: true, default: ({ name }) => name },
    "./AuthProvider": { useAuth: () => ({ user, status: "authenticated", reload() {} }) },
  };
  modules["@/lib/departments"] = loadModule("../src/lib/departments.ts", modules);
  const enterpriseWorkspace = loadModule("../src/components/EnterpriseWorkspace.tsx", modules);
  modules["./EnterpriseWorkspace"] = {
    __esModule: true,
    default: enterpriseWorkspace.default,
    EnterpriseWorkspace: enterpriseWorkspace.EnterpriseWorkspace,
  };
  const component = loadModule("../src/components/HomeWorkspace.tsx", modules).default;

  function renderPass() {
    cursor = 0;
    dirty = false;
    const root = React.createElement(component, null, "公共介绍");
    lastTree = expandTree(root);
    return renderToStaticMarkup(lastTree).replace(/<!--.*?-->/g, "");
  }

  async function settle() {
    let html = "";
    for (let round = 0; round < 64; round++) {
      html = renderPass();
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

  return {
    settle,
    tree: () => lastTree,
    nodes: predicate => walkNodes(lastTree).filter(predicate),
    text: textOf,
    navigations: browser.navigations,
    storage: browser.storage,
    reviewQueue,
    restore: browser.restore,
  };
}

function findInput(home, placeholder) {
  const input = home.nodes(node => node.type === "input" && node.props?.placeholder === placeholder)[0];
  assert.ok(input, `missing input ${placeholder}`);
  return input;
}

function findFormWithInput(home, placeholder) {
  const form = home.nodes(node => node.type === "form")
    .find(node => walkNodes(node).some(child => child.props?.placeholder === placeholder));
  assert.ok(form, `missing form with ${placeholder}`);
  return form;
}

function findChoices(home) {
  return home.nodes(node => node.type === "button" &&
    typeof node.props?.className === "string" && node.props.className.includes("choice"));
}

test("enterprise default landing is the home shell; explicit deep links stay and only single-HR recruitment passes", async () => {
  const calls = [];
  const hr = [{ id: "ent-1", name: "合成企业", role: "hr", code: "SYNTH001" }];
  const api = {
    listEnterprises: async () => { calls.push("memberships"); return hr; },
    jobApplications: async (...args) => { calls.push(["jobApplications", ...args]); },
  };
  assert.equal(await checkedReturnPath(null, "enterprise", api), "/");
  assert.equal(await checkedReturnPath("", "enterprise", api), "/");
  assert.equal(await checkedReturnPath("/jobs/mine", "enterprise", api), "/jobs/mine");
  assert.equal(await checkedReturnPath("/jobs/owned/applications", "enterprise", api), "/jobs/owned/applications");
  assert.equal(await checkedReturnPath(null, "student", api), "/portfolio");
  assert.deepEqual(calls, [["jobApplications", "owned", 1, 1]], "default enterprise landing must not choose a desk by calling memberships");

  calls.length = 0;
  assert.equal(await checkedReturnPath("/recruitment#score", "enterprise", api), "/recruitment#score");
  assert.deepEqual(calls, ["memberships"]);
});

test("only single HR memberships open the recruitment deep link; other roles and failed reads keep their defaults", async () => {
  for (const memberships of [[], [{ id: "ent-1", name: "合成企业", role: "reviewer", code: "" }], [{ id: "ent-1", name: "合成企业", role: "member", code: "" }]]) {
    assert.equal(await checkedReturnPath(null, "enterprise", { listEnterprises: async () => memberships }), "/");
  }
  const offline = { listEnterprises: async () => { throw new Error("offline"); } };
  const owner = { listEnterprises: async () => [{ id: "ent-1", name: "合成企业", role: "owner", code: "" }] };
  assert.equal(await checkedReturnPath(null, "enterprise", owner), "/");
  assert.equal(await checkedReturnPath("/jobs/mine", "enterprise", owner), "/jobs/mine");
  assert.equal(await checkedReturnPath("/admin/matching", "admin", {}), "/admin/matching");
  assert.equal(await checkedReturnPath("/admin/matching", "student", {}), "/portfolio");
  assert.equal(await checkedReturnPath("/admin/matching", "enterprise", owner), "/");
  assert.equal(await checkedReturnPath(null, "enterprise", offline), "/");
  assert.equal(await checkedReturnPath(null, "enterprise", {}), "/");

  const hrApi = { listEnterprises: async () => [{ id: "ent-1", name: "合成企业", role: "hr", code: "" }] };
  assert.equal(await checkedReturnPath("/recruitment#score", "enterprise", hrApi), "/recruitment#score");
  assert.equal(await checkedReturnPath("/recruitment#results", "enterprise", owner), "/");
  const mixedHr = { listEnterprises: async () => [
    { id: "ent-1", name: "合成企业", role: "hr", code: "" },
    { id: "ent-1", name: "合成企业", role: "owner", code: "" },
  ] };
  assert.equal(await checkedReturnPath("/recruitment#score", "enterprise", mixedHr), "/");
  assert.equal(await checkedReturnPath("/recruitment#score", "enterprise", offline), "/recruitment#score");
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

test("a single verified owner lands on the team desk after the home shell saves the workspace", async () => {
  const calls = [];
  const owner = { id: "ent-1", name: "云栈科技", role: "owner", code: "YUNZ1234" };
  const home = createHomeInteraction({
    api: {
      listEnterprises: async () => {
        calls.push("memberships");
        return [owner];
      },
    },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, [{ path: "/hr-team", replace: true }]);
    assert.deepEqual(calls, ["memberships"]);
    assert.match(html, /正在读取企业身份/);
    assert.doesNotMatch(html, /选择企业|加入企业|邀请|成员与邀请/);
    assert.deepEqual([...home.storage.keys()], [workspaceKey]);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), owner);
  } finally {
    home.restore();
  }
});

test("a single verified HR lands on the recruitment desk after the home shell saves the workspace", async () => {
  const hr = { id: "ent-2", name: "云栈科技", role: "hr", code: "YUNZ1234" };
  const home = createHomeInteraction({
    api: {
      listEnterprises: async () => [hr],
    },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, [{ path: "/recruitment", replace: true }]);
    assert.match(html, /正在读取企业身份/);
    assert.doesNotMatch(html, /选择企业|加入企业|邀请|成员与邀请/);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), hr);
  } finally {
    home.restore();
  }
});

test("a single verified reviewer opens the scoped ReviewQueue stub without navigating or reading assigned work", async () => {
  const calls = [];
  const reviewer = {
    id: "ent-review", name: "云栈科技", role: "reviewer", code: "YUNZ1234",
    departmentId: "dept-1", departmentName: "研发部",
  };
  const home = createHomeInteraction({
    api: {
      listEnterprises: async () => {
        calls.push("memberships");
        return [reviewer];
      },
    },
    request: async (...args) => {
      calls.push(["request", ...args]);
      throw new Error("must not request assigned work");
    },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(calls, ["memberships"]);
    assert.deepEqual(home.navigations, []);
    // ReviewQueue owns the scope line; the landing page must not duplicate it.
    assert.doesNotMatch(html, /云栈科技 · 研发部/);
    assert.doesNotMatch(html, /投递核验/);
    assert.equal(html.match(/data-review-queue-stub="true"/g)?.length, 1);
    assert.match(html, /data-review-queue-stub="true"/);
    assert.match(html, /data-enterprise="ent-review"/);
    assert.match(html, /data-role="reviewer"/);
    assert.match(html, /data-department="研发部"/);
    assert.match(html, /data-user="account-1"/);
    assert.match(html, /核验队列占位 · 云栈科技/);
    assert.doesNotMatch(html, /加入码|加入企业|选择企业|邀请/);
    assert.ok(home.reviewQueue.length > 0);
    assert.deepEqual(home.reviewQueue[home.reviewQueue.length - 1], {
      userId: enterpriseUser.id, workspace: reviewer,
    });
    assert.deepEqual([...home.storage.keys()], [workspaceKey]);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), reviewer);
  } finally {
    home.restore();
  }
});

test("an active saved workspace is reused while a revoked saved workspace is cleared instead of guessed", async () => {
  const saved = { id: "ent-hr", name: "青禾科技", role: "hr", code: "QING2222" };
  const memberships = [
    { id: "ent-hr", name: "青禾科技", role: "hr", code: "QING2222" },
    { id: "ent-owner", name: "青禾科技", role: "owner", code: "QING2222" },
  ];
  const storage = new Map([[workspaceKey, JSON.stringify(saved)]]);
  const home = createHomeInteraction({ api: { listEnterprises: async () => memberships }, storage });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, [{ path: "/recruitment", replace: true }]);
    assert.match(html, /正在读取企业身份/);
    assert.deepEqual(JSON.parse(storage.get(workspaceKey)), saved);
  } finally {
    home.restore();
  }

  const staleStorage = new Map([[workspaceKey, JSON.stringify({ id: "revoked", name: "旧企业", role: "owner", code: "" })]]);
  const stale = createHomeInteraction({ api: { listEnterprises: async () => memberships }, storage: staleStorage });
  try {
    const html = await stale.settle();
    assert.deepEqual(stale.navigations, []);
    assert.equal(staleStorage.has(workspaceKey), false);
    assert.match(html, /选择企业/);
    assert.doesNotMatch(html, /旧企业/);
    assert.equal(findChoices(stale).length, 2);
  } finally {
    stale.restore();
  }

  const staleRoleStorage = new Map([[workspaceKey, JSON.stringify(saved)]]);
  const staleRole = createHomeInteraction({
    api: {
      listEnterprises: async () => [
        { ...saved, role: "owner" },
        { id: "ent-other", name: "青禾科技", role: "reviewer", code: "QING2222" },
      ],
    },
    storage: staleRoleStorage,
  });
  try {
    const html = await staleRole.settle();
    assert.deepEqual(staleRole.navigations, []);
    assert.equal(staleRoleStorage.has(workspaceKey), false);
    assert.match(html, /选择企业/);
    assert.doesNotMatch(html, /青禾科技 · 研发部/);
    assert.equal(findChoices(staleRole).length, 2);
  } finally {
    staleRole.restore();
  }

  const savedReviewer = {
    id: "ent-review", name: "云栈科技", role: "reviewer", code: "YUNZ1234",
    departmentId: "dept-1", departmentName: "研发部",
  };
  const reviewerStorage = new Map([[workspaceKey, JSON.stringify(savedReviewer)]]);
  const savedRole = createHomeInteraction({
    storage: reviewerStorage,
    api: {
      listEnterprises: async () => [
        { id: "ent-review", name: "云栈科技", role: "owner", code: "YUNZ1234" },
        savedReviewer,
      ],
    },
  });
  try {
    const html = await savedRole.settle();
    assert.deepEqual(savedRole.navigations, []);
    assert.doesNotMatch(html, /投递核验/);
    assert.equal(html.match(/data-review-queue-stub="true"/g)?.length, 1);
    assert.match(html, /data-department="研发部"/);
    assert.deepEqual(savedRole.reviewQueue[savedRole.reviewQueue.length - 1], {
      userId: enterpriseUser.id, workspace: savedReviewer,
    });
    assert.deepEqual(JSON.parse(reviewerStorage.get(workspaceKey)), savedReviewer);
  } finally {
    savedRole.restore();
  }
});

test("a stale saved workspace falls back to the one active membership and its role desk", async () => {
  for (const [active, path] of [
    [{ id: "ent-active", name: "青禾科技", role: "owner", code: "QING2222" }, "/hr-team"],
    [{ id: "ent-active", name: "青禾科技", role: "hr", code: "QING2222" }, "/recruitment"],
  ]) {
    const storage = new Map([[workspaceKey, JSON.stringify({ id: "revoked", name: "旧企业", role: "hr", code: "" })]]);
    const home = createHomeInteraction({
      api: { listEnterprises: async () => [active] },
      storage,
    });
    try {
      const html = await home.settle();
      assert.deepEqual(home.navigations, [{ path, replace: true }]);
      assert.match(html, /正在读取企业身份/);
      assert.doesNotMatch(html, /选择企业|加入企业|加入码|旧企业/);
      assert.deepEqual(JSON.parse(storage.get(workspaceKey)), active);
    } finally {
      home.restore();
    }
  }

  const reviewer = {
    id: "ent-review", name: "云栈科技", role: "reviewer", code: "YUNZ1234",
    departmentId: "dept-1", departmentName: "研发部",
  };
  const storage = new Map([[workspaceKey, JSON.stringify({ id: "revoked", name: "旧企业", role: "hr", code: "" })]]);
  const home = createHomeInteraction({
    api: { listEnterprises: async () => [reviewer] },
    storage,
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, []);
    assert.doesNotMatch(html, /投递核验/);
    assert.equal(html.match(/data-review-queue-stub="true"/g)?.length, 1);
    assert.match(html, /data-department="研发部"/);
    assert.doesNotMatch(html, /旧企业|选择企业|加入企业|加入码/);
    assert.deepEqual(home.reviewQueue[home.reviewQueue.length - 1], {
      userId: enterpriseUser.id, workspace: reviewer,
    });
    assert.deepEqual(JSON.parse(storage.get(workspaceKey)), reviewer);
  } finally {
    home.restore();
  }
});

test("multiple verified roles show the explicit chooser without guessing a desk or reading assigned work", async () => {
  const home = createHomeInteraction({
    api: {
      listEnterprises: async () => [
        { id: "ent-1", name: "云栈科技", role: "owner", code: "YUNZ1234" },
        { id: "ent-1", name: "云栈科技", role: "hr", code: "YUNZ1234" },
      ],
    },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.has(workspaceKey), false);
    assert.match(html, /选择企业/);
    assert.match(html, /当前用户 · 企业账号/);
    assert.match(html, /管理员 · YUNZ1234/);
    assert.match(html, /HR · YUNZ1234/);
    assert.doesNotMatch(html, /邀请|成员与邀请/);
    assert.equal(findChoices(home).length, 2);
  } finally {
    home.restore();
  }
});

test("switch mode ignores the saved workspace and waits for an explicit choice before navigating", async () => {
  const saved = { id: "ent-hr", name: "云栈科技", role: "hr", code: "YUNZ1234" };
  const other = { id: "ent-other", name: "青禾科技", role: "owner", code: "QING2222" };
  const storage = new Map([[workspaceKey, JSON.stringify(saved)]]);
  const home = createHomeInteraction({
    search: "?switch=1",
    storage,
    api: {
      listEnterprises: async () => [saved, other],
    },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, []);
    assert.match(html, /切换企业或身份/);
    assert.doesNotMatch(html, /返回当前工作台|邀请/);
    assert.deepEqual(JSON.parse(storage.get(workspaceKey)), saved);
    const choices = findChoices(home);
    assert.equal(choices.length, 2);
    const next = choices.find(choice => home.text(choice).includes("青禾科技"));
    assert.ok(next, "other workspace is an explicit choice");
    next.props.onClick();
    assert.deepEqual(JSON.parse(storage.get(workspaceKey)), other);
    assert.deepEqual(home.navigations, [{ path: "/hr-team", replace: false }]);
  } finally {
    home.restore();
  }
});

test("failed membership reads show retry and never guess a desk", async () => {
  const home = createHomeInteraction({
    api: { listEnterprises: async () => { throw new Error("offline"); } },
  });
  try {
    const html = await home.settle();
    assert.deepEqual(home.navigations, []);
    assert.match(html, /企业成员身份读取失败/);
    assert.match(html, /offline/);
    assert.match(html, /重试/);
    assert.doesNotMatch(html, /重试读取/);
    assert.doesNotMatch(html, /href="\/hr-team"|href="\/recruitment"|加入码/);
    assert.equal(home.storage.size, 0);
  } finally {
    home.restore();
  }
});

test("the join form rejects a blank code and surfaces failed resolve or join requests without storing anything", async () => {
  const requests = [];
  const home = createHomeInteraction({
    api: { listEnterprises: async () => [] },
    request: async (path, init) => {
      requests.push({ path, init });
      if (path === "/enterprises/resolve") throw new Error("resolve offline");
      if (path === "/enterprises/join/preview") throw new Error("加入码无效、已满或已停用");
      throw new Error(`Unexpected request ${path}`);
    },
  });
  try {
    let html = await home.settle();
    assert.match(html, /加入企业/);
    assert.match(html, /粘贴管理员发给你的加入码/);
    assert.doesNotMatch(html, /邀请|成员与邀请/);

    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    html = await home.settle();
    assert.equal(requests.length, 0);
    assert.match(html, /请输入加入码/);
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.size, 0);

    findInput(home, "粘贴管理员发给你的加入码").props.onChange({ target: { value: "ERRCODE1" } });
    await home.settle();
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    html = await home.settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/enterprises/resolve");
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(requests[0].init.body), { code: "ERRCODE1" });
    assert.match(html, /resolve offline/);
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.size, 0);

    const joinCode = "ABCDE-FGHJK-LMNPQ-RSTUV";
    findInput(home, "粘贴管理员发给你的加入码").props.onChange({ target: { value: joinCode.toLowerCase() } });
    await home.settle();
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    html = await home.settle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].path, "/enterprises/join/preview");
    assert.equal(requests[1].init.method, "POST");
    assert.equal(requests[1].init.headers["Content-Type"], "application/json");
    assert.equal(requests[1].init.cache, "no-store");
    assert.deepEqual(JSON.parse(requests[1].init.body), { code: joinCode });
    assert.match(html, /加入码无效、已满或已停用/);
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.size, 0);
  } finally {
    home.restore();
  }
});

test("an 8-character enterprise code resolves without joining, and a single match lands directly", async () => {
  const requests = [];
  const found = { id: "ent-found", name: "青禾科技", role: "hr", code: "SINGLE01" };
  const home = createHomeInteraction({
    api: { listEnterprises: async () => [] },
    request: async (path, init) => {
      requests.push({ path, init });
      assert.equal(path, "/enterprises/resolve");
      return [found];
    },
  });
  try {
    await home.settle();
    findInput(home, "粘贴管理员发给你的加入码").props.onChange({ target: { value: "single01" } });
    await home.settle();
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    await home.settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/enterprises/resolve");
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(requests[0].init.body), { code: "SINGLE01" });
    assert.deepEqual(home.navigations, [{ path: "/recruitment", replace: false }]);
    assert.deepEqual([...home.storage.keys()], [workspaceKey]);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), found);
  } finally {
    home.restore();
  }
});

test("multiple resolved memberships show choices and store nothing until one is chosen", async () => {
  const requests = [];
  const rows = [
    { id: "ent-1", name: "云栈科技", role: "owner", code: "MULTI001" },
    { id: "ent-1", name: "云栈科技", role: "hr", code: "MULTI001" },
  ];
  const home = createHomeInteraction({
    api: { listEnterprises: async () => [] },
    request: async (path, init) => {
      requests.push({ path, init });
      assert.equal(path, "/enterprises/resolve");
      return rows;
    },
  });
  try {
    await home.settle();
    findInput(home, "粘贴管理员发给你的加入码").props.onChange({ target: { value: "multi001" } });
    await home.settle();
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    const html = await home.settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/enterprises/resolve");
    assert.deepEqual(JSON.parse(requests[0].init.body), { code: "MULTI001" });
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.size, 0);
    assert.match(html, /管理员 · MULTI001/);
    assert.match(html, /HR · MULTI001/);
    assert.doesNotMatch(html, /邀请|成员与邀请/);
    const choices = findChoices(home);
    assert.equal(choices.length, 2);
    const hrChoice = choices.find(choice => home.text(choice).includes("HR"));
    assert.ok(hrChoice, "resolved HR role is an explicit choice");
    hrChoice.props.onClick();
    assert.deepEqual(home.navigations, [{ path: "/recruitment", replace: false }]);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), rows[1]);
  } finally {
    home.restore();
  }
});

test("a join preview requires confirmation, consumes nothing on cancel, and never stores the code", async () => {
  const requests = [];
  const joinCode = "ABCDE-FGHJK-LMNPQ-RSTUV";
  const joined = {
    id: "ent-joined", name: "云栈科技", role: "reviewer", code: "YUNZ1234",
    departmentId: "dept-1", departmentName: "研发部",
  };
  const home = createHomeInteraction({
    api: { listEnterprises: async () => [] },
    request: async (path, init) => {
      requests.push({ path, init });
      if (path === "/enterprises/join/preview") {
        return { name: joined.name, role: joined.role, departmentName: joined.departmentName };
      }
      assert.equal(path, "/enterprises/join");
      return joined;
    },
  });
  const prompts = [];
  window.confirm = message => prompts.push(message) === 2;
  try {
    await home.settle();
    findInput(home, "粘贴管理员发给你的加入码").props.onChange({ target: { value: joinCode.toLowerCase() } });
    await home.settle();
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    await home.settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "/enterprises/join/preview");
    assert.deepEqual(prompts, ["你将以【研发部】身份加入【云栈科技】，确认加入？"]);
    assert.deepEqual(home.navigations, []);
    assert.equal(home.storage.size, 0);
    assert.equal(findInput(home, "粘贴管理员发给你的加入码").props.value, joinCode.toLowerCase());
    findFormWithInput(home, "粘贴管理员发给你的加入码").props.onSubmit({ preventDefault() {} });
    await home.settle();
    assert.deepEqual(requests.map(r => r.path), [
      "/enterprises/join/preview", "/enterprises/join/preview", "/enterprises/join",
    ]);
    assert.equal(prompts.length, 2);
    assert.deepEqual(requests[2].init, requests[0].init);
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.headers["Content-Type"], "application/json");
    assert.equal(requests[0].init.cache, "no-store");
    assert.deepEqual(JSON.parse(requests[0].init.body), { code: joinCode });
    assert.deepEqual(home.navigations, [{ path: "/", replace: false }]);
    assert.deepEqual([...home.storage.keys()], [workspaceKey]);
    assert.deepEqual(JSON.parse(home.storage.get(workspaceKey)), joined);
    assert.doesNotMatch(home.storage.get(workspaceKey), /ABCDE|FGHJK|LMNPQ|RSTUV/i);
  } finally {
    home.restore();
  }
});

test("the enterprise entry uses join codes without invitation UI", () => {
  const source = readFileSync(new URL("../src/components/EnterpriseWorkspace.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /邀请|invitation/i);
  assert.match(source, /加入码/);
  assert.match(source, /\/enterprises\/resolve/);
});

test("HR desk keeps paged access checks and exposes management links", () => {
  const source = readFileSync(new URL("../src/components/RecruitmentDesk.tsx", import.meta.url), "utf8");
  assert.match(source, /<Link[^>]*href="\/jobs\/mine"[^>]*>岗位管理<\/Link>/);
  assert.match(source, /aria-label="招聘名单分页"/);
  assert.match(source, /navigate\(pagination\.page - 1\)/);
  assert.match(source, /navigate\(pagination\.page \+ 1\)/);
  assert.match(source, /readRecruitmentPage/);
  assert.doesNotMatch(source, /\breadRecruitment\s*\(/);
  assert.match(source, /ACCESS_POLL_INTERVAL_MS = 700/);
  assert.match(source, /ACCESS_POLL_TIMEOUT_MS = 3_000/);
  assert.match(source, /watchRecruitmentAccess\(/);
  assert.match(source, /rosterPageRevoked\(/);
  assert.match(source, /conceal\("当前授权已失效/);
  assert.match(source, /setEntries\(null\)/);
  assert.match(source, /setApplication\(null\)/);
  assert.doesNotMatch(source, /setCanManageTeam|HrTeamPanel|\/hr-team/);
  const css = readFileSync(new URL("../src/components/RecruitmentDesk.module.css", import.meta.url), "utf8");
  assert.match(css, /\.topActions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.topActions\s*\{[^}]*gap:\s*8px/);
});

test("HrTeamDesk keeps account-scoped workspace fallback and owner-only team controls", () => {
  const source = readFileSync(new URL("../src/components/HrTeamDesk.tsx", import.meta.url), "utf8");
  assert.match(source, /readWorkspace\(accountId\)/);
  assert.match(source, /saveWorkspace\(accountId, workspace\)/);
  assert.match(source, /rows\.find\(r => r\.id === saved\?\.id && r\.role === saved\.role\)/);
  assert.match(source, /\?\? \(rows\.length === 1 \? rows\[0\] : null\)/);
  assert.match(source, /if \(!workspace\) return <Link[^>]*href="\/\?switch=1">进入企业空间<\/Link>/);
  assert.match(source, /if \(workspace\.role === "reviewer"\) return <Link[^>]*href="\/">查看部门待办<\/Link>/);
  assert.match(source, /workspace\.role !== "owner" && <h1[^>]*>岗位分工/);
  const team = readFileSync(new URL("../src/components/HrTeamPanel.tsx", import.meta.url), "utf8");
  assert.match(team, /<h1[^>]*>.*团队成员与分工.*成员邀请/);
  assert.match(team, /href="#invite".*>新建邀请</);
  assert.match(team, /href="#codes".*>已有邀请.*activeCodes\.length/);
  assert.match(source, /workspace\.role === "owner" \?\s*<HrTeamPanel/);
  assert.match(source, /: <JobAssignments \/>/);
  assert.match(source, /identityLabel\(m\.displayName, m\.userId\)/);
  assert.match(source, /displayOrganizationName\(workspace\.name, workspace\.id\)/);
  assert.doesNotMatch(source, /setCanManageTeam/);
});
