import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { Children, createElement } from "react";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as recruitment from "../src/lib/recruitment.ts";

const require = createRequire(import.meta.url);
const source = name => readFileSync(new URL("../src/components/" + name, import.meta.url), "utf8");

function component(name, imports = {}) {
  const { code } = transform(source(name + ".tsx"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const bindings = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    react: require("react"),
    "@/lib/recruitment": recruitment,
    ["./" + name + ".module.css"]: new Proxy({}, { get: (_, key) => key === "__esModule" ? false : String(key) }),
    ...imports,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(bindings, key), key);
    return bindings[key];
  }, mod, mod.exports);
  return mod.exports;
}

const summary = component("InterviewRoundSummary");
const ratingCards = component("InterviewRatings", { "@/lib/interview-rounds": interviewRounds, "@/lib/scheduling": {} });
const { default: Comparison } = component("InterviewComparison", {
  "./InterviewRoundSummary": summary, "./InterviewRatings": ratingCards,
});
const Summary = summary.default;
const { comparisonRows, scoreLabels } = recruitment;
const row = (applicationId, scores, status = "submitted") => ({
  applicationId, name: "顾林", jobTitle: "后端实习生", status, scores,
});
const text = html => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function summaryNode(node) {
  if (node?.type === Summary) return node;
  return Children.toArray(node?.props?.children).map(summaryNode).find(Boolean);
}

test("总览和评分表都只接受完整提交的四项整数，零分保留，缺项不能补零", () => {
  const scores = [0, 17, 100, 42];
  const excluded = [
    null, [], [88, 87, 86], [11, 12, 13, 14, 15],
    ...["59", true, null, undefined, Infinity, NaN, 0.5, -1, 101].map(value => [88, 87, 86, value]),
    new Array(4), [88, , 86, 85],
  ];
  const entries = [
    row("a", scores),
    ...excluded.map((values, index) => row("invalid-" + index, values)),
    ...["not_scheduled", "pending", "draft", "cancelled"].map(status => row(status, [96, 95, 94, 93], status)),
  ];
  const tree = Comparison({ entries, roundNumber: 5 });
  const node = summaryNode(tree);
  assert.ok(node, "本轮总览应接入评分表");
  assert.equal(node.props.roundNumber, 5);
  assert.deepEqual(node.props.labels, scoreLabels);
  assert.deepEqual(node.props.ratings, [scores]);
  const html = renderToStaticMarkup(tree);
  const table = html.slice(html.indexOf("<table"));
  assert.equal(table.match(/data-axis=/g)?.length, 4);
  assert.match(table, /width:0%/);
  assert.match(table, /width:100%/);
  assert.doesNotMatch(table, /width:(?:88|96|undefined|NaN)%/);
  assert.doesNotMatch(html, /综合能力|排名|推荐录用|综合得分/);
});

test("每轮仅统计已选投递，同一个人投递两个岗位分别计入", () => {
  const interview = (roundNumber, scores, status = "submitted") => ({ roundNumber, scores, status });
  const first = { ...row("a", null), candidateId: "same-person", rounds: [
    interview(1, [94, 93, 92, 91]), interview(2, [0, 30, 28, 100]),
  ] };
  const second = { ...first, applicationId: "b", jobTitle: "数据实习生", rounds: [
    interview(1, [55, 55, 55, 55], "draft"), interview(2, [67, 80, 17, 48]),
  ] };
  const roster = [first, second, { ...first, applicationId: "other", candidateId: "other" }];
  const picked = new Set(["a", "b"]);
  const read = roundNumber => Comparison({ entries: comparisonRows(roster, picked, roundNumber), roundNumber });
  assert.deepEqual(summaryNode(read(1)).props.ratings, [[94, 93, 92, 91]]);
  const tree = read(2);
  const node = summaryNode(tree);
  assert.deepEqual(node.props.ratings, [[0, 30, 28, 100], [67, 80, 17, 48]]);
  const html = renderToStaticMarkup(tree);
  const rendered = renderToStaticMarkup(node);
  assert.equal(html.match(/<h2\b/g)?.length, 1);
  assert.equal(html.match(/<section [^>]*aria-label="第 2 轮面试评分总览"/g)?.length, 1);
  assert.ok(html.indexOf(rendered) > html.indexOf("</h2>"));
  assert.ok(html.indexOf(rendered) < html.indexOf("<table"));
  const visible = text(rendered);
  assert.match(visible, /2\s*份/);
  assert.doesNotMatch(visible, /2\s*人|顾林|实习生|综合能力|排名|推荐/);
  assert.match(visible, /均分|平均|均值/);
  const expected = [
    [33.5, 0, 67], [55, 30, 80], [22.5, 17, 28], [74, 48, 100],
  ];
  for (const [index, label] of scoreLabels.entries()) {
    const start = visible.indexOf(label);
    assert.ok(start >= 0, label);
    const end = index + 1 < scoreLabels.length ? visible.indexOf(scoreLabels[index + 1]) : visible.length;
    const metrics = visible.slice(start, end).match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
    for (const value of expected[index]) assert.ok(metrics.includes(value), label + " 缺少 " + value);
  }
  picked.delete("b");
  assert.deepEqual(summaryNode(read(2)).props.ratings, [[0, 30, 28, 100]]);
});

