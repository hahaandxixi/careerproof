import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
import * as interviewRounds from "../src/lib/interview-rounds.ts";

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
const meeting = await import(pathToFileURL(path.join(SRC, "components/CandidateMeeting.tsx")).href);
const { suggestedStart } = await import(pathToFileURL(path.join(SRC, "components/CandidateMeetingReply.tsx")).href);
const appointments = await import(pathToFileURL(path.join(SRC, "components/ApplicationAppointments.tsx")).href);

function fixture(overrides = {}) {
  return {
    id: "req-1", applicationId: "app-1", jobId: "job-1", jobTitle: "前端工程师",
    version: 7, roundNumber: 1, status: "invited", format: "video", durationMin: 45,
    startsAt: "2026-12-20T02:00:00Z", location: "线上会议链接",
    candidateMessage: "请提前十分钟上线", createdAt: "2026-12-19T02:00:00Z",
    invitedAt: "2026-12-19T02:00:00Z", confirmedAt: null,
    candidateName: "秘密候选人", interviewerId: "secret-interviewer", interviewerName: "秘密面试官",
    assigneeHrId: "secret-hr", assigneeName: "秘密负责人", preferredSlots: ["秘密时段"],
    focusEvidenceIds: ["secret-evidence"], focusLabels: ["秘密重点"], internalNote: "秘密内部备注",
    urgent: true, feedback: "秘密反馈", claimedAt: null, overdue: true, scores: [987],
    ...overrides,
  };
}

test("当前投递在邀请、更新及取消后刷新，别人的或未发出的安排不刷新", () => {
  const prior = fixture({ status: "reschedule", version: 6 });
  const changed = meeting.meetingChanged;
  assert.equal(changed([], [fixture()], "app-1"), true);
  assert.equal(changed([prior], [fixture()], "app-1"), true);
  assert.equal(changed([fixture()], [fixture({ version: 8 })], "app-1"), true);
  assert.equal(changed([fixture()], [fixture({ status: "cancelled" })], "app-1"), true);
  assert.equal(changed([fixture()], [], "app-1"), true);
  assert.equal(changed([fixture()], [fixture()], "app-1"), false);
  assert.equal(changed([], [fixture({ applicationId: "app-2" }), fixture({ status: "queued" })], "app-1"), false);
});

test("工作台只为仍可回复的邀请显示原有回执，不显示企业信息或内部评语", () => {
  const render = request => renderToStaticMarkup(React.createElement(meeting.WorkbenchInvitation, {
    request, onRefresh() { assert.fail("只读渲染不应发出回执"); },
  }));
  const live = fixture({ startsAt: new Date(Date.now() + 3600000).toISOString() });
  const html = render(live);
  assert.match(html, /确认参加.*申请改期.*放弃/s);
  assert.doesNotMatch(html, /秘密|secret-|987/);
  assert.doesNotMatch(render({ ...live, startsAt: new Date(0).toISOString() }), /<button/);
  for (const status of ["confirmed", "cancelled", "completed", "reschedule"]) {
    assert.equal(render({ ...live, status }), "");
  }
});

function renderList(requests, extra = {}) {
  return renderToStaticMarkup(React.createElement(meeting.CandidateMeetingList, {
    requests, withdrawn: false, ...extra,
  }));
}

test("仅展示本投递且候选人可见的状态，并去掉同轮旧记录和内部字段", () => {
  const requests = [
    fixture({ id: "other", applicationId: "app-2", status: "invited", roundNumber: 1 }),
    fixture({ id: "queued", status: "queued", roundNumber: 1 }),
    fixture({ id: "claimed", status: "claimed", roundNumber: 1 }),
    fixture({ id: "needs_update", status: "needs_update", roundNumber: 1 }),
    fixture({ id: "old-cancelled", status: "cancelled", roundNumber: 2, createdAt: "2026-12-18T02:00:00Z" }),
    fixture({ id: "old-completed", status: "completed", roundNumber: 2, createdAt: "2026-12-18T04:00:00Z" }),
    fixture({ id: "new", status: "invited", roundNumber: 2, createdAt: "2026-12-19T03:00:00Z", startsAt: "2026-12-21T06:30:00Z" }),
  ];
  const visible = meeting.candidateMeetingRequests(requests, "app-1");
  assert.deepEqual(visible.map(request => request.id), ["new"]);

  const html = renderList(visible);
  assert.doesNotMatch(html, /已面试|已完成 0 轮/);
  assert.match(html, /二面/);
  assert.match(html, /已邀请/);
  assert.match(html, /在线/);
  assert.match(html, /45 分钟/);
  assert.match(html, /2026年12月21日/);
  assert.match(html, /14:30/);
  assert.match(html, /线上会议链接/);
  assert.match(html, /请提前十分钟上线/);
  for (const secret of ["秘密", "987", "queued", "claimed", "needs_update", "一面", "确认参加面试", "申请改期"]) {
    assert.ok(!html.includes(secret), `${secret} should not be rendered`);
  }
});

