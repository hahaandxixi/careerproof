import assert from "node:assert/strict";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
function load(file, deps = {}) {
  const src = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(src, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    if (Object.hasOwn(deps, key)) return deps[key];
    if (key === "react" || key === "react/jsx-runtime") return require(key);
    if (key.endsWith(".module.css")) return {};
    throw new Error("Unexpected dependency: " + key);
  }, mod, mod.exports);
  return mod.exports;
}
const desk = load("lib/recruitment.ts", { "./demo-display-identity.js": identity, "./interview-rounds.ts": interviewRounds });
const labels = load("lib/application-display.ts");
const resultEditor = load("components/RecruitmentDeskFinalResult.tsx", { "@/lib/recruitment": desk });
const ratings = load("components/InterviewRatings.tsx", {
  "@/lib/scheduling": {}, "@/lib/interview-rounds": interviewRounds, "@/lib/recruitment": desk,
});
const { default: Panels, scheduleAction, RoundPicker } = load("components/RecruitmentDeskPanels.tsx", {
  "@/lib/scheduling": {},
  "@/lib/interview-rounds": interviewRounds,
  "@/lib/recruitment": desk,
  "@/lib/recruitment-review": load("lib/recruitment-review.ts", { "./recruitment": desk }),
  "@/lib/application-display": labels,
  "./InterviewRatings": ratings,
  "./TechnicalReview.module.css": {}, "./RoundReport": {__esModule:true,default:()=>null}, "./ResumePortrait": {}, "./ApplicationFixedReport": {},
  "./ApplicationReply": load("components/ApplicationReply.tsx", { "@/lib/application-display": labels }),
  "./RecruitmentDeskFinalResult": resultEditor,
});

const entry = {
  applicationId: "private-application", candidateId: "private-user", jobId: "private-job",
  version: 27, name: "江辰", jobTitle: "开发工程师", reviewed: true, replyKind: null,
  replyText: null, finalResult: null, archived: false, rounds: [],
};
const at = "2026-12-15T01:00:00+00:00";
const submitted = { roundNumber: 1, status: "submitted", scores: [0, 89, 90, 100], startsAt: at, location: "会议室" };
const cancelled = { roundNumber: 2, status: "cancelled", scores: null, startsAt: "", location: "" };
const closed = { kind: "closed_without_interview", at };
const passed = { kind: "passed", at };
const render = (step, item, busy = false) =>
  renderToStaticMarkup(React.createElement(Panels, { entry: item, step, application: null, busy, act() {} }));

const both = { ...submitted, scores:null, ratings:{
  technical:{status:"submitted", axes:[{label:"SQL"}], scores:[80], note:"内部技术评价"},
  hr:{status:"submitted", axes:desk.hrLabels.map(label=>({label})), levels:["优秀","正常","良好","正常"],note:"内部HR评价"},
}};
const team = { ...entry, teamReview:true, stage:"feedback", rounds:[both] };

test("画像分项图只展示双方交齐后的对应评语，长评语可展开，完整报告不截断", () => {
  const { InterviewChart } = load("components/RoundReport.tsx", {
    "@/lib/api/client": {}, "@/lib/recruitment": desk, "react-dom": {},
  });
  const chart = (ratings, compact = true) =>
    renderToStaticMarkup(React.createElement(InterviewChart, {ratings, compact}));
  for (const role of ["technical", "hr"]) {
    for (const status of ["draft", "pending"]) {
      assert.equal(chart({...both.ratings, [role]: {...both.ratings[role], status}}), "");
    }
  }
  const html = chart(both.ratings);
  assert.match(html, /用人部门 · 专业能力.*SQL.*80.*内部技术评价.*HR · 综合素质.*优秀.*内部HR评价/);
  assert.doesNotMatch(html, /AI 生成|展开评语/);
  const long = {...both.ratings, technical:{...both.ratings.technical, note:"SQL".repeat(50)+"末尾核对"}};
  assert.match(chart(long), /SQL.*aria-expanded="false".*展开评语.*内部HR评价/);
  assert.doesNotMatch(chart(long), /末尾核对/);
  assert.match(chart(long, false), /末尾核对/);
  assert.doesNotMatch(chart(long, false), /展开评语/);
});

