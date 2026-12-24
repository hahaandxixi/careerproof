import assert from "node:assert/strict";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
function load(file, deps) {
  const src = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(src, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    if (Object.hasOwn(deps, key)) return deps[key];
    if (key === "react/jsx-runtime") return require(key);
    throw new Error("Unexpected dependency: " + key);
  }, mod, mod.exports);
  return mod.exports;
}

const desk = load("lib/recruitment.ts", { "./demo-display-identity.js": identity, "./interview-rounds.ts": interviewRounds });
const review = load("lib/recruitment-review.ts", { "./recruitment": desk });
const round = {
  roundNumber: 1, startsAt: "2099-01-15T02:00:00Z", location: "东楼会议室",
  status: "draft", scores: [0, 81, 96, 100],
};
const entry = {
  applicationId: "internal-application", candidateId: "internal-person", jobId: "internal-job",
  version: 6, archived: false, name: "林和", jobTitle: "产品经理", rounds: [round],
  replyKind: null, replyText: null, finalResult: null, reviewed: true,
};
const legacy = { ...entry, rounds: [{ ...round, status: "submitted" }], replyKind: "continue" };
const finalResult = { kind: "passed", at: "2026-10-01T00:00:00Z" };
const values = ["正常", "良好", "较差", "优秀"];

test("HR 核对绑定投递、版本、预约、档位和评语，旧入口保留核对步骤", () => {
  const current = review.scoreReview(entry, 1, values);
  assert.deepEqual(current.levels, values);
  assert.notEqual(review.scoreReview(entry, 1, values, "新评语").key, current.key);
  for (const changes of [
    { applicationId: "another" }, { jobId: "another" }, { candidateId: "another" }, { version: 7 },
    { rounds: [{ ...round, location: "西楼" }] },
    { rounds: [{ ...round, startsAt: "2000-01-15T03:00:00Z" }] },
    { rounds: [{ ...round, status: "pending", scores: null }] },
  ]) {
    assert.notEqual(review.scoreReview({ ...entry, ...changes }, 1, values).key, current.key);
  }
  const second = { ...entry, rounds: [{ ...round, roundNumber: 2 }] };
  assert.notEqual(review.scoreReview(second, 2, values).key, current.key);
  assert.notEqual(review.scoreReview(entry, 1, ["优秀", ...values.slice(1)]).key, current.key);
  for (const item of [{ ...entry, archived: true }, { ...entry, finalResult }, legacy, second,
    { ...entry, rounds: [{ ...round, status: "cancelled", scores: null }] }]) {
    assert.equal(review.scoreReview(item, 1, values), null);
  }
  for (const invalid of ["", "101", "-1", "0.5", "NaN"]) {
    assert.equal(review.scoreReview(entry, 1, [invalid, ...values.slice(1)]), null);
  }
});

test("归档按服务端标记区分旧回复、尚未开始、已确认结果，未面试无须伪造评分", () => {
  assert.equal(review.archiveReview(legacy).kind, "reply");
  assert.equal(review.archiveReview({ ...legacy, awaitingInterviewStart: false }).kind, "reply");
  assert.equal(review.archiveReview({ ...legacy, awaitingInterviewStart: true }).kind, "reply_waiting");
  assert.equal(review.archiveReview({ ...legacy, finalResult }).kind, "final");
  assert.equal(review.archiveReview({
    ...entry, rounds: [], finalResult: { ...finalResult, kind: "closed_without_interview" },
  }).kind, "final");
  for (const changes of [
    { version: 7 }, { applicationId: "other" }, { jobId: "other" }, { candidateId: "other" },
    { replyKind: "interview" }, { finalResult }, { awaitingInterviewStart: true },
  ]) {
    assert.notEqual(review.archiveReview({ ...legacy, ...changes }).key, review.archiveReview(legacy).key);
  }
  for (const item of [entry, { ...legacy, archived: true }, { ...legacy, replyKind: null },
    { ...legacy, rounds: [] }, { ...legacy, rounds: [round] }]) {
    assert.equal(review.archiveReview(item), null);
  }
});

