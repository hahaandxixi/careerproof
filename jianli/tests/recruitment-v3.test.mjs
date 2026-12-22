import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transform } from "sucrase";
import * as desk from "../src/lib/recruitment.ts";
import * as notifications from "../src/lib/notification-session.ts";

function load(name, bindings) {
  const src = readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  const { code } = transform(src, { transforms: ["typescript", "imports"] });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(bindings, key), key);
    return bindings[key];
  }, mod, mod.exports);
  return mod.exports;
}
const nav = load("site-navigation", { "./notification-session": notifications });
const entry = {
  applicationId: "a", candidateId: "s", jobId: "j", version: 1, name: "张桐",
  jobTitle: "研发", reviewed: true, replyKind: null, replyText: null, rounds: [], archived: false,
};

test("HR navigation separates the new queue from legacy recruitment steps and keeps deep links", () => {
  const recruitmentLinks = menu => menu.groups.flatMap(g => g.links).filter(item => item.href.startsWith("/recruitment"));
  const list = role => recruitmentLinks(nav.siteNavigation("enterprise", nav.enterpriseAccess([{ role }])));
  assert.deepEqual(recruitmentLinks(nav.siteNavigation("student")), []);
  assert.deepEqual(list("owner"), []);
  assert.deepEqual(list("reviewer"), []);
  const hrLinks = list("hr");
  assert.deepEqual(hrLinks.map(item => item.href), [
    "/recruitment",
    "/recruitment?queue=all#schedule",
    "/recruitment#score",
    "/recruitment#results",
    "/recruitment#archive",
  ]);
  const queueLink = hrLinks[0];
  assert.equal(queueLink.label, "候选人");
  assert.equal(nav.currentSiteHref("/recruitment", new URLSearchParams(), "#preview"), queueLink.href);
  assert.equal(nav.currentSiteHref("/recruitment", new URLSearchParams(), ""), queueLink.href);
  const legacyLinks = hrLinks.filter(item => item.href.includes("#"));
  assert.equal(legacyLinks.length, 4);
  assert.equal(desk.recruitmentStep("#feedback"), "feedback");
  assert.equal(nav.currentSiteHref("/recruitment", new URLSearchParams(), "#feedback"), "/recruitment#results");
  for (const { label, href } of legacyLinks) {
    const hash = href.slice(href.indexOf("#"));
    assert.equal(desk.recruitmentSteps[desk.recruitmentStep(hash)], label);
    assert.equal(nav.currentSiteHref("/recruitment", new URLSearchParams(), hash), href);
  }
  assert.equal(desk.recruitmentStep("#schedule"), "schedule");
  assert.equal(desk.recruitmentSteps[desk.recruitmentStep("#schedule")], "面试预约");
  assert.equal(desk.recruitmentStep("#score"), "score");
  assert.equal(desk.recruitmentSteps[desk.recruitmentStep("#score")], "面试评分");
  assert.equal(desk.recruitmentStep("#constructor"), "preview");
  assert.equal(nav.currentSiteHref("/applications", new URLSearchParams("page=2"), ""), notifications.TRACKING_HREF);
  assert.equal(nav.currentSiteHref("/jobs/j/applications", new URLSearchParams(), ""), "/jobs/mine");
});

test("scores are never invented for a missing, cancelled, incomplete or draft round", () => {
  const ids = new Set(["a"]);
  for (const status of ["pending","draft","cancelled","submitted"]) {
    const round = { roundNumber: 1, status, scores: [87,1,null,3] };
    const [row] = desk.comparisonRows([{ ...entry, rounds: [round] }],ids,1);
    assert.equal(row.scores, null);
  }
  const [missing] = desk.comparisonRows([entry],ids,3);
  assert.equal(missing.status,"not_scheduled");
  assert.equal(missing.scores,null);
  assert.deepEqual(desk.comparisonRows([entry],new Set(),1),[]);
  assert.deepEqual(desk.readScores(["0","100","", "12"], false).scores,[0,100,null,12]);
  for (const invalid of ["-1", "101", "0.9", ""]) {
    assert.ok(desk.readScores(["0","50","100",invalid],true).error);
  }
});

test("two applications from one person retain separate rounds, scores and archive state", () => {
  const round = { roundNumber: 1, status: "submitted", scores: [0,1,2,100] };
  const one = { ...entry, rounds: [round] };
  const other = { ...entry, jobId:"j2",applicationId:"b",rounds:[{...round,status:"draft"}] };
  const selected = new Set(["a","b"]);
  const [first, second] = desk.comparisonRows([one,other],selected,1);
  assert.deepEqual(first.scores,round.scores);
  assert.equal(second.scores,null);
  assert.equal(desk.editableRound(one),2);
  assert.equal(desk.editableRound(other),1);
  assert.equal(desk.readyToArchive(one),false);
  assert.equal(desk.readyToArchive({ ...one, replyKind:"continue" }),true);
  assert.equal(desk.readyToArchive({ ...other, replyKind:"continue" }),false);
  assert.equal(desk.editableRound({ ...one, archived:true }),null);
  assert.deepEqual(desk.filterEntries([one,other], "j2", "张"),[other]);
});

