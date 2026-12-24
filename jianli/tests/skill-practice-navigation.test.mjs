import { consentModule } from "./helpers/consent-field.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as React from "react";
import * as display from "../src/lib/demo-display-identity.js";
import * as panorama from "../src/lib/skill-panorama.ts";
import * as navigation from "../src/lib/report-navigation.ts";
import * as practice from "../src/lib/interview-practice.ts";
import { evidenceModules } from "./skill-evidence-modules.mjs";

const require = createRequire(import.meta.url);
const auth = { user: { id: "owner", role: "student" }, status: "authenticated" };
const component = value => ({ __esModule: true, default: value });
const shared = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": component("a"), "@/lib/demo-display-identity.js": display,
  "./AuthProvider": { useAuth: () => auth }, "./AccessGate": {},
  "@/lib/report-navigation": navigation, ...evidenceModules,
};

function load(name, imports) {
  const modules = { ...shared, ...imports };
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

// Commit the real event handlers and effects against controlled, in-memory responses.
function hooks() {
  const slots = [], effects = [];
  let cursor = 0;
  function memo(make, deps) {
    const index = cursor++;
    if (!slots[index] || deps.some((dep, i) => !Object.is(dep, slots[index].deps[i]))) {
      const prior = slots[index]?.value;
      slots[index] = { deps, value: make(prior) };
    }
    return slots[index].value;
  }
  const react = {
    useCallback: (fn, deps) => memo(() => fn, deps),
    useRef: current => memo(() => ({ current }), []),
    useState(initial) {
      const cell = memo(() => ({ value: initial }), []);
      return [cell.value, value => { cell.value = typeof value === "function" ? value(cell.value) : value; }];
    },
    useEffect(run, deps) {
      memo(previous => {
        const cell = {};
        effects.push(() => { previous?.cleanup?.(); cell.cleanup = run(); });
        return cell;
      }, deps);
    },
  };
  return {
    react,
    render(element) {
      cursor = 0;
      const tree = element.type(element.props);
      effects.splice(0).forEach(run => run());
      return tree;
    },
    dispose() { slots.forEach(slot => slot.value?.cleanup?.()); },
  };
}

const source = {
  projectVersionId: "project-v1", projectFileId: "file-v1", filePath: "cache.py", contentHash: "saved",
  lineStart: 5, lineEnd: 10, snippet: "cache.setex(key, ttl, value)", citationId: "R3-E2", sourceId: "saved-row",
};
const item = { requirementId: "cache", requirementTitle: "Redis 缓存", skill: "Redis", verdict: "supported",
  evidenceList: [{ ...source, snippet: "", citationId: "" }, source] };
const report = { id: "original", jobId: "job", candidateId: "owner", jobTitle: "后端工程师", isLatestForJob: false,
  createdAt: "2026-11-01", evidenceContextVersion: "source-context-v2", items: [item],
  materials: [{ id: "project-v1", kind: "project", title: "订单接口", versionNumber: 1 }] };
const session = { id: "draft", reportId: report.id, requirementId: item.requirementId, skill: "Redis",
  jobId: report.jobId, jobTitle: report.jobTitle, requirementTitle: item.requirementTitle, status: "draft",
  turns: [], materials: report.materials, evidence: [{ ...source, provenance: "portfolio" }], knowledge: [], maxTurns: 2 };
const from = "/skills?report=original&requirement=cache&skill=redis&filter=supported&source=2";
const detailURL = navigation.reportVersionHref(report.id, from, "#citation-R3-E2");
const applicationURL = path => new URL(path, "https://test.invalid");
const tick = () => new Promise(resolve => setImmediate(resolve));

function drawer(restoredSource) {
  const { SkillPanoramaView } = load("SkillPanorama", {
    "next/navigation": {}, "@/lib/api/client": {}, "@/lib/skill-panorama": panorama,
    "./EvidenceSnippet": component(({ evidence }) => React.createElement("code", null, evidence.snippet)),
    "./SourceIdentity": component(() => null), "./SkillPanoramaTable": component(() => null), "./SkillRecordScope": component(() => null),
    "./SkillPanorama.module.css": component({}),
  });
  const newer = { ...report, id: "current", isLatestForJob: true, createdAt: "2026-12-01",
    materials: [{ ...report.materials[0], id: "project-v2", versionNumber: 2 }],
    items: [{ ...item, evidenceList: [{ ...source, projectVersionId: "project-v2", snippet: "new version" }] }] };
  const reports = [newer, report];
  return renderToStaticMarkup(React.createElement(SkillPanoramaView, {
    state: { ...panorama.initialPanoramaState(), summaries: reports, reports, total: 2, hasMore: false },
    selected: "redis", filter: "supported", restoredKey: JSON.stringify([report.id, item.requirementId]), restoredSource,
  }));
}

function reportAction(path, viewer = auth) {
  const url = applicationURL(path);
  const route = load("SkillPracticeReport", {
    "next/navigation": { useSearchParams: () => url.searchParams }, "./AuthProvider": { useAuth: () => viewer },
    "./PracticeEntry": component("button"), "./ReportDetail": component("article"),
  });
  return route.default({ id: url.pathname.split("/").at(-1) }).props.renderSelectedAction;
}

async function openPractice(t, action, response) {
  const h = hooks(), pushes = [], reads = [];
  t.after(() => h.dispose());
  const { default: Entry } = load("PracticeEntry", {
    react: h.react, "next/navigation": { useRouter: () => ({ push: path => pushes.push(path) }) },
    "@/lib/api/client": { api: { createInterviewSession: async (...args) => { reads.push(args); return { session: response }; } } },
  });
  const render = () => h.render(React.createElement(Entry, action.props));
  render().props.children[0].props.onClick();
  await tick();
  assert.deepEqual(reads, [["original", { requirementId: "cache" }]]);
  return { pushes, error: render().props.children[1]?.props?.children };
}

async function readPractice(t, path, getReport, saved = session) {
  const h = hooks(), url = applicationURL(path), pushes = [];
  t.after(() => h.dispose());
  const view = load("InterviewPractice", {
    react: h.react, "./EditorialPageHeader": component("header"), "./EvidenceSnippet": {}, "./InterviewVoiceControls": {},
    "./ConsentField": consentModule, "./InterviewPractice.module.css": component({}), "@/lib/speech-practice": {}, "@/lib/interview-practice": practice,
    "next/navigation": { useRouter: () => ({ push: next => pushes.push(next) }), useSearchParams: () => url.searchParams },
    "@/lib/api/client": { api: {
      getInterviewSession: async () => saved, getReport,
      createInterviewSession: async (id, payload) => {
        assert.equal(id, report.id);
        assert.deepEqual(payload, { restart: true, requirementId: "cache" });
        return { session: { ...session, id: "again" } };
      },
    } },
  });
  const workspace = view.default({ id: url.pathname.split("/").at(-1) });
  h.render(workspace);
  await tick();
  h.render(workspace);
  await tick();
  const page = h.render(workspace);
  return { link: page.props.children[1].props.aside.props, page, pushes };
}

test("Redis 旧报告的第二条引用 → 练习 → 原引用 → 同一技能与固定版本", async t => {
  const html = drawer();
  const href = html.match(/data-source-id="saved-row" href="([^"]+)"/)[1];
  assert.equal(href, detailURL);
  const render = reportAction(href);
  assert.equal(render(report, "different"), null);
  const action = render(report, "cache");
  const opened = await openPractice(t, action, session);
  assert.deepEqual(opened.pushes, [navigation.interviewHref("draft", from)]);
  const reads = [];
  const { link } = await readPractice(t, opened.pushes[0], async id => { reads.push(id); return report; });
  assert.deepEqual(reads, ["original"]);
  assert.equal(link.href, href);
  assert.equal(link.children[0], "返回原报告引用");
  const back = navigation.reportBackLink(applicationURL(link.href).searchParams.get("from"));
  assert.equal(back.href, from);
  const restored = drawer(Number(applicationURL(back.href).searchParams.get("source")));
  assert.match(restored, /open="">.*?第 5–10 行.*?cache\.setex.*?data-skill-sources="2"/s);
  assert.doesNotMatch(restored, /new version/);
});

