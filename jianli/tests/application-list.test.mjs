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
    if (url.endsWith(".module.css")) return { format: "module", source: "export default {};", shortCircuit: true };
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
const { renderToStaticMarkup } = require("react-dom/server");
const list = await import(pathToFileURL(path.join(SRC, "components/ApplicationList.tsx")).href);
const { ApplicationItemCard } = list;
const { candidateMeetingProgress } = await import(pathToFileURL(path.join(SRC, "components/CandidateMeeting.tsx")).href);

function fixture(overrides = {}) {
  return {
    id: "app-1", jobId: "j1", jobTitle: "前端工程师", companyName: "示例公司", candidateName: "张三",
    reportId: "r-9", status: "viewed", createdAt: "2026-10-12T08:00:00Z", overallScore: 65,
    consentVersion: "v1", replyKind: null, replyText: null,
    replyReferences: [],
    events: [
      { type: "submitted", at: "2026-10-12T08:00:00Z", detail: "已确认授权投递" },
      { type: "viewed", at: "2026-10-12T09:00:00Z", detail: "企业已查看报告" },
    ],
    dimensions: [{ requirementId: "q1", title: "React 基础", skill: "前端", score: 65, verdict: "supported", weight: 3, evidenceLevel: 2, evidenceLevelSource: "test", evidenceLevelVersion: "v1", formulaVersion: "evidence-v3" }],
    comparisonBasis: "固定报告",
    ...overrides,
  };
}
const noop = { onRequestWithdraw() {}, onConfirmWithdraw() {}, onCancelWithdraw() {} };
function element(item, extra = {}) { return ApplicationItemCard({ item, confirming: false, busy: false, ...noop, ...extra }); }
function renderCard(item, extra = {}) { return renderToStaticMarkup(React.createElement(ApplicationItemCard, { item, confirming: false, busy: false, ...noop, ...extra })); }
function findButtons(node, found = []) {
  if (!node || typeof node !== "object") return found;
  if (node.type === "button") found.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) for (const child of children) findButtons(child, found);
  else if (children) findButtons(children, found);
  return found;
}
function buttonText(node) {
  const children = node.props?.children;
  return Array.isArray(children) ? children.join("") : String(children ?? "");
}

test("求职者投递列表和详情页头使用最新公开回执，改期与取消不误报为查看或仍在邀请", () => {
  const item = fixture({ workflowVersion: 8, appointments: [
    { roundNumber: 2, startsAt: "2099-01-01T00:00:00Z", status: "pending" },
  ] });
  const common = { applicationId: item.id, version: 8, roundNumber: 2, internalNote: "内部评语",
    interviewerName: "内部成员", scores: [99], feedback: "内部意见" };
  for (const [status, cancellationReason, label] of [
    ["reschedule", undefined, "面试待重新安排"], ["confirmed", undefined, "已确认参加面试"],
    ["cancelled", "decline", "已放弃本轮面试"], ["cancelled", "no_show", "面试未出席"],
    ["cancelled", "cancel", "面试已取消"], ["invited", undefined, "已收到面试邀请"],
  ]) {
    const progress = candidateMeetingProgress([
      { ...common, status, cancellationReason }, { ...common, roundNumber: 1, status: "completed" },
      { ...common, applicationId: "another", roundNumber: 3, status: "invited" },
      { ...common, roundNumber: 4, status: "claimed" },
    ], item.id);
    const { rounds, ...summary } = progress;
    assert.deepEqual(summary, { applicationId: item.id, version: 8, label });
    assert.deepEqual(rounds.map(row => [row.roundNumber, row.status]), [[1,"completed"], [2,status]]);
    assert.doesNotMatch(JSON.stringify(progress), /内部|scores|interviewer/);
    assert.equal(list.publicProgress(item, progress), label);
    const html = renderCard(item, { meeting: progress });
    assert.ok(html.includes('class="status-chip application-status">' + label + '</span>'));
    assert.doesNotMatch(html, /企业已查看|内部评语|内部意见|内部成员/);
  }
});

