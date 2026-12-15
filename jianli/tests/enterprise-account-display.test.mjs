import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as identity from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");

// Render the real menu, identity and workspace with a controlled, already loaded job list.
function render(user, jobs) {
  const state = [{ jobs, notifications: [] }, [], false, 0];
  const modules = {
    react: { ...React, useState: () => [state.shift(), () => {}] },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: "a" },
    "next/navigation": { usePathname: () => "/jobs/mine" },
    "@/lib/demo-display-identity.js": identity,
    "@/lib/api/client": {},
    "./StudentMessages": {},
    "./AuthProvider": { useAuth: () => ({ status: "authenticated", user }) },
  };
  function load(name) {
    const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
    const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
    const mod = { exports: {} };
    new Function("require", "module", "exports", code)(id => {
      assert.ok(id in modules, id);
      return modules[id];
    }, mod, mod.exports);
    return mod.exports;
  }
  modules["./IdentityName"] = load("IdentityName");
  const menu = renderToStaticMarkup(React.createElement(load("AccountMenu").default, {
    role: user.role, name: user.displayName, identityId: user.id, unreadCount: 0, busy: false, onLogout() {},
  }));
  const home = renderToStaticMarkup(React.createElement(load("HomeWorkspace").default));
  const text = html => html.replace(/<[^>]+>/g, "");
  return {
    summary: text(menu.match(/<summary\b[^>]*>(.*?)<\/summary>/s)[1]),
    dropdown: text(menu.match(/<p\b[^>]*>(.*?)<\/p>/s)[1]),
    login: text(home.match(/<header\b[^>]*>.*?<p\b[^>]*>(.*?)<\/p>/s)[1]),
    rows: [...home.matchAll(/href="(\/jobs\/[^"]+\/applications)"[^>]*>(.*?)<\/a>/gs)]
      .map(([, href, body]) => [href, ...body.split("</strong>").map(text)]),
  };
}

const account = { role: "enterprise", id: "account", displayName: "云栈科技" };
const job = { id: "one", title: "数据开发", companyName: "云栈科技", status: "published" };

test("同名时仍区分企业账号与岗位所属企业", () => {
  const view = render(account, [job]);
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.equal(view.dropdown, "云栈科技 · 企业账号");
  assert.equal(view.login, "登录账号 · 云栈科技");
  assert.deepEqual(view.rows, [["/jobs/one/applications", "数据开发", "岗位所属企业 · 云栈科技 · 已发布 · 核对已授权投递 →"]]);
});

test("异名时企业账号保留登录身份，岗位保留自己的企业名", () => {
  const view = render(account, [{ ...job, companyName: "青禾科技" }]);
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.equal(view.login, "登录账号 · 云栈科技");
  assert.deepEqual(view.rows, [["/jobs/one/applications", "数据开发", "岗位所属企业 · 青禾科技 · 已发布 · 核对已授权投递 →"]]);
});

test("同一账号下多个同名岗位逐条对应企业、状态和投递入口", () => {
  const view = render({ ...account, displayName: "林晓" }, [
    job, { ...job, id: "two", companyName: "青禾科技", status: "draft" },
    { ...job, id: "three", companyName: "松芸软件", status: "closed" },
  ]);
  assert.equal(view.login, "登录账号 · 林晓");
  assert.deepEqual(view.rows, [
    ["/jobs/one/applications", "数据开发", "岗位所属企业 · 云栈科技 · 已发布 · 核对已授权投递 →"],
    ["/jobs/two/applications", "数据开发", "岗位所属企业 · 青禾科技 · 草稿 · 核对已授权投递 →"],
    ["/jobs/three/applications", "数据开发", "岗位所属企业 · 松芸软件 · 已关闭 · 核对已授权投递 →"],
  ]);
});

test("旧账号与岗位按各自 UUID 展示，原本同名的企业仍然一致", () => {
  const id = "6c8ad563-ebf8-427c-b4a3-82905f37dbd0";
  const view = render({ ...account, id: "568df462-33af-4824-9ebd-11a9b2760e0a", displayName: "旧账号" }, [
    { ...job, id, companyName: "旧企业" },
  ]);
  assert.match(view.summary, /企业账号 · 云栈科技/);
  assert.equal(view.login, "登录账号 · 云栈科技");
  assert.deepEqual(view.rows, [[`/jobs/${id}/applications`, "数据工程实习生", "岗位所属企业 · 云栈科技 · 已发布 · 核对已授权投递 →"]]);
});
