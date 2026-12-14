// Round 10 P0-2: an answer that was typed but not confirmed must survive the
// failure, and a turn the backend did save must appear after the re-read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as display from "../src/lib/demo-display-identity.js";
import * as practice from "../src/lib/interview-practice.ts";
import * as speech from "../src/lib/speech-practice.ts";
import * as sourceLabels from "../src/lib/source-label.ts";
import { practiceBridge } from "./practice-bridge-modules.mjs";

const require = createRequire(import.meta.url);
const { Children } = require("react");
const jsxRuntime = require("react/jsx-runtime");
const { transform } = require("sucrase");

function loadComponent(name, modules, expose = "") {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(`${source}\n${expose}`, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const output = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, output, output.exports);
  return output.exports;
}

function componentHooks() {
  let cursor = 0;
  const cells = [];
  const effects = [];
  const changed = (cell, deps) => !cell || deps.some((value, index) => !Object.is(value, cell.deps[index]));
  return {
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      cells[index] ??= { current: initial };
      return cells[index];
    },
    useCallback(value, deps) {
      const index = cursor++;
      if (changed(cells[index], deps)) cells[index] = { value, deps };
      return cells[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!changed(cells[index], deps)) return;
      const previous = cells[index];
      cells[index] = { deps };
      effects.push(() => {
        previous?.cleanup?.();
        cells[index].cleanup = effect();
      });
    },
    render(Component, props) { cursor = 0; return Component(props); },
    flush() { for (const run of effects.splice(0)) run(); },
    dispose() { for (const cell of cells) cell?.cleanup?.(); },
  };
}

const children = node => Children.toArray(node?.props?.children);
const nodes = node => !node || typeof node !== "object" ? []
  : Array.isArray(node) ? node.flatMap(nodes)
    : typeof node.type === "function" ? nodes(node.type(node.props)) : [node, ...children(node).flatMap(nodes)];
const content = node => typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(content).join("") : children(node).map(content).join("");
const Silent = () => null;

function questionSession() {
  return {
    id: "practice-a", reportId: "report-a", requirementId: "api-check", requirementTitle: "检查接口结果",
    jobId: "job-python-backend", jobTitle: "Python 后端实习",
    status: "in_progress", currentTurn: 0, maxTurns: 3,
    consentAt: "2026-12-06T00:00:00Z", consentScope: "scope-v1",
    materials: [{ id: "project-v1", kind: "project", versionNumber: 1, title: "项目源码" }],
    evidence: [{ citationId: "c1", projectVersionId: "project-v1", filePath: "src/check.py", lineStart: 7, lineEnd: 7, snippet: "return checked_result" }],
    knowledge: [], summary: null, failureReason: null, questionTask: null,
    turns: [{
      turnIndex: 0, kind: "first", state: "question", question: "如何检查接口结果？", focus: "响应模型、输入校验",
      answerText: null, answeredAt: null, failureReason: null, citations: [], knowledge: [], feedback: null, feedbackTask: null,
    }],
  };
}