test("未选投递或无有效提交时不画分数，单份有效投递不重复渲染相同区间", () => {
  const empty = renderToStaticMarkup(Comparison({ entries: [], roundNumber: 2 }));
  assert.doesNotMatch(empty, /<table|data-axis|NaN|Infinity/);
  const unscored = Comparison({ entries: [row("d", [99, 99, 99, 99], "draft")], roundNumber: 3 });
  const node = summaryNode(unscored);
  assert.deepEqual(node.props.ratings, []);
  const html = renderToStaticMarkup(unscored);
  assert.doesNotMatch(html, /99|<dl|width:\s*\d+%|data-axis|NaN|Infinity/);
  assert.match(text(html), /未提交|暂无|未完成/);
  const single = summaryNode(Comparison({ entries: [row("one", [15, 31, 84, 97])], roundNumber: 4 }));
  const solo = text(renderToStaticMarkup(single));
  assert.match(solo, /1\s*份投递/);
  assert.doesNotMatch(renderToStaticMarkup(single), /<dl|最低分|最高分|均分/);
  assert.doesNotMatch(solo, /(?:15|31|84|97)(?:\.0)?\s*(?:[-–—~至])\s*(?:15|31|84|97)/);
  assert.doesNotMatch(solo, /NaN|Infinity|综合得分|排名|推荐/);
});

test("总览沿用明暗两种面试对比主题，不硬编码颜色", () => {
  const css = source("InterviewRoundSummary.module.css");
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|(?:rgb|hsl)a?\s*\(|\b(?:green|lime|emerald)\b/i);
  for (const token of ["--ic-ink", "--ic-muted", "--ic-rule", "--ic-accent", "--ic-track"]) {
    assert.ok(css.includes("var(" + token), token);
  }
});

test("总览单独渲染时也拒绝错误分数，等分与两端点的范围不会越界", () => {
  const valid = Object.freeze([0, 100, 50, 37]);
  const ratings = Object.freeze([
    valid, valid,
    [null, 89, 89, 89], [89, 89, 89], [89, 89, 89, 89, 89],
    [89, 89, 89, 1.5], [89, 89, 89, 101], new Array(4),
  ]);
  const html = renderToStaticMarkup(Summary({ ratings, labels: scoreLabels, roundNumber: 6 }));
  assert.match(text(html), /2\s*份投递/);
  assert.equal(html.match(/width:0%/g)?.length, 4);
  for (const score of [0, 100, 50, 37]) {
    assert.ok(html.includes("left:" + score + "%"));
    assert.ok(text(html).includes(score.toFixed(1)));
  }
  assert.doesNotMatch(text(html), /89|undefined|NaN|Infinity/);
});

test("四维均分按整数总和四舍五入至一位小数，标记保留原均值", () => {
  const ratings = Array.from({ length: 20 }, () => [0, 0, 0, 0]);
  ratings[0] = [51, 53, 55, 57];
  const html = renderToStaticMarkup(Summary({ ratings, labels: scoreLabels, roundNumber: 3 }));
  for (const value of ["2.6", "2.7", "2.8", "2.9"]) assert.ok(text(html).includes(value));
  assert.ok(html.includes("left:2.55%"));
});

function dualRound() {
  return {
    id: "rq1", applicationId: "a1", startsAt: "2025-01-01T00:00:00Z", roundNumber: 1,
    status: "confirmed", interviewerId: "examiner", assigneeHrId: "hr",
    ratings: {
      technical: { interviewFinished: true, axes: [{ label: "Python", base: 15 }, { label: "SQL", base: null }],
        scores: null, status: "pending", note: "" },
      hr: { interviewFinished: true, axes: ["协作", "应变", "学习", "责任"].map(label => ({ label, base: 60 })),
        scores: null, status: "pending", note: "" },
    },
  };
}
function editor(meeting, side) {
  return renderToStaticMarkup(createElement(ratingCards.default, {
    meeting, side, buffer: [null, () => {}, side === "technical" ? "examiner" : "hr"], onSaved: () => {},
  }));
}

