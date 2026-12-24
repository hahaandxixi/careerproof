import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as assistant from "../src/lib/bubble-assistant.ts";
import * as identities from "../src/lib/demo-display-identity.js";
import { evidenceWorkspace } from "../src/lib/evidence-workspace.ts";

const source = readFileSync(
  new URL("../src/components/QuickCommandPalette.tsx", import.meta.url),
  "utf8",
);
const { code } = transform(source, {
  transforms: ["typescript", "jsx", "imports"],
  jsxRuntime: "automatic",
  production: true,
});
const evaluate = new Function(
  "require",
  "module",
  "exports",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "document",
  "window",
  "HTMLElement",
  code,
);

function nodes(node) {
  return React.isValidElement(node)
    ? [node, ...React.Children.toArray(node.props.children).flatMap(nodes)]
    : [];
}

function palette(
  startPath,
  {
    initialRole = "student",
    membership,
    status = initialRole ? "authenticated" : "unauthenticated",
    error = "",
    readReport = () => assert.fail("Unexpected report read"),
    listReports = async () => ({items: []}),
    lastValidCareerPlanId = () => assert.fail("Unexpected history read"),
    askProductAssistant = () => assert.fail("Unexpected external query"),
  } = {},
) {
  const calls = [];
  const focused = [];
  const slots = [];
  const window = new EventTarget();
  let pathname = startPath;
  let user = initialRole === null ? null : { id: "current-user", role: initialRole };
  let cursor = 0;
  let effects = [];
  const document = {
    body: { style: { overflow: "auto" } },
    activeElement: null,
    querySelector: (selector) =>
      selector === ".quick-command-trigger" ? trigger : null,
    getElementById: (id) => ({
      focus: (options) => focused.push([id, options]),
    }),
  };
  class FocusTarget {
    isConnected = true;
    visibility = "visible";
    acceptsFocus = true;
    constructor(name) {
      this.name = name;
    }
    getClientRects() {
      return [{ width: 100, height: 30 }];
    }
    closest() {
      return null;
    }
    hasAttribute() {
      return false;
    }
    focus() {
      focused.push(this.name);
      if (this.acceptsFocus) document.activeElement = this;
    }
  }
  const trigger = new FocusTarget("trigger");
  window.getComputedStyle = (element) => ({
    visibility: element.visibility,
    display: "block",
  });

  function memo(create, deps) {
    const index = cursor++;
    const previous = slots[index];
    if (
      previous &&
      deps.every((value, i) => Object.is(value, previous.deps[i]))
    )
      return previous.value;
    const value = create();
    slots[index] = { deps, value };
    return value;
  }
  const modules = {
    react: {
      useState(initial) {
        const state = memo(
          () => ({
            value: typeof initial === "function" ? initial() : initial,
          }),
          [],
        );
        return [
          state.value,
          (value) => {
            state.value =
              typeof value === "function" ? value(state.value) : value;
          },
        ];
      },
      useMemo: memo,
      useRef: (current) => memo(() => ({ current }), []),
      useEffect(setup, deps) {
        const index = cursor++;
        const previous = slots[index];
        if (
          previous &&
          deps.every((value, i) => Object.is(value, previous.deps[i]))
        )
          return;
        effects.push(() => {
          previous?.cleanup?.();
          slots[index] = { deps, cleanup: setup() };
        });
      },
    },
    "react-dom": { flushSync: (run) => run() },
    "react/jsx-runtime": consentRuntime,
    "./ConsentField": consentModule,
    "next/navigation": { usePathname: () => pathname, useRouter: () => router },
    "@/lib/api/client": {
      api: { getReport: readReport, listReports, lastValidCareerPlanId, askProductAssistant },
      errorMessage: (error) => error.message,
    },
    "@/lib/bubble-assistant": assistant,
    "@/lib/demo-display-identity.js": identities,
    "@/lib/evidence-workspace": { evidenceWorkspace },
    "@/lib/evidence-anchor": {
      navigateEvidenceFragment: (fragment) => calls.push(fragment),
    },
    "./AuthProvider": { useAuth: () => ({ user, status, error }) },
    "./StudentMessages": { openStudentMessages: () => {} },
  };
  const router = { push: (href) => calls.push(href) };
  const mod = { exports: {} };
  evaluate(
    (name) => modules[name],
    mod,
    mod.exports,
    (frame) => {
      frame();
      return 0;
    },
    () => {},
    document,
    window,
    FocusTarget,
  );
  function render() {
    cursor = 0;
    effects = [];
    const tree = mod.exports.default({ membership });
    for (const effect of effects) effect();
    return nodes(tree);
  }
  function key(value, modifiers = {}) {
    return window.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key: value,
        ctrlKey: false,
        metaKey: false,
        ...modifiers,
      }),
    );
  }
  const input = () => render().find(({ props }) => props.role === "combobox");
  const dialog = () => render().find(({ props }) => props.role === "dialog");
  const html = () => (dialog() ? renderToStaticMarkup(dialog()) : "");
  render();
  return {
    render,
    input,
    dialog,
    html,
    key,
    calls,
    focused,
    document,
    FocusTarget,
    open: () =>
      render()
        .find(({ props }) => props["aria-haspopup"] === "dialog")
        .props.onClick(),
    type: (value) => input().props.onChange({ target: { value } }),
    enter: () => input().props.onKeyDown({ key: "Enter", preventDefault() {} }),
    select: (id) =>
      render()
        .find(({ props }) => props.id === `quick-command-${id}`)
        .props.onClick(),
    options: () =>
      render()
        .filter(({ props }) => props.role === "option")
        .map(({ props }) => props.id.replace("quick-command-", "")),
    close: () =>
      render()
        .find(({ props }) => props.className === "quick-command-close")
        .props.onClick(),
    prompt: (text) =>
      render()
        .find(
          ({ props }) =>
            props.className === "quick-command-prompt" &&
            props.children === text,
        )
        .props.onClick(),
    follow: (href) =>
      render()
        .find(({ props }) => props.href === href)
        .props.onClick({ preventDefault() {} }),
    go: (nextPath) => {
      pathname = nextPath;
    },
    signIn: (id, role) => {
      user = { id, role };
      status = "authenticated";
    },
    selectIdentity: next => { membership = next; },
  };
}

