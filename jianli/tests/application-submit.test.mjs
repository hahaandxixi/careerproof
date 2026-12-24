// Confirm the consent list shows the frozen report and all material risks.
// 测试环境没有浏览器 DOM 且禁止安装依赖：沿用 failure-reply-draft 的做法，
// 用 sucrase 同步转译加载真实 .tsx 组件代码，再用 react-dom/server 渲染真实元素。
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "../src");
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      try { return nextResolve(specifier + ".js", context); } catch {}
      return nextResolve(specifier, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(SRC, specifier.slice(2));
      for (const candidate of [base, base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        try { return nextResolve(pathToFileURL(candidate).href, context); } catch {}
      }
      throw new Error(`无法解析别名导入：${specifier}`);
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", "/index.js"]) {
        try { return nextResolve(new URL(specifier + suffix, context.parentURL).href, context); } catch {}
      }
      return nextResolve(specifier, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const out = transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: false, filePath: url,
      });
      return { format: "module", source: out.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const submit = await import(pathToFileURL(path.join(SRC, "components/ApplicationSubmit.tsx")).href);

function render() {
  return renderToStaticMarkup(React.createElement(submit.default, { report: {
    id: "r-1", jobId: "job-1", candidateId: "student-1", jobTitle: "Python 后端开发实习生",
    createdAt: "2026-11-20T09:00:00+08:00", reviewRevision: 3, items: [],
    materials: [{ kind: "resume", id: "frozen-v2", title: "求职简历", versionNumber: 2 }],
  } }));
}

test("授权复选框不预勾选，未勾选时确认投递按钮必须禁用", () => {
  const html = render();
  const input = /<input[^>]*type="checkbox"[^>]*>/.exec(html)?.[0] ?? "";
  assert.ok(input, "必须渲染主动授权复选框");
  assert.ok(!/\bchecked\b/i.test(input), `授权不得预勾选：${input}`);
  const button = /<button[^>]*>确认投递/.exec(html)?.[0] ?? "";
  assert.ok(/disabled/i.test(button), `未勾选授权时确认投递必须禁用：${button}`);
});

test("首屏明示三项核心风险：固定报告/引用、简历下载可能含联系方式、撤回但已下载副本无法追回", () => {
  const html = render();
  const visible = html.replace(/<details>.*?<\/details>/gs, "").replace(/<dialog\b.*?<\/dialog>/gs, "");
  for (const fact of ["投递后内容固定", "查看报告后可下载简历原件", "联系方式", "撤回后企业不能再通过智能捷聘查看", "已下载的副本无法收回", "未完成的面试安排会取消"]) {
    assert.ok(visible.includes(fact) && visible.indexOf(fact) < visible.indexOf("确认投递"), fact);
  }
});

test("保留确认投递入口、授权文案和报告页锚点", () => {
  const html = render();
  assert.ok(html.includes("确认投递"), html);
  assert.ok(html.includes("我同意向该企业分享以上内容"), html);
  assert.doesNotMatch(html, /其他分享说明与限制|打开求职工作台/);
  assert.ok(html.includes('id="application-submit"'), "报告页 application-submit 锚点必须保留，供我的投递重新授权跳转");
});


test("one consent list and a collapsed source disclosure use the saved report and frozen resume", () => {
  const html = render();
  assert.equal(html.match(/aria-label="本次授权内容"/g)?.length, 1);
  assert.match(html, /<details><summary>核对报告与引用范围<\/summary>.*<time /);
  assert.equal((html.match(/>投递授权<\/h2>/g) ?? []).length, 1);
  assert.match(html, /正在读取接收方/);
  assert.match(html, /Python 后端开发实习生/);
  assert.match(html, /<time dateTime="2026-11-20T09:00:00\+08:00"/);
  assert.match(html, /求职简历 · 第 2 版/);
  assert.match(html, /查看报告后可下载简历原件/);
});
