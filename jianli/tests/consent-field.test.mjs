import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { consentModule } from "./helpers/consent-field.mjs";

test("opening, reading and closing terms is independent of choosing consent", () => {
  for (const checked of [false, true]) {
    const changes = [];
    const tree = consentModule.default({ title: "图片分析授权", checked, onChange: value => changes.push(value), children: "整张图片" });
    const [label, opener, dialog] = tree.props.children;
    const input = label.props.children[0];
    const closer = dialog.props.children.props.children[0].props.children[1];
    assert.equal(input.props["aria-label"], "同意《图片分析授权》");
    assert.equal(input.props.checked, checked);
    assert.equal(opener.props.type, "button");
    assert.equal(closer.props.type, "button");
    assert.equal(dialog.type, "dialog");
    assert.equal(dialog.props.open, undefined);
    assert.equal(dialog.props["aria-label"], "图片分析授权");
    let opened = false;
    const el = {showModal() { opened = true; }, close() { opened = false; }};
    opener.props.onClick({ currentTarget: {parentElement: {querySelector: () => el}} });
    assert.equal(opened, true);
    dialog.props.onClick({target: {}, currentTarget: el});
    assert.equal(opened, true);
    closer.props.onClick({currentTarget: {closest: () => el}});
    assert.equal(opened, false);
    assert.deepEqual(changes, []);
    input.props.onChange({target: {checked: !checked}});
    assert.deepEqual(changes, [!checked]);
    const html = renderToStaticMarkup(tree);
    assert.doesNotMatch(html.replace(/<dialog.*?<\/dialog>/s, ""), /整张图片/);
    assert.match(html, /<dialog.*整张图片.*<\/dialog>/s);
  }
});

test("all authorizations use the shared field and their own controlled choice", () => {
  for (const [name, title] of Object.entries({
    JobDetailView: "AI 分析授权", GrowthWorkspace: "AI 分析授权",
    CareerRecommendations: "职业规划分析授权", InterviewPractice: "模拟面试授权",
    ApplicationSubmit: "投递授权书", ApplicationVerification: "AI 核验授权",
    VisualEvidencePanel: "图片分析授权", JobForm: "岗位要求提取授权",
    McpAccessPanel: "外部工具授权", QuickCommandPalette: "提问授权",
  })) {
    const src = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
    assert.ok(src.includes(`<ConsentField title="${title}" checked={`), name);
    assert.doesNotMatch(src, /<ConsentField[^>]*checked=\{true\}/);
  }
});
