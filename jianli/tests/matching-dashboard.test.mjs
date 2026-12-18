import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";

const require = createRequire(import.meta.url);
const PAGE_SOURCE = readFileSync(new URL("../src/app/admin/matching/page.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const CSS_SOURCE = readFileSync(new URL("../src/app/admin/matching/Funnel.module.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function row(overrides = {}) {
  return {
    start: 0,
    authenticated: 0,
    submitted: 0,
    parsed: 0,
    pending: 0,
    upload_failed: 0,
    parse_failed: 0,
    matched: 0,
    empty: 0,
    match_failed: 0,
    job_open: 0,
    report_ready: 0,
    applied: 0,
    ...overrides,
  };
}

function payload(overrides = {}) {
  return { days: 7, overall: row(), resume: row(), project: row(), ...overrides };
}

function loadPage(overrides = {}) {
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/components/AccessGate": {
      __esModule: true,
      default: ({ children, roles }) =>
        React.createElement("div", { "data-gate-roles": roles?.join(",") }, children),
    },
    "@/components/AuthProvider": { useAuth: () => ({ user: { id: "admin-1", role: "admin" } }) },
    "@/lib/api/client": {
      ApiError,
      bindApiSession: () => ({ assertCurrent() {} }),
      errorMessage: error => (error instanceof Error ? error.message : String(error)),
      request: async () => payload(),
    },
    "./Funnel.module.css": {
      __esModule: true,
      default: new Proxy({}, { get: (_, key) => (typeof key === "string" ? key : undefined) }),
    },
    ...overrides,
  };
  const extra = "\nexport { MatchingDashboard, FunnelView, parseSummary, formatRate, loadSummary, isAuthLoss, summaryPath };";
  const { code } = transform(PAGE_SOURCE + extra, {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "automatic",
    production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

test("页面仅以 AccessGate 管理员角色包裹匹配漏斗仪表盘", () => {
  const page = loadPage();
  const gate = page.default();
  assert.deepEqual(gate.props.roles, ["admin"]);
  assert.equal(gate.props.children.type, page.MatchingDashboard);
});

test("解析响应只保留整数计数，拒绝缺失、负数或非整数，避免 NaN 与 PII 残留", () => {
  const { parseSummary } = loadPage();
  const raw = {
    days: 7,
    overall: { ...row({ start: 4, matched: 2 }), email: "synthetic-extra", displayName: "张三" },
    resume: row({ submitted: 3 }),
    project: row({ submitted: 1 }),
  };
  const parsed = parseSummary(raw);
  assert.deepEqual(parsed.overall, row({ start: 4, matched: 2 }));
  assert.equal("email" in parsed.overall, false);
  assert.equal("displayName" in parsed.overall, false);
  assert.equal(parsed.resume.submitted, 3);

  for (const bad of [
    null,
    [],
    payload({ days: 0 }),
    payload({ overall: { ...row(), matched: "2" } }),
    payload({ overall: { ...row(), matched: -1 } }),
    payload({ overall: { ...row(), matched: 1.5 } }),
    payload({ overall: { ...row(), matched: undefined } }),
    payload({ project: null }),
  ]) {
    assert.throws(() => parseSummary(bad), /匹配漏斗数据格式异常/);
  }
});

test("转化率在空分母或非有限输入时显示占位，不产生 NaN 或 Infinity", () => {
  const { formatRate } = loadPage();
  assert.equal(formatRate(0, 0), "—");
  assert.equal(formatRate(3, 0), "—");
  assert.equal(formatRate(Number.NaN, 5), "—");
  assert.equal(formatRate(2, Number.POSITIVE_INFINITY), "—");
  assert.equal(formatRate(0, 5), "0%");
  assert.equal(formatRate(1, 4), "25%");
  assert.equal(formatRate(1, 3), "33.3%");
  assert.equal(formatRate(40, 200), "20%");
});

test("loadSummary 通过 secure request 读取已解包 data，并绑定管理员会话", async () => {
  const calls = [];
  let bindingArgs = null;
  let asserted = 0;
  const session = { assertCurrent() { asserted += 1; } };
  const raw = {
    days: 7,
    overall: { ...row({ start: 6, matched: 2 }), candidateEmail: "synthetic-extra" },
    resume: row({ submitted: 3, matched: 1 }),
    project: row({ submitted: 3, matched: 1 }),
  };
  const request = async (path, init, allowRefresh, responseKind, binding) => {
    calls.push({ path, init, allowRefresh, responseKind, binding });
    return raw;
  };
  const bindApiSession = (userId, role) => {
    bindingArgs = [userId, role];
    return session;
  };
  const page = loadPage({
    "@/lib/api/client": { ApiError, bindApiSession, errorMessage: error => error.message, request },
  });
  const controller = new AbortController();
  const result = await page.loadSummary(7, "admin-1", controller.signal);

  assert.deepEqual(bindingArgs, ["admin-1", "admin"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/matching-funnel/summary?days=7");
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].allowRefresh, true);
  assert.equal(calls[0].responseKind, "json");
  assert.equal(calls[0].binding, session);
  assert.equal(asserted, 1);
  assert.equal(result.overall.matched, 2);
  assert.equal("candidateEmail" in result.overall, false);
  for (const days of [1, 7, 30]) {
    assert.equal(page.summaryPath(days), `/matching-funnel/summary?days=${days}`);
  }
});

test("只把 401/403/409 视为登录失效，其他错误不触发清空", () => {
  const { isAuthLoss } = loadPage();
  for (const status of [401, 403, 409]) {
    assert.equal(isAuthLoss(new ApiError("x", status)), true);
  }
  for (const status of [400, 404, 500]) {
    assert.equal(isAuthLoss(new ApiError("x", status)), false);
  }
  assert.equal(isAuthLoss(new Error("offline")), false);
});

test("主指标为 matched/start，步骤与转化完整，失败分开计数且类型不错误归因", () => {
  const page = loadPage();
  const data = payload({
    overall: row({
      start: 200,
      authenticated: 160,
      submitted: 120,
      parsed: 100,
      pending: 7,
      upload_failed: 8,
      parse_failed: 6,
      matched: 40,
      empty: 12,
      match_failed: 4,
      job_open: 30,
      report_ready: 22,
      applied: 10,
    }),
    resume: row({
      start: 999,
      authenticated: 888,
      submitted: 80,
      parsed: 70,
      upload_failed: 5,
      parse_failed: 4,
      matched: 28,
      empty: 8,
      match_failed: 2,
      job_open: 20,
      report_ready: 15,
      applied: 7,
    }),
    project: row({
      start: 777,
      authenticated: 666,
      submitted: 40,
      parsed: 30,
      upload_failed: 3,
      parse_failed: 2,
      matched: 12,
      empty: 4,
      match_failed: 2,
      job_open: 10,
      report_ready: 7,
      applied: 3,
    }),
  });
  const html = renderToStaticMarkup(React.createElement(page.FunnelView, { summary: data }));

  assert.match(html, /首次点上传 → 看到匹配岗位/);
  assert.ok(html.includes("20%"));
  assert.ok(html.includes("40 / 200"));
  assert.match(html, /总体步骤/);
  assert.match(html, /按尝试次数统计/);
  assert.match(html, /处理中或未收到结果<\/dt><dd[^>]*>7<\/dd>/);
  assert.ok(html.includes("80%"));
  assert.ok(html.includes("75%"));
  assert.ok(html.includes("83.3%"));
  assert.ok(html.includes("40%"));
  assert.match(html, /相对开始/);
  assert.match(html, /较上一步/);

  assert.match(html, /上传失败<\/dt><dd[^>]*>8<\/dd>/);
  assert.match(html, /解析失败<\/dt><dd[^>]*>6<\/dd>/);
  assert.match(html, /匹配失败<\/dt><dd[^>]*>4<\/dd>/);
  assert.match(html, /匹配结果为空<\/dt><dd[^>]*>12<\/dd>/);
  assert.match(html, /失败与空结果（分别计数）/);

  assert.match(html, /类型在提交时确定/);
  assert.ok(html.includes("28 / 80"));
  assert.ok(html.includes("12 / 40"));
  assert.ok(!html.includes("999"));
  assert.ok(!html.includes("888"));
  assert.ok(!html.includes("777"));
  assert.ok(!html.includes("666"));

  assert.doesNotMatch(html, /\u5ba1\u6838/);
  assert.doesNotMatch(html, /NaN|Infinity/);
  assert.doesNotMatch(html, /提升|改善|增长/);
});

test("全零数据展示占位，不出现 NaN、Infinity 或伪造的 100% 转化", () => {
  const page = loadPage();
  const html = renderToStaticMarkup(React.createElement(page.FunnelView, { summary: payload() }));
  assert.doesNotMatch(html, /NaN|Infinity/);
  assert.ok(html.includes("—"));
  assert.ok(html.includes("0 / 0"));
  assert.doesNotMatch(html, /100%/);
});

test("页面提供手动刷新与约 15 秒可见轮询，并取消旧请求、清空登录失效数据", () => {
  assert.match(PAGE_SOURCE, /<AccessGate roles=\{\["admin"\]\}>/);
  assert.match(PAGE_SOURCE, /const REFRESH_INTERVAL_MS = 15_000/);
  assert.match(PAGE_SOURCE, /document\.visibilityState === "visible"/);
  assert.match(PAGE_SOURCE, /window\.setInterval\(/);
  assert.match(PAGE_SOURCE, /window\.clearInterval\(/);
  assert.match(PAGE_SOURCE, /new AbortController\(\)/);
  assert.match(PAGE_SOURCE, /controller\.signal\.aborted/);
  assert.match(PAGE_SOURCE, /sequence !== sequenceRef\.current/);
  assert.match(PAGE_SOURCE, /careerproof:session-expired/);
  assert.match(PAGE_SOURCE, /setSummary\(null\)/);
  assert.match(PAGE_SOURCE, /onClick=\{\(\) => void load\(days, true\)\}/);
  assert.match(PAGE_SOURCE, /aria-pressed=\{days === option\}/);
  assert.doesNotMatch(PAGE_SOURCE, /fetch\(/);
  assert.doesNotMatch(PAGE_SOURCE + CSS_SOURCE, /\u5ba1\u6838/);
});

test("样式使用站点暖纸白与墨蓝层级变量，不含游离色值", () => {
  assert.match(CSS_SOURCE, /background: var\(--bg-paper\)/);
  assert.match(CSS_SOURCE, /var\(--paper-bg\)/);
  assert.match(CSS_SOURCE, /var\(--ink-primary\)/);
  assert.match(CSS_SOURCE, /var\(--ink-nav\)/);
  assert.doesNotMatch(CSS_SOURCE, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(CSS_SOURCE, /\brgba?\(/i);
});