test("撤回和正式结果优先于面试进度，不复用其他投递或旧版本回执", () => {
  const item = fixture({ workflowVersion: 8 });
  const meeting = { applicationId: item.id, version: 8, label: "面试待重新安排" };
  const ended = { ...item, finalResult: { kind: "closed_without_interview", at: "2026-12-22T00:00:00Z" } };
  assert.equal(list.publicProgress(ended, meeting), "已有招聘结果");
  assert.equal(list.publicProgress({ ...ended, status: "withdrawn" }, meeting), "已撤回授权");
  assert.equal(list.publicProgress(item, { ...meeting, applicationId: "other" }), "企业已查看");
  assert.equal(list.publicProgress(item, { ...meeting, version: 7 }), "企业已查看");
  assert.equal(candidateMeetingProgress([{ ...meeting, status: "queued", roundNumber: 1 }], item.id), undefined);
});

test("招聘结果留言和此前企业回复独立显示，不把内部意见写给求职者", () => {
  const row = fixture({status:"replied",replyKind:"continue", replyText:"此前的正常沟通",
    reviewDecision:"declined", canRecommend:true,
    finalResult:{kind:"passed",at:"2026-10-13T12:00:00Z",message:"第一行\n第二行 <script>示例</script>"}});
  const html = renderCard(row);
  assert.equal(list.publicProgress(row), "已有招聘结果 · 含留言");
  assert.doesNotMatch(html, /已有招聘结果/);
  assert.equal(html.match(/招聘结果 · 面试通过/g).length, 1);
  assert.match(html, /招聘结果 · 面试通过.*企业留言.*第一行\n第二行 &lt;script&gt;示例&lt;\/script&gt;.*此前沟通 · 继续沟通.*此前的正常沟通/s);
  assert.doesNotMatch(html, /declined|canRecommend|<script>|面试未通过/);
  assert.equal(html.match(/第一行/g).length,1);
  assert.doesNotMatch(renderCard({...row,finalResult:{...row.finalResult,message:"  "}}), /企业留言/);
});

test("the report link carries the selected application's filtered workbench origin", () => {
  const reportOrigin = "/applications?q=Python&view=action&page=2#application-app-1";
  const expectedHref = "/reports/r-9?" + new URLSearchParams({ from: reportOrigin });
  assert.ok(renderCard(fixture(), { reportOrigin }).includes(`href="${expectedHref}"`));
});

test("卡片突出岗位/公司/状态/下一动作，锚点 id 保留", () => {
  const html = renderCard(fixture());
  assert.ok(html.includes("前端工程师"), html);
  assert.ok(html.includes("示例公司"), html);
  assert.ok(html.includes("企业已查看"), html);
  assert.ok(html.includes("等待企业回复即可。"), html);
  assert.ok(html.includes('id="application-app-1"'), html);
});

test("保留实际状态和近期进度，页面不展开原事件日志", () => {
  const item=fixture(), original=structuredClone(item.events);
  const html=renderCard(item);
  assert.doesNotMatch(html,/投递记录（\d+ 条）|已确认授权投递|企业已查看报告/);
  assert.match(html, /<details[^>]*><summary>查看进展时间<\/summary>/);
  assert.match(html,/aria-label="投递进度"/);
  assert.match(html,/>授权投递<\/strong>/);
  assert.match(html,/>企业查看<\/strong>/);
  assert.match(html,/撤回授权|查看关联报告/);
  assert.deepEqual(item.events,original);
});

