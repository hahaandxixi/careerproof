import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";

const require = createRequire(import.meta.url);
const { Children } = require("react");
const read = file => readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
function component(name, modules, window) {
  const code = transform(read("components/" + name + ".tsx"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", "window", code)(
    id => modules[id] ?? require(id), mod, mod.exports, window,
  );
  return mod.exports.default;
}
const nodes = node => !node?.props ? [] : [node, ...Children.toArray(node.props.children).flatMap(nodes)];
const source = { filePath: "pipeline.py", lineStart: 12, lineEnd: 12, snippet: "raise ValueError()", projectVersionId: "v1", projectFileId: "f1" };
const Panel = component("ReportSourcePanel", {
  react: { useState: value => [value], useEffect() {} },
  "@/lib/source-label": { compactSourceLabel: () => ({ fileName: source.filePath }), sourceLocationId: () => "citation-R1-E1" },
  "@/lib/report-workspace": { adoptedReportExplanation: () => null },
  "@/lib/material-report-link": { materialReportContext: () => new URLSearchParams() },
  "@/lib/source-limits": { sourceLimit: () => null },
  "@/lib/report-citations": {},
  "./EvidenceSnippet": { __esModule: true, default: () => null, evidenceFocusLines: () => [12] },
});
function citation({ owner = "a", id = "r", version = "v1", file = "f1", allowed = true, pinned = true } = {}) {
  const report = { candidateId: owner, id, materials: pinned ? [{ kind: "project", id: version }] : [] };
  const item = { requirementId: "req", skill: "Python", evidenceList: [{ ...source, projectVersionId: version, projectFileId: file }] };
  return nodes(Panel({ report, item, canOpenMaterial: allowed }));
}
const key = options => citation(options).find(node => node.props.evidence).props.readingKey;

test("only an applicant's fixed file has a session preference, scoped to account, report, version and file", () => {
  const original = key();
  assert.ok(original);
  for (const change of [{ owner: "b" }, { id: "r2" }, { version: "v2" }, { file: "f2" }]) assert.notEqual(key(change), original);
  for (const missing of [{ owner: "" }, { id: "" }, { file: null }, { pinned: false }, { allowed: false }]) assert.equal(key(missing), undefined);
  const link = citation().find(node => node.props.href?.startsWith("/materials/"));
  assert.equal(link.props.children, "查看完整文件");
  assert.equal(link.props.target, undefined);
});

test("focus reveals an offscreen hit inside the excerpt without moving a visible hit or focusing a toolbar action", () => {
  const article = citation().find(node => node.type === "article");
  const code = { scrollTop: 0, clientHeight: 320, getBoundingClientRect: () => ({ top: 100, bottom: 420 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 500 - code.scrollTop, bottom: 520 - code.scrollTop, height: 20 }) }) };
  const reader = { querySelector: () => code, closest: () => null };
  article.props.onFocus({ currentTarget: reader, target: {} });
  assert.equal(code.scrollTop, 0);
  article.props.onFocus({ currentTarget: reader, target: reader });
  assert.equal(code.scrollTop, 250);
  code.scrollTop += 10;
  article.props.onFocus({ currentTarget: reader, target: reader });
  assert.equal(code.scrollTop, 260);
});

test("the citation animation and reduced-motion marker never paint over the code surface", () => {
  const css = require("postcss").parse(read("app/styles/evidence-reader.css"));
  const markers = [];
  css.walkAtRules("keyframes", rule => { if (rule.params === "source-anchor-pulse") markers.push(rule); });
  css.walkRules(rule => { if (rule.selector.includes('[data-pulse="active"]')) markers.push(rule); });
  assert.ok(markers.some(rule => rule.parent.params === "(prefers-reduced-motion: reduce)"));
  for (const marker of markers) marker.walkDecls(decl => assert.doesNotMatch(decl.prop, /^background/));
});

function mountSnippet(sessionStorage, readingKey) {
  const slots = [];
  let cursor = 0, mounting = true;
  const Snippet = component("EvidenceSnippet", {
    "@/lib/source-label": { sourceLabel: () => source.filePath },
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = initial;
        return [slots[i], value => { slots[i] = value; }];
      },
      useEffect() {}, useRef: current => ({ current }), useLayoutEffect(run) { if (mounting) run(); },
    },
  }, { sessionStorage });
  const render = () => {
    cursor = 0;
    return nodes(Snippet({ evidence: source, readingKey }));
  };
  render();
  mounting = false;
  return () => render().find(node => node.props["aria-pressed"] !== undefined).props;
}
test("wrap survives a remount, can be switched off again, and the tab never stores source content", () => {
  const data = new Map();
  const storage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) };
  mountSnippet(storage, key())().onClick();
  assert.equal(data.size, 1);
  assert.equal(JSON.stringify([...data]).includes(source.snippet), false);
  const returned = mountSnippet(storage, key());
  assert.equal(returned()["aria-pressed"], true);
  assert.equal(mountSnippet(storage, key({ file: "f2" }))()["aria-pressed"], false);
  returned().onClick();
  assert.equal(mountSnippet(storage, key())()["aria-pressed"], false);
});

test("a blocked session store leaves local controls available", () => {
  const blocked = () => { throw new Error("Storage blocked"); };
  const control = mountSnippet({ getItem: blocked, setItem: blocked }, key());
  control().onClick();
  assert.equal(control()["aria-pressed"], true);
});