function mount({ start, submit, session, skillOrigin }) {
  const storage = new Map();
  const host = {
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  };
  const beforeWindow = globalThis.window;
  globalThis.window = host;
  const hooks = componentHooks();
  const shared = { "react/jsx-runtime": jsxRuntime, "@/lib/speech-practice": speech };
  loadComponent("InterviewVoiceControls", {
    ...shared, react: componentHooks(), "./InterviewPractice.module.css": {},
  });
  const { PracticeWorkspace } = loadComponent("InterviewPractice", {
    ...shared,
    react: hooks,
    "next/link": { __esModule: true, default: "a" },
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/lib/api/client": { api: { getInterviewSession: async () => session(), startInterviewSession: start, submitInterviewAnswer: submit }, ApiError: class ApiError extends Error {}, errorMessage: error => error.message },
    "@/lib/demo-display-identity.js": display,
    "@/lib/interview-practice": practice,
    "./AuthProvider": {}, "./AccessGate": { ErrorNotice: ({ message }) => jsxRuntime.jsx("div", { role: "alert", children: message }) },
    "./InterviewPractice.module.css": {},
    "./EditorialPageHeader": { __esModule: true, default: ({ aside }) => aside ?? null },
    "@/lib/source-label": sourceLabels,
    "@/lib/practice-bridge": practiceBridge,
    "./InterviewVoiceControls": { SpeechReadButton: ({ text }) => jsxRuntime.jsx("span", { "data-read": text }), SpeechDictationButton: Silent },
  }, "export { PracticeWorkspace };");
  const render = () => nodes(hooks.render(PracticeWorkspace, { id: "practice-a", userId: "student-a", skillOrigin }));
  return {
    hooks, storage, render,
    restore() { hooks.dispose(); globalThis.window = beforeWindow; },
  };
}

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test("consent and first-question retry show the workspace without session materials", async t => {
  const base = questionSession();
  const draft = { ...base, status: "draft", consentAt: null, turns: [] };
  const failureReason = "模型服务配置有误，请联系管理员";
  const failed = {
    ...base, turns: [], failureReason,
    questionTask: { id: "gen-1", status: "failed", errorMessage: failureReason },
  };
  const start = t.mock.fn(async () => failed);
  const view = mount({ session: () => draft, start });
  t.after(() => view.restore());
  view.render();
  view.hooks.flush();
  await settle();

  const button = (tree, label) => tree.find(node => node.type === "button" && content(node) === label);
  let tree = view.render();
  const consent = tree.find(node => node.props["aria-labelledby"] === "practice-consent");
  const list = nodes(consent).find(node => node.type === "ul");
  assert.deepEqual(children(list).map(content), practice.consentItems(draft));
  assert.equal(button(tree, "同意并生成首问").props.disabled, true);
  assert.equal(tree.some(node => node.type === "aside" || node.type === "pre"), false);
  assert.doesNotMatch(content(tree), /练习资料/);

  tree.find(node => node.type === "input").props.onChange({ target: { checked: true } });
  button(view.render(), "同意并生成首问").props.onClick();
  await settle();
  assert.deepEqual(start.mock.calls[0].arguments, [base.id, true]);

  tree = view.render();
  assert.match(content(tree.find(node => node.props["aria-labelledby"] === "practice-question-retry")), /首问还没有生成.*模型服务配置有误/);
  assert.equal(button(tree, "重试生成首问").props.disabled, false);
  assert.ok(button(tree, "读取保存状态"));
  assert.equal(tree.some(node => node.type === "aside" || node.type === "pre"), false);
  const scope = tree.find(node => node.type === "details" && content(node).includes("核对发送范围"));
  assert.ok(scope && !scope.props.open);
  assert.deepEqual(children(nodes(scope).find(node => node.type === "ul")).map(content), practice.consentItems(failed));
  assert.doesNotMatch(content(tree), /练习资料|return checked_result/);
  assert.equal(start.mock.callCount(), 1);
});

test("a failed submission keeps the typed answer and offers the same submit again", async t => {
  const base = questionSession();
  const view = mount({
    session: () => base,
    submit: async () => { throw new Error("network timeout"); },
  });
  t.after(() => view.restore());
  let tree = view.render();
  view.hooks.flush();
  await settle();
  tree = view.render();

  const textarea = tree.find(node => node.type === "textarea");
  assert.ok(textarea, "the composer is open for the first question");
  const typed = "先在入口校验字段类型，再返回 422 和具体字段名。";
  textarea.props.onChange({ target: { value: typed } });
  const draft = practice.draftKey("student-a", base.id, 0);
  assert.equal(view.storage.get(draft), typed, "the draft is kept in this tab");

  tree = view.render();
  const composer = tree.find(node => node.type === "form");
  composer.props.onSubmit({ preventDefault() {} });
  await settle();
  tree = view.render();

  const after = tree.find(node => node.type === "textarea");
  assert.equal(after.props.value, typed, "the typed answer is still in the composer after the failure");
  assert.match(content(tree.find(node => node.props.role === "status" && /输入仍保留/.test(content(node)))), /未确认这次回答已保存，输入仍保留。/);
  assert.ok(tree.find(node => node.props.role === "alert" && content(node) === "network timeout"), "the failure reason stays visible");
  const retrySubmit = nodes(tree.find(node => node.type === "form")).find(node => node.type === "button" && content(node) === "提交回答并获取点评");
  assert.equal(retrySubmit.props.disabled, false, "the same submit control is the retry trigger");
  assert.equal(view.storage.get(draft), typed, "the draft survives so a refresh restores it");
});