test("标题已确认参加时仅省略当轮重复状态，保留时间地点、留言、改期与放弃", () => {
  const current = fixture({ status: "confirmed", roundNumber: 2, startsAt: "2099-03-01T03:00:00Z" });
  const prior = fixture({ id: "past", status: "completed" });
  const headingStatus = meeting.candidateMeetingProgress([prior, current], current.applicationId).label;
  assert.equal(headingStatus, "已确认参加面试");
  const html = renderList([prior, current], { headingStatus, onReply() {} });
  assert.doesNotMatch(html, /已确认参加|>确认参加</);
  assert.match(html, /一面.*已完成.*二面.*11:00.*线上会议链接.*请提前十分钟上线.*申请改期.*放弃面试/s);
  assert.match(renderList([current], { headingStatus: "企业已查看" }), /已确认参加/);
  assert.match(renderList([current], { headingStatus, withdrawn: true }), /已取消/);
  assert.match(renderList([{ ...current, status: "reschedule" }], { headingStatus }), /待重新安排/);
});

test("未开始的邀请允许回复，确认后仍可改期，过期、撤回及冲突时停用", () => {
  const future = fixture({ startsAt: "2099-03-01T03:00:00Z" });
  const active = { onReply() {} };
  assert.match(renderList([future], active), /确认参加.*申请改期.*放弃面试.*未回复也可按原时间参加/);
  const confirmed = renderList([{ ...future, status: "confirmed" }], active);
  assert.match(confirmed, /已确认参加.*申请改期/);
  assert.doesNotMatch(confirmed, />确认参加<|未回复也可/);
  assert.doesNotMatch(renderList([future], { ...active, withdrawn: true }), /<button|企业留言/);
  assert.doesNotMatch(renderList([future], { ...active, notice: { kind: "error", refresh: true } }), /申请改期|放弃面试/);
  const late = renderList([fixture({ startsAt: "2020-03-01T03:00:00Z" })], active);
  assert.match(late, /回执已截止/);
  assert.doesNotMatch(late, /<button|申请改期/);
  const paused = renderList([{ ...future, status: "reschedule", suggestedAt: "2099-04-01T00:00:00Z" }], active);
  assert.match(paused, /你建议的时间.*08:00.*原时间已暂停/);
  assert.doesNotMatch(paused, /<button|线上会议链接|秘密/);
  const declined = renderList([{ ...future, status: "cancelled", cancellationReason: "decline" }], active);
  assert.match(declined, /已放弃本轮.*投递和材料授权仍然保留/);
  assert.doesNotMatch(declined, /<button|线上会议链接|秘密/);
  assert.match(renderList([{ ...future, status: "cancelled", cancellationReason: "no_show" }], active), /未出席/);
});

test("改期建议遵循北京时间，拒绝无效、过去和原时间", () => {
  const now = Date.parse("2026-03-01T03:00Z");
  assert.equal(suggestedStart("2026-03-01T13:30", null, now), "2026-03-01T05:30:00.000Z");
  for (const value of ["", "2030-02-30T09:00", "2026-03-01T11:00", "2026-03-01T14:00"]) {
    assert.equal(suggestedStart(value, "2026-03-01T06:00Z", now), null);
  }
});

test("不同方式与时长文案简洁，已确认状态清晰，取消或撤回后隐藏时间地点和公开说明", () => {
  const formats = [["onsite", "现场"], ["phone", "电话"]];
  for (const [format, label] of formats) {
    const html = renderList([fixture({ format, status: "confirmed", durationMin: 30, location: "二楼会议室" })]);
    assert.match(html, new RegExp(label));
    assert.match(html, /30 分钟/);
    assert.match(html, /二楼会议室/);
    assert.match(html, /已确认参加/);
    assert.doesNotMatch(html, /已面试|已完成 0 轮/);
    assert.doesNotMatch(html, /<button|<form|申请改期|<input/);
  }

  const legacyConfirmed = renderList([fixture({ status: "confirmed", startsAt: "2026-12-21T06:30:00Z" })]);
  assert.match(legacyConfirmed, /2026年12月21日/);
  assert.match(legacyConfirmed, /14:30/);
  assert.match(legacyConfirmed, /已确认参加/);
  assert.doesNotMatch(legacyConfirmed, /<button|<form|申请改期|<input/);

  for (const [status, withdrawn] of [["cancelled", false], ["revoked", false], ["invited", true], ["confirmed", true]]) {
    const html = renderList([fixture({ status })], { withdrawn });
    assert.match(html, /已取消/);
    assert.doesNotMatch(html, /已邀请|线上会议链接|45 分钟|10:00|请提前十分钟上线|<button|<form/);
  }

  const reschedule = renderList([fixture({ status: "reschedule", startsAt: null, location: null })]);
  assert.match(reschedule, /待重新安排/);
  assert.match(reschedule, /等待新邀请/);
  assert.doesNotMatch(reschedule, /<button|<form|线上会议链接|确认参加|申请改期/);

  const completed = renderList([fixture({ status: "completed" })]);
  assert.match(completed, /已完成/);
  assert.match(completed, /一面/);
  assert.match(completed, /已完成 1 轮/);
  assert.doesNotMatch(completed, /<button|<form|确认参加|申请改期|线上会议链接|请提前十分钟上线/);

  assert.equal(renderList([fixture({ status: "queued", roundNumber: 1 })]), "");
});