test("两种投递只有逐轮确认后才能发送，直达未确认轮次", () => {
  const Report = load("components/RoundReport.tsx", {
    "@/lib/api/client": {}, "@/lib/recruitment": desk, "react-dom": {},
  }).default;
  for (const directResume of [false,true]) {
    const first = {...both,interviewReport:{comment:"已审核",confirmedAt:at}};
    const last = {...both,roundNumber:2};
    const item = {...team,directResume,reviewDecision:"passed",rounds:[first,last]};
    assert.deepEqual(desk.finalResultOptions(item), []);
    assert.match(render("feedback", item), /disabled=""[^>]*>预览并发送结果/);
    const report = renderToStaticMarkup(React.createElement(Report, {entry:item,busy:false}));
    assert.match(report,/去确认面试报告 · 第 2 轮/);
    assert.deepEqual(desk.finalResultOptions({...item,rounds:[first,{...first,roundNumber:2}]}),
      ["passed","declined"]);
    assert.deepEqual(desk.finalResultOptions({...item,rounds:[cancelled],reviewDecision:null}),
      ["closed_without_interview"]);
  }
});

test("团队双评后等待部门建议，HR 核对报告后可独立决定，也不能用旧回复替代最终结果归档", () => {
  const waiting = {...team,replyKind:"continue",replyText:"此前发送的提醒"};
  assert.deepEqual(desk.finalResultOptions(waiting), []);
  assert.equal(desk.readyToArchive(waiting), false);
  const html = render("feedback", waiting);
  assert.match(html, /等待用人部门提交面试意见/);
  assert.match(html, /此前发送的提醒/);
  assert.doesNotMatch(html, /发送站内回复|确认归档|textarea/);
  assert.match(html, /disabled=""[^>]*>预览并发送结果/);
  for (const decision of ["passed","declined"]) {
    const ready = {...waiting, reviewDecision:decision};
    assert.deepEqual(desk.finalResultOptions(ready), []);
    assert.deepEqual(desk.finalResultOptions({...ready,rounds:[both,cancelled]}),[]);
    assert.deepEqual(desk.finalResultOptions({...ready,rounds:[submitted]}),[]);
    assert.deepEqual(desk.finalResultOptions({...ready,stage:"arrange"}),[]);
    assert.deepEqual(desk.finalResultOptions({...ready,managedByAnotherHr:true}),[]);
    assert.match(render("feedback", ready), /disabled=""[^>]*>预览并发送结果/);
    assert.doesNotMatch(render("feedback", ready), /type="radio"|确认发送站内回复/);
    const confirmed = {...ready,rounds:[{...both,interviewReport:{confirmedAt:at}}]};
    assert.deepEqual(desk.finalResultOptions({...ready,directResume:true}),[]);
    assert.deepEqual(desk.finalResultOptions(confirmed),["passed","declined"]);
    assert.match(render("feedback",confirmed),/用人部门意见.*选择最终结果.*面试通过.*面试未通过/s);
    assert.doesNotMatch(render("feedback",confirmed),/checked=""|预览并发送结果/);
    assert.equal(desk.readyToArchive({...ready, finalResult:{kind:decision,at}}), true);
  }
});

test("未面试时仅直接意见或取消后可结案，已提交过双评的轮次不能绕过意见", () => {
  const direct = {...entry, teamReview:true};
  assert.deepEqual(desk.finalResultOptions(direct), []);
  assert.deepEqual(desk.finalResultOptions({...direct,stage:"verify"}), []);
  for (const extras of [{reviewDecision:closed.kind},{rounds:[cancelled]},{stage:"feedback"}]) {
    assert.deepEqual(desk.finalResultOptions({...direct,...extras}),[closed.kind]);
  }
  assert.deepEqual(desk.finalResultOptions({...team,rounds:[both,cancelled]}),[]);
  assert.deepEqual(desk.finalResultOptions({...team,rounds:[both,cancelled],reviewDecision:closed.kind}),[]);
  assert.deepEqual(desk.finalResultOptions({...direct,rounds:[cancelled],stage:"arrange"}),[]);
});

