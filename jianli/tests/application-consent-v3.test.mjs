// 投递授权明细：固定材料版本、片段/原件边界，以及同 reportId 下的授权指纹失效。
// 沿用现有测试的 sucrase + react-dom/server 方式加载真实 TSX，不引入浏览器依赖。
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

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
const submit = await import(pathToFileURL(path.join(SRC, "components/ApplicationSubmit.tsx")).href);

const MATERIALS = [
  { kind: "resume", id: "resume-internal-2", title: "求职简历", versionNumber: 2, contentHash: "hash-resume" },
  { kind: "portfolio", id: "project-internal-77", title: "订单系统", versionNumber: 4, contentHash: "hash-project", materialRole: "portfolio" },
  { kind: "reference", id: "reference-internal-88", title: "接口规范", versionNumber: 1, contentHash: "hash-reference", materialRole: "reference" },
];

function render(materials = MATERIALS, items = (materials ?? []).filter(m => m?.kind !== "resume")
  .map(m => ({ evidence: {projectVersionId:m.id, filePath:"guide.md", lineStart:1, lineEnd:1} }))) {
  return renderToStaticMarkup(React.createElement(submit.default, { report: {
    id: "r-same-report", jobId: "job-1", candidateId: "student-1", jobTitle: "Python 后端开发实习生",
    createdAt: "2026-11-20T09:00:00+08:00", reviewRevision: 3, materials, items,
  } }));
}

test("授权只列简历和引用所指向的固定版本，私有材料不随报告投递", () => {
  const all = [...MATERIALS, {kind:"project",id:"practice",title:"历史练习",versionNumber:3}];
  const html = render(all, [{evidenceList:[{projectVersionId:MATERIALS[1].id,
    filePath:"src/order.py",lineStart:1,lineEnd:2}]}]);
  assert.match(html,/简历 1 份 · 引用作品 1 份 · 匹配报告 1 份/);
  assert.match(html,/订单系统 · 第 4 版/);
  assert.doesNotMatch(html,/接口规范|历史练习/);
  assert.equal(all.length,4);
});

test("固定输入材料的名称和版本以紧凑中文展示，且不泄露内部 ID 或内容哈希", () => {
  const html = render();
  assert.match(html, /订单系统 · 第 4 版<small>项目证据/);
  assert.match(html, /接口规范 · 第 1 版<small>参考资料/);
  for (const name of ["求职简历", "订单系统", "接口规范"]) assert.equal(html.split(name + " · 第").length, 2);
  assert.match(html, /求职简历 · 第 2 版/);
  for (const secret of ["resume-internal-2", "project-internal-77", "reference-internal-88", "hash-resume", "hash-project", "hash-reference"]) {
    assert.ok(!html.includes(secret), `授权明细不得显示内部标识：${secret}`);
  }
});

test("项目证据只以引用片段出现，唯一可下载的是固定简历原文件", () => {
  const html = render();
  assert.equal(html.match(/仅看引用片段，不可下载/g)?.length, 2);
  assert.equal(html.match(/查看报告后可下载简历原件/g)?.length, 1);
  assert.match(html, /匹配报告及评分.*可查看/);
  assert.match(html, /全部报告评分/);
  assert.match(html, /正在读取接收方/);
  assert.match(html, /type="checkbox"[^>]* disabled=""/);
  assert.match(html, /重新授权/);
  assert.doesNotMatch(html, /面试邀请由 HR 发出|本次授权范围/);
  assert.match(html, /未完成的面试安排会取消/);
  assert.doesNotMatch(html, /已选|部分授权|不共享|本次不授权下载简历|aria-pressed|consent-check|取消选择材料后|只想分享部分/);
  assert.equal(html.match(/type="checkbox"/g)?.length, 1);
});

