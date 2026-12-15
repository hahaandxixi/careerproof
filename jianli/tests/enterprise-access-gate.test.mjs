import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as authReturn from "../src/lib/auth-return.ts";

const require = createRequire(import.meta.url);
function component(name, imports) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in imports, `Unexpected dependency: ${id}`);
    return imports[id];
  }, mod, mod.exports);
  return mod.exports;
}

const shared = {
  react: require("react"),
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: "a" },
};
function render(roles, { path = "/jobs/mine", role, status = role ? "authenticated" : "unauthenticated" } = {}) {
  const loginLink = component("LoginLink", {
    ...shared,
    "next/navigation": { usePathname: () => path, useSearchParams: () => new URLSearchParams() },
    "@/lib/auth-return": authReturn,
  });
  const gate = component("AccessGate", {
    ...shared,
    "./LoginLink": loginLink,
    "./AuthProvider": { useAuth: () => ({ user: role ? { role, id: "fixture" } : null, status, error: "离线" }) },
  });
  return renderToStaticMarkup(createElement(gate.default, { roles }, "受限内容"));
}

test("企业岗位入口提示授权范围，登录链接保留当前页面", () => {
  for (const [path, roles] of [
    ["/jobs/mine", ["enterprise", "admin"]],
    ["/jobs/new", ["enterprise", "admin"]],
    ["/jobs/sample/edit", ["admin", "enterprise"]],
    ["/jobs/sample/applications", ["enterprise"]],
  ]) {
    const html = render(roles, { path });
    assert.match(html, /企业账号.*岗位.*本企业获授权的投递/);
    assert.doesNotMatch(html, /材料、任务|受限内容/);
    assert.ok(html.includes(`href="/login?next=${encodeURIComponent(path)}"`));
  }
});

test("求职者入口保留个人提示，混合及未指定入口使用通用提示", () => {
  for (const roles of [["student"], ["student", "admin"]]) {
    assert.match(render(roles, { path: "/reports" }), /材料、任务和报告/);
  }
  for (const roles of [["student", "enterprise"], ["admin"], undefined]) {
    const html = render(roles, { path: "/notifications" });
    assert.match(html, /登录并继续/);
    assert.doesNotMatch(html, /企业账号|材料、任务|受限内容/);
  }
});

test("只有原允许角色能看到内容，权限不足不显示登录提示", () => {
  for (const role of ["enterprise", "admin"]) {
    assert.equal(render(["enterprise", "admin"], { role }), "<div>受限内容</div>");
  }
  for (const role of ["student", "admin"]) {
    const denied = render(["enterprise"], { role });
    assert.match(denied, /当前账号没有使用此功能的权限/);
    assert.doesNotMatch(denied, /受限内容|登录并继续/);
  }
});

test("加载或会话失败时仍隐藏内容，即使保留了上次的用户信息", () => {
  for (const status of ["loading", "error"]) {
    const html = render(["enterprise"], { status, role: "enterprise" });
    assert.match(html, status === "loading" ? /正在确认登录状态/ : /暂时无法确认会话.*重新加载/);
    assert.doesNotMatch(html, /受限内容|登录并继续/);
  }
});
