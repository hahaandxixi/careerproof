// Round 10 P0-1: a job with no ready resume hands the visitor to the material
// workspace with a validated return hint, and the banner offers the way back only
// once a parsed resume exists.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as jobReturn from "../src/lib/job-return.js";
import * as resumePicker from "../src/lib/resume-picker.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const samples = JSON.parse(readFileSync(new URL("../src/app/demo/samples.json", import.meta.url), "utf8"));

function loadComponent(path, modules) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

const link = { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) };
const Picker = loadComponent("../src/components/ResumeVersionPicker.tsx", {
  "./RecommendationMaterialInfo": {},
  react: React,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": link,
  "@/lib/resume-picker": resumePicker,
  "@/lib/demo-display-identity.js": demoPresentation,
  "@/lib/job-return.js": jobReturn,
  "@/lib/job-return": jobReturn,
  "@/app/demo/samples.json": { __esModule: true, default: samples },
}).default;

test("a job id hint is validated before it is echoed into any link", () => {
  assert.equal(jobReturn.safeReturnJob("job-python-backend"), "job-python-backend");
  assert.equal(jobReturn.safeReturnJob("3f0b8c1a-9c2d-4d55-9a51-3f2b1c0d9e77"), "3f0b8c1a-9c2d-4d55-9a51-3f2b1c0d9e77");
  for (const bad of ["", "   ", "job python", "../job", "job/../x", "javascript:alert(1)", "a".repeat(120), null, undefined]) {
    assert.equal(jobReturn.safeReturnJob(bad), null, String(bad));
  }
  assert.equal(jobReturn.safeJobTitle("  Python\n后端  实习 "), "Python 后端 实习");
  assert.equal(jobReturn.safeJobTitle("x".repeat(300)).length, 120);
});

test("the return links keep the job, the title and the ready resume version", () => {
  const portfolio = new URL(jobReturn.portfolioJobReturnHref("job-python-backend", "Python 后端实习"), "https://x.invalid");
  assert.equal(portfolio.pathname, "/portfolio");
  assert.equal(portfolio.searchParams.get("returnJob"), "job-python-backend");
  assert.equal(portfolio.searchParams.get("jobTitle"), "Python 后端实习");
  assert.equal(jobReturn.jobReturnHref("job-python-backend", "resume-v9"), "/jobs/job-python-backend?resumeVersionId=resume-v9");
  assert.equal(jobReturn.jobReturnHref("job-python-backend"), "/jobs/job-python-backend");
  assert.equal(jobReturn.jobReturnQuery("job-python-backend", "Python 后端实习"), "?returnJob=job-python-backend&jobTitle=Python+%E5%90%8E%E7%AB%AF%E5%AE%9E%E4%B9%A0");
  assert.equal(jobReturn.jobReturnQuery("javascript:x", "t"), "");
});

test("the newest parsed resume decides the return target", () => {
  const resumes = [
    { id: "a", versions: [{ id: "old", status: "completed", versionNumber: 1, createdAt: "2026-12-01T00:00:00Z" }] },
    { id: "b", versions: [
      { id: "pending", status: "running", versionNumber: 3, createdAt: "2026-12-06T00:00:00Z" },
      { id: "new", status: "completed", versionNumber: 2, createdAt: "2026-12-05T00:00:00Z" },
    ] },
  ];
  assert.equal(jobReturn.latestReadyResumeVersion(resumes), "new");
  assert.equal(jobReturn.latestReadyResumeVersion([{ id: "c", versions: [{ id: "p", status: "running", versionNumber: 1, createdAt: "2026-12-06T00:00:00Z" }] }]), null);
});

test("a job with no ready resume offers the upload-and-return CTA", () => {
  const html = renderToStaticMarkup(React.createElement(Picker, {
    resumes: [], selectedId: "", onChange: () => {}, returnJob: "job-python-backend", jobTitle: "Python 后端实习",
  }));
  assert.match(html, /上传第一份简历并回到此岗位/);
  const anchor = /<a[^>]*href="([^"]+)"[^>]*>上传第一份简历并回到此岗位<\/a>/.exec(html);
  assert.ok(anchor, html);
  const href = new URL(anchor[1].replaceAll("&amp;", "&"), "https://x.invalid");
  assert.equal(href.pathname, "/portfolio");
  assert.equal(href.searchParams.get("returnJob"), "job-python-backend");
  assert.equal(href.searchParams.get("jobTitle"), "Python 后端实习");
  // Without a job context the picker keeps the plain materials hint.
  const plain = renderToStaticMarkup(React.createElement(Picker, { resumes: [], selectedId: "", onChange: () => {} }));
  assert.doesNotMatch(plain, /上传第一份简历并回到此岗位/);
  assert.match(plain, /还没有可用简历/);
});