test("a turn the backend saved despite the lost response is read back without retyping", async t => {
  const base = questionSession();
  const saved = {
    ...base, status: "completed",
    summary: {
      answeredTurns: 1, covered: ["说明了检查位置"], remaining: ["缺少空输入用例"], inconsistent: [],
      issueTrail: [{
        issueId: "0:missing:0", kind: "missing", turnIndex: 0, text: "缺少空输入用例",
        origin: { issueId: "0:missing:0", point: "空输入用例", text: "缺少空输入用例" },
      }],
    },
    turns: [{
      ...base.turns[0], state: "feedback", answerText: "回答已经保存到服务器。", answeredAt: "2026-12-06T00:05:00Z",
      feedback: { covered: ["说明了检查位置"], inconsistent: [], missing: ["缺少空输入用例"], reviewSuggestion: null, conflictDetails: null, citations: base.evidence, knowledge: [] },
      feedbackTask: { id: "gen-1", status: "completed", errorMessage: null },
    }],
  };
  let reads = 0;
  const view = mount({
    session: () => (reads++ === 0 ? base : saved),
    submit: async () => { throw new Error("response lost"); },
  });
  t.after(() => view.restore());
  view.render();
  view.hooks.flush();
  await settle();
  let tree = view.render();

  tree.find(node => node.type === "textarea").props.onChange({ target: { value: "回答已经保存到服务器。" } });
  tree = view.render();
  tree.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  await settle();
  tree = view.render();

  assert.equal(tree.some(node => node.type === "textarea"), false, "the answered turn keeps no composer");
  const savedAnswer = tree.find(node => node.type === "details" && content(node).includes("回答已经保存到服务器。"));
  assert.ok(savedAnswer, "the saved answer renders from the backend");
  assert.match(content(tree), /回答诊断/);
  assert.match(content(tree), /说明了检查位置/);
  assert.match(content(tree), /已读取保存的点评/);
  assert.equal(view.storage.has(practice.draftKey("student-a", base.id, 0)), false, "the draft is cleared only after the save is confirmed");

  const summary = tree.find(node => node.type === "section" && node.props["aria-label"] === "练习小结");
  nodes(summary).find(node => node.type === "button" && content(node).includes("空输入用例")).props.onClick();
  tree = view.render();
  const basis = tree.find(node => node.type === "details" &&
    children(node).some(child => child.type === "summary" && content(child) === "问点依据"));
  assert.ok(basis?.props.open);
  assert.ok(nodes(basis).some(node => node.type === "strong" && content(node) === "check.py · 第 7 行"));
  assert.match(content(nodes(basis)), /第 1 版/);
  assert.ok(nodes(basis).some(node => node.type === "a" && node.props.href === "/reports/report-a#requirement-api-check"));
  assert.equal(nodes(basis).some(node => node.type === "pre" || node.type === "code"), false);
  assert.ok(!content(tree).includes(base.evidence[0].snippet));
  assert.equal(tree.some(node => node.type === "aside"), false);
  assert.doesNotMatch(content(tree), /练习资料/);
});

test("only the matching skill record gets a return link, the original report remains reachable", async () => {
  const base = questionSession();
  const route = "/skills?report=report-a&requirement=api-check&skill=pytest&filter=claimed_only&pages=2&source=2";
  for (const skillOrigin of [route, route.replace("report-a", "report-other"), route.replace("api-check", "wrong-item"), undefined]) {
    const view = mount({ session: () => base, skillOrigin });
    try {
      view.render();
      view.hooks.flush();
      await settle();
      const links = view.render().filter(node => node.type === "a");
      const back = links.find(link => content(link).includes("返回技能全景"));
      assert.ok(links.some(link => link.props.href === "/reports/report-a#requirement-api-check"));
      assert.equal(back?.props.href, skillOrigin === route ? route : undefined);
      if (back) assert.equal(back.props.replace, true);
    } finally { view.restore(); }
  }
});

