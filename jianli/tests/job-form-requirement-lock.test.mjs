import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { transform } from "sucrase";
import { ApiError, errorMessage } from "../src/lib/api/client.ts";
import * as domain from "../src/lib/api/domain.ts";
import * as demoIdentity from "../src/lib/demo-display-identity.js";
import * as draft from "../src/lib/job-draft.ts";

const source = readFileSync(new URL("../src/components/JobForm.tsx", import.meta.url), "utf8");
const code = transform(source, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;

const quote = "复核分析记录";
const description = "负责清洗业务数据，复核分析记录并为数据接口补写可自动运行的测试。";
const sourceStart = description.indexOf(quote);
const job = {
  id: "synthetic-job", enterpriseId: "synthetic-org", title: "测试岗位", description,
  category: "software", city: "不限", employmentType: "internship", status: "published",
  requirements: [
    { rawText: "处理业务数据", skillName: "Python", weight: 3, isRequired: true, sourceQuote: quote, sourceStart, sourceEnd: sourceStart + quote.length },
    { rawText: "核查输出结果", skillName: "SQL", weight: 2, isRequired: false, sourceQuote: null, sourceStart: null, sourceEnd: null },
  ],
};
const lock = new ApiError("岗位已有匹配任务或报告，要求已锁定；请新建岗位以调整要求", 409, 4095);
const walk = node => !node || typeof node !== "object" ? [] : [node, ...React.Children.toArray(node.props?.children).flatMap(walk)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : React.Children.toArray(node?.props?.children).map(text).join("");

async function fixture({ update, extract, existing = true }) {
  const slots = [], pending = [], frames = [], sent = [], focus = [], navigation = [];
  let cursor = 0, tree;
  const find = (type, check) => walk(tree).find(node => node.type === type && check(node));
  const button = label => find("button", node => text(node) === label);
  const input = placeholder => find("input", node => node.props.placeholder?.includes(placeholder));
  const rows = () => walk(tree).filter(node => node.type === "input" && node.props.placeholder?.includes("能用 Excel"));
  const descriptionInput = () => find("textarea", node => node.props.maxLength === 20000);
  const api = {
    listEnterprises: async () => [{ id: job.enterpriseId, name: "测试企业", isVerified: false, role: "hr" }],
    jobOptions: async () => ({ skills: [] }),
    getJob: async id => { assert.equal(id, job.id); return structuredClone(job); },
    createJob: async () => assert.fail("fixture does not create jobs"),
    draftJobRequirements: extract ?? (async () => assert.fail("unexpected model request")),
    updateJob: async (id, data) => { assert.equal(id, job.id); sent.push(structuredClone(data)); return update(data); },
  };
  const user = { id: "synthetic-hr", role: "enterprise" };
  const workspace = { id: job.enterpriseId, name: "测试企业", role: "hr", code: "SYNTHETIC" };
  const hooks = {
    useState(initial) {
      const position = cursor++;
      if (!(position in slots)) slots[position] = initial;
      return [slots[position], value => { slots[position] = typeof value === "function" ? value(slots[position]) : value; }];
    },
    useRef(initial) { const position = cursor++; return slots[position] ??= { current: initial }; },
    useEffect(run, dependencies) {
      const position = cursor++;
      const previous = slots[position];
      if (previous?.dependencies.every((value, at) => Object.is(value, dependencies[at]))) return;
      const next = { dependencies };
      slots[position] = next;
      pending.push(() => { previous?.cleanup?.(); next.cleanup = run(); });
    },
  };
  const modules = {
    react: hooks, "react/jsx-runtime": consentRuntime, "./ConsentField": consentModule,
    "next/link": { __esModule: true, default: "a" },
    "next/navigation": { useRouter: () => ({ push: value => navigation.push(value), refresh() {} }) },
    "@/lib/api/client": { api, ApiError, errorMessage }, "@/lib/api/domain": domain,
    "@/lib/demo-display-identity.js": demoIdentity, "@/lib/job-draft": draft, "./AccessGate": { ErrorNotice: "test-error" },
    "./AuthProvider": { useAuth: () => ({ user }) }, "@/lib/workspace": { readWorkspace: () => workspace }, "@/lib/departments": { departments: async () => [] },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "requestAnimationFrame", code)(
    id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports, callback => frames.push(callback),
  );
  function render() {
    cursor = 0;
    tree = mod.exports.default({ jobId: existing ? job.id : undefined });
    const summary = find("div", node => node.props.tabIndex === -1);
    if (summary) summary.props.ref.current = { focus: () => focus.push("error"), scrollIntoView() {} };
    const save = button("保存修改");
    if (save?.props.ref) save.props.ref.current = { focus: () => focus.push("save") };
    while (pending.length) pending.shift()();
    while (frames.length) frames.shift()();
  }
  render();
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  render();
  const change = (node, target) => { node.props.onChange({ target }); render(); };
  const submit = async () => {
    const form = find("form", node => walk(node).some(child => child.type === "button" && text(child) === "保存修改"));
    await form.props.onSubmit({ preventDefault() {} });
    render();
  };
  return {
    button, input, rows, descriptionInput, change, submit, render, focus, sent, navigation,
    find, error: () => find("test-error", () => true)?.props.message, words: () => text(tree),
  };
}

test("4095 leaves edits intact until explicit restoration, then sends only the other job fields", async () => {
  const h = await fixture({ update: async data => { if (data.requirements) throw lock; return job; } });
  assert.ok(h.button("提取要求草稿"));
  h.change(h.input("杭州"), { value: "广州" });
  h.change(h.find("input", node => node.props.value === job.title), { value: "新岗位名称" });
  h.change(h.descriptionInput(), { value: description + "工作地点可协商。" });
  h.change(h.rows()[1], { value: "核查并记录输出结果" });
  h.button("删除").props.onClick();
  h.render();
  await h.submit();
  assert.equal(h.error(), lock.message);
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].props.value, "核查并记录输出结果", "unrestored input remains visible");
  assert.equal(h.rows()[0].props.readOnly, true);
  assert.equal(h.input("杭州").props.value, "广州");
  assert.equal(h.button("提取要求草稿"), undefined);
  assert.equal(h.button("添加要求"), undefined);
  assert.equal(h.button("保存修改").props.disabled, true);
  assert.deepEqual(h.focus, ["error"]);
  await h.submit();
  assert.equal(h.sent.length, 1, "pending restore must not submit again");
  assert.equal(h.navigation.length, 0);

  h.button("还原岗位要求").props.onClick();
  h.render();
  assert.deepEqual(h.rows().map(row => row.props.value), job.requirements.map(row => row.rawText));
  assert.ok(h.words().includes(quote));
  assert.ok(h.button("定位原文"));
  assert.equal(h.button("还原岗位要求"), undefined);
  assert.equal(h.button("保存修改").props.disabled, false);
  assert.equal(h.input("杭州").props.value, "广州");
  assert.equal(h.descriptionInput().props.value, description + "工作地点可协商。");
  assert.deepEqual(h.focus, ["error", "save"]);
  h.change(h.descriptionInput(), { value: description.replace(quote, "处理用户反馈") });
  await h.submit();
  assert.match(h.error(), /岗位描述中的原文与已锁定要求不一致/);
  assert.equal(h.sent.length, 1, "editing metadata must preserve the existing source span");
  h.change(h.descriptionInput(), { value: description + "工作地点可协商。" });
  await h.submit();
  assert.deepEqual(h.sent[1], {
    title: "新岗位名称", description: description + "工作地点可协商。", city: "广州",
    category: job.category, employmentType: job.employmentType, status: job.status,
  });
  assert.deepEqual(h.navigation, ["/jobs/" + job.id]);
});

