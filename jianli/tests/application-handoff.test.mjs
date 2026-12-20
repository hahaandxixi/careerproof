import * as interviewRounds from "../src/lib/interview-rounds.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import { canChangeHandoff, updateApplicationHandoff } from "../src/lib/application-handoff.ts";

const reviewed = {
  id: "application/1", jobId: "job-1", reportId: "report-1", status: "viewed",
  canTransfer: true, transferredToHr: false, workflowVersion: 2,
  report: { id: "report-1", jobId: "job-1" },
};

test("只有部门已查看且与授权岗位匹配的固定报告可交接", async () => {
  for (const status of ["viewed", "downloaded", "replied"]) {
    assert.equal(canChangeHandoff({ ...reviewed, status }), true);
  }
  let writes = 0;
  for (const change of [
    { status: "submitted" }, { status: "withdrawn" }, { canTransfer: false }, { canTransfer: undefined },
    { workflowVersion: undefined }, { workflowVersion: NaN }, { workflowVersion: -1 },
    { transferredToHr: undefined }, { report: undefined }, { jobId: "job-2" }, { reportId: "report-2" },
  ]) {
    const row = { ...reviewed, ...change };
    assert.equal(canChangeHandoff(row), false);
    assert.equal(await updateApplicationHandoff(row, async () => { writes++; }), "unavailable");
  }
  assert.equal(writes, 0);
});

test("交接只发送版本与操作，缺失或不匹配的写入回执无法确认成功", async () => {
  const receipt = { ...reviewed, report: undefined, workflowVersion: 3, transferredToHr: true };
  let call;
  const result = await updateApplicationHandoff(reviewed, async (path, options) => {
    call = { path, options };
    return receipt;
  });
  assert.equal(result, "confirmed");
  assert.equal(call.path, "/applications/application%2F1/handoff");
  assert.equal(call.options.method, "PUT");
  assert.equal(call.options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(call.options.body), { version: 2, transferred: true });
  for (const change of [{ id: "another" }, { status: "withdrawn" }, { reportId: "new" }]) {
    assert.equal(await updateApplicationHandoff(reviewed, async () => ({ ...receipt, ...change })), "unavailable");
  }
  for (const change of [{ workflowVersion: 2 }, { transferredToHr: false }]) {
    assert.equal(await updateApplicationHandoff(reviewed, async () => ({ ...receipt, ...change })), "unknown");
  }
  assert.equal(await updateApplicationHandoff(reviewed, async () => { throw new Error("timeout"); }), "unknown");
});

const source = readFileSync(new URL("../src/components/ApplicationAppointments.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
const component = { exports: {} };
const require = createRequire(import.meta.url);
new Function("require", "module", "exports", code)(id => id === "@/lib/interview-rounds" ? interviewRounds : require(id), component, component.exports);
const render = (appointments, withdrawn = false) => renderToStaticMarkup(component.exports.default({ appointments, withdrawn }));

test("投递详情按真实轮次展示面试时间和有效地点，隐藏内部评分和草稿状态", () => {
  const active = { roundNumber: 2, startsAt: "2026-12-17T02:30:00Z", location: "二楼会议室", status: "pending" };
  for (const status of ["pending", "draft"]) {
    const html = render([
      { ...active, roundNumber: 1, status: "submitted", score: 98, feedback: "内部评语" },
      { ...active, status },
    ]);
    assert.match(html, /一面.*已完成.*二面.*已安排/);
    assert.match(html, /北京时间.*2026年12月17日.*10:30/);
    assert.equal(html.match(/二楼会议室/g)?.length, 1);
    assert.doesNotMatch(html, /内部评语|98|草稿|draft|pending/);
  }
  assert.equal(render([]), "");
  assert.equal(render(undefined), "");
});

test("撤销交接和撤回授权后，未完成的面试只保留已取消记录", () => {
  const row = { roundNumber: 1, startsAt: "2026-12-17T02:30:00Z", location: "原会议地址" };
  for (const [status, withdrawn] of [["cancelled", false], ["pending", true], ["draft", true]]) {
    const html = render([{ ...row, status }], withdrawn);
    assert.match(html, /已取消/);
    assert.doesNotMatch(html, /已安排|原会议地址|待确认|原定|10:30|2026-12-17/);
  }
  const completed = render([{ ...row, status: "submitted" }], true);
  assert.match(completed, /已完成/);
  assert.doesNotMatch(completed, /已取消|原会议地址/);
  const invalid = render([{ ...row, startsAt: "bad", status: "cancelled" }]);
  assert.doesNotMatch(invalid, /Invalid Date|dateTime|原会议地址/);
});