function progress(item) {
  const html = renderCard(item);
  const track = /<ol[^>]*aria-label="投递进度"[^>]*>([\s\S]*?)<\/ol>/.exec(html)[1];
  const times = html.split("<summary>查看进展时间</summary>")[1]?.split("</ul>")[0] ?? "";
  const saved = new Map([...times.matchAll(/<li>([^<]+)<time dateTime="([^"]+)"/gi)].map(([, label, at]) => [label,at]));
  const steps = [...track.matchAll(/<li data-state="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)].map(([, state, body]) => {
    const label = /<strong>([^<]+)<\/strong>/.exec(body)[1];
    return { label, state, at: saved.get(label) };
  });
  return { html, steps };
}

test("投递进度只标记有事件的步骤，下载和重复事件各自保留原时间", () => {
  const [submit, view] = fixture().events;
  const download = { ...view, type: "downloaded", at: "2026-10-12T09:15:00Z" };
  const repeated = { ...view, at: "2026-10-12T09:45:00Z" };
  const events = [submit, view, download, repeated];
  const { steps, html } = progress(fixture({ status: "downloaded", events }));
  assert.deepEqual(steps, [
    { label: "授权投递", state: "recorded", at: submit.at },
    { label: "企业查看", state: "recorded", at: view.at },
    { label: "企业回复", state: "pending", at: undefined },
  ]);
  const extra = html.split('aria-label="其他近期投递事件"')[1];
  for (const event of [download, repeated]) assert.ok(extra.includes(event.at));
  assert.ok(extra.includes("企业下载"));
  assert.equal(html.split(view.at).length - 1, 1);

  const reply = { ...view, type: "replied", at: "2026-10-12T10:10:01Z" };
  const laterReply = { ...reply, at: "2026-10-13T11:11:10Z" };
  const replied = progress(fixture({ status: "replied", events: [...events, reply, laterReply] }));
  assert.deepEqual(replied.steps.map(step => step.at), [submit.at, view.at, reply.at]);
  assert.ok(replied.html.split('aria-label="其他近期投递事件"')[1].includes(laterReply.at));
});

test("撤回终止进度，只有真实回复才出现在撤回前", () => {
  const [submit, view] = fixture().events;
  const stop = { ...view, type: "withdrawn", at: "2026-10-12T11:00:00Z" };
  const reply = { ...view, type: "replied", at: "2026-10-12T10:00:00Z" };
  for (const events of [[submit, stop], [submit, view, stop], [submit, view, reply, stop]]) {
    const { steps } = progress(fixture({ status: "withdrawn", events }));
    assert.deepEqual(steps.map(step => step.at), events.map(event => event.at));
    assert.deepEqual(steps.at(-1), { label: "撤回授权", state: "stopped", at: stop.at });
    assert.equal(steps.some(step => step.label === "企业回复"), events.includes(reply));
  }
});

test("历史记录缺步骤时保留空点，不从状态或创建时间补日期", () => {
  const item = fixture({ status: "replied", events: [] });
  assert.ok(progress(item).steps.every(step => step.state === "pending" && step.at === undefined));
  const { steps, html } = progress({ ...item, events: [
    { type: "submitted", detail: "历史事件", at: "invalid" },
    { type: "replied", at: "2026-10-13T12:00:00Z", detail: "企业回复" },
  ] });
  assert.deepEqual(steps.map(step => step.state), ["pending", "pending", "recorded"]);
  assert.doesNotMatch(html, /Invalid Date|dateTime="invalid"/i);
  assert.deepEqual(progress({ ...item, status: "withdrawn" }).steps, [
    { label: "撤回授权", state: "stopped", at: undefined },
  ]);
});

test("查看与下载状态的卡片不推断录用", () => {
  for (const status of ["viewed", "downloaded"]) {
    const html = renderCard(fixture({ status }));
    assert.doesNotMatch(html, /不代表通过筛选|录用概率|已录用|有望通过/);
    assert.doesNotMatch(html, /录用概率|已录用|有望通过/);
  }
});

test("企业回复与原报告/问题/引用链接保留", () => {
  const item = fixture({
    status: "replied", replyKind: "interview", replyText: "周四下午来聊聊",
    replyReferences: [{ requirementId: "q1", citationIds: ["c1", "c2"] }],
  });
  const html = renderCard(item);
  assert.ok(html.includes("面试邀请"), html);
  assert.ok(html.includes("周四下午来聊聊"), html);
  assert.ok(!html.includes("阅读企业回复并按其内容跟进"), "已有回复不重复展示阅读指令");
  assert.ok(html.includes("查看关联报告"), html);
  assert.ok(html.includes('href="/reports/r-9"'), html);
  assert.ok(html.includes('href="/reports/r-9#requirement-q1"'), html);
  assert.ok(html.includes("第1项："), html);
  assert.ok(html.includes("React 基础"), html);
  assert.doesNotMatch(html, /带着这项问题补证/, "已有证据支持的要求保留普通阅读链接");
  assert.ok(html.includes('href="/reports/r-9#citation-c1"'), html);
  assert.ok(html.includes('href="/reports/r-9#citation-c2"'), html);
});

test("reply supplement links carry the exact application and go to its original report supplement", () => {
  const base = fixture({ status: "replied", replyKind: "continue", replyText: "请补充测试",
    replyReferences: [{ requirementId: "q1", citationIds: [] }] });
  for (const id of ["previous-application", "new-application"]) {
    const item = { ...base, id, dimensions: [{ ...base.dimensions[0], verdict: "gap" }] };
    const html = renderCard(item);
    const href = /href="([^"]+)">带着这项问题补证/.exec(html)?.[1];
    const url = new URL(href, "http://localhost");
    assert.equal(url.pathname, "/reports/r-9");
    assert.equal(url.hash, "#supplement-q1");
    assert.equal(url.searchParams.get("from"), `/applications#application-${id}`);
    assert.equal(url.searchParams.has("enterpriseReply"), false);
  }
  const noLongerKnown = renderCard({ ...base, dimensions: [] });
  assert.match(noLongerKnown, /href="\/reports\/r-9#requirement-q1">查看岗位要求/);
  assert.doesNotMatch(noLongerKnown, /第0项|带着这项问题补证/);
});

