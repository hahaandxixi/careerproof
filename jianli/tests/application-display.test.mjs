// 传智杯44：投递展示口径回归。状态/回复/下一动作文案集中且不以查看下载推断录用。
import test from "node:test";
import assert from "node:assert/strict";
import {
  APPLICATION_STATUS_TEXT,
  latestApplicationAction,
  RESULT_LABELS,
  applicationStatusText,
  applicationReplyText,
  applicationNextAction,
} from "../src/lib/application-display.ts";

test("工作台按结果和回复时间选取待办，早前回复不会取代招聘结果", () => {
  const final = {status:"replied", replyText:"继续沟通", finalResult:{kind:"declined", at:"2026-12-14T23:10:00Z"}};
  const reply = {status:"replied", replyText:"预沟通", events:[{type:"replied", at:"2026-12-14T21:00:00Z"}]};
  const items = Object.freeze([reply, {...final,status:"withdrawn"}, final]);
  assert.equal(latestApplicationAction(items), final);
  assert.equal(RESULT_LABELS[latestApplicationAction(items).finalResult.kind], "面试未通过");
  assert.equal(latestApplicationAction([{...final, finalResult:{kind:"passed",at:"bad"}}, reply]), reply);
  assert.equal(latestApplicationAction([{...final, status:"withdrawn"}]), undefined);
  const noInterview = {status:"viewed", finalResult:{kind:"closed_without_interview", at:"2026-12-15T00:00:00Z"}};
  assert.equal(latestApplicationAction([...items, noInterview]), noInterview);
});

test("五种投递状态都有确定的状态文案", () => {
  assert.deepEqual(Object.keys(APPLICATION_STATUS_TEXT).sort(), ["downloaded", "replied", "submitted", "viewed", "withdrawn"]);
  for (const status of Object.keys(APPLICATION_STATUS_TEXT)) assert.ok(applicationStatusText(status).length > 0);
});

test("未知状态原样显示，下一步只建议刷新，不臆造进展", () => {
  assert.equal(applicationStatusText("mystery"), "mystery");
  assert.equal(applicationNextAction("mystery"), "刷新投递状态获取最新进展。");
});

test("企业回复类型保留三类映射", () => {
  assert.equal(applicationReplyText("interview"), "面试邀请");
  assert.equal(applicationReplyText("continue"), "继续沟通");
  assert.equal(applicationReplyText("declined"), "暂不推进");
});

test("查看/下载状态只描述已发生事件，下一步等待回复且不推断录用", () => {
  assert.equal(applicationStatusText("viewed"), "企业已查看");
  assert.equal(applicationStatusText("downloaded"), "简历下载已交付");
  for (const status of ["viewed", "downloaded"]) {
    const next = applicationNextAction(status);
    assert.match(next, /等待企业回复/);
    assert.doesNotMatch(next, /不代表通过筛选/);
    assert.doesNotMatch(next, /录用概率|有望通过|即将进入面试|已录用/);
  }
});

test("每种已知状态都有非空的下一步动作", () => {
  for (const status of Object.keys(APPLICATION_STATUS_TEXT)) assert.ok(applicationNextAction(status).length > 0);
});
