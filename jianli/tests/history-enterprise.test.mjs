// 传智杯44：我的投递卡片回归。突出岗位/公司/状态/回复/下一动作，事件默认折叠，
// 撤回二次确认与重新投递入口可用，查看/下载不得推断录用。
// 沿用 sucrase 转译加载真实 .tsx 的做法；卡片是无状态组件，可直接调用于交互验证。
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
    if (url.endsWith("/CandidatePairComparison.module.css")) return { format: "module", source: "export default new Proxy({}, { get: (_, key) => typeof key === \"string\" ? key : undefined })", shortCircuit: true };
    if (["/ReportList.module.css", "/CandidateOverview.module.css", "/VerificationPrintPreview.module.css", "/ApplicantWorkbench.module.css"].some(file => url.endsWith(file))) return { format: "module", source: "export default {}", shortCircuit: true };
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
const { renderToStaticMarkup: render } = require("react-dom/server");
const { ReportHistoryCard } = await import("../src/components/ReportList.tsx");
const { reportGroupEntries } = await import("../src/lib/report-navigation.ts");
const { toggleComparisonCandidate, RequirementFocusSelect } = await import("../src/components/ApplicationBoard.tsx");
const { default: ApplicationFixedReport, CompleteFixedRequirements, SelectedRequirementEvidence, FixedReportOverview } = await import("../src/components/ApplicationFixedReport.tsx");

test("fixed scope labels reference-only sources without offering a new or private report", () => {
  const application = { id:"a", reportId:"s", jobId:"j", candidateName:"小舟", report:{
    id:"s", jobId:"j", createdAt:"2026-11-01T12:34:56Z", jobTitle:"数据工程",
    materials:[{ kind:"project", title:"参考表结构", materialRole:"reference", id:"ref", versionNumber:2 }],
    items:[{ requirementId:"r", skill:"SQL", verdict:"gap", requirementTitle:"设计数据表",
      formulaVersion:"evidence-v4", aiStatus:"skipped", explanation:"仅供参考",
      evidenceList:[{ filePath:"schema.sql", projectVersionId:"ref", lineStart:1, lineEnd:1, snippet:"CREATE TABLE t(id int)" }],
    }],
    retrievalSummary:{ steps:[{ engine:"multilingual-minilm-docs-v1", skippedRequirementIds:["r"], skipReason:"unavailable" }] },
  }};
  const saved = structuredClone(application);
  const draw = value => render(React.createElement(ApplicationFixedReport, { application:value, requirementId:"r" }, "授权报告子项"));
  const html = draw(application);
  assert.match(html, /生成于 .*title="evidence-v4">规则 v4（旧版）/);
  assert.match(html, /第三方参考 1 处.*不计入个人评级.*本地语义检索不可用/);
  assert.doesNotMatch(html, /选择材料并复查|compareTo=|\/jobs\/|evidence-v6|项目作品 1/);
  for (const change of [{status:"withdrawn"}, {reportId:"other"}, {jobId:"other"}]) {
    assert.equal(draw({...application, ...change}), "");
  }
  assert.deepEqual(application, saved);
});

test("fixed report overview separates evidence support, gaps and unevaluated requirements without changing the snapshot", () => {
  const report = {
    id: "report-fixed", jobTitle: "后端岗位", createdAt: "2026-10-27T00:00:00Z",
    summary: "保留的完整判断", analysisMode: "rules", aiFallbackUsed: true,
    materials: [{ kind: "project", id: "version-a", title: "报名服务", versionNumber: 2 }],
    items: ["supported", "partial", "claimed_only", "gap", "unsupported"].map((verdict, index) => ({ requirementId: `r${index}`, verdict, weight: 1 })),
  };
  const original = JSON.stringify(report);
  const html = render(React.createElement(FixedReportOverview, { application: { candidateName: "合成甲", report } }));
  assert.match(html, /合成甲 · 投递时固定报告/);
  assert.ok(!html.includes("规则证据报告"));
  assert.match(html, /有证据支持<\/dt><dd[^>]*>1<\/dd>/);
  assert.match(html, /待补材料<\/dt><dd[^>]*>3<\/dd>/);
  assert.match(html, /岗位要求<\/dt><dd[^>]*>5<\/dd>/);
  assert.match(html, /未评估 1 项/);
  assert.doesNotMatch(html, /未覆盖|需复核/);
  assert.match(html, /<details[^>]*><summary[^>]*>报告时间、材料版本与判断范围<\/summary>/);
  assert.match(html, /报名服务 · 第2版/);
  assert.match(html.split("<details")[0], /投递版本<\/strong> · 报名服务 · 第2版/);
  assert.match(html, /保留的完整判断/);
  assert.equal(JSON.stringify(report), original);
});

test("fixed report overview excludes unevaluated items and reviewed decisions from material gaps", () => {
  const draw = items => render(React.createElement(FixedReportOverview, {
    application: {candidateName:"合成甲", report:{items, materials:[]}},
  }));
  for (const verdict of ["unsupported", "not_evaluated"]) {
    const items = Array.from({length:5}, (_, index) => ({
      requirementId:"r"+index,verdict:index === 1 ? "supported" : verdict, weight:1,
    }));
    const html = draw(items);
    assert.match(html, /有证据支持<\/dt><dd[^>]*>1<\/dd>/);
    assert.match(html, /待补材料<\/dt><dd[^>]*>0<\/dd>/);
    assert.match(html, /岗位要求<\/dt><dd[^>]*>5<\/dd>/);
    assert.match(html, /未评估 4 项/);
    assert.doesNotMatch(html, /未覆盖|需复核/);
    items[0].confirmationStatus = "rejected";
    items[2].confirmationStatus = "corrected";
    items[3].verdict = "future_value";
    const mixed = draw(items);
    assert.match(mixed, /未评估 1 项 · 需复核 3 项/);
    assert.doesNotMatch(mixed, /future_value/);
    const onlyReview = draw(items.slice(0, 1));
    assert.match(onlyReview, /需复核 1 项/);
    assert.doesNotMatch(onlyReview, /未评估/);
  }
});

const summary = {
  id: "report-a", jobId: "job-a", jobTitle: "后端开发", candidateName: "甲",
  createdAt: "2026-10-22T10:00:00Z", summary: "已保存的规则分析",
};
test("history card displays server-wide history facts without repeating saved report details", () => {
  const html = render(React.createElement(ReportHistoryCard, { report: {
    ...summary, isLatestForJob: false, jobReportCount: 27,
    materials: [
      { kind: "project", id: "version-a111111", title: "同名项目", versionNumber: 1 },
      { kind: "project", id: "version-b222222", title: "同名项目", versionNumber: 2 },
    ],
  }, onSameJob() {} }));
  assert.match(html, /历史报告/);
  assert.match(html, /同岗位共 27 份报告/);
  assert.match(html, /<time dateTime="2026-10-22T10:00:00Z">[^<]*<\/time>[^<]*本次材料 2 份/);
  assert.doesNotMatch(html, /同名项目|报告详情|已保存的规则分析|report-record-foot/);
  assert.match(html, /href="\/reports\/report-a\?from=focus%3Dreport-card-title-report-a"/);
  const unknown = render(React.createElement(ReportHistoryCard, { report: summary }));
  assert.doesNotMatch(unknown, /最新报告|历史报告|后续报告|固定材料|版本对比/);
  assert.match(unknown, /材料版本未记录/);
  const latest = render(React.createElement(ReportHistoryCard, { report: { ...summary, isLatestForJob: true, jobReportCount: 1 } }));
  assert.match(latest, /最新报告/);
  assert.doesNotMatch(latest, /版本对比/);
});