test("a replied or withdrawn application title opens its own job and returns to its exact card", () => {
  const make = (id, jobId, status) => fixture({ id, jobId, status, replyKind: "continue", replyText: "原回复" });
  for (const item of [make("app-a", "job-a", "replied"), make("app-b", "job-b", "withdrawn")]) {
    const origin = `/applications?q=Python&view=action&page=2#application-${item.id}`;
    const html = renderCard(item, { reportOrigin: origin });
    const title = /<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>前端工程师<\/a><\/h2>/.exec(html);
    assert.ok(title);
    const url = new URL(title[1], "http://localhost");
    assert.equal(url.pathname, `/jobs/${item.jobId}`);
    assert.equal(url.searchParams.get("from"), origin);
    assert.match(html, /原回复/);
  }
});

test("在招和缺少可投性字段的撤回记录保留重投入口，同名岗位各按绑定记录判断", () => {
  for (const availability of [{}, { jobId: "another-job", jobAcceptingApplications: true }]) {
    const html = renderCard(fixture({ status: "withdrawn", ...availability }));
    assert.match(html, /重新确认授权并投递.*也可从新版报告投递/);
    assert.match(html, /href="\/reports\/r-9#application-submit"/);
    assert.doesNotMatch(html, />撤回授权<\/button>/);
  }
  const closed = renderCard(fixture({ status: "withdrawn", jobAcceptingApplications: false,
    replyKind: "continue", replyText: "原回复", events: [
      { type: "withdrawn", at: "2026-11-27T09:00:00Z" },
    ] }));
  assert.match(closed, /前端工程师/);
  assert.match(closed, /该岗位当前不可投递/);
  assert.match(closed, /href="\/reports\/r-9">查看关联报告/);
  assert.match(closed, /原回复/);
  assert.match(closed, /撤回授权.*dateTime="2026-11-27T09:00:00Z"/);
  assert.doesNotMatch(closed, /重新确认授权并投递|也可从新版报告投递|#application-submit/);
});

test("未撤回状态先请求确认：点击撤回只进入二次确认，不直接撤回", () => {
  const requests = [];
  const node = element(fixture(), { onRequestWithdraw: id => requests.push(id) });
  const buttons = findButtons(node);
  const request = buttons.find(b => buttonText(b).includes("撤回授权"));
  assert.ok(request, "必须提供撤回入口");
  request.props.onClick();
  assert.deepEqual(requests, ["app-1"], "第一次点击只能发起二次确认");
  const html = renderCard(fixture(), { confirming: true });
  assert.ok(html.includes("确认撤回授权"), html);
  assert.ok(html.includes("已下载副本无法追回"), html);
  assert.ok(html.includes("撤回会取消未完成的面试"), html);
});

test("二次确认面板：确认/取消各走各的回调，忙碌时确认禁用", () => {
  const confirmed = [], cancelled = [];
  const node = element(fixture(), { confirming: true, onConfirmWithdraw: id => confirmed.push(id), onCancelWithdraw: () => cancelled.push(1) });
  const buttons = findButtons(node);
  const confirm = buttons.find(b => buttonText(b).includes("确认撤回授权"));
  const cancel = buttons.find(b => buttonText(b).includes("取消"));
  assert.ok(confirm && cancel, "二次确认必须同时提供确认与取消");
  confirm.props.onClick();
  cancel.props.onClick();
  assert.deepEqual(confirmed, ["app-1"]);
  assert.deepEqual(cancelled, [1]);
  const busyNode = element(fixture(), { confirming: true, busy: true });
  const busyConfirm = findButtons(busyNode).find(b => buttonText(b).includes("正在撤回"));
  assert.equal(busyConfirm.props.disabled, true, "撤回请求进行中必须禁用确认按钮");
});


test("reply presentation uses the actual replied event and preserves legacy missing metadata",()=>{
 const html=renderCard(fixture({status:"replied",replyKind:"continue",replyText:"原始回复",events:[{type:"submitted",at:"2020-01-01T00:00:00Z"},{type:"replied",at:"2026-10-31T01:02:03Z"}]}));
 const reply = /<blockquote[^>]*>[\s\S]*?<\/blockquote>/.exec(html)[0];
 assert.match(reply,/继续沟通/);assert.match(reply,/原始回复/);assert.match(reply,/<time[^>]*dateTime="2026-10-31T01:02:03Z"/i);assert.doesNotMatch(reply,/dateTime="2020/);
 const legacy=renderCard(fixture({status:"replied",replyText:"旧回复原文",replyKind:null,events:[]}));assert.match(legacy,/回复类型未记录/);assert.match(legacy,/回复时间未记录/);assert.match(legacy,/旧回复原文/);assert.doesNotMatch(legacy,/<time/);
});


test("enterprise sent reply uses the same metadata and does not substitute application creation time",async()=>{
 const {default:Reply}=await import("../src/components/ApplicationReply.tsx");
 const item=fixture({status:"replied",replyKind:"interview",replyText:"原始企业回复",events:[{type:"replied",at:"2026-10-31T08:00:00Z"},{type:"replied",at:"invalid"}]});
 const before=JSON.stringify(item);const html=renderToStaticMarkup(React.createElement(Reply,{application:item,sent:true}));
 assert.match(html,/已发送 · /);assert.match(html,/面试邀请/);assert.match(html,/dateTime="2026-10-31T08:00:00Z"/i);assert.match(html,/原始企业回复/);assert.doesNotMatch(html,/2026-10-12/);assert.equal(JSON.stringify(item),before);
});

test("同一投递按真实回执推进多轮，预约开始时间不能当完成或确认时间", () => {
  const item = fixture({workflowVersion: 6});
  const base = { applicationId: item.id, version: 6, createdAt: "2026-10-20T09:00:00Z", startsAt: "2026-10-24T09:00:00Z" };
  const first = { ...base, roundNumber: 1, status: "completed", invitedAt: base.createdAt };
  const second = { ...base, roundNumber: 2, status: "confirmed", invitedAt: "2026-10-21T09:00:00Z", confirmedAt: "2026-10-22T09:00:00Z" };
  const meeting = candidateMeetingProgress([first, second, { ...second, applicationId: "other", roundNumber: 9 }], item.id);
  const stages = list.applicationTimeline(item, meeting);
  assert.deepEqual(stages.map(row => row.key), ["submitted", "viewed", "invitation-1", "completed-1", "invitation-2", "confirmed-2", "replied"]);
  assert.equal(stages[3].at, null);
  assert.equal(stages[5].at, second.confirmedAt);
  const html = renderCard(item, {meeting});
  assert.match(html, /aria-current="step"[^>]*><strong>已确认参加/);
  assert.doesNotMatch(html, /第 2 轮已完成|第 9 轮|2026-10-24/);
  for (const invalid of [{ ...meeting, applicationId:"another" }, { ...meeting, version: 5 }]) {
    assert.equal(list.applicationTimeline(item, invalid).length, 3);
  }
  assert.match(renderCard(item, {meeting: candidateMeetingProgress([first],item.id)}), /等待企业反馈/);
});

test("未进入面试和撤回保持各自结果与授权记录，撤回必须先展开更多操作", () => {
  const item = fixture({ sharedMaterialIds: ["p1","r1"], canDownloadResume: true, consentAt: "2026-10-12T08:00:00Z",
    finalResult: { kind: "closed_without_interview", at: "2026-10-13T08:00:00Z", message: "谢谢来信" } });
  const html = renderCard(item);
  assert.match(html, /未进入面试 · 已结束.*谢谢来信/s);
  assert.doesNotMatch(html, /已确认参加|面试已完成/);
  assert.match(html, /投递时授权了 2 份材料.*企业可下载当时授权的简历/s);
  assert.match(html, /<details[^>]*><summary>更多操作<\/summary><button[^>]+>撤回授权/);
  const withdrawn = renderCard({...item,status:"withdrawn"});
  assert.match(withdrawn, /企业已无法查看或下载/);
  assert.doesNotMatch(withdrawn, /更多操作|企业可下载当时授权/);
});