test("团队结果和留言一次预览，取消保留正文，拒绝超长，换投递版本清空", t => {
  const old=globalThis.window, prompts=[], actions=[];
  globalThis.window={confirm:message=>{prompts.push(message);return prompts.length===2;}};
  t.after(()=>{if(old)globalThis.window=old;else delete globalThis.window;});
  let key, index, values=[];
  const editor=load("components/RecruitmentDeskFinalResult.tsx",{
    "@/lib/recruitment":desk, react:{useId:()=>"result",useState(initial){
      const i=index++;if(!(i in values))values[i]=initial;
      return [values[i],value=>{values[i]=value;}];
    }},
  }).default;
  const draw=(extra={})=>{
    const result=editor({entry:{...team,rounds:[{...both,interviewReport:{confirmedAt:at}}],reviewDecision:"declined",...extra},busy:false,act:async action=>actions.push(action)});
    const option=React.Children.toArray(result.props.children).find(child=>typeof child.type==="function");
    if(option.key!==key){values=[];key=option.key;}
    index=0;
    const controls={};
    function visit(node){React.Children.forEach(node,el=>{
      if(!React.isValidElement(el)) return;
      if(typeof el.type==="string")controls[el.type]=el.props;
      visit(el.props.children);
    });}
    visit(option.type(option.props));
    return controls;
  };
  draw().input.onChange();
  draw().input.onChange({target:{checked:true}});
  draw().textarea.onChange({target:{value:"文".repeat(501)}});
  assert.equal(draw().button.disabled,true);
  draw().button.onClick();
  assert.equal(prompts.length,0);
  draw().textarea.onChange({target:{value:"  感谢沟通\n祝顺利  "}});
  draw().input.onChange({target:{checked:true}});
  draw().button.onClick();
  assert.equal(actions.length,0);
  assert.equal(draw().textarea.value,"  感谢沟通\n祝顺利  ");
  draw().input.onChange({target:{checked:true}});
  draw().button.onClick();
  assert.match(prompts[0], /江辰.*开发工程师.*面试未通过.*感谢沟通\n祝顺利/s);
  assert.doesNotMatch(prompts[0], /内部技术评价|内部HR评价/);
  assert.deepEqual(actions,[{kind:"result",resultKind:"declined",message:"感谢沟通\n祝顺利",confirmed:true}]);
  assert.equal(draw({version:28}).textarea,undefined);
});

test("结果留言限 500 字，明确核对返回内容；反馈认领只送版本并验证负责人回执", async () => {
  const requests=[];
  const session={assertCurrent(){}};
  const assigned={...team,rounds:[{...both,interviewReport:{confirmedAt:at}}],reviewDecision:"passed",version:28};
  let result=assigned;
  const client={bindApiSession:()=>session,ApiError:Error,request:async(...args)=>{requests.push(args);return result;}};
  const api=load("lib/recruitment-api.ts",{"./api/client":client,"./recruitment":desk});
  const claim={kind:"claim-feedback"};
  const masked=desk.displayEntry({...team,reviewDecision:"passed",managedByAnotherHr:true,awaitingHrClaim:true});
  assert.equal(masked.reviewDecision, undefined);
  for(const changed of [{archived:true},{stage:"verify"},{awaitingHrClaim:false},{managedByAnotherHr:false}]){
    await assert.rejects(api.updateRecruitment("hr",{...masked,...changed},claim),/授权已变更/);
  }
  assert.equal(requests.length,0);
  const owned=(await api.updateRecruitment("hr",masked,claim)).entry;
  assert.equal(owned.reviewDecision,"passed");
  assert.equal(requests[0][0],"/applications/private-application/claim-feedback");
  assert.deepEqual(JSON.parse(requests[0][1].body),{version:27});
  for(const changed of [{applicationId:"other"},{managedByAnotherHr:true},{awaitingHrClaim:true},{candidateId:""},{version:27},{archived:true}]){
    result={...assigned,...changed};
    await assert.rejects(api.updateRecruitment("hr",masked,claim),api.RecruitmentRefreshError);
  }
  const send=(extra={})=>api.updateRecruitment("hr",owned,{kind:"result",confirmed:true,resultKind:"passed",...extra});
  assert.deepEqual(desk.finalResultOptions(owned),["passed","declined"]);
  await assert.rejects(send({message:"文".repeat(501)}),/500/);
  await assert.rejects(api.updateRecruitment("hr",owned,{kind:"archive"}),/先发送/);
  const message="文".repeat(500);
  result={...owned,version:29,finalResult:{...passed,message}};
  assert.equal((await send({message:"  "+message+" "})).entry.finalResult.message,message);
  assert.deepEqual(JSON.parse(requests.at(-1)[1].body),{version:28,kind:"passed",confirmed:true,message});
  result={...result,finalResult:passed};
  await assert.rejects(send({message}),api.RecruitmentRefreshError);
});