test("outside report detail, report search terms lead to a single report list option", () => {
  const view = palette("/jobs");
  view.key("k", { ctrlKey: true });
  assert.deepEqual(view.options(), [
    "portfolio",
    "jobs",
    "reports",
    "applications",
    "messages",
    "tracking",
    "skills",
    "interview",
    "demo",
  ]);
  const queries = [
    "来源",
    "引用",
    "岗位对照",
    "报告版本对比 A/B",
    "补充项目证明",
    "投递授权",
  ];
  view.go("/reports");
  for (const query of queries) {
    if (!view.dialog()) view.open();
    view.type(query);
    assert.deepEqual(view.options(), ["reports"], query);
    view.enter();
  }
  assert.deepEqual(
    view.calls,
    queries.map(() => "/reports"),
  );
});

test("on a report, all five in-page commands preserve distinct destinations", () => {
  const view = palette("/reports/saved-report");
  for (const [id, fragment] of Object.entries({
    supplement: "#report-supplement",
    sharing: "#report-sharing",
    sources: "#report-materials",
    evidence: "#report-matching",
    compare: "#report-comparison",
  })) {
    view.key("k", { ctrlKey: true });
    view.select(id);
    assert.equal(view.calls.at(-1), fragment);
    assert.deepEqual(view.focused.at(-1), [
      fragment.slice(1),
      { preventScroll: true },
    ]);
  }
});

test("enterprise and admin commands and prompts stay role-scoped", async () => {
  const enterprise = palette("/jobs/target-job/applications", {
    initialRole: "enterprise",
    membership: { id: "a", role: "hr" },
  });
  enterprise.open();
  assert.match(enterprise.html(), /企业核验助手/);
  assert.match(enterprise.input().props.placeholder, /候选人/);
  enterprise.prompt("如何做双人对照？");
  await Promise.resolve();
  assert.match(enterprise.html(), /同一岗位.*两位已授权的候选人/);
  assert.match(enterprise.html(), /href="\/jobs\/target-job\/applications"/);
  enterprise.type("/");
  assert.deepEqual(enterprise.options(), [
    "jobs",
    "mine",
    "new",
    "applications",
    "schedule",
    "score",
    "results",
    "archive",
  ]);

  const admin = palette("/reports/saved-report", { initialRole: "admin" });
  admin.key("k", { ctrlKey: true });
  assert.deepEqual(admin.options(), ["jobs", "manage", "reports"]);
});