test("同一 reportId 下材料或版本变化也会改变授权指纹，避免沿用旧同意", () => {
  const key = submit.applicationConsentMaterialsKey;
  const unchanged = MATERIALS.map(material => ({ ...material }));
  assert.equal(key(MATERIALS), key(unchanged), "材料内容不变时指纹必须稳定");

  const versionChanged = MATERIALS.map(material => material.kind === "portfolio" ? { ...material, versionNumber: 5 } : material);
  assert.notEqual(key(MATERIALS), key(versionChanged), "版本变化必须使旧同意失效");

  const hashChanged = MATERIALS.map(material => material.kind === "resume" ? { ...material, contentHash: "hash-resume-2" } : material);
  assert.notEqual(key(MATERIALS), key(hashChanged), "固定内容变化必须使旧同意失效");
});

test("只有简历时不显示不存在的项目权限，授权复选框保持未勾选", () => {
  const html = render([MATERIALS[0]]);
  assert.ok(!html.includes("<ul"), "没有项目或参考资料时不渲染空列表");
  assert.doesNotMatch(html, /仅看引用片段|项目证据/);
  assert.match(html, /查看报告后可下载简历原件/);
  const input = /<input[^>]*type="checkbox"[^>]*>/.exec(html)?.[0] ?? "";
  assert.ok(input, "必须保留授权复选框");
  assert.ok(!/\bchecked\b/i.test(input), `授权不得预勾选：${input}`);
});

test("缺失、无效或重复材料默认不可授权，不会回退为部分授权", () => {
  const invalid = [
    null, [],
    [{ kind: "resume", id: "", title: "简历", versionNumber: 2 }],
    [{ kind: "resume", id: "resume-1", title: "简历", versionNumber: 0 }],
    [{ kind: "resume", id: "resume-1", title: "简历" }],
    MATERIALS.concat([MATERIALS[0]]),
  ];
  for (const materials of invalid) {
    const html = render(materials);
    const input = /<input[^>]*type="checkbox"[^>]*>/.exec(html)?.[0] ?? "";
    assert.ok(input);
    assert.match(input, /\bdisabled\b/);
    assert.ok(!/\bchecked\b/i.test(input));
    assert.match(html, /材料版本无法核对/);
    assert.doesNotMatch(html, /已选|部分授权|不共享/);
  }
});

test("引用折叠并按要求去重。只显示固定版本的文件和行号", () => {
  const source = {projectVersionId: MATERIALS[1].id, filePath:"src/order.py", lineStart:3,
    lineEnd:9, projectFileId:"file-id", snippet:"private code", contentHash:"private hash"};
  const reference = {...source, projectVersionId: MATERIALS[2].id, filePath:"docs/spec.md"};
  const html = render(MATERIALS, [
    {evidence:source, evidenceList:[source, reference, source]},
    {evidence:source}, {evidenceList:[]},
  ]);
  assert.match(html, /<details><summary>核对报告与引用范围/);
  assert.doesNotMatch(html, /<details[^>]* open|private code|private hash|file-id|project-internal/);
  assert.equal(html.match(/项目证据「订单系统」第 4 版 · src\/order.py 第 3–9 行/g)?.length, 2);
  assert.match(html, /参考资料「接口规范」第 1 版 · docs\/spec.md/);
  assert.match(html, /无引用/);
});

test("错版、同名歧义、简历及私有路径不带出来源", () => {
  const item = {filePath:"private.txt",lineStart:1,lineEnd:1};
  const html = render([...MATERIALS, {...MATERIALS[1], versionNumber:6}], [{evidenceList:[
    ...["unknown", MATERIALS[0].id, MATERIALS[1].id].map(projectVersionId => ({...item, projectVersionId})),
    {...item, projectVersionId:MATERIALS[2].id, filePath:"C:/sensitive/other.ts"},
    {...item, projectVersionId:MATERIALS[2].id, lineEnd:0},
  ]}]);
  assert.match(html, /无法核对固定材料版本/);
  assert.match(html, /无法显示文件或行号/);
  assert.doesNotMatch(html, /private.txt|sensitive|other.ts|unknown/);
});