test("HR 评分仅在面试开始且双方尚未确认完成时，提供同一投递的未出席处理入口", () => {
  const pending={status:"pending"};
  const meeting={id:"m",status:"confirmed",startsAt:at,applicationId:entry.applicationId,
    ratings:{hr:pending,technical:pending}};
  let current=meeting;
  const view=load("components/RecruitmentDeskPanels.tsx",{
    "@/lib/scheduling":{},"@/lib/interview-rounds":interviewRounds,"@/lib/recruitment":desk,
    "@/lib/recruitment-review":{},"@/lib/application-display":labels,
    "./InterviewRatings":{__esModule:true,default:()=>null,useMeetings:()=>({rows:[current],current})},
    "./TechnicalReview.module.css": {}, "./RoundReport": {__esModule:true,default:()=>null}, "./ResumePortrait": {}, "./ApplicationFixedReport":{},"./ApplicationReply":{},"./RecruitmentDeskFinalResult":resultEditor,
  }).default;
  const body=()=>renderToStaticMarkup(React.createElement(view,{entry:{...entry,teamReview:true},step:"score",busy:false}));
  assert.match(body(),/href="\/recruitment\?applicationId=private-application#schedule".*未出席/);
  const finished = { ...pending, interviewFinished: true };
  for (const extra of [{startsAt:"2099-01-01"},{ratings:{hr:pending,technical:{status:"submitted"}}},{ratings:{technical:pending,hr:{status:"submitted"}}},
    {ratings:{hr:finished,technical:pending}},{ratings:{hr:pending,technical:finished}}]) {
    current={...meeting,...extra};
    assert.doesNotMatch(body(),/未出席/);
  }
});

test("其他 HR 负责的记录不保留历史评分，不能对比、导出或显示面板", () => {
  const hidden = {
    ...entry, managedByAnotherHr: true, assignedHrName: "程以宁", archived: true,
    rounds: [submitted], finalResult: passed, replyText: "私密评价",
  };
  const progress = desk.displayEntry(hidden);
  assert.deepEqual(progress.rounds, []);
  assert.equal(progress.replyText, null);
  assert.equal(progress.finalResult, undefined);
  assert.equal(progress.candidateId, "");
  assert.notEqual(progress.name, hidden.name);
  assert.equal(desk.displayEntry({ ...hidden, candidateId: "", name: "江**" }).name, "江**");
  assert.equal(desk.canExportScores(hidden), false);
  assert.deepEqual(desk.comparisonRows([hidden], new Set([hidden.applicationId]), 1), []);
  for (const archived of [true, false]) {
    for (const step of ["preview", "schedule", "score", "archive", "feedback"]) {
      assert.equal(render(step, { ...hidden, archived }), "");
    }
  }
});

test("HR 面试结果只显示一份页内对比，保留选人和轮次切换", () => {
  const { default: Results } = load("components/RecruitmentDeskResults.tsx", {
    "@/lib/recruitment": desk,
    "./RecruitmentDeskPanels": { RoundPicker },
    "@/components/InterviewComparison": load("components/InterviewComparison.tsx", {
      "@/lib/recruitment": desk,
      "./InterviewRatings": ratings,
      "./InterviewRoundSummary": load("components/InterviewRoundSummary.tsx", { "@/lib/recruitment": desk }),
    }),
  });
  const html = renderToStaticMarkup(React.createElement(Results, {
    entries: [{ ...entry, rounds: [submitted, cancelled] }],
  }));
  const other = { ...entry, applicationId: "b", name: "不应出现", managedByAnotherHr: true, rounds: [cancelled] };
  const mixed = renderToStaticMarkup(React.createElement(Results, {
    entries: [other, { ...entry, rounds: [submitted] }], onSelect() {},
  }));
  assert.match(mixed, /江辰/);
  assert.doesNotMatch(mixed, /不应出现|第 2 轮|对比其他投递/);
  const empty = renderToStaticMarkup(React.createElement(Results, { entries: [other] }));
  assert.match(empty, /查看团队进度/);
  assert.doesNotMatch(empty, /不应出现|单人面试结果|对比其他投递/);
  assert.match(html, /第 1 轮<\/button>.*第 2 轮<\/button>/s);
  assert.match(html, /<details [^>]*aria-label="单人面试结果"><summary>内部评估 · 仅企业可见<\/summary>/);
  assert.doesNotMatch(html, /<details [^>]*open[^>]*aria-label="单人面试结果"/);
  assert.doesNotMatch(html, /对比|已选 1 份/);
  assert.equal(html.match(/<table\b/g)?.length, 1);
  assert.match(html, /<table\b.*江辰.*开发工程师/s);
  assert.doesNotMatch(html, /<dialog\b|深色演示|面试结果演示|退出演示/);
});

