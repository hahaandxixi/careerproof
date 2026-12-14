import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as panorama from "../src/lib/skill-panorama.ts";
import * as navigation from "../src/lib/report-navigation.ts";
import * as identity from "../src/lib/demo-display-identity.js";
import { practiceBridge } from "./practice-bridge-modules.mjs";
import { evidenceModules } from "./skill-evidence-modules.mjs";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: "a" }, "next/navigation": {},
  "@/lib/skill-panorama": panorama, "@/lib/report-navigation": navigation,
  "@/lib/demo-display-identity.js": identity, "@/lib/api/client": {}, ...evidenceModules, "@/lib/practice-bridge": practiceBridge,
  "./AccessGate": {}, "./AuthProvider": {}, "./EvidenceSnippet": {}, "./SourceIdentity": {},
  "./SkillPanorama.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) },
};
function component(name) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}
modules["./SkillOverviewRadar"] = component("SkillOverviewRadar");
const { SkillPanoramaView } = component("SkillPanorama");
const render = (state, selected = "sql", filter = "all") =>
  renderToStaticMarkup(React.createElement(SkillPanoramaView, { state, selected, filter }));
const item = (skill, verdict, requirementId = skill) => ({ skill, verdict, requirementId, requirementTitle: requirementId });
const report = (id, jobId, items) => ({
  id, candidateId: "owner", jobId, jobTitle: "同名岗位", createdAt: "2026-12-01", materials: [], items,
});
const complete = reports => ({ ...panorama.initialPanoramaState(), summaries: reports, reports, total: reports.length, hasMore: false });

function snapshot(html) {
  return {
    progress: html.match(/role="status"[^>]*><details class="loadDetails"><summary>([^<]+)<\/summary>/)?.[1],
    progressDetail: html.match(/class="loadDetails"><summary>[^<]+<\/summary><p>([^<]+)<\/p>/)?.[1],
    scope: html.match(/<summary>统计范围<\/summary><p[^>]*>([^<]*)<\/p>/)?.[1],
    sql: html.match(/>SQL<\/text><text[^>]+>([^<]+)/)?.[1],
    card: html.match(/class="skillName">SQL<\/h2>.*?class="skillFooter">(.*?)<\/p>/)?.[1],
  };
}

test("radar scope allows a 100-letter skill name to wrap without truncating it", () => {
  const name = "W".repeat(100);
  const html = render(complete([report("a", "one", [
    item(name, "supported"), item("SQL", "gap"), item("Git", "gap"),
  ])]), name.toLowerCase());
  const summary = html.match(/<summary>统计范围<\/summary><p[^>]*>[^<]*<\/p>/)?.[0];
  assert.ok(summary?.includes(name));
  assert.match(summary, /style="[^"]*overflow-wrap:anywhere/);
});

test("S35–S37: 12/13 reports, pending or failed last detail, then the same two jobs with one more SQL record", async t => {
  const verdicts = ["supported", "supported", "claimed_only", "claimed_only", "gap", "gap"];
  const rows = Array.from({ length: 13 }, (_, i) => {
    const items = [item("pytest", "claimed_only")];
    if (i < 7 || i === 12) items.push(item("SQL", verdicts[i] ?? "gap"), item("Python", "supported"));
    return report(String(i), i % 2 ? "a" : "b", items);
  });
  const requested = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let state, fail = true;
  const session = panorama.createSkillPanoramaSession("owner", {
    listReports: async (page, pageSize) => ({
      page, pageSize, total: rows.length, items: rows.slice((page - 1) * pageSize, page * pageSize),
    }),
    getReport: async id => {
      if (id !== "12" || !fail) return rows[Number(id)];
      requested.resolve();
      return pending.promise;
    },
    errorMessage: error => error.message,
  }, next => { state = next; });
  session.activate();
  t.after(() => session.dispose());
  await session.loadMore();
  const first = snapshot(render(state, "pytest"));
  const selected = snapshot(render(state));
  const loading = session.loadMore();
  await requested.promise;
  assert.equal(state.summaries.length, 13);
  const busy = snapshot(render(state));
  pending.reject(new Error("offline"));
  await loading;
  const failed = snapshot(render(state));
  fail = false;
  await session.retryFailed();
  const retried = snapshot(render(state));
  await session.refresh();
  assert.deepEqual(snapshot(render(state)), selected);
  await session.loadMore();
  const last = snapshot(render(state));
  assert.deepEqual(last, retried);
  t.diagnostic(JSON.stringify({ first, selected, busy, failed, last }));
  for (const view of [first, selected, busy, failed]) {
    assert.equal(view.sql, "2 / 7");
    assert.match(view.progress, /^已统计 12 \/ 13 份报告/);
    assert.match(view.progressDetail, /1 份未计入/);
    if (view !== first) assert.match(view.card, /有证据支持 2 \/ 7 条.*2 个岗位/);
  }
  assert.match(busy.progress, /正在读取/);
  assert.equal(selected.progress, "已统计 12 / 13 份报告");
  assert.match(selected.progressDetail, /要求记录数和占比都可能变化/);
  assert.match(selected.scope, /SQL.*2 个岗位.*2\/7 条岗位要求记录有证据支持/);
  assert.equal(last.sql, "2 / 8");
  assert.match(last.scope, /SQL.*2 个岗位.*2\/8 条岗位要求记录有证据支持/);
  assert.match(last.card, /有证据支持 2 \/ 8 条.*2 个岗位/);
  assert.equal(last.progress, "已统计 13 / 13 份报告");
  assert.doesNotMatch(last.progressDetail, /未计入|正在读取/);
});

