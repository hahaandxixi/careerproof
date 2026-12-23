import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const FRONT_ROOT = path.resolve(here, "..");
const SRC = path.join(FRONT_ROOT, "src");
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
const { RequirementActionPanel } = await import(pathToFileURL(path.join(SRC, "components/ReportEvidenceWorkspace.tsx")).href);
const { default: ReportSourcePanel } = await import(pathToFileURL(path.join(SRC, "components/ReportSourcePanel.tsx")).href);
const { default: ReportEvidenceTimeline } = await import(pathToFileURL(path.join(SRC, "components/ReportEvidenceTimeline.tsx")).href);
const {
  formatMcpCountdown,
  buildMcpJsonRpcPreview,
} = await import(pathToFileURL(path.join(SRC, "lib/mcp-panel.ts")).href);
const baseReport = JSON.parse(readFileSync(path.join(here, "fixtures/agent-evidence-report.json"), "utf8"));

test("RequirementActionPanel exposes 44-56 default preset, WCAG 2.5.7 clickable ratio buttons, and mobile pane switches", () => {
  const item = baseReport.items[0];
  const html = renderToStaticMarkup(
    React.createElement(RequirementActionPanel, {
      report: baseReport,
      item,
      sourcePanel: React.createElement(ReportSourcePanel, { report: baseReport, item }),
    }),
  );
  assert.ok(html.includes('data-pane-preset="44-56"'));
  assert.ok(html.includes('data-mobile-pane="report"'));
  for (const label of ["44:56 默认审阅", "35:65 代码优先", "100:0 专注报告", "报告正文", "源码证据"]) {
    assert.ok(html.includes(label), `Missing workbench control: ${label}`);
  }
});

test("ReportSourcePanel uses positive light surface (#F7FAFD), keeps return link, and activates single pulse on anchor click", () => {
  const item = baseReport.items[0];
  const html = renderToStaticMarkup(React.createElement(ReportSourcePanel, { report: baseReport, item }));
  assert.ok(html.includes('data-surface="code-light"'));
  assert.ok(!html.includes("evidence-reader-dark"), "Report source reader must not use dark background");
  assert.ok(html.includes(`href="#requirement-${item.requirementId}"`));
  assert.ok(html.includes("返回原要求 ↑"));
});

test("ReportEvidenceTimeline renders enum-driven guard comparison card without nested white cards or fabricated text", () => {
  const reqId = baseReport.items[0].requirementId;
  const html = renderToStaticMarkup(
    React.createElement(ReportEvidenceTimeline, {
      report: {
        ...baseReport,
        retrievalSummary: { mode: "detector_lexical_semantic", windowCount: 2, candidateCount: 1, lexicalCandidateCount: 1 },
        guardAudit: {
          status: "repaired",
          repaired: true,
          interceptionCount: 1,
          interceptions: [
            { requirementId: reqId, reasonCode: "cache_mechanism", action: "repaired" },
          ],
        },
      },
    }),
  );
  assert.ok(html.includes('data-guard-comparison="enum-pair"'));
  assert.ok(html.includes('data-guard-side="intercepted"'));
  assert.ok(html.includes('data-guard-side="verified"'));
  assert.ok(html.includes("守卫拦截 · 只读缓存边界"));
  assert.ok(html.includes("已核验"));
  assert.ok(!html.includes("bg-white"));
});

test("mcp-panel helpers format ten-minute countdown and JSON-RPC tools/call preview safely", () => {
  const now = Date.parse("2026-11-27T12:00:00Z");
  const active = formatMcpCountdown("2026-11-27T12:08:05Z", now);
  assert.equal(active.text, "08:05");
  assert.equal(active.remainingSec, 485);
  assert.equal(active.expired, false);

  const expired = formatMcpCountdown("2026-11-27T11:59:00Z", now);
  assert.equal(expired.text, "00:00");
  assert.equal(expired.expired, true);

  const preview = buildMcpJsonRpcPreview("search_evidence", { report_id: "r-1", query: "Python", limit: 3 });
  const parsed = JSON.parse(preview);
  assert.equal(parsed.jsonrpc, "2.0");
  assert.equal(parsed.method, "tools/call");
  assert.equal(parsed.params.name, "search_evidence");
  assert.equal(parsed.params.arguments.query, "Python");
});

test("code keeps its light reference surface and pulse while the MCP disclosure uses the report palette", () => {
  const css = readFileSync(path.join(SRC, "app/styles/evidence-reader.css"), "utf8");
  const globals = readFileSync(path.join(SRC, "app/globals.css"), "utf8");
  const mcpComponent = readFileSync(path.join(SRC, "components/McpAccessPanel.tsx"), "utf8");
  const snippetComponent = readFileSync(path.join(SRC, "components/EvidenceSnippet.tsx"), "utf8");

  assert.ok(!css.includes("#141820"), "Old dark source reader background must be removed");
  assert.ok(!css.includes("#94a3b8") && !globals.includes("#94a3b8") && !snippetComponent.includes("text-slate-400"));
  assert.ok(css.includes("background: var(--bg-code-light);"));
  assert.ok(css.includes("@keyframes source-anchor-pulse"));
  assert.ok(css.includes("1.2s ease-out 1"));
  assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"));
  const console = css.match(/\.mcp-protocol-console\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(console, /background:\s*var\(--bg-subtle\)/);
  assert.match(console, /color:\s*var\(--ink-primary\)/);
  assert.match(console, /border:[^;{}]*var\(--border-hairline\)/);
  assert.match(css, /\.mcp-protocol-console\[open\]\s*>\s*\.mcp-console-summary::after/);
  assert.ok(mcpComponent.includes('revoked-401'));
  assert.ok(mcpComponent.includes("验证撤销结果"));
  assert.ok(mcpComponent.includes("HTTP {revokedAudit.retestStatus}"));
  assert.match(mcpComponent, /<details className="space-y-2">\s*<summary[^>]*>查看工具名称和参数<\/summary>[^]*?item.argsHint[^]*?<\/details>/);
  assert.match(mcpComponent, /<details>\s*<summary[^>]*>查看请求参数和隐私处理方式<\/summary>[^]*?requestPreview[^]*?<\/details>/);
});