test("report history offers one group entry per job and candidate without changing individual links", () => {
  const rows = [
    { ...summary, candidateId: "a" },
    { ...summary, id: "report-b", candidateId: "a" },
    { ...summary, id: "report-c", candidateId: "b" },
    { ...summary, id: "report-d", jobId: "job-b", candidateId: "a" },
  ];
  assert.deepEqual([...reportGroupEntries(rows)], ["report-a", "report-c", "report-d"]);
  const ownHistory = render(React.createElement(ReportHistoryCard, { own: true, report: { ...rows[1], candidateName: "自己的名字", jobReportCount: 2 } }));
  assert.doesNotMatch(ownHistory, /自己的名字|同岗位共/);
  assert.match(ownHistory, /href="\/reports\/report-b\?from=focus%3Dreport-card-compare-report-b#report-comparison"/);
});
test("comparison is bounded at four, removable and does not mutate the caller's selection", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(toggleComparisonCandidate(ids, "e"), ids);
  assert.deepEqual(toggleComparisonCandidate(ids, "b"), ["a", "c", "d"]);
  assert.deepEqual(ids, ["a", "b", "c", "d"]);
  assert.deepEqual(toggleComparisonCandidate(["a"], "b"), ["a", "b"]);
});
test("nearby cell evidence stays in the selected application's frozen requirement and materials", () => {
  const item = {
    requirementId: "r-a", requirementTitle: "容量限制", verdict: "supported",
    explanation: "容量不足时拒绝报名", aiExplanation: null, aiInformationGap: null,
    evidenceList: [{ citationId: "R1-E1", filePath: "version-a/service.py", projectVersionId: "version-a", lineStart: 12, lineEnd: 17, snippet: "raise CapacityError()", contentHash: "hash-a", evidenceType: "project_code" }],
  };
  const application = { id: "application-a", candidateName: "合成甲", jobId: summary.jobId, reportId: summary.id, report: {
    ...summary, materials: [{ id: "version-a", kind: "project", title: "报名项目", versionNumber: 3 }],
    items: [item, { ...item, requirementId: "r-b", requirementTitle: "不能串入的其他要求", evidenceList: [{...item.evidenceList[0], snippet:"DO_NOT_LEAK"}] }],
  } };
  const html = render(React.createElement(SelectedRequirementEvidence, { application, requirementId: "r-a" }));
  assert.match(html, /合成甲 · 容量限制/);
  assert.match(html, /报名项目/);
  assert.match(html, /第12–17行/);
  assert.match(html, /raise CapacityError/);
  assert.doesNotMatch(html, /DO_NOT_LEAK|不能串入的其他要求/);
  assert.match(html, /href="#selected-application-report"/);
  const fixed = render(React.createElement(ApplicationFixedReport, { application, requirementId: "r-a" },
    React.createElement("span", { "data-test": "active-radar" })));
  assert.match(fixed, /合成甲 · 投递时固定报告.*容量限制.*报名项目.*第12–17行.*raise CapacityError.*data-test="active-radar"/s);
  assert.equal((fixed.match(/raise CapacityError/g) ?? []).length, 1);
  assert.doesNotMatch(fixed, /DO_NOT_LEAK|查看报告与回复/);
  const controlled = render(React.createElement(SelectedRequirementEvidence, { application, requirementId: "r-a", onOpenReport() {} }));
  assert.match(controlled, /<button[^>]*>查看合成甲的报告与回复<\/button>/);
  assert.doesNotMatch(controlled, /href="#selected-application-report"/);
  const missing = render(React.createElement(SelectedRequirementEvidence, { application, requirementId: "other-version-r" }));
  assert.match(missing, /不同报告的要求版本可能不同/);
  assert.doesNotMatch(missing, /raise CapacityError/);
  const revoked = render(React.createElement(SelectedRequirementEvidence, { application: {...application,status:"withdrawn"}, requirementId: "r-a" }));
  const mismatched = render(React.createElement(SelectedRequirementEvidence, { application: {...application,reportId:"another-report"}, requirementId: "r-a" }));
  assert.equal(revoked, "");
  assert.equal(mismatched, "");
});


test("single technical review and full report distinguish saved judgments without exposing internal values", () => {
  for (const [verdict, label] of [["partial","部分支持"], ["gap","证据不足"], ["unsupported","规则暂未支持"],
    ["not_evaluated","尚未评估"], ["","未记录判断"], ["PRIVATE_VERDICT","待核实"]]) {
    const item = {requirementId:"q", requirementTitle:"业务测试", verdict, explanation:"保存的解释", evidenceList:[]};
    const report = {...summary, materials:[], items:[item]};
    const application = {jobId:report.jobId, reportId:report.id, report};
    const selected = render(React.createElement(SelectedRequirementEvidence, {application, requirementId:"q"}));
    const full = render(React.createElement(CompleteFixedRequirements, {report}));
    for (const html of [selected, full]) {
      assert.ok(html.includes(label), verdict);
      assert.doesNotMatch(html, /PRIVATE_VERDICT|not_evaluated/);
    }
  }
});

test("single technical review checks the frozen version for primary, additional and full-report sources", () => {
  const source = {projectVersionId:"v1",filePath:"v1/api.py",snippet:"ALLOWED_CODE",lineStart:1,lineEnd:3};
  const other = {...source,projectVersionId:"v2",filePath:"v2/HIDDEN_NAME.py",snippet:"HIDDEN_CODE"};
  const invalid = {...source,lineStart:0,snippet:"INVALID_RANGE"};
  for (const evidenceList of [[source,other,invalid], [other,invalid,source]]) {
    const item = {requirementId:"q",requirementTitle:"接口",verdict:"partial",evidenceList};
    const report = {...summary,materials:[{id:"v1",kind:"project",versionNumber:1,title:"项目"}],items:[item]};
    const application = {jobId:report.jobId,reportId:report.id,report};
    const before = structuredClone(report);
    const selected = render(React.createElement(SelectedRequirementEvidence, {application,requirementId:"q"}));
    const full = render(React.createElement(CompleteFixedRequirements,{report}));
    for (const html of [selected,full]) {
      assert.doesNotMatch(html, /HIDDEN_CODE|HIDDEN_NAME|INVALID_RANGE/);
      assert.match(html, /不在本报告材料范围/);
      assert.match(html, /来源暂不可读/);
      assert.match(html, /历史完整性信息不足/);
      assert.equal(html.split("ALLOWED_CODE").length - 1, 1);
    }
    assert.deepEqual(report, before);
  }
  const missingList = {...summary,materials:[],items:[{requirementId:"q",verdict:"partial",evidenceList:[other]}]};
  const historical = render(React.createElement(CompleteFixedRequirements, {report:missingList}));
  assert.match(historical, /不在本报告材料范围/);
  assert.doesNotMatch(historical, /HIDDEN_CODE|HIDDEN_NAME/);
});

test("zero matches retain the selected requirement label and exact filter value", () => {
  const html = render(React.createElement(RequirementFocusSelect, {
    dimensions: [], value: "req-capacity", selectedLabel: "容量不足处理", onChange() {},
  }));
  assert.match(html, /<option value="req-capacity" selected="">容量不足处理<\/option>/);
  assert.doesNotMatch(html, /<option value="" selected=/);
  const other = render(React.createElement(RequirementFocusSelect, {
    dimensions: [{requirementId: "req-other", title: "另一要求", skill: "SQL"}],
    value: "req-capacity", selectedLabel: "容量不足处理", onChange() {},
  }));
  assert.match(other, /value="req-capacity" selected=""/);
  assert.match(other, /value="req-other"/);
  const unknown = render(React.createElement(RequirementFocusSelect, {
    dimensions: [], value: "legacy-requirement", selectedLabel: "", onChange() {},
  }));
  assert.match(unknown, /已选要求（当前结果未包含）/);
  const reset = render(React.createElement(RequirementFocusSelect, {
    dimensions: [], value: "", selectedLabel: "旧标签", onChange() {},
  }));
  assert.match(reset, /<option value="" selected="">全部要求<\/option>/);
  assert.doesNotMatch(reset, /旧标签/);
});

test("requirements sharing a skill are distinguished by saved titles and original IDs", () => {
  const html = render(React.createElement(RequirementFocusSelect, {
    dimensions: [
      {requirementId:"query",title:"查询启用中的用户",skill:"SQL"},
      {requirementId:"index",title:"为高频查询评估索引",skill:"SQL"},
    ], value:"index", selectedLabel:"", onChange() {},
  }));
  assert.match(html, /<option value="query" title="查询启用中的用户">要求 1 · 查询启用中的用户<\/option>/);
  assert.match(html, /<option value="index" title="为高频查询评估索引" selected="">要求 2 · 为高频查询评估索引<\/option>/);
});