test("verified enterprise duties and unanswered confirmations cannot cross workspace changes", async () => {
  const view = palette("/", { initialRole: "enterprise" });
  view.open();
  const ask = async query => { view.type(query); view.enter(); await new Promise(setImmediate); };
  await ask("怎么保存评分草稿？");
  assert.match(view.html(), /先确认企业身份/);
  assert.doesNotMatch(view.html(), /href="\/recruitment|发送给/);
  view.selectIdentity({ id: "a", role: "hr" });
  view.render();
  await ask("怎么给候选人发面试邀请？");
  await ask("怎么保存评分草稿？");
  await ask("如何发送结果？");
  await ask("如何归档？");
  for (const route of ["?queue=all#schedule", "#score", "#results", "#archive"]) {
    assert.ok(view.html().includes(`href="/recruitment${route}"`));
  }
  assert.doesNotMatch(view.html(), /发送给/);
  await ask("给候选人小周的评分是几分，应该录用吗？");
  assert.match(view.html(), /发送给 DeepSeek/);
  view.selectIdentity({ id: "b", role: "hr" });
  view.render();
  assert.doesNotMatch(view.html(), /小周|发送给|预览并发送/);
  view.selectIdentity({ id: "b", role: "reviewer" });
  view.render();
  await ask("如何核对候选人的证据？");
  await ask("如何发起约面？");
  await ask("如何确认结束？");
  assert.match(view.html(), /「查看面试」.*「确认结束」/);
  await ask("怎么保存评分草稿？");
  assert.match(view.html(), /「面试评分」.*「保存草稿」/);
  await ask("如何发送反馈？");
  assert.match(view.html(), /href="\/#mine"/);
  assert.match(view.html(), /href="\/#rating"/);
  assert.match(view.html(), /由 HR 负责/);
  assert.doesNotMatch(view.html(), /href="\/recruitment|发送给/);
  view.type("/");
  assert.deepEqual(view.options(), ["review", "mine-review", "interviews", "rating", "mine", "jobs"]);
  view.selectIdentity({ id: "b", role: "owner" });
  view.render();
  assert.deepEqual(view.options(), ["team", "invite", "jobs"]);
  view.render().find(n => n.props.children === "问助手").props.onClick();
  view.type("怎么邀请成员？");
  view.enter();
  await new Promise(setImmediate);
  assert.match(view.html(), /href="\/hr-team#invite"/);
  assert.doesNotMatch(view.html(), /href="\/recruitment|发送给|href="\/#rating"/);
});

test("common applicant actions stay local while specific results and complex advice await consent", async () => {
  const options = { pathname: "/reports/r", role: "student",
    readReport: () => assert.fail("must not read a report for navigation"),
    searchSources: () => assert.fail("must not inspect files for navigation") };
  for (const [question, href] of [
    ["怎么补材料？", "/reports/r#report-supplement"],
    ["如何授权投递？", "/reports/r#report-sharing"],
    ["在哪里看面试结果？", "/applications?tab=tracking"],
    ["面试邀请怎么回复？", "/applications?tab=tracking"],
    ["如何申请改期？", "/applications?tab=tracking"],
    ["怎么撤回投递？", "/applications?tab=tracking"],
    ["怎么开始模拟面试？", "/interview"],
  ]) {
    const reply = await assistant.answerAssistant(question, options);
    assert.equal(reply.askDeepSeek, undefined, question);
    assert.equal(reply.actions?.[0].href, href, question);
  }
  for (const question of ["我的面试结果是什么？", "我上次模拟面试有哪些亮点？", "怎么根据岗位报告规划研究生阶段的学习？"]) {
    const reply = await assistant.answerAssistant(question, options);
    assert.equal(reply.askDeepSeek, true, question);
    assert.equal(reply.actions, undefined);
  }
});

test("the assistant reuses saved reports, planning links and the matching supplementary item", async () => {
  const reads = [];
  const jobId = "bc8246d5-a662-43d1-8849-4385ca79f06f";
  const view = palette("/applications", {
    listReports: async (...args) => {
      reads.push(args);
      return {items: [{id:"saved", candidateId:"current-user", jobId, jobTitle:"接口开发"}]};
    },
    lastValidCareerPlanId: async () => { reads.push("valid"); return "plan"; },
    readReport: async id => {
      reads.push(id);
      return {materials:[], items:[
        {requirementId:"sq",skill:"SQL",requirementTitle:"预约查询",verdict:"gap",weight:2},
        {requirementId:"other",skill:"其他技能",requirementTitle:"次要要求",verdict:"partial",weight:1},
      ]};
    },
  });
  const ask = async text => {view.type(text); view.enter(); await new Promise(setImmediate);};
  view.open();
  assert.deepEqual(reads, []);
  await ask("帮我生成一份岗位报告");
  assert.match(view.html(),/接口开发.*href="\/reports\/saved#report-matching"/s);
  await ask("还需要补什么？");
  assert.doesNotMatch(view.html(), /其他技能|次要要求/);
  assert.match(view.html(),/先看「SQL」.*href="\/reports\/saved#supplement-sq"/s);
  await ask("我的职业规划");
  assert.match(view.html(),/href="\/recommendations\?returnPlan=plan".*查看上次有效规划/s);
  assert.deepEqual(reads, [[1,1,{scope:"product", view:"reports", jobId:undefined}],"saved","valid"]);
  assert.deepEqual(view.calls, []);
  view.go("/jobs/"+jobId);
  await ask("补证建议");
  assert.deepEqual(reads.slice(-2), [[1,1,{scope:"product", view:"reports", jobId}],"saved"]);
  assert.doesNotMatch(view.html(),/发送给 DeepSeek/);
});

test("saved result lookups never reuse another account, another job or a test report", async () => {
  const jobId = "bc8246d5-a662-43d1-8849-4385ca79f06f";
  for (const change of [{candidateId:"other"}, {jobId:"other"}, {recordProvenance:"test_fixture"}]) {
    const view = palette("/jobs/"+jobId, {listReports: async () => ({items:[
      {id:"forbidden", jobId, candidateId:"current-user", jobTitle:"外部记录", ...change}
    ]})});
    view.open();
    view.type("查看最新报告"); view.enter();
    await new Promise(setImmediate);
    assert.match(view.html(),/核对当前账号和岗位/);
    assert.doesNotMatch(view.html(),/forbidden|外部记录|发送给 DeepSeek/);
  }
});

test("plan lookup distinguishes empty from failed and stays private", async () => {
  let count=0;
  const opts={pathname:"/applications", role:"student", lastPlan: async () => {
    if (count++) throw Error("offline"); return null;
  }};
  const empty=await assistant.answerAssistant("我该先学什么",opts);
  assert.match(empty.text,/还没有/);
  assert.equal(empty.actions[0].href,"/recommendations?plan=1");
  const failed=await assistant.answerAssistant("我的学习计划",opts);
  assert.match(failed.text,/暂时查不到/);
  assert.equal(failed.askDeepSeek,undefined);
  for(const role of ["enterprise","admin",undefined]) {
    await assistant.answerAssistant("我的职业规划",{...opts,role});
  }
  assert.equal(count,2);
});

test("closing falls back from a hidden opener or a rejected focus", () => {
  for (const mode of ["hidden", "rejected"]) {
    const view = palette("/jobs");
    const opener = new view.FocusTarget("opener");
    view.document.activeElement = opener;
    view.open();
    view.document.activeElement = new view.FocusTarget("input");
    if (mode === "hidden") opener.visibility = "hidden";
    else opener.acceptsFocus = false;
    view.close();
    assert.equal(view.document.activeElement.name, "trigger");
    assert.deepEqual(
      view.focused,
      mode === "hidden" ? ["trigger"] : ["opener", "trigger"],
    );
  }
});

test("report replies use saved evidence, follow the source and stay open across page navigation", async () => {
  let finishRead;
  const reads = [];
  const report = {
    materials: [
      { id: "material-version", title: "测试项目", versionNumber: 2 },
    ],
    items: [
      {
        requirementId: "supported",
        requirementTitle: "自动化测试",
        verdict: "supported",
        weight: 1,
      },
      {
        requirementId: "pending",
        requirementTitle: "接口异常路径",
        verdict: "claimed_only",
        weight: 2,
      },
      {
        requirementId: "rejected",
        requirementTitle: "日志分析",
        verdict: "supported",
        confirmationStatus: "rejected",
        weight: 3,
      },
    ],
  };
  const view = palette("/reports/saved-report", {
    readReport: (id) => {
      reads.push(id);
      return new Promise((resolve) => {
        finishRead = () => resolve(report);
      });
    },
  });
  view.open();
  assert.equal(view.dialog().props["aria-modal"], undefined);
  assert.equal(view.document.body.style.overflow, "auto");
  assert.doesNotMatch(view.html(), /backdrop/);
  assert.match(view.html(), /我可以帮你看这份报告/);
  view.prompt("这份报告还缺哪些材料？");
  assert.match(view.html(), /读取中/);
  assert.match(view.html(), /正在读取报告/);
  finishRead();
  await new Promise(setImmediate);

  assert.match(
    view.html(),
    /1 项有项目依据，1 项待补充，另有 1 项未覆盖或需复核/,
  );
  assert.match(view.html(), /接口异常路径/);
  assert.match(view.html(), /简历提过这项，项目材料里还缺证明/);
  assert.doesNotMatch(view.html(), /读取中/);
  view.follow("/reports/saved-report#requirement-pending");
  assert.deepEqual(view.calls, ["#requirement-pending"]);
  assert.deepEqual(view.focused.at(-1), [
    "requirement-pending",
    { preventScroll: true },
  ]);
  assert.ok(view.dialog());

  view.type("帮我跳到求职工作台");
  view.enter();
  await Promise.resolve();
  view.follow("/applications");
  view.go("/applications");
  assert.equal(view.calls.at(-1), "/applications");
  assert.match(view.html(), /接口异常路径.*帮我跳到求职工作台/s);

  view.type("原文在哪？");
  view.enter();
  assert.deepEqual(reads, ["saved-report", "saved-report"]);
  finishRead();
  await new Promise(setImmediate);
  assert.match(view.html(), /测试项目 v2/);
  assert.match(view.html(), /href="\/reports\/saved-report#report-materials"/);

  assert.equal(view.key("k", { ctrlKey: true }), false);
  assert.equal(view.dialog(), undefined);
  view.open();
  assert.match(view.html(), /测试项目 v2/);
  assert.equal(view.key("Escape"), false);
  assert.equal(view.dialog(), undefined);
  assert.equal(view.document.activeElement.name, "trigger");
});

test("slash commands jump directly, and unmatched commands keep the conversation ready", () => {
  const view = palette("/jobs");
  view.open();
  view.type("/这个入口不存在");
  assert.match(view.html(), /没有匹配的入口/);
  view.enter();
  assert.deepEqual(view.calls, []);
  view.type("/求职工作台");
  view.enter();
  assert.deepEqual(view.calls, ["/applications"]);
  assert.equal(view.dialog(), undefined);
});

test("a previous account's pending report never enters the new conversation", async () => {
  let finishRead;
  const view = palette("/reports/private-report", {
    readReport: () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  });
  view.open();
  view.prompt("这份报告还缺哪些材料？");
  assert.match(view.html(), /读取中/);
  view.signIn("another-user", "enterprise");
  view.go("/jobs/mine");
  assert.match(view.html(), /企业助手/);
  finishRead({ materials: [], items: [] });
  await new Promise(setImmediate);
  assert.doesNotMatch(view.html(), /读取中|逐项要求|这份报告还缺/);
});

test("failed reads give actionable feedback and let the user send the next question", async () => {
  const view = palette("/reports/unavailable-report", {
    readReport: async () => {
      throw new Error("报告暂不可用");
    },
  });
  view.open();
  view.prompt("这份报告还缺哪些材料？");
  await new Promise(setImmediate);
  assert.match(view.html(), /暂时读不到这份报告。报告暂不可用/);
  view.type("怎么上传简历和项目？");
  view.enter();
  await Promise.resolve();
  assert.match(
    view.html(),
    /添加材料.*上传简历.*上传项目.*href="\/portfolio"/s,
  );
});

test("registering visitors see public pages and enterprise sign-in, never personal shortcuts", () => {
  const view = palette("/register", { initialRole: null });
  view.key("k", { ctrlKey: true });
  view.type("/");
  assert.doesNotMatch(view.html(), /我的报告|我的材料|我的投递|技能全景/);
  assert.match(view.html(), /公开/);
  for (const query of ["/面试", "/工作台"]) {
    view.type(query);
    assert.match(view.html(), /登录求职者账号/);
    view.enter();
    assert.deepEqual(view.calls, []);
  }
  view.type("企业");
  assert.match(view.html(), /企业岗位管理.*登录企业账号/);
  view.enter();
  assert.deepEqual(view.calls, ["/login?next=%2Fjobs%2Fmine"]);
});

test("unconfirmed roles cannot surface private links through the menu or a reply", async () => {
  for (const options of [
    { initialRole: null }, { initialRole: "unknown" },
    { status: "loading" }, { status: "error" }, { status: "unauthenticated" },
    { status: "authenticated", error: "session unavailable" },
  ]) {
    const view = palette("/reports/private", options);
    view.open();
    view.type("企业");
    view.enter();
    await new Promise(setImmediate);
    assert.deepEqual(view.calls, []);
    assert.match(view.html(), /href="\/login\?next=%2Fjobs%2Fmine"/);
    assert.match(view.html(), /href="\/demo\/enterprise-scenario"/);
    view.type("这份报告引用了哪些材料？");
    view.enter();
    await new Promise(setImmediate);
    assert.match(view.html(), /登录/);
    assert.doesNotMatch(view.html(), /href="\/(reports|portfolio|applications)|暂时读不到/);
    view.type("/");
    assert.deepEqual(view.options().sort(), ["demo", "enterprise-demo", "enterprise-login", "jobs"]);
  }
});

test("Ctrl+K stays in navigation even when a report question matches nothing", async () => {
  let reads = 0;
  const view = palette("/reports/report", { readReport: () => { reads++; } });
  view.key("k", { ctrlKey: true });
  view.type("这份报告引用了哪些材料？");
  assert.match(view.html(), /找页面/);
  assert.match(view.html(), /没有匹配的入口/);
  assert.equal(view.render().find(n => n.props.className === "quick-command-send").props.disabled, true);
  view.enter();
  await new Promise(setImmediate);
  assert.equal(reads, 0);
  assert.deepEqual(view.calls, []);
  assert.equal(view.input().props.value, "这份报告引用了哪些材料？");
  assert.doesNotMatch(view.html(), /quick-command-message-user/);
  view.type("岗位");
  view.enter();
  assert.deepEqual(view.calls, ["/jobs"]);
});

test("a short question stays a question until the user explicitly chooses navigation", async () => {
  const view = palette("/jobs");
  view.open();
  view.type("我的报告");
  assert.match(view.html(), /Enter 发送/);
  view.enter();
  await new Promise(setImmediate);
  assert.deepEqual(view.calls, []);
  assert.match(view.html(), /还没有可查看的报告/);
  assert.match(view.html(), /href="\/jobs"/);
  view.type("草稿");
  const switchTo = (label) => view.render().find(node =>
    node.type === "button" && node.props.children === label).props.onClick();
  switchTo("找页面");
  assert.equal(view.input().props.value, "");
  view.type("报告");
  assert.match(view.html(), /Enter 跳转/);
  switchTo("问助手");
  assert.equal(view.input().props.value, "草稿");
  assert.deepEqual(view.calls, []);
});

test("IME leaves questions untouched and Escape restores the opener in either mode", () => {
  for (const navigation of [true, false]) {
    const view = palette("/register", { initialRole: null });
    const opener = new view.FocusTarget("role-radio");
    view.document.activeElement = opener;
    if (navigation) view.key("k", { metaKey: true });
    else view.open();
    view.document.activeElement = new view.FocusTarget("input");
    view.type("企业");
    const composing = { nativeEvent: { isComposing: true }, preventDefault: () => assert.fail("consumed IME key") };
    view.input().props.onKeyDown({ key: "Enter", ...composing });
    view.dialog().props.onKeyDown({ key: "Escape", ...composing });
    assert.deepEqual(view.calls, []);
    assert.equal(view.input().props.value, "企业");
    if (navigation) view.dialog().props.onKeyDown({ key: "Escape", preventDefault() {} });
    else view.key("Escape");
    assert.equal(view.dialog(), undefined);
    assert.equal(view.document.activeElement, opener);
  }
});

test("product questions need a separate consent click and only send the latest question", async () => {
  const calls = [];
  let resolve;
  const view = palette("/portfolio", {askProductAssistant: (...args) => {
    calls.push(args);
    return new Promise(done => { resolve = done; });
  }});
  view.open();
  const trigger = view.render().find(n => n.props.className === "quick-command-trigger quick-command-bubble");
  assert.equal(trigger.props["aria-label"], "弈，智能助手，Ctrl K");
  assert.match(renderToStaticMarkup(trigger), />弈<|>\s*弈\s*</);
  const approve = () => view.render().find(n => n.props.children === "发送给 DeepSeek");
  for (const q of ["这个网站有什么用", "这平台能帮我做什么"]) {
    view.type(q); view.enter(); await new Promise(setImmediate);
    assert.ok(approve());
    assert.equal(approve().props.disabled, true);
    if (q === "这个网站有什么用") agreeToQuestion(view);
    assert.doesNotMatch(view.html(), /可以用下面的示例/);
  }
  assert.equal(calls.length, 0);
  assert.equal(approve().props.disabled, true);
  await approve().props.onClick();
  assert.equal(calls.length, 0);
  agreeToQuestion(view);
  assert.equal(approve().props.disabled, false);
  const submit = approve().props.onClick;
  const request = submit();
  await submit();
  assert.deepEqual(calls, [["这平台能帮我做什么", true]]);
  assert.match(view.html(), /正在等待 DeepSeek 回答/);
  resolve({answer:"可以用项目核对岗位要求。"});
  await request;
  assert.match(view.html(), /可以用项目核对岗位要求/);
  assert.equal(approve(), undefined);
  assert.doesNotMatch(view.html(), /正在等待 DeepSeek 回答/);
});
test("guests stay local and pending AI answers are isolated by account", async () => {
  const guest = palette("/",{initialRole:null});
  guest.open();guest.type("这个网站有什么用");guest.enter();await new Promise(setImmediate);
  assert.match(guest.html(), /智能捷聘把项目和岗位要求逐项对照/);
  assert.doesNotMatch(guest.html(), /发送给/);
  let resolve;
  const view = palette("/jobs",{askProductAssistant:()=>new Promise(done=>{resolve=done;})});
  view.open();view.type("介绍下职证");view.enter();await new Promise(setImmediate);
  agreeToQuestion(view);
  const request = view.render().find(n=>n.props.children==="发送给 DeepSeek").props.onClick();
  view.signIn("other","enterprise");view.render();
  resolve({answer:"上一个人的回答"});await request;
  assert.doesNotMatch(view.html(), /上一个人的回答|介绍下职证|正在等待 DeepSeek/);
});
test("a rejected product answer cannot appear as a model response", async () => {
  const view = palette("/jobs",{askProductAssistant:async()=>{throw Error("今日用量已达上限");}});
  view.open();view.type("介绍下职证");view.enter();await new Promise(setImmediate);
  agreeToQuestion(view);
  await view.render().find(n=>n.props.children==="发送给 DeepSeek").props.onClick();
  assert.match(view.html(), /这次没有收到 AI 回答。今日用量已达上限/);
  assert.doesNotMatch(view.html(), /<strong>DeepSeek|正在等待 DeepSeek/);
});

function agreeToQuestion(view) {
  const checkbox = view.render().find(n => n.props["aria-label"] === "同意《提问授权》");
  assert.equal(checkbox.props.checked, false);
  checkbox.props.onChange({ target: { checked: true } });
}