test("归档只引导到当前缺项，取消轮次不用评分，零分是有效分数", () => {
  const submitted = { status: "submitted", scores: [0, 0, 0, 0] };
  const cancelled = { status: "cancelled", scores: null };
  const cases = [
    [[], null, "schedule"],
    [[cancelled], "continue", "schedule"],
    [[submitted, cancelled], null, "feedback"],
    [[cancelled, submitted], "", "feedback"],
    [[submitted, cancelled], "continue", "ready"],
    [[submitted, { status: "draft" }], "continue", "score"],
    [[{ status: "pending" }], null, "score"],
    [[submitted, { status: "unknown" }], "continue", "invalid"],
  ];
  for (const [rounds, replyKind, expected] of cases) {
    const item = { ...entry, rounds, replyKind };
    assert.equal(desk.archiveStep(item), expected);
    assert.equal(desk.readyToArchive(item), expected === "ready");
    assert.equal(desk.archiveStep({ ...item, archived: true }), "archived");
  }
});

test("异常的已提交记录阻止归档，也不能引导回评分页修改", () => {
  for (const scores of [null, [80, 90], [80, null, 70, 60], [101, 80, 70, 60], [80, 80.5, 70, 60]]) {
    const rounds = [{ status: "pending" }, { status: "submitted", scores }];
    assert.equal(desk.archiveStep({ ...entry, rounds }), "invalid");
  }
});

test("a stale role or mismatched application can never become another candidate's report", async () => {
  const replies = [];
  let role = "owner";
  let current = entry;
  const session = { assertCurrent() {}, async confirmLiveSession() {} };
  const client = {
    bindApiSession: () => session, ApiError: Error,
    request: async (url, init) => {
      replies.push([url,init]);
      return url.startsWith("/recruitment") ? { items: [current] } : { ...entry, version: 3 };
    },
    api: {
      listEnterprises: async () => [{ role }],
      openApplication: async () => ({ ...entry, id: "unexpected" }),
      replyApplication: async () => {
        current = { ...entry, version:2, replyKind:"continue",replyText:"回复内容" };
        return { ...current, id:"a", status:"replied", workflowVersion:2, transferredToHr:true };
      },
    },
  };
  const api = load("recruitment-api", { "./api/client": client, "./recruitment": desk });
  assert.equal(await api.readRecruitment("user"), null);
  assert.equal(replies.length, 0);
  role = "hr";
  assert.equal((await api.readRecruitment("user"))[0].applicationId, "a");
  await assert.rejects(api.updateRecruitment("user",entry,{kind:"view"}), /授权已变更/);
  await assert.rejects(api.updateRecruitment("user",entry,{kind:"export"}), /授权已变更/);
  const sent = await api.updateRecruitment("user",entry,{kind:"reply",replyKind:"continue",text:"回复内容"});
  await api.updateRecruitment("user",sent.entry,{kind:"archive"});
  const [url, init] = replies.at(-1);
  assert.equal(url, "/applications/a/archive");
  assert.deepEqual(JSON.parse(init.body), {version:2});
});

test("HR 报告和回复后以最新授权名单替换轮次与归档状态，禁止混用旧分数和新版本", async () => {
  const old = { ...entry, rounds: [{roundNumber:1, status:"draft", scores:[87,null,null,null]}] };
  const fresh = { ...entry, version:5, rounds:[{roundNumber:1, status:"cancelled", scores:null}] };
  let rows = [fresh], sent = 0;
  const result = { ...entry, id:entry.applicationId, status:"viewed", workflowVersion:4, transferredToHr:true };
  const client = {
    bindApiSession: () => ({assertCurrent(){}, async confirmLiveSession(){}}),
    ApiError: Error,
    request: async (path, init) => {
      assert.equal(path,"/recruitment");
      assert.equal(init.cache,"no-store");
      assert.ok(init.signal instanceof AbortSignal);
      return {items:rows};
    },
    api: {
      listEnterprises: async () => [{ role:"hr" }],
      openApplication: async () => result,
      replyApplication: async () => { sent++; return {...result, status:"replied", replyKind:"continue", replyText:"已核对"}; },
    },
  };
  const api = load("recruitment-api", {"./api/client":client, "./recruitment":desk});
  const opened = await api.updateRecruitment("user",old,{kind:"view"});
  assert.deepEqual(opened.entry,fresh);
  assert.deepEqual(opened.roster,[fresh]);
  const archived = { ...fresh, version:6, replyKind:"continue",replyText:"已核对", archived:true };
  rows = [archived];
  const reply = {kind:"reply",replyKind:"continue",text:"已核对"};
  assert.deepEqual((await api.updateRecruitment("user",old,reply)).entry,archived);
  assert.equal(sent,1);
  for (rows of [[], [old], [{...fresh,candidateId:"other"}], [{...fresh,jobId:"other"}]]) {
    await assert.rejects(api.updateRecruitment("user",old,{kind:"view"}), api.RecruitmentRefreshError);
  }
  rows = [];
  await assert.rejects(api.updateRecruitment("user",old,reply), /站内回复已发送.*无需再次发送/);
  assert.equal(sent,2,"回读失败不得自动重发");
});

test("appointments validate dates, local times and location before sending to the server", () => {
  const fixed = new Date(2030, 1, 1, 11, 0).getTime();
  assert.ok(desk.readAppointment("2030-02-01","11:00","会议室",fixed).error);
  assert.ok(desk.readAppointment("2030-02-30","12:00","会议室",fixed).error);
  assert.ok(desk.readAppointment("2030-02-02","12:00"," ",fixed).error);
  assert.deepEqual(desk.readAppointment("2030-02-02","12:00","  A 厅  ",fixed),{
    startsAt:new Date(2030,1,2,12,0).toISOString(),location:"A 厅",
  });
});