test("grouped skills count repeated jobs once, retain distinct same-title jobs and keep the denominator on filter", () => {
  const state = complete([
    report("a", "one", [item("SQL", "supported"), item("SQL", "supported"), item("SQL", "gap", "index")]),
    report("b", "one", [item("SQL", "claimed_only")]),
    report("c", "two", [item("SQL", "unsupported")]),
  ]);
  const html = render(state, "sql", "supported");
  const view = snapshot(html);
  assert.match(view.scope, /SQL.*2 个岗位.*1\/4 条岗位要求记录有证据支持/);
  assert.match(view.scope, /未评估 1 条/);
  assert.match(view.card, /有证据支持 1 \/ 4 条.*2 个岗位.*未评估 1 条/);
  assert.equal(view.progress, "已统计 3 / 3 份报告");
  assert.match(html, /规则暂未支持/);
  assert.doesNotMatch(html, /材料支持比例|规则暂未支持 1\/4 条/);
  assert.doesNotMatch(html, /<svg/);
});

test("unassessed-only skills have no zero ratio, mixed records stay in the total", () => {
  const unknown = [item("SQL", "unsupported"), item("SQL", "not_evaluated", "index")];
  const only = render(complete([report("a", "one", unknown)]), null);
  assert.match(only, /暂无已评估技能/);
  assert.doesNotMatch(only, /0%|0\/2|查看依据：SQL/);
  const html = render(complete([report("a", "one", [
    ...unknown, item("SQL", "supported", "query"), item("Python", "gap"), item("Git", "gap"),
  ])]));
  assert.match(html, /SQL，有证据支持 1\/3 条，未评估 2 条/);
  assert.equal(snapshot(html).sql, "1 / 3");
  assert.match(snapshot(html).card, /有证据支持 1 \/ 3 条.*1 个岗位.*未评估 2 条/);
  assert.doesNotMatch(html, /材料支持比例|<strong>33<small>%<\/small><\/strong>/);
  assert.match(snapshot(html).scope, /1\/3 条岗位要求记录有证据支持.*未评估 2 条/);
});

test("a failed next page keeps its known scope and a changed list never claims full coverage", () => {
  const state = complete([report("a", "one", [item("SQL", "gap")])]);
  const partial = render({ ...state, total: 4, hasMore: true, listError: "offline" });
  assert.equal(snapshot(partial).progress, "已统计 1 / 4 份报告");
  assert.match(snapshot(partial).progressDetail, /3 份未计入/);
  assert.match(partial, /重试列表读取/);
  const changed = render({ ...state, total: 0 });
  assert.match(changed, /列表有更新/);
  assert.match(changed, /已统计 1 份报告/);
  assert.doesNotMatch(changed, /已加载全部|1 \/ 0 份|还没有已保存报告/);
});
