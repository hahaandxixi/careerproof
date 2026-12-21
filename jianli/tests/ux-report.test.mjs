import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evidenceWorkspace } from "../src/lib/evidence-workspace.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

function compile(name, modules) {
  const source = readFileSync(path.join(SRC, "components", name), "utf8");
  const code = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id} in ${name}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

const stub = () => null;
const Detail = compile("ReportDetail.tsx", {
  react: React,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: stub },
  "next/navigation": { useSearchParams: () => new URLSearchParams() },
  "@/lib/api/client": { api: {}, errorMessage: value => String(value) },
  "@/lib/evidence-workspace": { evidenceWorkspace },
  "@/lib/demo-display-identity.js": { displayMaterialTitle: title => title ?? "" },
  "@/lib/report-workspace": {
    COMPLETE_REQUIREMENT_LIST: 8,
    bonusRequirementIds: () => new Set(),
    filterForRequirement: (_items, filter) => filter,
    initialWorkspaceFilter: () => "all",
    workspaceRequirements: items => items,
  },
  "@/lib/report-reader": {
    initialReportRequirement: () => null,
    reportAnchorId: () => null,
    reportEntryRequirement: () => null,
    reportMaterialTarget: () => null,
    requirementReadingScroll: () => 0,
  },
  "@/lib/report-review-session": { createReportReviewSession: () => ({}), initialReportReviewState: {} },
  "@/lib/report-navigation": {
    readReportComparisonReturn: () => false,
    reportBackLink: () => ({ href: "/reports", label: "我的报告" }),
    reportReturnOrigin: () => null,
  },
  "@/lib/material-report-link": {
    materialReportContext: () => new URLSearchParams(),
    readWorkspaceFilter: () => undefined,
  },
  "@/lib/matching-funnel": { matchedReport: () => {} },
  "./AccessGate": { __esModule: true, default: stub, ErrorNotice: stub },
  "./AuthProvider": { useAuth: () => ({ user: null }) },
  "./ReportPaperHeader": { __esModule: true, default: stub },
  "./ReportComparisonPanel": { __esModule: true, default: stub },
  "./McpAccessPanel": { __esModule: true, default: stub },
  "./ReportAgentEvidence": { __esModule: true, default: stub },
  "./ReportEvidenceTimeline": { __esModule: true, default: stub },
  "./ReportSupplementUpload": { __esModule: true, default: stub },
  "./ApplicationSubmit": { __esModule: true, default: stub },
  "./ReportEvidenceWorkspace": { __esModule: true, default: stub },
  "./ReportRequirementReading": { __esModule: true, default: stub },
  "./ReportRequirementHeatmap": { __esModule: true, default: stub },
  "./EvidenceLink": { __esModule: true, default: stub },
  "./ReportSections": { __esModule: true, default: stub },
  "./ProjectFileReader": { __esModule: true, default: stub },
  "./RequirementSupplement": { RequirementSupplementTarget: stub },
  "./ReportCareerAdvice": { __esModule: true, default: stub },
  "./ReportDetail.module.css": { __esModule: true, default: {} },
});

const elements = node => {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(elements);
  return [node, ...React.Children.toArray(node.props?.children).flatMap(elements)];
};

const briefReport = {
  id: "report", jobId: "job", jobTitle: "后端开发", analysisMode: "rules", materials: [], actionPlan: [],
  gaps: [], claimedOnly: [],
  items: [
    { requirementId: "api", requirementTitle: "实现报名接口", skill: "FastAPI", verdict: "supported", weight: 4, evidenceList: [] },
    { requirementId: "sql", requirementTitle: "核对 SQL 结果", skill: "SQL", verdict: "supported", weight: 3, evidenceList: [] },
    { requirementId: "test", requirementTitle: "保留运行记录", skill: "pytest", verdict: "supported", weight: 2, evidenceList: [] },
    { requirementId: "cache", requirementTitle: "缓存失效验证", skill: "Redis", verdict: "gap", weight: 5, evidenceList: [] },
    { requirementId: "ops", requirementTitle: "部署监控", skill: "Ops", verdict: "unsupported", weight: 1, evidenceList: [] },
  ],
};