for (const [aiStatus, fallback, accepted] of [
  ["invalid_citations", false, false], ["rejected", false, false],
  ["validated", true, false], ["validated", false, true],
]) {
  test(`nearby evidence uses only accepted AI interpretation (status=${aiStatus}, fallback=${fallback})`, () => {
    const application = { id: "snapshot-application", candidateName: "合成评审甲", jobId: summary.jobId, reportId: summary.id, report: {
      ...summary, aiFallbackUsed: fallback, materials: [], items: [{
        requirementId: "sql-requirement", requirementTitle: "SQL事务", verdict: "supported",
        explanation: "规则说明：源码包含显式回滚调用", evidenceLevelGap: "规则缺口：未核实实际运行环境",
        aiExplanation: "模型原文：应当仅在有效状态显示", aiInformationGap: "模型缺口：应当仅在有效状态显示",
        aiStatus, evidenceList: [],
      }],
    }};
    const original = JSON.stringify(application);
    const html = render(React.createElement(SelectedRequirementEvidence, { application, requirementId: "sql-requirement" }));
    if (accepted) {
      assert.match(html, /AI解释/);
      assert.match(html, /模型原文：应当仅在有效状态显示/);
      assert.match(html, /模型缺口：应当仅在有效状态显示/);
      assert.doesNotMatch(html, /规则说明：源码包含显式回滚调用/);
    } else {
      assert.match(html, /规则解释/);
      assert.match(html, /规则说明：源码包含显式回滚调用/);
      assert.match(html, /规则缺口：未核实实际运行环境/);
      assert.doesNotMatch(html, /模型原文：应当仅在有效状态显示|模型缺口：应当仅在有效状态显示|AI解释/);
    }
    assert.equal(JSON.stringify(application), original, "rendering must not rewrite the fixed snapshot");
  });
}


for (const [aiStatus, fallback, accepted] of [
  ["invalid_citations", false, false], ["rejected", false, false],
  ["validated", true, false], ["validated", false, true],
]) {
  test(`full saved requirement uses the same interpretation guard (status=${aiStatus}, fallback=${fallback})`, () => {
    const item = {
      requirementId: "fixed-sql", requirementTitle: "持久化事务", skill: "SQL", verdict: "supported", finalScore: 65,
      explanation: "规则依据：SQL事务包含回滚调用", evidenceLevelGap: "规则缺口：实际运行环境待核对",
      aiExplanation: "MODEL_FULL_EXPLANATION", aiInformationGap: "MODEL_FULL_GAP", aiStatus,
      evidenceList: [{ citationId: "R1-E1", filePath: "version-a/storage.py", projectVersionId: "version-a", lineStart: 20, lineEnd: 25, snippet: "connection.rollback()", contentHash: "fixed-hash", evidenceType: "project_code" }],
    };
    const report = { ...summary, aiFallbackUsed: fallback, items: [item],
      materials: [{ id:"version-a", kind:"project", versionNumber:1, title:"数据存储" }] };
    const before = JSON.stringify(report);
    const html = render(React.createElement(CompleteFixedRequirements, { report }));
    if (accepted) {
      assert.match(html, /AI解释/);
      assert.match(html, /MODEL_FULL_EXPLANATION/);
      assert.match(html, /MODEL_FULL_GAP/);
    } else {
      assert.match(html, /规则解释/);
      assert.match(html, /规则依据：SQL事务包含回滚调用/);
      assert.match(html, /规则缺口：实际运行环境待核对/);
      assert.doesNotMatch(html, /MODEL_FULL_EXPLANATION|MODEL_FULL_GAP|AI解释/);
    }
    assert.match(html, /storage\.py/);
    assert.doesNotMatch(html, /R1-E1/);
    assert.match(html, /第20—25行/);
    assert.match(html, /connection.rollback/);
    assert.doesNotMatch(html, /fixed-hash/);
    assert.equal(JSON.stringify(report), before);
  });
}

test("fixed report details omit a reason only when the item's visible rule explanation is identical", () => {
  const rule = "保存的代码包含输入校验。";
  const distinct = "保存的代码包含输入校验。仍缺异常运行记录。";
  const base = {
    requirementId: "r-python", requirementTitle: "校验输入", skill: "Python",
    verdict: "supported", finalScore: 65, formulaVersion: "evidence-v4",
    explanation: rule, evidenceLevelLabel: "任务实现", evidenceList: [],
  };
  const renderItem = (saved, fallback = false) => {
    const report = { ...summary, materials: [], items: [{ ...base, ...saved }], aiFallbackUsed: fallback };
    const original = JSON.stringify(report);
    const html = render(React.createElement(CompleteFixedRequirements, { report }));
    assert.equal(JSON.stringify(report), original);
    assert.match(html, /原始分值 65 · 规则 evidence-v4/);
    return html;
  };

  const duplicate = renderItem({ evidenceLevelReason: rule });
  assert.equal(duplicate.split(rule).length - 1, 1);
  assert.match(duplicate, /<p>任务实现<\/p><\/details>.*规则解释.*保存的代码包含输入校验。/);
  for (const reason of [distinct, `${rule} `]) {
    const unique = renderItem({ evidenceLevelReason: reason });
    assert.ok(unique.includes(`<p>任务实现 · ${reason}</p>`));
    assert.match(unique, /规则解释.*保存的代码包含输入校验。/);
  }
  const missing = renderItem({});
  assert.match(missing, /<p>任务实现<\/p>/);
  assert.match(missing, /规则解释.*保存的代码包含输入校验。/);

  const ai = { aiStatus: "validated", aiExplanation: rule, evidenceLevelReason: rule };
  const adopted = renderItem(ai);
  assert.equal(adopted.split(rule).length - 1, 2);
  assert.match(adopted, /任务实现 · 保存的代码包含输入校验。.*AI解释.*保存的代码包含输入校验。/);
  const fallback = renderItem(ai, true);
  assert.equal(fallback.split(rule).length - 1, 1);
  assert.match(fallback, /规则解释/);
  const blank = renderItem({ ...ai, aiExplanation: " ", aiInformationGap: "没有运行记录。" });
  assert.equal(blank.split(rule).length - 1, 1);
  assert.match(blank, /待核对：没有运行记录。/);
});

test("complete fixed requirements show one scale note and preserve each saved value and source", () => {
  const first = {
    requirementId: "python", requirementTitle: "清洗输入", verdict: "supported",
    finalScore: 65, formulaVersion: "evidence-v4", explanation: "原报告记录了清洗流程。",
    evidenceList: [{
      citationId: "R1-E1", filePath: "project-one/pipeline.py", projectVersionId: "project-one",
      lineStart: 2, lineEnd: 4, snippet: "return parsed_rows",
    }],
  };
  const second = {
    requirementId: "sql", requirementTitle: "核对查询", verdict: "partial",
    finalScore: 38.27, formulaVersion: "evidence-v3", explanation: "原报告尚未看到异常记录。",
    evidenceList: [],
  };
  const report = {
    ...summary, materials: [{ id: "project-one", kind: "project", title: "清洗工具", versionNumber: 2 }],
    items: [first, second],
  };
  const frozen = JSON.stringify(report);
  const html = render(React.createElement(CompleteFixedRequirements, { report }));
  assert.match(html, /查看完整逐项报告（2项）/);
  assert.equal(html.split("指数 = 原始分值 ÷ 65 × 100").length - 1, 1);
  assert.match(html, /<ul[^>]*>[\s\S]*清洗输入[\s\S]*核对查询[\s\S]*<\/ul>/);
  const note = html.match(/<\/ul>(<details[^>]*>)<summary[^>]*>计量详情<\/summary><p>指数 = 原始分值/);
  assert.ok(note);
  assert.doesNotMatch(note[1], /\sopen(?:=|\s|>)/);
  assert.match(html, /材料支持度指数 100/);
  assert.match(html, /材料支持度指数 58\.9/);
  assert.match(html, /原始分值 65 · 规则 evidence-v4/);
  assert.match(html, /原始分值 38\.27 · 规则 evidence-v3/);
  assert.match(html, /原报告记录了清洗流程。/);
  assert.match(html, /原报告尚未看到异常记录。/);
  assert.match(html, /清洗工具 · 第 2 版[\s\S]*第2—4行[\s\S]*return parsed_rows/);
  assert.equal((html.match(/查看本次授权引用片段/g) ?? []).length, 1);
  assert.equal(JSON.stringify(report), frozen);

  const historical = { ...report, items: [first, { ...second, formulaVersion: "old-rule" }] };
  const rawHtml = render(React.createElement(CompleteFixedRequirements, { report: historical }));
  assert.equal(rawHtml.split("整图规则上限未能一致确认").length - 1, 1);
  assert.match(rawHtml, /<\/ul><details[^>]*><summary[^>]*>计量详情<\/summary><p>整图规则上限未能一致确认/);
  assert.match(rawHtml, /原报告材料支持度（未换算） 65/);
  assert.match(rawHtml, /原报告材料支持度（未换算） 38\.27/);
  assert.match(rawHtml, /原始分值 38\.27 · 规则 old-rule/);
  assert.doesNotMatch(rawHtml, /材料支持度指数/);
});

