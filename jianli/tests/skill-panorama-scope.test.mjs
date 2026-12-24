import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as panorama from "../src/lib/skill-panorama.ts";
import * as navigation from "../src/lib/report-navigation.ts";
import * as identity from "../src/lib/demo-display-identity.js";
import { evidenceModules } from "./skill-evidence-modules.mjs";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: "a" }, "next/navigation": {},
  "@/lib/skill-panorama": panorama, "@/lib/report-navigation": navigation,
  "@/lib/demo-display-identity.js": identity, "@/lib/api/client": {}, ...evidenceModules,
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
modules["./SkillPanoramaTable"] = component("SkillPanoramaTable");
modules["./SkillRecordScope"] = component("SkillRecordScope");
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
    completed: html.match(/<summary>按原报告筛选<span>([^<]+)<\/span>/)?.[1],
    progressDetail: html.match(/class="loadDetails"><summary>[^<]+<\/summary><p>([^<]+)<\/p>/)?.[1],
    scope: html.match(/<summary\b[^>]*>([^<]*统计范围[^<]*)<\/summary>/)?.[1],
    sql: html.match(/class="skillName">SQL<\/span>.*?class="statusCounts"[^>]*aria-label="([^"]+)"/)?.[1],
    card: html.match(/class="skillName">SQL<\/span>.*?class="skillFooter">(.*?)<\/span><\/span>/)?.[1]?.replace(/<[^>]+>/g, ""),
  };
}