test("报告首屏先给覆盖数、优势、材料缺口和唯一的一条下一步", () => {
  const html = renderToStaticMarkup(React.createElement(Detail.ReportBrief, { report: briefReport, student: true }));
  for (const text of ["岗位匹配简报", "材料优势 · 3 项", "FastAPI", "SQL", "材料缺口 · 1 项",
    "Redis 缺少项目佐证", "1 项需复核", "下一步", "核对 Redis 依据"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /缺少项目经验|能力不足|先看结论|报告速览/);
  assert.equal((html.match(/data-brief-link="strength"/g) ?? []).length, 2);
  assert.equal((html.match(/data-report-next=""/g) ?? []).length, 1);
  assert.ok(!html.includes("保留运行记录"), "upfront strengths stay capped at two");
  assert.ok(html.includes('href="#requirement-cache"'));
});

test("简报的唯一操作调用既有选择回调，并保留新标签页行为", () => {
  const picked = [];
  const tree = Detail.ReportBrief({ report: briefReport, student: true, onSelect: id => picked.push(id) });
  const link = elements(tree).find(node => node.type === "a" && node.props?.["data-report-next"] !== undefined);
  assert.ok(link);
  let prevented = 0;
  link.props.onClick({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  assert.deepEqual(picked, ["cache"]);
  link.props.onClick({ button: 0, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  assert.deepEqual(picked, ["cache"]);
});

test("空报告和只有待人工复核项的报告不编造覆盖数或材料缺口", () => {
  const empty = renderToStaticMarkup(React.createElement(Detail.ReportBrief, { report: { ...briefReport, items: [] }, student: true }));
  assert.match(empty, /还没有保存逐项岗位要求/);
  assert.doesNotMatch(empty, /data-brief-count|data-report-next|材料里的优势|材料缺口/);
  const otherReport = { ...briefReport, items: [briefReport.items[4]] };
  const other = renderToStaticMarkup(React.createElement(Detail.ReportBrief, { report: otherReport, student: false }));
  assert.match(other, /核对 Ops 依据/);
  assert.match(other, /暂无待补材料/);
  assert.match(other, /href="#requirement-ops"/);
  assert.doesNotMatch(other, /缺少项目佐证/);
});

test("只有待核对片段时不伪称达标，也不把第三方参考列为本人优势", () => {
  const report = { ...briefReport, items: [
    { ...briefReport.items[0], verdict: "claimed_only", evidenceList: [{ provenance: "portfolio" }] },
    { ...briefReport.items[3], evidenceList: [{ provenance: "reference" }] },
  ] };
  const html = renderToStaticMarkup(React.createElement(Detail.ReportBrief, { report, student: true }));
  assert.match(html, /可核对的线索/);
  assert.match(html, /data-brief-link="clue"[^>]*>FastAPI/);
  assert.match(html, /核对 Redis 依据/);
  assert.doesNotMatch(html, /材料优势|data-brief-link="strength"/);
});

const Heatmap = compile("ReportRequirementHeatmap.tsx", {
  react: { useId: () => "radar-test" },
  "react/jsx-runtime": require("react/jsx-runtime"),
  "@/lib/evidence-workspace": {
    effectiveReportStatus: item => item.confirmationStatus === "rejected" || item.confirmationStatus === "corrected"
      ? item.confirmationStatus : item.verdict === "verified" ? "supported" : item.verdict ?? "unknown",
    reportStatusTone: item => item.verdict === "supported" ? "supported" : "other",
  },
  "@/lib/report-workspace": { workspaceRequirements: items => items },
  "./ReportRequirementReader": { applicantStatusLabel: item => item.verdict === "supported" ? "材料里有依据" : "证据不足" },
  "@/lib/skill-radar": {
    radarLabelPosition: () => ({ x: 100, y: 100 }),
    radarPointKind: dimension => dimension.verdict === "supported" ? "backed" : "none",
    reportRequirementLabels: items => new Map(items.map(item => [item.requirementId, {
      label: item.skill, chart: item.skill, fullTitle: item.requirementTitle,
    }])),
  },
  "@/lib/support-index.js": {
    resolveSupportScale: () => ({ mode: "index", denominator: 65, label: "材料支持度指数", reason: "", versions: [] }),
    supportMeasure: dimension => ({ ratio: dimension.score == null ? null : dimension.score / 65, text: String(dimension.score ?? "") }),
  },
});

test("雷达轴点选走既有选择回调，选中项也在轴上保持高亮", () => {
  const items = ["r1", "r2", "r3"].map((id, index) => ({
    requirementId: id, requirementTitle: "要求" + id, skill: id, verdict: index === 0 ? "supported" : "gap",
    finalScore: index === 0 ? 65 : 0, weight: 3, evidenceList: [],
  }));
  const picked = [];
  const tree = Heatmap.default({ items, filter: "all", selectedRequirementId: "r2", onRequirementChange: id => picked.push(id) });
  const axis = elements(tree).find(node => node.type === "a" && node.props?.className === "report-radar-link" && node.props?.href === "#requirement-r1");
  assert.ok(axis);
  let prevented = 0;
  axis.props.onClick({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  assert.deepEqual(picked, ["r1"]);
  axis.props.onClick({ button: 0, ctrlKey: true, preventDefault() { prevented++; } });
  assert.equal(prevented, 1);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /<a class="report-radar-link" href="#requirement-r2"[^>]*aria-current="true"/);
  assert.match(html, /点选技能查看依据/);
});

test("来源位置先展示文件、版本与行号，权重和来源细节按需展开", () => {
  const reading = readFileSync(path.join(SRC, "components/ReportRequirementReading.tsx"), "utf8");
  assert.match(reading, /const label = `\$\{fullPath \? sourceRelativePath\(source\) : fileName\} · \$\{versionName\} · \$\{range\}/);
  assert.match(reading, /<details className=\{styles\.weightDetails\}>/);
  assert.match(reading, /<summary>岗位权重<\/summary>/);
  assert.match(reading, /岗位权重 \{item\.weight\} \/ 5/);
  const source = readFileSync(path.join(SRC, "components/ReportSourcePanel.tsx"), "utf8");
  assert.match(source, /label\.material} · \{range}/);
  assert.match(source, /sourceRelativePath\(source\)/);
  assert.doesNotMatch(source, /文件、版本与引用位置|<SourceIdentityDetails/);
});