const { default: CandidatePairComparison, EvidenceColumn } = await import('../src/components/CandidatePairComparison.tsx');
const { comparableRadarAxes } = await import('../src/lib/application-comparison.ts');
const pairCandidate = (id, secondVerdict='supported') => ({
 id, jobId:'job-a', candidateName:`合成${id}`, reportId:`report-${id}`, comparisonBasis:'same-frozen-basis',fixedRequirementBasisComplete:true,
 dimensions:[{requirementId:'r1',title:'接口实现',skill:'FastAPI',weight:4,verdict:'supported',score:65,formulaVersion:'evidence-v3'}, {requirementId:'r2',title:'业务测试',skill:'pytest',weight:3,verdict:secondVerdict,score:secondVerdict==='gap'?0:40,formulaVersion:'evidence-v3'}, {requirementId:'r3',title:'SQL持久化',skill:'SQL',weight:2,verdict:'unsupported',score:null,formulaVersion:'evidence-v3'}],
 report:{id:`report-${id}`,analysisMode:'rules',aiFallbackUsed:true,materials:[{kind:'project',id:`version-${id}`,title:`项目${id}`,versionNumber:2}],
 items:['r1','r2','r3'].map((r,i)=>({requirementId:r,requirementTitle:r,verdict:i===1?secondVerdict:'supported',finalScore:i===1&&secondVerdict==='gap'?0:i===0?65:40,formulaVersion:'evidence-v3',aiStatus:'validated',aiExplanation:'UNADOPTED_AI',aiInformationGap:'UNADOPTED_GAP',explanation:`${id}-${r}-原判断`,evidenceLevelGap:`${id}-${r}-核对事项`,evidenceList:i===1&&secondVerdict==='gap'?[]:[{citationId:`${id}-${r}-E1`,filePath:`version-${id}/service.py`,projectVersionId:`version-${id}`,lineStart:12,lineEnd:28,snippet:`${id}-${r}-source`,contextComplete:true}]}))}
});
test('two fixed reports use identity colors and linked requirement columns, with missing material not plotted as zero',()=>{
 const candidates=[pairCandidate('A'),pairCandidate('B','gap')];
 const html=render(React.createElement(CandidatePairComparison,{candidates,busy:false,onOpen(){},initialIds:['r2']}));
 assert.match(html,/双人同轴材料支持度雷达/);assert.match(html,/var\(--brand-primary\)/);assert.match(html,/var\(--radar-supported\)/);assert.doesNotMatch(html,/<polygon/);
 assert.match(html,/A-r2-source/);assert.doesNotMatch(html,/A-r1-source/);assert.match(html,/B-r2-原判断/);assert.match(html,/当前授权报告没有对应引用/);
 assert.match(html,/项目A/);assert.match(html,/第12–28行/);assert.doesNotMatch(html,/UNADOPTED_AI|UNADOPTED_GAP/);
 assert.doesNotMatch(html,/aria-label="合成B · pytest/);assert.match(html,/aria-label="合成A · pytest/);
 assert.equal((html.match(/<details[^>]*\bopen[= >]/g)||[]).length,1);
 assert.match(html,/<title>合成A · 有证据支持 · 材料支持度指数 61.5<\/title>/);
 assert.match(html,/<summary[^>]*>原报告判断记录<\/summary><p>原始分值 40/);
 assert.match(html,/<summary[^>]*>原报告判断记录<\/summary><p>原始分值 0/);
 assert.match(html,/实线 \/ 大圆点/);assert.match(html,/虚线 \/ 小圆点/);
 assert.match(html,/pair-reading-grid/);
});