test("新评分不继承材料分和旧版 HR 默认值，缺一项不能提交", () => {
  const meeting = dualRound();
  meeting.ratings.technical.axes.push({ label: "pytest", base: 100 }, { label: "Git", base: 0 });
  for (const side of ["technical", "hr"]) {
    const html = editor(meeting, side);
    assert.equal(html.match(/aria-label="[^"]+面试分"[^>]*value=""/g)?.length ?? 0, side === "hr" ? 0 : 4);
    if (side === "hr") {
      assert.equal(html.match(/type="radio"/g)?.length, 16);
      assert.equal(html.match(/role="radiogroup"/g)?.length, 4);
      assert.doesNotMatch(html, /checked=""|type="number"|熟悉实现|面试分 \/ 100/);
      assert.match(html, /较差.*正常.*良好.*优秀.*乐观.*内向/s);
    } else {
      assert.match(html, /熟悉实现/);
      assert.doesNotMatch(html, /type="radio"|内向|乐观/);
    }
    assert.doesNotMatch(html, /起点|起评|60 分|value="(?:15|60|100|0)"/);
    assert.match(html, /disabled=""[^>]*>提交评分/);
    assert.doesNotMatch(html, side === "technical" ? /协作面试分/ : /Python面试分/);
    assert.equal(html.match(/待[选填] 4 项/g)?.length, 1);
    const countInHeading = html.search(/待[选填] 4 项/) < html.indexOf("评分项");
    assert.equal(countInHeading, side === "hr");
  }
});

test("历史 HR 草稿不折算档位，只有本人选过的档位才能回填，技术旧分保持原样", () => {
  const meeting = dualRound();
  Object.assign(meeting.ratings.hr, { status: "draft", scores: [0, null, 60, 100] });
  const draft = editor(meeting, "hr");
  assert.match(draft, /草稿已保存/);
  assert.match(draft, /待选 4 项.*评分项/s);
  assert.match(text(draft), /旧草稿 0 分.*旧草稿 60 分.*旧草稿 100 分/s);
  assert.doesNotMatch(draft, /checked=""/);
  assert.match(draft, /disabled=""[^>]*>提交评分/);
  Object.assign(meeting.ratings.hr, { scores: null, levels: ["正常", null, "优秀", "较差"] });
  const partial = editor(meeting, "hr");
  assert.match(partial, /待选 1 项.*评分项/s);
  assert.equal(partial.match(/checked=""/g)?.length, 3);
  assert.match(partial, /disabled=""[^>]*>提交评分/);
  meeting.ratings.hr.levels[1] = "良好";
  assert.doesNotMatch(editor(meeting, "hr"), /disabled=""[^>]*>提交评分/);
  const old = editor({ ...meeting, ratings: null, scores: [0, 100, null, 62] }, "technical");
  assert.match(old, /四项评分草稿/);
  assert.match(old, /value="0"/);
  assert.doesNotMatch(old, /面试意见/);
});

test("分轮对比、归档和导出承认完整的四档评价，保留旧百分制且不把两者互转", () => {
  const meeting = dualRound();
  const technical = { ...meeting.ratings.technical, status: "submitted", scores: [0, 91] };
  const hr = { ...meeting.ratings.hr, status: "submitted", levels: ["优秀", "正常", "良好", "较差"], note: "内部意见" };
  const round = { ...meeting, ratings: { hr, technical }, status: "submitted", scores: null };
  const entry = { name: "周宁", jobTitle: "后端", applicationId: "a1", rounds: [round] };
  const entries = comparisonRows([entry], new Set(["a1"]), 1);
  const summary = text(renderToStaticMarkup(Comparison({ entries, roundNumber: 1 })));
  assert.match(summary, /Python 0.*SQL 91.*协作 优秀.*应变 正常.*学习 良好.*责任 较差/);
  assert.doesNotMatch(summary, /内部意见|均分|面试评分（0–100）/);
  const previous = { technical, hr: { ...hr, levels: undefined, scores: [0, 60, 70, 88] } };
  const detail = text(renderToStaticMarkup(ratingCards.RatingResults({ ratings: round.ratings, previous })));
  assert.match(detail, /0 分 → 优秀.*60 分 → 正常.*内部意见/);
  assert.deepEqual(recruitment.finalResultOptions(entry), ["passed", "declined"]);
  assert.ok(recruitment.canExportScores({ ...entry, archived: true }));
  for (const levels of [["较差"], ["优秀", "", "正常", "良好"], [0, 60, 90, 100], ["优秀", null, "良好", "正常"]]) {
    const invalid = { ...round, ratings: { technical, hr: { ...hr, levels } } };
    assert.equal(recruitment.validTeamRatings(invalid), false);
  }
  assert.equal(recruitment.validTeamRatings({ ...round, ratings: { technical, hr: { ...hr, scores: [1, 2, 3, 4] } } }), false);
});

test("标签按角色隔离，改选不拼接固定句，不覆盖手写评语", async () => {
  const state = [], payloads = [];
  let cursor, note = "本人观察。", result = "表达简明，也能耐心倾听。";
  const ui = component("InterviewRatings", {
    "@/lib/interview-rounds": interviewRounds,
    "@/lib/scheduling": { draftRatingComment: async (...args) => {
      payloads.push(args);
      if (!result) throw Error("unavailable");
      return {comment: result};
    }},
    react: {
      useRef(value) { return state[cursor++] ??= { current: value }; },
      useEffect() {},
      useState(value) { const i = cursor++; state[i] ??= value; return [state[i], next => state[i] = next]; },
    },
  });
  const render = (side="hr") => {
    cursor = 0;
    const view = ui.RatingComment({side, note, disabled:false, target:{applicationId:"a",roundNumber:2,version:4},onChange:value=>note=value});
    const buttons = {};
    function walk(child) {
      if (Array.isArray(child)) return child.forEach(walk);
      if (!child?.props) return;
      if (child.type==="button") buttons[child.props.children] = child.props;
      walk(child.props.children);
    }
    walk(view);
    return buttons;
  };
  assert.equal(render("technical")["乐观"],undefined);
  assert.equal(render()["测试明确"],undefined);
  render()["表达清晰"].onClick();
  render()["善于倾听"].onClick();
  assert.equal(note,"本人观察。");
  await render()["AI 生成评语"].onClick();
  assert.deepEqual(payloads[0], ["a",2,{side:"hr",tags:["表达清晰","善于倾听"],version:4,externalAiConsent:true}]);
  assert.equal(note,"本人观察。");
  note="句".repeat(1000);
  assert.equal(render()["追加到评语"].disabled,true);
  note="本人观察。";
  render()["追加到评语"].onClick();
  assert.equal(note,"本人观察。\n"+result);
  render()["善于倾听"].onClick();
  const before=note;
  result="";
  await render()["AI 重新生成"].onClick();
  assert.equal(note,before);
});

test("未来的面试在分轮对比中仍为待面试", () => {
  const round = { ...dualRound(), startsAt: "2099-12-20T03:00:00Z", status: "pending" };
  const records = [{ applicationId: "a1", rounds: [round], name: "周宁", jobTitle: "后端" }];
  const entries = comparisonRows(records, new Set(["a1"]), 1);
  const rendered = text(renderToStaticMarkup(Comparison({ entries, roundNumber: 1 })));
  assert.match(rendered, /待面试/);
  assert.doesNotMatch(rendered, /等待评分|待评分/);
});

test("单方提交不会进入分轮对比，双方提交后保留 0 分并隐藏意见", () => {
  const meeting = dualRound();
  Object.assign(meeting.ratings.technical, { status: "submitted", scores: [0, 93], note: "部门意见" });
  const round = { ...meeting, status: "draft" };
  const records = [{ applicationId: "a1", rounds: [round], name: "周宁", jobTitle: "后端" }];
  const list = () => comparisonRows(records, new Set(["a1"]), 1);
  assert.equal(list()[0].ratings, undefined);
  assert.equal(list()[0].stage, "待 HR 评分");
  const waiting = text(renderToStaticMarkup(Comparison({ entries: list(), roundNumber: 1 })));
  assert.match(waiting, /待 HR 评分/);
  assert.doesNotMatch(waiting, /SQL 93|部门意见/);
  assert.match(text(editor({ ...meeting, departmentName: "数据平台部" }, "technical")), /数据平台部已提交.*等待 HR 评分/);
  assert.doesNotMatch(editor(meeting, "hr"), /SQL|部门意见|待提交/);
  assert.equal(ratingCards.RatingResults({ ratings: meeting.ratings }), null);
  round.status = "submitted";
  assert.equal(list()[0].ratings, undefined);
  Object.assign(meeting.ratings.hr, { status: "submitted", scores: [60, 70, 90, 100], note: "内部意见" });
  const comparison = text(renderToStaticMarkup(Comparison({ entries: list(), roundNumber: 1 })));
  assert.match(comparison, /Python 0/);
  assert.match(comparison, /SQL 93/);
  assert.match(comparison, /责任 100/);
  assert.doesNotMatch(comparison, /起点|15 →|60 →/);
  assert.doesNotMatch(comparison, /内部意见|部门意见|缺少评分/);
});
