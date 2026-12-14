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
  : typeof node.type === "function" ? nodes(node.type(node.props)) : [node, ...children(node).flatMap(nodes)];
const content = node => typeof node === "string" || typeof node === "number" ? String(node) : children(node).map(content).join("");
const SilentReadButton = () => null;

test("switching to text and denied dictation preserve the draft through failed feedback", async t => {
  const source = { citationId: "saved-source", projectVersionId: "project-v1", filePath: "src/check.py", lineStart: 7, lineEnd: 7, snippet: "return checked_result" };
  const turn = {
    turnIndex: 0, kind: "first", state: "question", question: "如何检查接口结果？",
    focus: "响应模型、输入校验", citations: [source], knowledge: [],
  };
  const session = {
    id: "practice-a", reportId: "report-a", requirementId: "api-check", requirementTitle: "检查接口结果",
    status: "in_progress", turns: [turn], evidence: [source], knowledge: [],
    materials: [{ id: "project-v1", kind: "project", versionNumber: 1, title: "项目源码" }],
  };
  const draft = practice.draftKey("student-a", session.id, turn.turnIndex);
  const storage = new Map([[draft, "原来的草稿"]]);
  const recognizers = [];
  class DeniedRecognition {
    start() { recognizers.push(this); }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; }
  }
  const host = {
    SpeechRecognition: DeniedRecognition,
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  };
  const beforeWindow = globalThis.window;
  const beforeRecognition = globalThis.SpeechRecognition;
  globalThis.window = host;
  globalThis.SpeechRecognition = DeniedRecognition;
  const practiceHooks = componentHooks();
  const voiceHooks = componentHooks();
  t.after(() => {
    voiceHooks.dispose();
    practiceHooks.dispose();
    globalThis.window = beforeWindow;
    globalThis.SpeechRecognition = beforeRecognition;
  });

  const shared = { "react/jsx-runtime": jsxRuntime, "@/lib/speech-practice": speech };
  const voice = loadComponent("InterviewVoiceControls", {
    ...shared, react: voiceHooks, "./InterviewPractice.module.css": {},
  });
  const submit = t.mock.fn(async (_id, _index, { answerText }) => ({
    ...session, turns: [{ ...turn, citations: [], state: "failed", answerText, failureReason: "点评服务暂不可用", feedbackTask: { status: "failed" } }],
  }));
  const { PracticeWorkspace } = loadComponent("InterviewPractice", {
    ...shared,
    react: practiceHooks,
    "next/link": { __esModule: true, default: "a" },
    "next/navigation": { useRouter: () => ({}) },
    "@/lib/api/client": { api: { getInterviewSession: async () => session, submitInterviewAnswer: submit } },
    "@/lib/demo-display-identity.js": display,
    "@/lib/interview-practice": practice,
    "./AuthProvider": {}, "./AccessGate": {}, "./InterviewPractice.module.css": {},
    "./EditorialPageHeader": { __esModule: true, default: ({ aside }) => aside ?? null },
    "@/lib/source-label": sourceLabels,
    "@/lib/practice-bridge": practiceBridge,
    "./InterviewVoiceControls": {
      SpeechReadButton: SilentReadButton,
      SpeechDictationButton: props => voiceHooks.render(voice.SpeechDictationButton, props),
    },
  }, "export { PracticeWorkspace };");
  const render = () => nodes(practiceHooks.render(PracticeWorkspace, { id: session.id, userId: "student-a" }));
  render();
  practiceHooks.flush();
  await Promise.resolve();
  render();
  practiceHooks.flush();
  voiceHooks.flush();

  let tree = render();
  const stage = tree.find(node => node.type === "article");
  const basis = nodes(stage).find(node => node.type === "details" &&
    children(node).some(child => child.type === "summary" && content(child) === "本轮题目依据"));
  assert.ok(basis, "question citations stay in the question's own article");
  assert.equal(basis.props.open, undefined);
  assert.ok(nodes(basis).some(node => node.type === "strong" && content(node) === "check.py · 第 7 行"));
  assert.ok(nodes(basis).some(node => node.type === "span" && content(node).includes("第 1 版")));
  assert.ok(nodes(basis).some(node => node.type === "a" && node.props.href === "/reports/report-a#requirement-api-check"));
  assert.equal(nodes(basis).some(node => node.type === "pre" || node.type === "code" || content(node).includes(source.snippet)), false);
  assert.equal(tree.some(node => node.type === "aside"), false);
  const focus = nodes(stage).find(node => node.type === "ul" && node.props["aria-label"] === "关注点");
  assert.deepEqual(children(focus).map(content), ["响应模型", "输入校验"]);
  const practiceViews = tree.find(node => node.type === "fieldset" && node.props["aria-label"] === "练习视图");
  const stepper = nodes(practiceViews).find(node => node.type === "ol" && node.props["aria-label"] === "面试轮次");
  assert.equal(nodes(stepper).find(node => node.type === "button").props["aria-pressed"], true);

  const textMode = tree => nodes(tree.find(node => node.type === "fieldset" && node.props["aria-label"] === "回答方式"))
    .find(node => node.type === "button" && content(node) === "文字输入");
  const startVoice = tree => tree.find(node => node.props["aria-label"] === "用语音输入回答").props.onClick();
  assert.equal(textMode(tree).props["aria-pressed"], true);
  startVoice(tree);
  const [activeRecognizer] = recognizers;
  tree = render();
  assert.equal(textMode(tree).props["aria-pressed"], false);
  assert.equal(tree.find(node => node.props["aria-label"] === "停止语音输入").props["aria-pressed"], true);
  const focusAnswer = t.mock.fn();
  tree.find(node => node.type === "textarea").props.ref.current = { focus: focusAnswer };
  textMode(tree).props.onClick();
  assert.ok(activeRecognizer.stopped);
  assert.equal(focusAnswer.mock.callCount(), 1);
  activeRecognizer.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "补充的语音片段" } }] });
  activeRecognizer.onend();
  const draftAfterDictation = "原来的草稿 补充的语音片段";
  assert.equal(storage.get(draft), draftAfterDictation);

  startVoice(render());
  const deniedRecognizer = recognizers.at(-1);
  deniedRecognizer.onerror({ error: "not-allowed" });
  assert.ok(deniedRecognizer.aborted);
  tree = render();
  assert.ok(tree.some(node => node.props.role === "status" && /麦克风权限/.test(content(node))));
  assert.equal(textMode(tree).props["aria-pressed"], true);
  textMode(tree).props.onClick();
  assert.equal(focusAnswer.mock.callCount(), 2);
  const textarea = tree.find(node => node.type === "textarea");
  const hint = tree.find(node => node.props.id === textarea.props["aria-describedby"]);
  assert.match(content(hint), /可.*输入并提交回答/);
  assert.equal(textarea.props.disabled, false);
  assert.equal(textarea.props.value, draftAfterDictation);
  const answerText = "原来的草稿，加上键盘输入的回答。";
  textarea.props.onChange({ target: { value: answerText } });
  assert.equal(storage.get(draft), answerText);
  const composer = render().find(node => node.type === "form");
  const submitButton = nodes(composer).find(node => node.type === "button" && content(node) === "提交回答并获取点评");
  assert.equal(submitButton.props.type, "submit");
  assert.equal(submitButton.props.disabled, false);
  const preventDefault = t.mock.fn();
  composer.props.onSubmit({ preventDefault });
  await Promise.resolve();
  assert.equal(preventDefault.mock.callCount(), 1);
  assert.deepEqual(submit.mock.calls[0].arguments.slice(0, 2), [session.id, turn.turnIndex]);
  assert.equal(submit.mock.calls[0].arguments[2].answerText, answerText);
  assert.equal(storage.has(draft), false);

  tree = render();
  assert.ok(tree.some(node => node.type === "strong" && content(node) === session.requirementTitle));
  assert.ok(tree.some(node => node.type === "a" && node.props.href === "/reports/report-a#requirement-api-check"));
  assert.ok(tree.some(node => node.type === "details" && node.props.open && content(node).includes(answerText)));
  assert.ok(tree.some(node => node.props.role === "status" && content(node) === "点评服务暂不可用"));
  assert.equal(tree.some(node => node.type === "aside" || node.type === "pre"), false);
  assert.doesNotMatch(content(tree), /练习资料/);
});