test("a new job form offers normal requirement editing without a restore action", async () => {
  const h = await fixture({ existing: false, update: () => assert.fail("no update") });
  assert.ok(h.button("添加要求"));
  assert.ok(h.button("提取要求草稿"));
  assert.ok(!h.rows()[0].props.readOnly);
  assert.equal(h.button("还原岗位要求"), undefined);
});

test("an unrelated 409 keeps the edit and extraction controls available", async () => {
  const h = await fixture({ update: async () => { throw new ApiError("会话正在恢复", 409, 4015); } });
  h.change(h.rows()[0], { value: "改过的要求" });
  await h.submit();
  assert.equal(h.error(), "会话正在恢复");
  assert.equal(h.rows()[0].props.value, "改过的要求");
  assert.ok(!h.rows()[0].props.readOnly);
  assert.ok(h.button("提取要求草稿"));
  assert.ok(h.button("添加要求"));
  assert.equal(h.button("还原岗位要求"), undefined);
});

test("a draft result pending when 4095 arrives cannot overwrite the job description", async () => {
  let finish;
  const extraction = new Promise(resolve => { finish = resolve; });
  const h = await fixture({ update: async () => { throw lock; }, extract: () => extraction });
  h.change(h.find("input", node => node.props["aria-label"] === "同意《岗位要求提取授权》"), { checked: true });
  const generating = h.button("提取要求草稿").props.onClick();
  h.render();
  h.change(h.rows()[0], { value: "改过的要求" });
  await h.submit();
  assert.ok(h.button("还原岗位要求"));
  finish({ normalizedDescription: "旧提取结果不应改写这次岗位描述。", requirements: [] });
  await generating;
  h.render();
  assert.equal(h.descriptionInput().props.value, description);
  assert.equal(h.rows()[0].props.value, "改过的要求");
});
