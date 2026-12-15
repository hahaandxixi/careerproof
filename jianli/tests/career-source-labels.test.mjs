import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { planMatchesReport } from "../src/lib/career-plan-report.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const { renderToStaticMarkup } = require("react-dom/server");
const jsx = require("react/jsx-runtime");
const code = transform(readFileSync(new URL("../src/components/ReportCareerAdvice.tsx", import.meta.url), "utf8"), {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;

const materials = [{ kind: "resume", id: "resume", contentHash: "fixed" }];
const plan = {
  planId: "saved", materials, aiStatus: "validated", aiModel: "fixture", aiFallbackUsed: false,
  recommendations: [{ jobId: "job" }],
  aiPlan: { advice: [{ jobId: "job", reason: "合成建议" }] },
};

async function render(saved, planId = "saved") {
  const cells = [];
  let cursor = 0, effect;
  const modules = {
    "react/jsx-runtime": jsx,
    react: {
      useEffect: callback => { effect = callback; },
      useState(initial) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = initial;
        return [cells[index], next => { cells[index] = next; }];
      },
    },
    "@/lib/api/client": { api: { async getCareerPlan() { return saved; }, async latestCareerPlan() { return saved; } } },
    "@/lib/career-plan-report": { planMatchesReport },
    "./CareerSupplementRoute": { __esModule: true, default: ({ advice }) => advice.reason },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  const props = { planId, jobId: "job", report: { jobId: "job", materials, analysisMode: "rules", aiFallbackUsed: true } };
  assert.doesNotMatch(renderToStaticMarkup(mod.exports.default(props)), /AI 解释|合成建议/);
  effect(); await Promise.resolve(); cursor = 0;
  return renderToStaticMarkup(mod.exports.default(props));
}

test("a rule-only report attributes saved AI advice to its matching plan", async () => {
  for (const planId of ["saved", null]) {
    assert.match(await render(plan, planId), /AI 解释 · 来自已保存的职业规划.*合成建议/);
  }
});

test("legacy plan text alone cannot establish AI provenance", async () => {
  for (const patch of [{ aiStatus: "not_requested" }, { aiModel: null }, { aiStatus: undefined }]) {
    const html = await render({ ...plan, ...patch });
    assert.match(html, /来自已保存的职业规划.*合成建议/);
    assert.doesNotMatch(html, /AI 解释/);
  }
});

test("fallback, mismatched materials and different plans never present saved advice", async () => {
  for (const patch of [{ aiFallbackUsed: true }, { materials: [] }, { planId: "other" }]) {
    assert.doesNotMatch(await render({ ...plan, ...patch }), /AI 解释|合成建议/);
  }
});