test("enterprise HR screening shows the shared radar and prioritizes differences before opening reports", () => {
 const candidates=[pairCandidate("A"),pairCandidate("B", "gap")];
 const props={candidates,busy:false,onOpen(){},workbench:true};
 const html=render(React.createElement(CandidatePairComparison,props));
 assert.match(html,/data-pair-view="screening"/);
 assert.equal((html.match(/<svg[^>]*aria-label="双人同轴材料支持度雷达"/g) ?? []).length,1);
 assert.match(html,/材料支持度指数 61\.5/);
 assert.match(html,/1 \/ 3 项判断不同/);
 assert.match(html,/data-differs="true"><th scope="row"><div[^>]*><span[^>]*>02<\/span><span>业务测试/);
 const table = html.match(/<table aria-label="两位候选人的岗位要求判断">[\s\S]*?<\/table>/)?.[0];
 assert.ok(table);
 assert.equal((table.match(/<button type="button" class="pair-judgment" data-status=/g) ?? []).length, 6);
 assert.match(table, /aria-label="A · 合成A · 业务测试 · 有证据支持 · 判读依据（技术核验）"[^>]*>有证据支持<\/button>/);
 assert.match(table, /aria-label="B · 合成B · 业务测试 · 未找到支持依据 · 判读依据（技术核验）"[^>]*>未找到支持依据<\/button>/);
 assert.match(html, /点选判断，查看判读依据与原文/);
 assert.doesNotMatch(table, /核对原文/);
 assert.doesNotMatch(html, /<pre\b|A-r2-source|<details[^>]*class="pair-overview"/);
 assert.doesNotMatch(html,/aria-label="合成B · pytest ·/);
 const unopened=candidates.map(candidate=>({...candidate,report:undefined}));
 const savedSummary=render(React.createElement(CandidatePairComparison,{...props,candidates:unopened}));
 assert.equal((savedSummary.match(/<svg[^>]*aria-label="双人同轴材料支持度雷达"/g) ?? []).length,1);
 assert.match(savedSummary,/data-differs="true"><th scope="row"><div[^>]*><span[^>]*>02<\/span><span>业务测试/);
 assert.match(savedSummary, /aria-label="A · 合成A · 业务测试 · 有证据支持 · 判读依据（技术核验）"/);
 assert.doesNotMatch(savedSummary, /核对原文|<pre\b/);
 const legacy = structuredClone(unopened);
 for (const candidate of legacy) candidate.dimensions[1].formulaVersion = "legacy";
 const unconfirmedScale = render(React.createElement(CandidatePairComparison, { ...props, candidates: legacy }));
 assert.match(unconfirmedScale, /data-differs="true"><th scope="row"><div[^>]*><span[^>]*>02<\/span><span>业务测试/);
 assert.doesNotMatch(unconfirmedScale, /双人同轴材料支持度雷达|材料支持度指数 61\.5|<pre\b/);
});

test("HR compares the saved verdicts by requirement, even before the reports are opened", () => {
  const a = pairCandidate("A", "partial"), b = pairCandidate("B", "gap");
  b.dimensions.reverse();
  b.report.items.reverse();
  const screen = candidates => render(React.createElement(CandidatePairComparison, {
    candidates, busy: false, workbench: true, onOpen: assert.fail,
  }));
  for (const pair of [[a, b], [a, b].map(c => ({...c, report: undefined}))]) {
    const html = screen(pair);
    const row = html.match(/<tr data-differs="true">.*?<\/tr>/)?.[0];
    assert.ok(row);
    assert.match(row, /02<\/span><span>业务测试.*有差异/);
    assert.match(row, /data-status="partial"[^>]*>部分支持<\/button>/);
    assert.match(row, /data-status="gap"[^>]*>未找到支持依据<\/button>/);
    assert.match(html, /<title>合成A · 部分支持 · 材料支持度指数/);
  }
  const detail = render(React.createElement(CandidatePairComparison, {
    candidates:[a,b], workbench:true, initialView:"verification", initialIds:["r2"], busy:false, onOpen:assert.fail,
  }));
  assert.match(detail, />部分支持<\/strong>/);
  assert.match(detail, />未找到支持依据<\/strong>/);
  b.report.items[1].verdict = "partial";
  assert.doesNotMatch(screen([a,b]), /有差异|已按差异排序/);
});

test("HR keeps missing, disputed and unevaluated items out of the comparison and radar", () => {
  const screen = (a,b) => render(React.createElement(CandidatePairComparison, {
    candidates:[a,b], busy:false, workbench:true, onOpen:assert.fail,
  }));
  for (const change of [
    c => c.report.items.splice(1,1),
    ...["unsupported", "not_evaluated", "future_private_code"].map(value => c => {c.report.items[1].verdict = value;}),
    ...["corrected", "rejected"].map(value => c => {c.report.items[1].confirmationStatus = value;}),
  ]) {
    const a=pairCandidate("A"), b=pairCandidate("B");
    for (const c of [a,b]) c.dimensions[2].verdict = c.report.items[2].verdict;
    change(b);
    const html = screen(a,b);
    assert.match(html, /2 项相同.*1 项待核实/);
    assert.match(html, /业务测试<span[^>]*>待核实<\/span>/);
    assert.doesNotMatch(html, /有差异|已按差异排序|future_private_code|aria-label="合成B · pytest ·/);
  }
  const a=pairCandidate("A"), b=pairCandidate("B","verified");
  for (const c of [a,b]) c.dimensions[2].verdict = c.report.items[2].verdict;
  assert.doesNotMatch(screen(a,b), /有差异|待核实/);
  for (const c of [a,b]) c.report.items[1].verdict = "not_evaluated";
  assert.match(screen(a,b), /2 项相同.*1 项待核实/);
});

test("HR uses only the same application and report's review flags before opening, never an unrelated review", () => {
  const candidates = ["A","B"].map(id => ({ ...pairCandidate(id), candidateId:"user-"+id, report:undefined }));
  const counts = {people:candidates.map(({id,candidateId,reportId})=>({id,candidateId,reportId})),
    requirements:[{requirementId:"r2",title:"业务测试",basis:"current",
      buckets:{rejected:["A"],corrected:["B"],unrecorded:[]}}], unplaced:[]};
  const screen = evidenceCounts => render(React.createElement(CandidatePairComparison, {
    candidates, evidenceCounts, busy:false, workbench:true, onOpen:assert.fail,
  }));
  const html = screen(counts);
  assert.match(html, /业务测试<span[^>]*>待核实/);
  assert.match(html, /本人已驳回 · 需复核<\/button>/);
  assert.match(html, /本人标记修正 · 需复核<\/button>/);
  assert.doesNotMatch(html, /aria-label="合成[AB] · pytest ·|有差异/);
  for (const key of ["id","candidateId","reportId"]) {
    const other = structuredClone(counts);
    for (const person of other.people) person[key] = "other";
    assert.doesNotMatch(screen(other), /本人已驳回|本人标记修正/);
    assert.doesNotMatch(screen(other), /aria-label="合成[AB] · pytest ·|data-status="supported"/);
  }
});

test("HR keeps a saved non-evaluation distinct from a missing judgment before opening either report", () => {
  const candidates = ["A","B"].map(id => ({...pairCandidate(id,id==="A"?"not_evaluated":""),candidateId:"user-"+id,report:undefined}));
  const evidenceCounts = {people:candidates,requirements:[{requirementId:"r2",buckets:{unrecorded:["A","B"]}}],unplaced:[]};
  const screen = () => render(React.createElement(CandidatePairComparison, {
    candidates,evidenceCounts,busy:false,workbench:true,onOpen:assert.fail,
  }));
  const html = screen();
  assert.match(html,/A · 合成A · 业务测试 · 尚未评估/);
  assert.match(html,/B · 合成B · 业务测试 · 未记录判断/);
  assert.doesNotMatch(html,/有差异|已按差异排序|aria-label="合成[AB] · pytest ·/);
  candidates[1].dimensions[1].verdict = "PRIVATE_VERDICT";
  const unknown = screen();
  assert.match(unknown,/B · 合成B · 业务测试 · 待核实/);
  assert.doesNotMatch(unknown,/PRIVATE_VERDICT|有差异|已按差异排序/);
  evidenceCounts.people = [{...candidates[0],reportId:"other"}, candidates[1]];
  assert.doesNotMatch(screen(),/A · 合成A · 业务测试 · 尚未评估/);
});

test("HR never turns a disputed claim green after filtering its candidate out of the counts", () => {
  const candidates = ["A","B"].map(id => ({...pairCandidate(id),candidateId:"user-"+id, report:undefined}));
  const buckets = {supported:["B"],claimed:[],gap:[],rejected:["A"],corrected:[],unrecorded:[],unsupported:[]};
  const counts = {people:[...candidates],requirements:[{requirementId:"r2",title:"业务测试",basis:"current",buckets}],unplaced:[]};
  const screen = () => render(React.createElement(CandidatePairComparison, {
    candidates,evidenceCounts:counts,busy:false,workbench:true,onOpen:assert.fail,
  }));
  assert.match(screen(),/本人已驳回 · 需复核/);
  buckets.rejected = [];
  for (const people of [candidates,candidates.slice(1)]) {
    counts.people = people;
    const html = screen();
    assert.match(html, /业务测试<span[^>]*>待核实/);
    assert.match(html, /A · 合成A · 业务测试 · 打开报告核实/);
    assert.match(html, /B · 合成B · 业务测试 · 有证据支持/);
    assert.doesNotMatch(html, /aria-label="合成A · pytest ·|已按差异排序/);
    assert.match(html, /aria-label="合成B · pytest ·/);
  }
  candidates[0].report = pairCandidate("A").report;
  candidates[0].report.items[1].confirmationStatus = "rejected";
  assert.match(screen(), /本人已驳回 · 需复核/);
});

test("HR flags a conflicting snapshot and suppresses unadopted AI in a disputed or mock report", () => {
  const a=pairCandidate("A"), b=pairCandidate("B");
  const compare = props => render(React.createElement(CandidatePairComparison, {
    candidates:[a,b], initialIds:["r2"], busy:false, workbench:true, onOpen:assert.fail, ...props,
  }));
  b.report.items[1].verdict = "gap";
  assert.match(compare({}), /业务测试<span[^>]*>待核实[\s\S]*摘要与报告不一致<\/button>/);
  assert.doesNotMatch(compare({}), /有差异|aria-label="合成B · pytest ·/);
  b.report.items[1].verdict = "supported";
  Object.assign(b.report,{analysisMode:"ai_evidence",aiFallbackUsed:false});
  for(const status of ["rejected","corrected"]) {
    b.report.items[1].confirmationStatus = status;
    const html = compare({initialView:"verification"});
    assert.match(html,/B-r2-原判断/);
    assert.doesNotMatch(html,/UNADOPTED_AI/);
  }
  b.report.items[1].confirmationStatus = "accepted";
  b.report.aiProvider = "mock-test";
  assert.doesNotMatch(compare({initialView:"verification"}),/UNADOPTED_AI/);
});

test("enterprise screening retains original 01–05 numbers after grouping amber differences first", () => {
  const titles = ["接口实现", "业务测试", "SQL持久化", "异常处理", "运行核验"];
  const candidates = ["A", "B"].map(side => {
    const candidate = pairCandidate(side);
    const dimensions = titles.map((title, index) => ({
      ...candidate.dimensions[0], requirementId: `requirement-${index}`, title, skill: title,
      verdict: side === "B" && (index === 1 || index === 4) ? "gap" : "supported",
    }));
    return { ...candidate, dimensions, report: undefined };
  });
  const before = structuredClone(candidates);
  const screening = values => render(React.createElement(CandidatePairComparison, {
    candidates: values, workbench: true, busy: false, onOpen: assert.fail,
  }));
  const html = screening(candidates);
  const rows = [...html.matchAll(/<tr data-differs="(true|false)"><th scope="row"><div[^>]*><span class="pair-requirement-number">(\d{2})<\/span><span>([^<]+)(?:<span class="pair-difference-label">(有差异)<\/span>)?/g)];
  assert.deepEqual(rows.map(([, differs, number, title, badge]) => [differs, number, title, badge]), [
    ["true", "02", "业务测试", "有差异"],
    ["true", "05", "运行核验", "有差异"],
    ["false", "01", "接口实现", undefined],
    ["false", "03", "SQL持久化", undefined],
    ["false", "04", "异常处理", undefined],
  ]);
  assert.match(html, /已按差异排序/);
  const aligned = screening([candidates[0], { ...candidates[1], dimensions: candidates[0].dimensions }]);
  assert.doesNotMatch(aligned, /pair-difference-label|已按差异排序/);
  assert.deepEqual(candidates, before);

  const css = readFileSync(path.join(SRC, "app/styles/enterprise.css"), "utf8");
  const tokens = readFileSync(path.join(SRC, "app/styles/tokens.css"), "utf8");
  assert.match(css, /\.pair-difference-label\s*\{[^}]*\bcolor:\s*var\(--conclusion-attention\)/);
  assert.match(tokens, /--conclusion-attention:\s*#8a5515;/i);
});

function* pairElements(element) {
  if (!React.isValidElement(element)) return;
  yield element;
  for (const child of React.Children.toArray(element.props.children)) yield* pairElements(child);
}

test("the comparison stage bar stays inside the pair heading with its own reading and report-open action", () => {
  const fixed = [pairCandidate("A"), pairCandidate("B")];
  for (const reportsLoaded of [false, true]) {
    let control;
    let reportReads = 0;
    const changes = [];
    const reading = { view: "screening", sourceSide: 1, singleSource: true };
    const candidates = reportsLoaded ? fixed : fixed.map(candidate => ({ ...candidate, report: undefined }));
    function Pair() {
      const tree = CandidatePairComparison({ candidates, workbench: true, reading, busy: false,
        onReadingChange: value => changes.push(value), onOpen: () => reportReads++,
      });
      const heading = Array.from(pairElements(tree)).find(node => node.props.className === "pair-reading-head");
      assert.ok(heading);
      const stage = Array.from(pairElements(heading)).find(node => node.type?.name === "PairReadingSwitch");
      assert.ok(stage);
      const switcher = stage.type(stage.props);
      assert.equal(switcher.props["aria-label"], "对照阶段");
      const buttons = Array.from(pairElements(switcher)).filter(node => node.type === "button");
      assert.deepEqual(buttons.map(node => [node.props.children, node.props["aria-pressed"]]), [["HR 初筛", true], ["技术核验", false]]);
      control = buttons[1];
      return tree;
    }
    render(React.createElement(Pair));
    assert.equal(reportReads, 0);
    control.props.onClick();
    assert.deepEqual(changes, [{ ...reading, view: "verification" }]);
    assert.equal(reportReads, reportsLoaded ? 0 : 1);
  }
});

test("HR radar axis and vertex activation selects the exact technical requirement and pinned source", () => {
  // Native buttons deliver detail 0 for keyboard activation and detail 1 for a pointer click.
  for (const { name, target, detail, reportsReady } of [
    { name: "axis label by keyboard", target: "axis", detail: 0, reportsReady: false },
    { name: "axis line by pointer", target: "axis-line", detail: 1, reportsReady: true },
    { name: "B vertex by keyboard", target: "vertex", detail: 0, reportsReady: true },
    { name: "B vertex by pointer", target: "vertex", detail: 1, reportsReady: false },
  ]) {
    const label = target === "vertex" ? /^合成B · .*pytest/ : /^对照要求：业务测试/;
    const requirementChanges = [];
    const readingChanges = [];
    let reportReads = 0;
    let control;
    const candidates = [pairCandidate("A"), pairCandidate("B")];
    const before = JSON.stringify(candidates);
    const props = {
      candidates: reportsReady ? candidates : candidates.map(candidate => ({ ...candidate, report: undefined })),
      workbench: true,
      busy: false,
      reading: { view: "screening", sourceSide: target === "vertex" ? 0 : 1, singleSource: false },
      onOpen() { reportReads++; },
      onRequirementChange(...args) { requirementChanges.push(args); },
      onReadingChange(reading) { readingChanges.push(reading); },
    };
    function Screening() {
      const tree = CandidatePairComparison(props);
      const chart = Array.from(pairElements(tree)).find(element =>
        element.type === "svg" && element.props["aria-label"] === "双人同轴材料支持度雷达");
      const nodes = Array.from(pairElements(chart));
      control = target === "axis-line"
        ? nodes.find(element => element.type === "g" && element.props["data-requirement-id"] === "r2"
          && Array.from(pairElements(element)).some(child => child.type === "line" && child.props.pointerEvents === "stroke"))
        : nodes.find(element => element.type === "button" && label.test(element.props["aria-label"]));
      return tree;
    }
    render(React.createElement(Screening));
    assert.equal(reportReads, 0, name);
    assert.ok(control, name);
    if (target !== "axis-line") assert.equal(control.props.type, "button", name);
    assert.ok(!control.props.disabled, name);
    control.props.onClick({ detail });
    assert.deepEqual(requirementChanges, [["r2", 0]], name);
    assert.equal(readingChanges.length, 1, name);
    const [reading] = readingChanges;
    assert.equal(reading.view, "verification", name);
    assert.equal(reading.sourceSide, 1, name);
    assert.equal(reading.singleSource, true, name);
    assert.equal(reportReads, reportsReady ? 0 : 1, name);

    const html = render(React.createElement(CandidatePairComparison, {
      ...props, candidates, reading, initialIds: [requirementChanges[0][0]],
    }));
    assert.match(html, /data-pair-view="verification"/, name);
    assert.match(html, />业务测试<\/h3>/, name);
    assert.match(html, /aria-label="B · 合成B" aria-pressed="true"/, name);
    assert.match(html, /<section class="pair-interpretation"><h4[^>]*>判读依据<\/h4><p>B-r2-原判断<\/p>/, name);
    assert.match(html, /data-selected="true"><article[^>]*aria-label="合成B的固定证据".*B-r2-source/, name);
    assert.doesNotMatch(html, /[AB]-r1-source|双人同轴材料支持度雷达/, name);
    assert.equal(JSON.stringify(candidates), before, name);
  }
});

test("enterprise verification blocks withdrawn and conflicting reports on either side", () => {
  for (const mismatch of [{status:"withdrawn"},{candidateId:"elsewhere"},{reportId:"another-report"},{jobId:"different-job"}]) {
    const a=pairCandidate("A"), b=pairCandidate("B");
    Object.assign(a, {candidateId:"A",status:"viewed"});
    Object.assign(a.report, {candidateId:"A",jobId:a.jobId});
    Object.assign(a, mismatch);
    const html = render(React.createElement(CandidatePairComparison, {
      candidates:[b,a], initialView:"verification", workbench:true, busy:false, onOpen:assert.fail,
    }));
    assert.match(html,/请刷新名单后重新选择/);
    assert.doesNotMatch(html,/pair-source-column|[AB]-r1-source/);
    assert.equal(render(React.createElement(ApplicationFixedReport, {application:a, requirementId:"r1"})), "");
  }
});

test("enterprise verification puts code before report actions and keeps material identity", () => {
 const candidates=[pairCandidate("A"),pairCandidate("B")];
 const html=render(React.createElement(CandidatePairComparison,{candidates,busy:false,onOpen(){},onOpenReport(){},workbench:true,initialView:"verification",initialIds:["r2"]}));
 assert.match(html, /<div class="pair-source-controls"><div class="pair-current-requirement"><h3[^>]*>业务测试<\/h3><\/div><fieldset[^>]*aria-label="双人证据来源"/);
 assert.ok(html.indexOf('aria-label="对照阶段"') < html.indexOf('aria-label="双人共同岗位要求"'));
 assert.ok(html.indexOf('aria-label="双人共同岗位要求"') < html.indexOf('aria-label="双人证据来源"'));
 assert.match(html,/<button class="pair-both-sources" type="button">查看两人<\/button>/);
 assert.doesNotMatch(html,/双人同轴材料支持度雷达|class="pair-overview"/);
 assert.match(html,/项目A · 第 2 版/);
 assert.match(html,/evidence-reader-dark/);
 assert.ok(html.indexOf("A-r2-source") < html.indexOf("查看合成A的报告与回复"));
 assert.ok(html.indexOf("B-r2-source") < html.indexOf("查看合成B的报告与回复"));
 assert.doesNotMatch(html,/UNADOPTED_AI|UNADOPTED_GAP/);
});

test("enterprise expansion uses the visible code lines, including just above the candidate-switch breakpoint", () => {
  const findExpand = node => {
    if (!React.isValidElement(node)) return undefined;
    return node.props.onExpand ?? React.Children.toArray(node.props.children).map(findExpand).find(Boolean);
  };
  const onExpand = findExpand(EvidenceColumn({
    candidate: pairCandidate("B"), color: "#c2410c", requirementId: "r1", independent: false, side: "B", onSelect() {},
  }));
  assert.equal(typeof onExpand, "function");

  for (const [width, height, headerBottom, tabsTop, identityTop, lineBottom, expected] of [
    [641, 1100, 57, 886, 958, 1179.890625, [{ top: 87.890625, behavior: "instant" }]],
    [390, 1500, 57, 1002, 1074, 1339.890625, []],
    [1280, 900, 65, 409, 481, 702.2, []],
  ]) {
    const scrolls = [];
    const rectOf = rect => ({ getBoundingClientRect: () => rect });
    const code = {
      closest: selector => ({ querySelector: () => rectOf({ top: selector === ".pair-workbench-sources" ? tabsTop : identityTop }) }),
      querySelector: () => rectOf({ bottom: lineBottom }),
    };
    globalThis.window = { innerHeight: height, matchMedia: () => ({ matches: width <= 640 }), scrollBy: options => scrolls.push(options) };
    globalThis.document = { querySelector: () => rectOf({ bottom: headerBottom }) };
    try {
      onExpand(code);
      assert.deepEqual(scrolls, expected, `${width} × ${height}`);
    } finally {
      delete globalThis.window;
      delete globalThis.document;
    }
  }
});

test("paired evidence leaves only one visible judgment per candidate and keeps old values in the existing record", () => {
  const candidates = ["A", "B"].map(id => {
    const candidate = pairCandidate(id);
    candidate.dimensions[0] = { ...candidate.dimensions[0], verdict: "claimed_only", score: 0.3, formulaVersion: "legacy" };
    candidate.report.items[0] = { ...candidate.report.items[0], verdict: "claimed_only", finalScore: 0.3, formulaVersion: "legacy" };
    return candidate;
  });
  const before = JSON.stringify(candidates);
  for (const workbench of [true, false]) {
    const html = render(React.createElement(CandidatePairComparison, { candidates, workbench, initialView: "verification", busy: false, onOpen() {}, onOpenReport() {} }));
    assert.equal((html.match(/>仅简历声明<\/strong>/g) ?? []).length, 2);
    assert.doesNotMatch(html, /pair-difference-|材料支持度（未换算） 0\.3|比较尺度未确认|整图规则上限|未换算为指数|报告缺口|核对事项|双人同轴材料支持度雷达/);
    assert.equal((html.match(/<summary[^>]*>原报告判断记录<\/summary><p>原始分值 0\.3 · 规则 legacy<\/p>/g) ?? []).length, 2);
    assert.match(html, />接口实现<\/h3>/);
    assert.match(html, /项目A|项目B/);
    assert.match(html, /service\.py · 第12–28行/);
    assert.match(html, /A-r1-source/);
    assert.match(html, /B-r1-source/);
  }
  assert.equal(JSON.stringify(candidates), before);
});

test("two matching axes keep HR judgments and technical evidence available without a radar", () => {
  const candidates = ["A", "B"].map(id => {
    const candidate = pairCandidate(id);
    return { ...candidate, dimensions: candidate.dimensions.slice(0, 2) };
  });
  const props = { candidates, workbench: true, busy: false, onOpen() {}, onOpenReport() {}, initialIds: ["r2"] };
  const screening = render(React.createElement(CandidatePairComparison, props));
  assert.match(screening, /<th scope="row"><div[^>]*><span[^>]*>02<\/span><span>业务测试/);
  assert.doesNotMatch(screening, /双人同轴材料支持度雷达|<polygon|A-r2-source/);
  const standalone = render(React.createElement(CandidatePairComparison, { ...props, workbench: false }));
  assert.match(standalone, /<summary[^>]*>指数换算依据<\/summary>/);
  assert.doesNotMatch(standalone, /双人同轴材料支持度雷达|<polygon/);
  const html = render(React.createElement(CandidatePairComparison, { ...props, initialView: "verification" }));
  assert.doesNotMatch(html, /双人同轴材料支持度雷达|<polygon|pair-overview/);
  assert.match(html, />业务测试<\/h3>/);
  assert.match(html, /查看两人/);
  assert.match(html, /A-r2-source/);
  assert.match(html, /B-r2-source/);
});

test("only an explicitly selected single-candidate view presses its source button", () => {
  const props = { candidates: [pairCandidate("A"), pairCandidate("B")], busy: false, onOpen() {}, workbench: true, initialView: "verification", initialSourceSide: 1 };
  const both = render(React.createElement(CandidatePairComparison, props));
  assert.match(both, /data-reading="auto"/);
  assert.match(both, /aria-label="A · 合成A" aria-pressed="false".*aria-label="B · 合成B" aria-pressed="false"/s);
  const single = render(React.createElement(CandidatePairComparison, { ...props, initialSingleSource: true }));
  assert.match(single, /data-reading="single"/);
  assert.match(single, /aria-label="A · 合成A" aria-pressed="false".*aria-label="B · 合成B" aria-pressed="true"/s);
});

test("enterprise evidence keeps same-name fixed versions and paths distinct beside the snippets", () => {
 const a = pairCandidate("A"), b = pairCandidate("B");
 for (const [candidate, folder, version] of [[a, "analysis", 1], [b, "queries", 2]]) {
   candidate.report.materials[0].title = "订单统计";
   candidate.report.materials[0].versionNumber = version;
   candidate.report.items[1].evidenceList[0].filePath = `version-${candidate.id}/${folder}/service.py`;
 }
 const snapshot = JSON.stringify([a, b]);
 const html = render(React.createElement(CandidatePairComparison, {
   candidates: [a, b], busy: false, onOpen() {}, onOpenReport() {}, workbench: true,
   initialIds: ["r2"], initialView: "verification", initialSourceSide: 1, initialSingleSource: true,
 }));
 assert.match(html, /class="pair-workbench-sources" data-reading="single"/);
 assert.match(html, /data-selected="true"><article[^>]*aria-label="合成B的固定证据"/);
 assert.match(html, /订单统计 · 第 1 版<\/strong>.*analysis\/service\.py · 第12–28行/);
 assert.match(html, /订单统计 · 第 2 版<\/strong>.*queries\/service\.py · 第12–28行/);
 assert.doesNotMatch(html, /订单统计 v[12]|version-[AB]\//);
 assert.equal(JSON.stringify([a, b]), snapshot);
});

test("old enterprise references without a real line range retain their restriction and show no excerpt", () => {
 const a = pairCandidate("A"), b = pairCandidate("B");
 const source = a.report.items[1].evidenceList[0];
 Object.assign(source, { lineStart: 0, lineEnd: 0, snippet: "UNREADABLE_SAVED_EXCERPT", provenance: "reference" });
 const html = render(React.createElement(CandidatePairComparison, {
   candidates: [a, b], busy: false, onOpen() {}, workbench: true, initialView: "verification", initialIds: ["r2"],
 }));
 assert.match(html, /service\.py · 行号未记录 · 来源暂不可读/);
 assert.match(html, /第三方参考，不作为本人实践证明/);
 assert.doesNotMatch(html, /第0–0行|UNREADABLE_SAVED_EXCERPT/);
 assert.match(html, /B-r2-source/);
});

test("entire pair resolves a shared cap while retaining exact per-axis version compatibility",()=>{
 const a=pairCandidate('A'),b=pairCandidate('B');
 for(const c of [a,b]){c.dimensions[1].formulaVersion='evidence-v4';c.report.items[1].formulaVersion='evidence-v4';}
 const before=JSON.stringify([a,b]);
 const html=render(React.createElement(CandidatePairComparison,{candidates:[a,b],busy:false,onOpen(){},initialIds:['r2']}));
 assert.equal(comparableRadarAxes(a,b),true);assert.match(html,/双人同轴材料支持度雷达/);assert.match(html,/材料支持度指数 61.5/);
 assert.equal(JSON.stringify([a,b]),before);
 for(const version of ['evidence-v2','synthetic-only','synthetic-ui',null]){
   const values=structuredClone([a,b]);for(const c of values)c.dimensions[1].formulaVersion=version;
   const unknown=render(React.createElement(CandidatePairComparison,{candidates:values,busy:false,onOpen(){}}));
   assert.doesNotMatch(unknown,/比较尺度未确认|双人同轴材料支持度雷达|pair-reading-grid/);
   assert.match(unknown,/<summary[^>]*>原报告判断记录<\/summary>/);
   assert.match(unknown,/A-r1-source/);
 }
 for(const [key,value] of [['title','changed'],['skill','other'],['weight',9],['formulaVersion','evidence-v3'],['evidenceLevelVersion','other']]){
   const changed=structuredClone(b);changed.dimensions[1][key]=value;assert.equal(comparableRadarAxes(a,changed),false,key);
 }
 const changed=structuredClone(b);changed.jobId='other';assert.equal(comparableRadarAxes(a,changed),false);
});
test('mismatching basis or axes never overlay; selection alone never claims a report is opened',()=>{
 const a=pairCandidate('A'),b=pairCandidate('B');
 for(const changed of [{...b,comparisonBasis:'other'}, {...b,dimensions:b.dimensions.map((d,i)=>i===1?{...d,weight:5}:d)}, {...b,dimensions:b.dimensions.map((d,i)=>i===1?{...d,requirementId:'different'}:d)}]){
 assert.equal(comparableRadarAxes(a,changed),false);
 const html=render(React.createElement(CandidatePairComparison,{candidates:[a,changed],busy:false,onOpen(){}}));assert.match(html,/比较依据不同/);assert.doesNotMatch(html,/双人同轴材料支持度雷达/);assert.match(html,/合成A的岗位要求/);assert.match(html,/合成B的岗位要求/);
 assert.doesNotMatch(html,/pair-reading-grid/);
 }
 const html=render(React.createElement(CandidatePairComparison,{candidates:[a,{...b,report:undefined}],busy:false,onOpen(){}}));assert.match(html,/打开两份授权报告/);assert.doesNotMatch(html,/A-r1-source|双人同轴材料支持度雷达/);
});

test('incomplete historical requirement facts cannot produce a same-axis comparison',()=>{
 const a=pairCandidate('A'),b={...pairCandidate('B'),fixedRequirementBasisComplete:undefined};
 assert.equal(comparableRadarAxes(a,b),false);
 const html=render(React.createElement(CandidatePairComparison,{candidates:[a,b],busy:false,onOpen(){}}));
 assert.match(html,/比较依据不足/);assert.doesNotMatch(html,/双人同轴材料支持度雷达/);assert.match(html,/合成A的岗位要求/);
});

test('equal citation aliases in two fixed reports get candidate-scoped links and preserve full accepted text',()=>{
 const candidates=['A','B'].map(id=>{const c=pairCandidate(id);c.report.aiFallbackUsed=false;c.report.analysisMode='ai_evidence';c.report.items[0]={...c.report.items[0],aiExplanation:'R1-E1 '+('实际材料解释。'.repeat(30))+'原文结尾',aiCitationIds:['R1-E1'],aiInformationGap:'运行待核验',evidenceList:[{...c.report.items[0].evidenceList[0],citationId:'R1-E1'}]};return c;});
 const before=JSON.stringify(candidates);
 const html=render(React.createElement(CandidatePairComparison,{candidates,busy:false,onOpen(){}}));
 for(const id of ['A','B']) {assert.match(html,new RegExp(`href="#pair-${id}-citation-R1-E1"`));assert.match(html,new RegExp(`id="pair-${id}-citation-R1-E1"`));}
 assert.match(html,/原文结尾/);assert.doesNotMatch(html,/href="#citation-R1-E1"/);assert.equal(JSON.stringify(candidates),before);
});


test("registered example names agree across the matrix, pair legend and fixed evidence without rewriting snapshots",()=>{
 const candidates=[pairCandidate("A"),pairCandidate("B")];
 candidates[0].id="new-application-for-implemented-user";candidates[0].candidateId="b5ec33cb-c669-4ae5-8a86-c1a591f5d2de";candidates[0].candidateName="Python 实现材料学生（合成）";
 candidates[1].id="new-application-for-home-user";candidates[1].candidateId="3e1e80a0-c7e0-4203-9aa9-f770b7ba3fe3";candidates[1].candidateName="首页验收学生（合成）";
 for(const c of candidates)Object.assign(c.report,{summary:"原报告摘要",createdAt:"2026-10-29T12:00:00Z",jobTitle:"原岗位"});
 const before=JSON.stringify(candidates);
 const html=render(React.createElement(CandidatePairComparison,{candidates,busy:false,onOpen(){}}));
 assert.match(html,/林同学/);assert.match(html,/陈同学/);assert.doesNotMatch(html,/· 示例/);assert.doesNotMatch(html,/原记录名称：Python 实现材料学生/);
 assert.match(html,/双人同轴材料支持度雷达/);assert.equal(JSON.stringify(candidates),before);
 const fixed=render(React.createElement(FixedReportOverview,{application:candidates[0]}));assert.match(fixed,/林同学/);assert.doesNotMatch(fixed,/· 示例/);
});

test("pair review status affects only the corresponding fixed report and removes its plotted support", () => {
 for(const status of ["rejected","corrected"]) for(const explanation of ["历史支持说明",""]){
  const a=pairCandidate("A"), b=pairCandidate("B");
  a.report.items[1]={...a.report.items[1],confirmationStatus:status,explanation};
  const before=JSON.stringify([a,b]);
  const html=render(React.createElement(CandidatePairComparison,{candidates:[a,b],busy:false,onOpen(){},initialIds:["r2"]}));
  assert.match(html,/对照要求：业务测试；合成A：[^"]*需复核/);
  assert.doesNotMatch(html,/aria-label="合成A · pytest ·/);
  assert.match(html,/aria-label="合成B · pytest ·/);
  assert.match(html,/原判断：有证据支持/);
  assert.match(html,/>本人[^<]*需复核<\/strong>/);
  assert.doesNotMatch(html,/本项存在需复核的材料判断/);
  assert.equal((html.match(/class="radar-data-edge"/g)||[]).length,1);
  assert.equal(JSON.stringify([a,b]),before);
 }
});