test("HR 面试之后收起约面入口，有新的轮次或改期请求才提供对应操作", () => {
  const team = { ...entry, teamReview: true };
  const request = { applicationId: entry.applicationId, jobId: entry.jobId, status: "claimed", roundNumber: 1 };
  assert.equal(scheduleAction(team), null);
  assert.equal(scheduleAction(team, [request]), "处理约面");
  for (const status of ["pending", "draft", "submitted"]) {
    const current = { ...team, rounds: [{ ...submitted, status }] };
    assert.doesNotMatch(render("preview", current), /#schedule|查看约面请求/);
    assert.equal(scheduleAction(current, [request]), null, "旧请求无效");
  }
  const scored = { ...team, rounds: [submitted] };
  assert.match(render("preview", scored), /面试结果/);
  assert.equal(scheduleAction(scored, [{ ...request, roundNumber: 2 }]), "处理约面");
  assert.equal(scheduleAction(scored, [{ ...request, roundNumber: 2, applicationId: "other" }]), null);
  assert.equal(scheduleAction({ ...team, finalResult: passed }, [request]), null);
  assert.equal(scheduleAction({ ...team, archived: true }, [request]), null);
  assert.equal(scheduleAction({ ...team, rounds: [{ ...submitted, status: "pending" }] },
    [{ ...request, status: "reschedule" }]), "处理改期");
  assert.match(render("preview", { ...entry, rounds: [submitted] }), /预约下一轮/);
});

test("候选人详情跟随待反馈阶段，已发回复、已确认结果、已归档使用不同入口", () => {
  const item = { ...entry, stage: "feedback", teamReview: true, rounds: [submitted], replyKind: null };
  assert.match(render("preview", item), /href="#feedback">处理反馈/);
  assert.match(render("preview", { ...item, replyKind: "custom" }), /href="#feedback">确认最终结果/);
  assert.match(render("preview", { ...item, finalResult: passed }), /href="\/recruitment\?applicationId=private-application#archive">核对归档/);
  for (const variant of [{ archived: true }, { stage: "arrange" }, { stage: "rate" }]) {
    assert.doesNotMatch(render("preview", { ...item, ...variant }), /href="[^"]*#(?:feedback|archive)"/);
  }
});

test("HR 从候选人详情打开本人约面或结果，未到时间显示待面试", () => {
  const pending = { ...submitted, status: "pending", startsAt: "2099-01-01T08:00:00Z", scores: null };
  const item = { ...entry, teamReview: true, applicationId: "app-2", rounds: [pending] };
  const html = render("preview", item);
  assert.ok(html.includes('href="/recruitment?applicationId=app-2#schedule"'));
  assert.ok(!html.includes('href="/recruitment?applicationId=app-2#results"'));
  assert.doesNotMatch(html, /已面试|已完成 0 轮/);
  const second = render("preview", { ...item, rounds: [submitted, { ...pending, roundNumber: 2 }] });
  assert.ok(second.includes('href="/recruitment?applicationId=app-2#results"'));
  assert.match(second, /已完成 1 轮.*一面.*已提交.*二面.*待面试/s);
  assert.match(render("preview", { ...item, archived: true, rounds: [submitted, { ...submitted, roundNumber: 2 }] }), /已完成 2 轮/);
  assert.match(html, /待面试/);
  assert.doesNotMatch(html, /待评分/);
  const start = Date.parse(pending.startsAt);
  assert.equal(scheduleAction(item, [], start - 1), "查看面试安排");
  assert.equal(scheduleAction(item, [], start), null);
  assert.equal(interviewRounds.roundLabel(pending, start), "待评分");
});

test("已提前评分时说明归档后果，避免引导到暂不可用的结果操作", () => {
  const item = { ...entry, rounds: [submitted], replyKind: "continue", replyText: "已收到" };
  const early = render("archive", { ...item, awaitingInterviewStart: true });
  assert.match(early, /有已评分的面试尚未开始.*归档将无法补发结果/s);
  assert.doesNotMatch(early, /先确认最终结果/);
  assert.match(early, /确认归档/);
  assert.match(render("archive", { ...item, awaitingInterviewStart: false }), /先确认最终结果/);
  const pending = { ...submitted, status: "pending", scores: null };
  assert.match(render("score", { ...entry, rounds: [pending] }), /建议先保存草稿.*不能改分或改约/s);
});

test("服务端标记预约尚未开始时，已有分数也不能确认结果", () => {
  const future = { ...entry, rounds: [submitted], awaitingInterviewStart: true };
  assert.deepEqual(desk.finalResultOptions(future), []);
  assert.match(render("feedback", future), /未到开始时间/);
  assert.doesNotMatch(render("feedback", future), /type="radio"|确认并发送站内结果/);
});

test("没有轮次和全部取消仅能明确选择未进入面试 · 已结束，不能从早期回复推断", () => {
  for (const rounds of [[], [cancelled]]) {
    const item = { ...entry, rounds, replyKind: "declined", replyText: "请关注后续岗位" };
    assert.deepEqual(desk.finalResultOptions(item), ["closed_without_interview"]);
    assert.equal(desk.readyToArchive(item), false);
    const html = render("feedback", item);
    assert.match(html, /未进入面试 · 已结束/);
    assert.match(html, /暂不推进/);
    assert.match(html, /请关注后续岗位/);
    assert.doesNotMatch(html, /面试通过|面试未通过|checked=""|private-|确认并发送站内结果/);
    assert.match(render("archive", item), /确认不再安排面试/);
    assert.match(render("feedback", item, true), /<fieldset disabled=""/);
  }
});

test("有完整正式评分才展示通过和未通过，待办、草稿和坏数据全部拦截", () => {
  const item = { ...entry, rounds: [submitted, cancelled] };
  assert.deepEqual(desk.finalResultOptions(item), ["passed", "declined"]);
  assert.match(render("feedback", item), /面试通过.*面试未通过/s);
  assert.doesNotMatch(render("feedback", item), /未进入面试 · 已结束|checked=""/);
  for (const status of ["pending", "draft", "unknown", "submitted"]) {
    const blocked = { ...item, rounds: [submitted, { ...submitted, roundNumber: 2, status, scores: null }] };
    assert.deepEqual(desk.finalResultOptions(blocked), []);
    assert.doesNotMatch(render("feedback", blocked), /type="radio"|确认并发送站内结果/);
  }
  assert.deepEqual(desk.finalResultOptions({ ...entry, rounds: [{ ...cancelled, scores: [8] }] }), []);
  assert.deepEqual(desk.finalResultOptions({ ...entry, rounds: [null] }), []);
});

test("确认后只读显示真实时间，不能继续预约和回复，未面试不生成评分导出", () => {
  const item = { ...entry, finalResult: closed };
  assert.deepEqual(desk.finalResultOptions(item), []);
  assert.equal(desk.editableRound(item), null);
  assert.equal(desk.readyToArchive(item), true);
  assert.match(render("feedback", item), /最终结果 · 未进入面试 · 已结束/);
  assert.ok(render("feedback", item).includes(at));
  for (const step of ["feedback", "score", "schedule"]) {
    assert.doesNotMatch(render(step, item), /type="radio"|预约第一轮|保存预约|预览回复|提交评分|textarea/);
  }
  assert.match(render("archive", item), /确认归档/);
  assert.doesNotMatch(render("archive", { ...item, archived: true }), /导出本次评分 CSV/);
  const completed = { ...entry, rounds: [submitted], finalResult: passed };
  assert.equal(desk.readyToArchive(completed), true);
  assert.equal(desk.readyToArchive({ ...completed, finalResult: closed }), false);
  assert.doesNotMatch(render("score", completed), /href="#schedule"/);
  assert.match(render("archive", { ...completed, archived: true }), /导出本次评分 CSV/);
  const legacy = { ...entry, replyKind: "continue", rounds: [submitted] };
  assert.equal(desk.readyToArchive(legacy), true);
  assert.match(render("archive", legacy), /归档后无法再确认最终结果/);
  assert.match(render("feedback", { ...legacy, archived: true }), /未单独确认最终结果/);
});

test("确认最终结果后优先展示结果，保留之前的反馈原文并默认折叠", () => {
  const sent = { ...entry, replyKind: "continue", replyText: "感谢沟通，请留意结果。", rounds: [submitted] };
  for (const archived of [false, true]) {
    const html = render("feedback", { ...sent, archived, finalResult: passed });
    assert.match(html, /最终结果 · 面试通过.*<details[^>]*><summary>查看此前发送的站内回复<\/summary>.*感谢沟通，请留意结果。.*<\/details>/s);
    assert.doesNotMatch(html, /<details[^>]* open|预览回复|确认发送站内回复/);
  }
  const pending = render("feedback", sent);
  assert.match(pending, /感谢沟通，请留意结果。/);
  assert.doesNotMatch(pending, /查看此前发送的站内回复/);
  assert.doesNotMatch(render("feedback", { ...entry, finalResult: closed }), /查看此前发送的站内回复/);
});

test("结果更换后必须重新确认，切换岗位、投递版本后不沿用先前选择", t => {
  const old = globalThis.window;
  const prompts = [];
  globalThis.window = { confirm: text => prompts.push(text) === 2 };
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  const actions = [];
  const cells = [];
  let cursor = 0, lastKey;
  const editor = load("components/RecruitmentDeskFinalResult.tsx", {
    "@/lib/recruitment": desk,
    react: {
      useId: () => "radio-group",
      useState(initial) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = initial;
        return [cells[index], value => { cells[index] = value; }];
      },
    },
  }).default;
  function draw(changes = {}, busy = false) {
    cursor = 0;
    const item = { ...entry, rounds: [submitted], ...changes };
    const view = editor({ entry: item, busy, act: async action => { actions.push(action); } });
    const choice = React.Children.toArray(view.props.children).find(el => typeof el.type === "function");
    if (lastKey !== choice.key) cells.length = 0;
    lastKey = choice.key;
    const controls = {};
    function visit(tree) {
      React.Children.forEach(tree, node => {
        if (!React.isValidElement(node)) return;
        if (node.type === "input") controls[node.props.value || node.props.type] = node.props;
        if (node.type === "button") controls.send = node.props;
        visit(node.props.children);
      });
    }
    visit(choice.type(choice.props));
    return controls;
  }
  const check = () => draw().checkbox.onChange({ target: { checked: true } });
  draw().passed.onChange();
  draw().send.onClick();
  assert.equal(actions.length, 0);
  check();
  assert.equal(draw().send.disabled, false);
  draw().declined.onChange();
  assert.equal(draw().checkbox.checked, false);
  check();
  draw({}, true).send.onClick();
  assert.equal(actions.length, 0);
  draw().send.onClick();
  assert.equal(actions.length, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /确认向[\s\S]+未通过/);
  draw().send.onClick();
  assert.deepEqual(actions, [{ kind: "result", resultKind: "declined", confirmed: true }]);
  assert.equal(draw().send.disabled, true);
  check();
  assert.equal(draw({ version: 28 }).send, undefined);
  draw().passed.onChange();
  check();
  assert.equal(draw({ applicationId: "second-application", jobId: "second-job" }).send, undefined);
  assert.equal(draw().send, undefined);
});