test("只有已登录求职者能从本人那份报告、同一要求和可读引用开练", async t => {
  for (const href of ["/reports/original", "/reports/current?from=" + encodeURIComponent(from),
    "/reports/original?from=" + encodeURIComponent("https://example.invalid/skills?report=original"),
    "/reports/original?from=" + encodeURIComponent(from + "&source=1")]) assert.equal(reportAction(href), undefined);
  for (const viewer of [{ ...auth, status: "loading" }, { ...auth, user: { role: "admin" } }]) {
    assert.equal(reportAction(detailURL, viewer), undefined);
  }
  const render = reportAction(detailURL);
  for (const changed of [{ id: "current" }, { candidateId: "other" }, { materials: [] },
    { items: [{ ...item, skill: "SQL" }] }, { items: [{ ...item, evidenceList: [source] }] }]) {
    assert.equal(render({ ...report, ...changed }, "cache"), null);
  }
  const mismatch = await openPractice(t, render(report, "cache"), { ...session, reportId: "current" });
  assert.deepEqual(mismatch.pushes, []);
  assert.match(mismatch.error, /与原报告不一致/);
});

test("无权限、错版、跨岗位与篡改来路均退回练习固定的要求，不能转到别的报告", async t => {
  const path = navigation.interviewHref("draft", from);
  for (const read of [async () => { throw { status: 403 }; }, async () => ({ ...report, id: "current" }),
    async () => ({ ...report, jobId: "other" }), async () => ({ ...report, candidateId: "other" })]) {
    assert.equal((await readPractice(t, path, read)).link.href, "/reports/original#requirement-cache");
  }
  const read = t.mock.fn(async () => report);
  for (const forged of [from.replace("original", "current"), from.replace("cache", "other"), undefined]) {
    const { link } = await readPractice(t, navigation.interviewHref("draft", forged), read);
    assert.equal(link.href, "/reports/original#requirement-cache");
  }
  assert.equal(read.mock.callCount(), 0);
});

test("重复引用编号退到所属要求，规则证据仍按原始序号定位", () => {
  const render = reportAction(detailURL);
  const duplicate = { ...item, requirementId: "other" };
  assert.equal(render({ ...report, items: [duplicate, item] }, "cache").props.skillReturn.hash, "#requirement-cache");
  const rule = { ...item, evidenceList: [item.evidenceList[0], { ...source, citationId: null }] };
  assert.equal(render({ ...report, items: [rule] }, "cache").props.skillReturn.hash, "#rule-source-cache-2");
});

test("重新开练仍使用原报告、原要求和返回引用，不新选当前报告", async t => {
  const path = navigation.interviewHref("draft", from);
  const { page, pushes } = await readPractice(t, path, async () => report, { ...session, knowledgeOutdated: true });
  const elements = element => React.isValidElement(element)
    ? [element, ...React.Children.toArray(element.props.children).flatMap(elements)] : [];
  const restart = elements(page).find(element => element.type === "button" && element.props.children === "重新开始练习");
  assert.equal(restart.props.disabled, false);
  restart.props.onClick();
  await tick();
  assert.deepEqual(pushes, [navigation.interviewHref("again", from)]);
});
