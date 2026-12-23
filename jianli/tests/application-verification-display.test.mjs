import { consentModule } from "./helpers/consent-field.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as session from "../src/lib/application-verification-session.ts";
import * as sourceLabel from "../src/lib/source-label.ts";

function component(name, deps) {
  const source = readFileSync(new URL("../src/components/" + name + ".tsx", import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(deps, key), key);
    return deps[key];
  }, mod, mod.exports);
  return mod.exports;
}

const identity = component("SourceIdentity", { "react/jsx-runtime": jsx, "@/lib/source-label": sourceLabel });
const question = "两次提交相同预约后，表里还剩几条？";
const gap = "需要确认实际查询结果。";
const evidence = {
  projectVersionId: "project-a", filePath: "service/booking.py", snippet: "UNIQUE(room, seat)",
  citationId: "E1", lineStart: 20, lineEnd: 31, contextNote: "仅展示建表部分。",
};
function render({ sources = [evidence], citationIds = ["E1"], reason = gap, onUseQuestion, validated = true } = {}) {
  const buttons = [];
  const task = {
    status: "completed", aiStatus: validated ? "validated" : "invalid",
    analysis: { items: [{
      requirementId: "sql", visibleSupport: "材料标为partial", informationGap: gap,
      verificationQuestions: [question], nextStep: "discuss_implementation", nextStepReason: reason, citationIds,
    }] },
  };
  const report = {
    items: [{ requirementId: "sql", requirementTitle: "防止重复预约", evidenceList: sources }],
    materials: [{ id: "project-a", kind: "project", title: "预约项目", versionNumber: 2 }],
  };
  assert.ok(session.verificationMatchesReport(task, report));
  const Verification = component("ApplicationVerification", {
    react: React,
    "react/jsx-runtime": { ...jsx, jsx(type, props, key) {
      if (type === "button" && props.children === "加入回复草稿") buttons.push(props);
      return jsx.jsx(type, props, key);
    } },
    "@/lib/application-verification-session": {
      ...session, initialApplicationVerificationState: { ...session.initialApplicationVerificationState, task },
    },
    "@/lib/api/client": {}, "./SourceIdentity": identity, "./ConsentField": consentModule,
  }).default;
  const html = renderToStaticMarkup(React.createElement(Verification, {
    applicationId: "app", report, onUnavailable() {}, onUseQuestion,
  }));
  return { html, buttons };
}

test("企业核验先看追问和引用代码，重复理由只显示一次，草稿保留原问题和引用", () => {
  const drafts = [];
  const { html, buttons } = render({
    onUseQuestion: draft => drafts.push(draft),
    sources: [{ ...evidence, citationId: "E2", snippet: "未引用内容" }, evidence],
  });
  assert.match(html, /值得追问的问题.*不参与评分.*两次提交.*AI 引用的原文.*<details>.*booking\.py.*第 20–31 行.*UNIQUE.*为什么这样问/s);
  assert.match(html, /<details class="[^"]*"><summary[^>]*>为什么这样问/);
  assert.equal(html.split(gap).length, 2);
  assert.doesNotMatch(html, /未引用内容|可选下一步/);
  assert.match(html, /查看保存原文.*材料标为partial/s);
  assert.equal(drafts.length, 0);
  assert.equal(buttons.length, 1);
  buttons[0].onClick();
  assert.deepEqual(drafts, [{ requirementId: "sql", requirementIndex: 0, requirementTitle: "防止重复预约", question, citationIds: ["E1"] }]);
});

test("无指定引用时标明手工核对范围，参考材料保留限制，不能回复时不出现草稿入口", () => {
  const { html, buttons } = render({
    sources: [{ ...evidence, provenance: "reference" }], citationIds: [], reason: "请说明并发提交的处理方式。",
  });
  assert.match(html, /并发提交.*授权材料，AI 未引用.*参考材料，不能证明候选人亲自完成。.*UNIQUE/s);
  assert.doesNotMatch(html, /AI 引用的原文|加入回复草稿/);
  assert.equal(buttons.length, 0);
});

test("没有授权片段只提示向候选人确认，未通过检查的建议不展示", () => {
  const { html } = render({ sources: [], citationIds: [] });
  assert.match(html, /没有找到可核对的授权片段，请向候选人确认/);
  assert.doesNotMatch(html, /未实现|能力不足|AI 引用的原文/);
  assert.doesNotMatch(render({ validated: false }).html, /两次提交|UNIQUE|为什么这样问/);
});