test("确认仅发送本次投递版本、结果和明确确认，拒绝跨投递、错版或无时间回执", async () => {
  let response = { ...entry, version: 28, finalResult: closed };
  const requests = [];
  const session = { assertCurrent() {} };
  const client = {
    bindApiSession: () => session, ApiError: Error,
    request: async (...args) => { requests.push(args); return response; },
  };
  const api = load("lib/recruitment-api.ts", { "./api/client": client, "./recruitment": desk });
  const action = { kind: "result", resultKind: closed.kind, confirmed: true };
  const send = (item = entry, cmd = action) => api.updateRecruitment("actor", item, cmd);
  for (const invalid of [{ ...action, confirmed: 1 }, { ...action, confirmed: false }, { ...action, resultKind: "passed" }]) {
    await assert.rejects(send(entry, invalid), /重新核对/);
  }
  await assert.rejects(send({ ...response, archived: true }, { kind: "export" }), /授权已变更/);
  await assert.rejects(send(response), /已结束/);
  assert.equal(requests.length, 0);
  assert.deepEqual((await send()).entry.finalResult, closed);
  const [path, init, , mode, binding] = requests[0];
  assert.equal(path, "/applications/private-application/result");
  assert.equal(init.method, "POST");
  assert.equal(mode, "json");
  assert.equal(binding, session);
  assert.deepEqual(JSON.parse(init.body), { version: 27, kind: "closed_without_interview", confirmed: true });
  for (const bad of [{ applicationId: "other" }, { jobId: "other" }, { candidateId: "other" },
    { version: 27 }, { finalResult: passed }, { finalResult: null }, { finalResult: { ...closed, at: "bad" } }]) {
    response = { ...entry, version: 28, finalResult: closed, ...bad };
    await assert.rejects(send(), api.RecruitmentRefreshError);
  }
});