test("已完成轮数只计正式提交完成的轮次，并按一面、二面等展示轮次", () => {
  const first = fixture({ id: "r1", roundNumber: 1, status: "completed", startsAt: "2026-12-18T02:00:00Z" });
  const secondInvited = fixture({ id: "r2", roundNumber: 2, status: "invited", startsAt: "2026-12-21T02:00:00Z" });
  const oneDone = renderList([first, secondInvited]);
  assert.match(oneDone, /已完成 1 轮/);
  assert.match(oneDone, /一面/);
  assert.match(oneDone, /二面/);
  assert.match(oneDone, /已完成/);
  assert.match(oneDone, /已邀请/);

  const secondCompleted = fixture({ id: "r2", roundNumber: 2, status: "completed", startsAt: "2026-12-21T02:00:00Z" });
  const twoDone = renderList([first, secondCompleted]);
  assert.match(twoDone, /已完成 2 轮/);
  assert.match(twoDone, /一面/);
  assert.match(twoDone, /二面/);

  assert.equal(interviewRounds.interviewName(1), "一面");
  assert.equal(interviewRounds.interviewName(2), "二面");
  assert.equal(interviewRounds.interviewName(11), "第 11 次面试");
  assert.equal(interviewRounds.completedCount([
    { roundNumber: 1, status: "completed" },
    { roundNumber: 2, status: "submitted" },
    { roundNumber: 2, status: "completed" },
    { roundNumber: 3, status: "invited" },
  ]), 2);
});

test("409 与失效响应不宣称成功，旧版面试在没有对应请求时保留且不重复", () => {
  assert.equal(meeting.candidateActionFailure({ status: 409 }).kind, "conflict");
  assert.match(meeting.candidateActionFailure({ status: 409 }).text, /刷新/);
  for (const status of [401, 403, 404, 410]) {
    assert.equal(meeting.candidateActionFailure({ status }).kind, "unavailable");
  }
  assert.equal(meeting.candidateActionFailure({ status: 422 }).kind, "invalid");
  assert.equal(meeting.candidateActionFailure(new Error("timeout")).kind, "unknown");

  const legacy = [
    { roundNumber: 1, startsAt: "2026-12-17T02:30:00Z", location: "原会议室", status: "pending" },
    { roundNumber: 2, startsAt: "2026-12-18T02:30:00Z", location: "复试会议室", status: "pending" },
  ];
  const remaining = meeting.legacyAppointmentsWithoutMeetingRequests(legacy, [{ roundNumber: 1 }]);
  assert.deepEqual(remaining.map(row => row.roundNumber), [2]);
  const html = renderToStaticMarkup(React.createElement(appointments.default, {
    appointments: legacy, withdrawn: false, excludeRounds: [1],
  }));
  assert.match(html, /二面/);
  assert.match(html, /复试会议室/);
  assert.doesNotMatch(html, /一面|原会议室/);

  const deduped = renderList([fixture({ roundNumber: 1, status: "completed" })], {
    legacyAppointments: [
      { roundNumber: 1, startsAt: "2026-12-17T02:30:00Z", location: "原会议室", status: "submitted" },
      { roundNumber: 2, startsAt: "2026-12-18T02:30:00Z", location: "复试会议室", status: "submitted" },
    ],
  });
  assert.match(deduped, /已完成 2 轮/);
  assert.match(deduped, /一面/);
  assert.doesNotMatch(deduped, /二面/);

  const card = renderToStaticMarkup(React.createElement(meeting.default, {
    applicationId: "app-1", version: 2, withdrawn: false,
    legacyAppointments: [{ roundNumber: 1, startsAt: "2026-12-17T02:30:00Z", location: "原会议室", status: "submitted" }],
  }));
  assert.match(card, /一面.*已完成/);
  assert.doesNotMatch(card, /原会议室/);
  assert.match(card, /已完成 1 轮/);
  assert.doesNotMatch(card, /正在读取|确认参加面试|申请改期/);
});