test("filtering the review preserves its complete breakdown and Escape returns to the original issue", async t => {
  const base = questionSession();
  const answerText = "先校验响应，再检查存储记录。";
  const reference = { ...base.evidence[0], citationId: "R1-E3", lineEnd: 9, filePath: "project-v1/src/validate.py", provenance: "reference" };
  const feedback = {
    covered: ["说明了校验方式"], missing: ["缺少无效输入", "未检查空值"], inconsistent: [], citations: [reference], knowledge: [],
  };
  const saved = {
    ...base, status: "completed",
    turns: [{ ...base.turns[0], state: "feedback", answerText, feedback }],
    summary: {
      answeredTurns: 1, covered: feedback.covered, remaining: feedback.missing, inconsistent: [],
      issueTrail: [
        { issueId: "0:missing:0", kind: "missing", turnIndex: 0, answerQuote: "再检查存储记录", origin: { issueId: "0:missing:0", point: "检查记录" } },
        { issueId: "0:missing:1", kind: "missing", turnIndex: 0, origin: { issueId: "0:missing:1", point: "缺少无效输入" } },
        { issueId: "0:inconsistent:0", kind: "inconsistent", turnIndex: 0, origin: { issueId: "0:inconsistent:0", point: "核实状态码" } },
      ],
    },
  };
  const view = mount({ session: () => saved });
  t.after(() => view.restore());
  view.render(); view.hooks.flush(); await settle();
  const graph = () => view.render().filter(node => node.props.role === "img").map(node => node.props["aria-label"]);
  const button = label => view.render().find(node => node.type === "button" && content(node).includes(label));
  const graphs = ["小结问点分布，已解决 1 项，仍待补 1 项，需修正 1 项", "本轮点评分布，已讲清 1 项，待补充 2 项"];
  assert.deepEqual(graph(), graphs);
  button("已解决 1").props.onClick();
  assert.equal(button("核实状态码"), undefined);
  assert.deepEqual(graph(), graphs);
  button("检查记录").props.onClick();
  const panel = view.render().find(node => node.type === "details" && content(node).includes("问点依据"));
  const basis = content(nodes(panel));
  assert.match(basis, /validate\.py · 第 7–9 行/);
  assert.match(basis, /第三方参考，不计评级/);
  assert.match(basis, /R1-E3 · src\/validate\.py/);
  assert.doesNotMatch(basis, /project-v1\/|return checked_result/);
  button("第 1 轮原回答").props.onClick();
  assert.equal(content(view.render().find(node => node.type === "mark")), "再检查存储记录");
  const page = view.render().find(node => node.props.onKeyDown);
  page.props.onKeyDown({ key: "Escape", preventDefault() {} });
  assert.equal(button("已解决 1").props["aria-pressed"], true);
  assert.equal(button("检查记录").props["aria-pressed"], true);
  button("全部 3").props.onClick();
  assert.ok(button("核实状态码"));
  assert.equal(button("第 1 轮原回答"), undefined);
});

test("a saved summary with an empty issue trail retains legacy items without guessing source records", async t => {
  const base = questionSession();
  const saved = { ...base, status: "completed", turns: [{ ...base.turns[0], state: "feedback", answerText: "已作答" }],
    summary: { answeredTurns: 1, remaining: ["需要核对总数"], inconsistent: [], issueTrail: [], nextStep: "比对两版输出" } };
  const view = mount({ session: () => saved });
  t.after(() => view.restore());
  view.render(); view.hooks.flush(); await settle();
  const tree = view.render();
  const summary = tree.find(node => node.props["aria-label"] === "练习小结");
  assert.match(content(summary), /需要核对总数/);
  assert.match(content(summary), /比对两版输出/);
  assert.doesNotMatch(content(summary), /没有记录待补问点/);
  assert.equal(nodes(summary).some(node => node.type === "button" && content(node).includes("需要核对总数")), false);
  assert.equal(nodes(summary).find(node => node.props.role === "img").props["aria-label"], "小结问点分布，仍待补 1 项");
});

test("rendering and speech omit explicit model code blocks while preserving skills and the saved answer", async t => {
  const base = questionSession();
  const answerText = "我用 pytest 做过测试。\n```py\n我的原回答\n```";
  const saved = { ...base, status: "completed",
    turns: [{ ...base.turns[0], state: "feedback", answerText,
      question: "Python ```py\nQUESTION_CODE\n``` 怎么检查？", focus: "pytest、~~~py FOCUS_CODE ~~~",
      feedback: { covered: ["解释了校验"], missing: ["请补充 ```py\nFEEDBACK_CODE\n```"], inconsistent: [],
        reviewSuggestion: "建议 ~~~NEXT_CODE~~~", citations: base.evidence, knowledge: [] } }],
    summary: { answeredTurns: 1, remaining: ["核对 ```py SUMMARY_CODE```"], inconsistent: [], issueTrail: [], nextStep: "补充 ~~~MORE_CODE~~~" },
  };
  const view = mount({ session: () => saved });
  t.after(() => view.restore());
  view.render(); view.hooks.flush(); await settle();
  const tree = view.render();
  const spoken = tree.map(node => node.props["data-read"]).filter(Boolean).join("");
  for (const text of [content(tree), spoken]) {
    assert.match(text, /Python/);
    assert.match(text, /pytest/);
    assert.match(text, /代码块已隐藏/);
    assert.doesNotMatch(text, /QUESTION_CODE|FOCUS_CODE|FEEDBACK_CODE|NEXT_CODE|SUMMARY_CODE|MORE_CODE/);
  }
  assert.ok(content(tree).includes(answerText));
});