test("双方交齐才累计轮数，区分一面待评、单方已交、二面待评和取消", () => {
  const { rosterProgress } = interviewRounds;
  const ratings = (technical, hr) => ({ technical: { status: technical }, hr: { status: hr } });
  const first = { ...submitted, status: "pending", scores: null, ratings: ratings("pending", "pending") };
  const start = Date.parse(first.startsAt);
  assert.equal(rosterProgress([]), "尚未预约");
  assert.equal(rosterProgress([first], start - 1), "一面 · 待面试");
  assert.equal(rosterProgress([first], start), "一面 · 待评分");
  const preview = rounds => render("preview", { ...entry, teamReview: true, rounds });
  assert.match(preview([first]), /一面 · 待确认结束/);
  assert.equal(rosterProgress([{ ...first, ratings: null }], start, true), "一面 · 待确认结束");
  assert.equal(rosterProgress([{ ...first, ratings: null }], start - 1, true), "一面 · 待面试");
  first.ratings.technical.interviewFinished = true;
  assert.match(preview([first]), /一面 · 待评分/);
  delete first.ratings.technical.interviewFinished;
  first.ratings.hr.interviewFinished = true;
  assert.match(preview([first]), /一面 · 待评分/);
  for (const [tech, hr, expected] of [
    ["draft", "draft", "待评分"], ["submitted", "draft", "待 HR 评分"], ["pending", "submitted", "待用人部门评分"],
  ]) {
    const round = { ...first, status: "draft", ratings: ratings(tech, hr) };
    round.ratings.hr.interviewFinished = true;
    assert.equal(rosterProgress([round], start), "一面 · " + expected);
    const html = preview([round]);
    assert.ok(html.includes("一面 · " + expected));
    assert.doesNotMatch(html, /已面试|已完成 \d+ 轮/);
  }
  const done = { ...submitted, ratings: ratings("submitted", "submitted") };
  const oneSide = { ...done, ratings: ratings("submitted", "pending") };
  assert.equal(rosterProgress([oneSide]), "一面 · 待 HR 评分");
  assert.equal(interviewRounds.completedCount([oneSide]), 0);
  // 同岗候选人侧栏只收到轮次与预约状态，不会获取任何人的草稿。
  const publicRound = { roundNumber: 1, startsAt: at, status: "pending" };
  assert.equal(rosterProgress([publicRound], start), "一面 · 待评分");
  assert.equal(rosterProgress([{ ...publicRound, status: "submitted" }]), "已完成 1 轮");
  assert.equal(rosterProgress([done]), "已完成 1 轮");
  assert.equal(rosterProgress([done, done]), "已完成 1 轮");
  assert.equal(rosterProgress([done, { ...first, roundNumber: 2 }], start), "二面 · 待评分 · 已完成 1 轮");
  assert.equal(rosterProgress([done, cancelled]), "二面 · 已取消 · 已完成 1 轮");
  assert.equal(rosterProgress([done, { ...done, roundNumber: 2 }]), "已完成 2 轮");
});