test("record scope allows a 100-letter skill name to wrap without truncating it", () => {
  const name = "W".repeat(100);
  const html = render(complete([report("a", "one", [
    item(name, "supported"), item("SQL", "gap"), item("Git", "gap"),
  ])]), name.toLowerCase());
  const summary = html.match(/<summary\b[^>]*>统计范围[^<]*<\/summary>/)?.[0];
  assert.ok(summary?.includes(name));
  const css = readFileSync(new URL("../src/components/SkillPanorama.module.css", import.meta.url), "utf8");
  assert.match(css, /\.recordScope summary\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test("only the current-job table reports support percentages, regardless of report or skill count", () => {
  const skills = ["SQL", "Git", "Python", "TypeScript", "React", "FastAPI", "Redis", "Go", "Java", "MySQL", "Docker", "接口测试"];
  const rows = skills.map((skill, index) => ({
    ...item(skill, index === 0 ? "gap" : "supported"), finalScore: index === 0 ? 0 : 0.8,
  }));
  for (const count of [1, 2, 3, 12]) {
    const first = report("a", "one", rows.slice(0, count));
    const second = report("b", "two", [{ ...item("SQL", "supported"), finalScore: 1,
      evidenceList: [{skill:"SQL", snippet:"SELECT count(*) FROM orders", lineStart:1, lineEnd:1}] }]);
    for (const reports of [[first], [first, second]]) {
      const html = render(complete(reports));
      const [table, details] = html.split('<details class="statistics"');
      assert.match(table, /skill-table-sql/);
      assert.match(table, reports.length === 1 ? />0%<\/span>/ : />50%<\/span>/);
      const statistics = details.split("<dialog")[0];
      // Encoded skill IDs contain percent signs even when the visible text has no percentage.
      assert.doesNotMatch(statistics, /<svg|[0-9]%(?![0-9a-f]{2})|占比|技能记录概览|currentBar|上一组|下一组/i);
      assert.equal(statistics.match(/id="skill-evidence-/g)?.length, count);
      assert.match(statistics, /材料待补充 1\/[12] 条/);
      if (count > 10) {
        assert.match(statistics, /查看依据：TypeScript/);
        assert.match(statistics, /查看依据：接口测试/);
      }
    }
  }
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
    assert.match(view.sql, /材料里有依据 2\/7 条.*简历提过，项目佐证不足 2\/7 条.*材料待补充 3\/7 条/);
    assert.match(view.progress, /^已统计 12 \/ 13 份报告/);
    assert.match(view.progressDetail, /1 份未计入/);
    assert.match(view.card, /7 项要求.*2 个岗位/);
  }
  assert.match(busy.progress, /正在读取/);
  assert.equal(selected.progress, "已统计 12 / 13 份报告");
  assert.match(selected.progressDetail, /加载更多后，统计会随之更新/);
  assert.match(selected.scope, /SQL.*2 个岗位.*2 项要求.*项目里有依据 2 项.*旧报告另有 5 条/);
  assert.match(last.sql, /材料里有依据 2\/8 条.*材料待补充 4\/8 条/);
  assert.match(last.scope, /SQL.*2 个岗位.*2 项要求.*项目里有依据 2 项.*旧报告另有 6 条/);
  assert.match(last.card, /8 项要求.*2 个岗位/);
  assert.equal(last.completed, "13 份报告 · 含历史记录");
  assert.equal(last.progress, undefined);
  assert.equal(last.progressDetail, undefined);
});

test("grouped skills count repeated jobs once, retain distinct same-title jobs and keep the denominator on filter", () => {
  const state = complete([
    report("a", "one", [item("SQL", "supported"), item("SQL", "supported"), item("SQL", "gap", "index")]),
    report("b", "one", [item("SQL", "claimed_only")]),
    report("c", "two", [item("SQL", "unsupported")]),
  ]);
  const html = render(state, "sql", "supported");
  const view = snapshot(html);
  assert.match(view.scope, /SQL.*2 个岗位.*2 项要求.*项目里有依据 1 项.*旧报告另有 1 条/);
  assert.match(view.scope, /未识别或未核对 1 条/);
  assert.match(view.card, /4 项要求.*2 个岗位/);
  assert.equal(view.completed, "3 份报告 · 含历史记录");
  assert.match(html, /暂未自动识别 1\/4 条/);
  assert.doesNotMatch(html.split('<details class="statistics"')[1], /<svg/);
});

test("unassessed records remain distinct from zero and do not create a secondary score", () => {
  const unknown = [item("SQL", "unsupported"), item("SQL", "not_evaluated", "index")];
  const only = render(complete([report("a", "one", unknown)]), null);
  assert.match(only, /暂无已核对技能/);
  assert.match(only, /skill-table-sql.*?data-empty="true".*?未记录.*?待核对/);
  assert.doesNotMatch(only.split("</thead>")[1], /0%|0\/2|查看依据：SQL/);
  const mixed = report("a", "one", [
    ...unknown, item("SQL", "supported", "query"), item("Python", "gap"), item("Git", "gap"),
  ]);
  const single = render(complete([mixed]));
  assert.doesNotMatch(single.split('<details class="statistics"')[1], /<svg|技能记录概览/);
  assert.match(snapshot(single).scope, /项目里有依据 1 项.*未识别或未核对 2 条/);
  const html = render(complete([mixed, report("b", "two", [item("Git", "gap")])]));
  assert.match(html, /材料待补充 2\/2 条/);
  assert.doesNotMatch(html.split("</thead>")[1], />0%/);
  assert.equal(snapshot(html).scope, snapshot(single).scope);
  assert.match(snapshot(html).sql, /材料里有依据 1\/3 条.*暂未自动识别 1\/3 条.*暂无判断 1\/3 条/);
});

test("项目经验区分简历提及、项目材料和真实经历，空结果不提示补写", () => {
  const state = complete([report("a", "one", [item("SQL", "claimed_only"), item("Git", "gap")])]);
  const filtered = render(state, "sql", "claimed_only");
  assert.match(snapshot(filtered).scope, /SQL.*1 个岗位.*1 项要求.*项目里有依据 0 项/);
  assert.match(filtered, /简历里提到了这些技能/);
  assert.match(filtered, /不给你的能力打分/);
  assert.doesNotMatch(filtered, /缺项目佐证|缺项目经验|0 条项目里有依据|还没找到对应的例子/);
  assert.doesNotMatch(render(state), /简历里提到了这些技能/);
  const empty = render(complete([report("b", "two", [item("Git", "gap")])]), null, "claimed_only");
  assert.match(empty, /简历提过，项目佐证不足 <span>0/);
  assert.doesNotMatch(empty, /简历里提到了这些技能/);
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