test("a job with a parsed resume keeps the normal version chooser", () => {
  const resumes = [{ id: "resume-a", title: "个人简历", createdAt: "2026-12-05T00:00:00Z",
    versions: [{ id: "resume-v1", versionNumber: 1, originalFilename: "简历.pdf", createdAt: "2026-12-05T00:00:00Z", status: "completed", taskId: "t1", progress: 100, currentStep: null, errorMessage: null }] }];
  const html = renderToStaticMarkup(React.createElement(Picker, {
    resumes, selectedId: "resume-v1", onChange: () => {}, returnJob: "job-python-backend", jobTitle: "Python 后端实习",
  }));
  assert.doesNotMatch(html, /上传第一份简历并回到此岗位/);
  assert.match(html, /简历版本/);
  assert.match(html, /第 1 版/);
});

/* ---------------- Portfolio return banner ---------------- */

function renderBanner(search, resumes) {
  const Banner = loadComponent("../src/components/PortfolioJobReturnBanner.tsx", {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": link,
    "next/navigation": { useSearchParams: () => new URLSearchParams(search) },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/job-return.js": jobReturn,
    "@/lib/job-return": jobReturn,
    "@/lib/api/client": {},
  }).default;
  return renderToStaticMarkup(React.createElement(Banner, { resumes }));
}

const ready = [{ id: "r1", title: "个人简历", createdAt: "2026-12-06T00:00:00Z", versions: [
  { id: "resume-v1", versionNumber: 1, originalFilename: "简历.pdf", createdAt: "2026-12-06T00:00:00Z", status: "completed", taskId: "t", progress: 100, currentStep: null, errorMessage: null },
] }];

test("the banner names the job and only links back once a parse finished", () => {
  const waiting = renderBanner("returnJob=job-python-backend&jobTitle=Python+%E5%90%8E%E7%AB%AF%E5%AE%9E%E4%B9%A0", []);
  assert.match(waiting, /正在为「Python 后端实习」准备材料：上传并解析完成后，可直接回到同一岗位生成报告。/);
  assert.doesNotMatch(waiting, /回到「/);
  assert.match(waiting, /还没有解析完成的简历/);

  const readyHtml = renderBanner("returnJob=job-python-backend&jobTitle=Python+%E5%90%8E%E7%AB%AF%E5%AE%9E%E4%B9%A0", ready);
  assert.match(readyHtml, /正在为「Python 后端实习」准备材料/);
  const anchor = /<a[^>]*href="([^"]+)"[^>]*>回到「Python 后端实习」生成报告 →<\/a>/.exec(readyHtml);
  assert.ok(anchor, readyHtml);
  const href = new URL(anchor[1].replaceAll("&amp;", "&"), "https://x.invalid");
  assert.equal(href.pathname, "/jobs/job-python-backend");
  assert.equal(href.searchParams.get("resumeVersionId"), "resume-v1");
  assert.match(readyHtml, /class="btn"/, "回到岗位是深墨主按钮");
});

test("an absent or unsafe return hint renders no banner", () => {
  assert.equal(renderBanner("", ready), "");
  assert.equal(renderBanner("returnJob=javascript%3Aalert(1)&jobTitle=x", ready), "");
  assert.equal(renderBanner("returnJob=..%2Fjobs", ready), "");
  // A missing title still names the original job generically rather than echoing nothing.
  assert.match(renderBanner("returnJob=job-python-backend", ready), /正在为「原岗位」准备材料/);
});

test("job -> missing material -> portfolio -> back to the same job is one continuous chain", () => {
  // 1. The empty job page hands over a validated return hint.
  const pickerHtml = renderToStaticMarkup(React.createElement(Picker, {
    resumes: [], selectedId: "", onChange: () => {}, returnJob: "job-python-backend", jobTitle: "Python 后端实习",
  }));
  const handover = new URL(/<a[^>]*href="([^"]+)"[^>]*>上传第一份简历并回到此岗位<\/a>/.exec(pickerHtml)[1].replaceAll("&amp;", "&"), "https://x.invalid");
  assert.equal(handover.pathname, "/portfolio");
  // 2. The material workspace reads exactly those parameters back.
  const banner = renderBanner(handover.search.replace(/^\?/, ""), ready);
  assert.match(banner, /正在为「Python 后端实习」准备材料/);
  // 3. The return button goes to the same job and preselects the parsed version.
  const back = new URL(/<a[^>]*href="([^"]+)"[^>]*>回到「Python 后端实习」生成报告 →<\/a>/.exec(banner)[1].replaceAll("&amp;", "&"), "https://x.invalid");
  assert.equal(back.pathname, "/jobs/job-python-backend");
  assert.equal(back.searchParams.get("resumeVersionId"), "resume-v1");
});