// Keep the same local state across prop changes to exercise the in-panel checks
// independently of the desk's application/version remount.
function panel(step) {
  const cells = [], actions = [];
  let cursor = 0;
  const hooks = {
    useEffect() {},
    useRef(value) {
      const index = cursor++;
      return cells[index] ??= { current: value };
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], value => {
        cells[index] = typeof value === "function" ? value(cells[index]) : value;
      }];
    },
  };
  const Panels = load("components/RecruitmentDeskPanels.tsx", {
    "@/lib/scheduling": {},
    react: hooks, "@/lib/recruitment": desk, "@/lib/interview-rounds": interviewRounds, "@/lib/recruitment-review": review,
    "@/lib/application-display": load("lib/application-display.ts", {}),
    "./InterviewRatings": load("components/InterviewRatings.tsx", {
      react: hooks, "@/lib/scheduling": {}, "@/lib/interview-rounds": interviewRounds,
      "@/lib/recruitment": desk, "./InterviewRatings.module.css": {},
    }),
    "./TechnicalReview.module.css": {}, "./RoundReport": {__esModule:true,default:()=>null}, "./ResumePortrait": {}, "./ApplicationFixedReport": {}, "./ApplicationReply": {}, "./RecruitmentDesk.module.css": {},
    "./RecruitmentDeskFinalResult": { FinalResultRecord: () => null },
  }).default;
  function draw(item = entry, busy = false) {
    cursor = 0;
    const ui = { fields: [], buttons: {}, text: "" };
    function visit(tree) {
      React.Children.forEach(tree, node => {
        if (!React.isValidElement(node)) { ui.text += node ?? ""; return; }
        if (typeof node.type === "function") { visit(node.type(node.props)); return; }
        if (node.type === "button") ui.buttons[node.props.children] = node.props;
        if (node.type === "input" && node.props.type === "radio") ui.fields.push(node.props);
        if (node.type === "input" && node.props.type === "checkbox") ui.check = node.props;
        visit(node.props.children);
      });
    }
    visit(Panels({ step, entry: item, busy, application: null, act: async action => { actions.push(action); } }));
    return ui;
  }
  return { draw, actions };
}

test("草稿直存，正式提交先核对，改动和返回均撤销确认，忙时与重试不重复提交", () => {
  const { draw, actions } = panel("score");
  const edit = (i, value) => draw().fields.slice(4 * i, 4 * i + 4).find(field => field.value === value).onChange();
  const preview = () => draw().buttons["核对评分"].onClick();
  assert.equal(draw().fields.filter(field => field.checked).length, 0);
  edit(0, "正常");
  preview();
  assert.match(draw().text, /选完四项评价/);
  assert.equal(actions.length, 0);
  draw().buttons["保存草稿"].onClick();
  assert.deepEqual(actions.pop(), { kind: "score", roundNumber: 1, levels: ["正常", null, null, null], ratingNote: "", submit: false });
  values.forEach((value, i) => edit(i, value));
  preview();
  assert.equal(actions.length, 0);
  assert.match(draw().text, /林和.*产品经理.*第 1 轮.*东楼会议室.*正常.*良好.*较差.*优秀/s);
  assert.doesNotMatch(draw().text, /internal-/);
  draw().buttons["返回修改"].onClick();
  assert.equal(draw().buttons["确认提交评分"], undefined);
  preview();
  edit(1, "优秀");
  edit(1, "良好");
  assert.equal(draw().buttons["确认提交评分"], undefined);
  preview();
  assert.equal(draw({ ...entry, version: 7 }).buttons["确认提交评分"], undefined);
  preview();
  draw(entry, true).buttons["确认提交评分"].onClick();
  assert.equal(actions.length, 0);
  draw().buttons["确认提交评分"].onClick();
  assert.deepEqual(actions, [{ kind: "score", roundNumber: 1, levels: values, ratingNote: "", submit: true }]);
  assert.equal(draw().buttons["确认提交评分"], undefined);
  assert.deepEqual(draw().fields.filter(field => field.checked).map(field => field.value), values);
});

test("普通回复归档明确说明无法补发，时间标记、版本、结果变化均要求重新勾选", t => {
  const old = globalThis.window;
  const prompts = [];
  globalThis.window = { confirm: text => prompts.push(text) === 2 };
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  const { draw, actions } = panel("archive");
  const early = { ...legacy, awaitingInterviewStart: true };
  const check = item => draw(item).check.onChange({ target: { checked: true } });
  assert.match(draw(early).text, /确认不发送最终结果并归档.*归档后无法补发/);
  assert.match(draw(early).text, new RegExp(`${legacy.name} · ${legacy.jobTitle}`));
  draw(early).buttons["确认归档"].onClick();
  assert.equal(actions.length, 0);
  for (const changed of [{ ...early, version: 7 }, { ...legacy, finalResult }, legacy]) {
    check(early);
    assert.equal(draw(changed).check.checked, false);
    assert.equal(draw(changed).buttons["确认归档"].disabled, true);
  }
  check(early);
  draw(early, true).buttons["确认归档"].onClick();
  assert.equal(actions.length, 0);
  draw(early).buttons["确认归档"].onClick();
  assert.equal(actions.length, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /确认归档[\s\S]+无法补发/);
  draw(early).buttons["确认归档"].onClick();
  assert.deepEqual(actions, [{ kind: "archive" }]);
  assert.equal(draw(early).check.checked, false);
  assert.doesNotMatch(draw({ ...legacy, finalResult }).text, /不发送最终结果/);
});
