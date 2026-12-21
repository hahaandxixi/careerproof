import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as identity from "../src/lib/demo-display-identity.js";
import { readWorkspace, saveWorkspace } from "../src/lib/workspace.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };

const account = { role: "enterprise", id: "account", displayName: "云栈科技" };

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

function installBrowser() {
  const saved = {
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    sessionStorage: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage"),
  };
  const storage = new Map();
  const navigations = [];
  globalThis.window = {
    location: {
      search: "",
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
    restore() {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

// Render the real menu, identity and workspace with controlled verified memberships.
async function render(user, memberships) {
  const browser = installBrowser();
  try {
    const cells = [];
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
    const modules = {
      react,
      "react/jsx-runtime": require("react/jsx-runtime"),
      "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
      "next/navigation": { usePathname: () => "/jobs/mine", useRouter: () => ({ replace() {} }) },
      "@/lib/demo-display-identity.js": identity,
      "@/lib/api/client": {
        api: { listEnterprises: async () => memberships },
        errorMessage: reason => reason instanceof Error ? reason.message : String(reason),
        request: async () => { throw new Error("unexpected request"); },
      },
      "@/lib/departments": {
        joinTeam: async () => { throw new Error("unexpected join"); },
      },
      "@/lib/scheduling": { listRequests: async () => [], workspaceJobs: async () => [] },
      "@/lib/workspace": { readWorkspace, saveWorkspace },
      "./EnterpriseWorkspace.module.css": styleSheet,
      "./IdentityKeyReceipt": { __esModule: true, default: () => null },
      "./ReviewQueue": { __esModule: true, default: () => null },
      "./StudentMessages": {},
      "./AuthProvider": { useAuth: () => ({ status: "authenticated", user }) },
    };
    function load(name, dependencyMap = modules) {
      const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
      const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
      const mod = { exports: {} };
      new Function("require", "module", "exports", code)(id => {
        assert.ok(id in dependencyMap, id);
        return dependencyMap[id];
      }, mod, mod.exports);
      return mod.exports;
    }
    modules["./IdentityName"] = { __esModule: true, default: load("IdentityName").default };
    const enterpriseModule = load("EnterpriseWorkspace");
    modules["./EnterpriseWorkspace"] = {
      __esModule: true,
      default: enterpriseModule.default,
      EnterpriseWorkspace: enterpriseModule.EnterpriseWorkspace,
    };
    const HomeWorkspace = load("HomeWorkspace").default;

    function renderPass() {
      cursor = 0;
      dirty = false;
      lastTree = expandTree(React.createElement(HomeWorkspace, null, "公共介绍"));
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
    const home = await settle();

    const AccountMenu = load("AccountMenu", { ...modules, react: React }).default;
    const menu = renderToStaticMarkup(React.createElement(AccountMenu, {
      role: user.role, name: user.displayName, identityId: user.id, unreadCount: 0, busy: false, onLogout() {},
    })).replace(/<!--.*?-->/g, "");
    const text = html => html.replace(/<[^>]+>/g, "");
    const identityNode = walkNodes(lastTree)
      .find(node => node.type === "p" && textOf(node) === `${user.displayName} · 企业账号`);
    const choices = walkNodes(lastTree)
      .filter(node => node.type === "button" && typeof node.props?.className === "string" && node.props.className.includes("choice"))
      .map(button => {
        const nodes = walkNodes(button);
        const name = nodes.find(node => node.type === "strong");
        const detail = nodes.find(node => node.type === "small");
        return [
          name ? textOf(name) : "",
          detail ? textOf(detail).replace(/\s*·\s*$/, "").trim() : "",
        ];
      });
    return {
      summary: text(menu.match(/<summary\b[^>]*>(.*?)<\/summary>/s)[1]),
      dropdown: text(menu.match(/<p\b[^>]*>(.*?)<\/p>/s)[1]),
      identity: identityNode ? textOf(identityNode) : "",
      choices,
      homeText: text(home),
      navigation: browser.navigations,
    };
  } finally {
    browser.restore();
  }
}

test("同名时仍区分企业账号与工作台企业", async () => {
  const view = await render(account, [
    { id: "one", name: "云栈科技", role: "owner", code: "YUNZ1234" },
    { id: "one", name: "云栈科技", role: "hr", code: "YUNZ1234" },
  ]);
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.equal(view.dropdown, "云栈科技 · 企业账号");
  assert.equal(view.identity, "云栈科技 · 企业账号");
  assert.deepEqual(view.choices, [
    ["云栈科技", "管理员 · YUNZ1234"],
    ["云栈科技", "HR · YUNZ1234"],
  ]);
  assert.ok(!view.homeText.includes("公共介绍"));
  assert.deepEqual(view.navigation, []);
});

test("异名时企业账号保留登录身份，工作台保留自己的企业名", async () => {
  const view = await render(account, [
    { id: "one", name: "青禾科技", role: "hr", code: "" },
    { id: "one", name: "青禾科技", role: "reviewer", code: "" },
  ]);
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.equal(view.identity, "云栈科技 · 企业账号");
  assert.deepEqual(view.choices, [
    ["青禾科技", "HR"],
    ["青禾科技", "用人部门"],
  ]);
});

test("同一账号下多个工作台逐条对应企业、角色和编码", async () => {
  const view = await render({ ...account, displayName: "林晓" }, [
    { id: "one", name: "云栈科技", role: "owner", code: "YUNZ1234" },
    { id: "two", name: "青禾科技", role: "hr", code: "QING2222" },
    { id: "three", name: "松芸软件", role: "reviewer", code: "" },
  ]);
  assert.equal(view.identity, "林晓 · 企业账号");
  assert.deepEqual(view.choices, [
    ["云栈科技", "管理员 · YUNZ1234"],
    ["青禾科技", "HR · QING2222"],
    ["松芸软件", "用人部门"],
  ]);
  assert.deepEqual(view.navigation, []);
});

test("旧账号在菜单按 UUID 展示，工作台保留登录账号自身名称", async () => {
  const view = await render(
    { ...account, id: "568df462-33af-4824-9ebd-11a9b2760e0a", displayName: "旧账号" },
    [
      { id: "old-1", name: "旧企业", role: "owner", code: "OLD00001" },
      { id: "old-1", name: "旧企业", role: "hr", code: "OLD00001" },
    ],
  );
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.doesNotMatch(view.summary, /旧账号/);
  assert.equal(view.dropdown, "云栈科技 · 企业账号");
  assert.equal(view.identity, "旧账号 · 企业账号");
  assert.deepEqual(view.choices.map(([name]) => name), ["旧企业", "旧企业"]);
});
