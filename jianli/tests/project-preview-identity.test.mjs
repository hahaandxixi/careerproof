import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import test from "node:test";
import React from "react";
import { renderToPipeableStream } from "react-dom/server";
import { transform } from "sucrase";
import * as presentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const stub = { __esModule: true, default: () => null };
const nodes = value => Array.isArray(value) ? value.flatMap(nodes)
  : React.isValidElement(value) ? [value, ...nodes(value.props.children)] : [];

function load(file, modules, extra = "") {
  const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(source + extra, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id =>
    modules[id] ?? (id.startsWith("react") ? require(id) : stub), mod, mod.exports);
  return mod.exports;
}

function renderHtml(tree) {
  const output = new PassThrough();
  const stream = renderToPipeableStream(tree, {
    onAllReady: () => stream.pipe(output),
    onError: error => output.destroy(error),
  });
  return text(output);
}

function fixture(title = "CSV <订单> & 核对", number = 1) {
  const session = new AbortController();
  let user = { id: "owner", role: "student" };
  const modules = {
    "@/lib/demo-display-identity.js": presentation,
    "@/lib/api/client": { bindApiSession: () => ({ signal: session.signal }) },
    "./AuthProvider": { useAuth: () => ({ user }) },
    "next/navigation": { useSearchParams: () => new URLSearchParams("title=forged&versionNumber=888&fileId=f&lineStart=9") },
    "./material-cards.module.css": { __esModule: true, default: {} },
  };
  const { MaterialDetailPane } = load("app/portfolio/page.tsx", modules, "\nexport { MaterialDetailPane };");
  const item = { kind: "project", title, versionId: "v2", versionNumber: 2, status: "completed", createdAt: "2026-12-12" };
  const history = [{ ...item, key: "old", versionId: "v1", versionNumber: number }];
  const card = MaterialDetailPane({ item, title: presentation.displayMaterialTitle(title, item.versionId),
    history, ownerId: user.id, previewQuery: id => "materialVersion=" + id });
  const old = nodes(card).find(node => node.props.historical);
  const links = [old.type(old.props), card].map(tree =>
    nodes(tree).find(node => node.props.href?.startsWith("/materials/project/")).props);
  const identity = load("components/ProjectPreviewIdentity.tsx", modules);
  modules["@/components/ProjectPreviewIdentity"] = identity;
  const Preview = load("components/MaterialPreview.tsx", {
    ...modules, "./ProjectPreviewIdentity": identity,
    "./ProjectFileReader": { __esModule: true, default: props => props.beforeFiles([]) },
  }).default;
  const render = (id = "v1", back = "/portfolio?materialVersion=" + id) =>
    renderHtml(React.createElement(Preview, { id, reportReturnHref: back }));
  const readerProps = () => nodes(Preview({ id: "v1", reportReturnHref: "/portfolio?materialVersion=v1" }))
    .find(node => node.props.beforeFiles).props;
  return { render, links, session, readerProps, switchTo: next => { user = next; } };
}

test("both portfolio links carry just their own version, with an escaped display name outside the URL", async () => {
  const { links, render } = fixture();
  for (const [index, link] of links.entries()) {
    assert.doesNotMatch(link.href, /CSV|owner|versionNumber/);
    await link.onNavigate();
    const html = await render("v" + (index + 1));
    assert.match(html, /CSV &lt;订单&gt; &amp; 核对/);
    assert.ok(html.replaceAll("<!-- -->", "").includes("第 " + (index + 1) + " 版"));
    assert.doesNotMatch(html, /forged|888/);
    assert.doesNotMatch(await render(index ? "v1" : "v2"), /CSV/);
  }
});

test("account switch, session invalidation, report and recommendation never inherit the portfolio label", async () => {
  const { links, render, session, switchTo } = fixture();
  await links[0].onNavigate();
  assert.match(await render(), /CSV/);
  for (const back of ["/reports/r#rule-source", "/recommendations", null]) {
    assert.doesNotMatch(await render("v1", back), /CSV/);
  }
  for (const user of [null, { role: "student", id: "other" }, { role: "enterprise", id: "owner" }]) {
    switchTo(user);
    assert.doesNotMatch(await render(), /CSV/);
  }
  switchTo({ role: "student", id: "owner" });
  session.abort();
  assert.doesNotMatch(await render(), /CSV/);
});

test("direct or incomplete metadata never substitutes a URL, file name or invalid number", async () => {
  for (const [title, number] of [["  ", 2], ["CSV", 0], ["CSV", -1], ["CSV", 1.5]]) {
    const { links, render } = fixture(title, number);
    assert.doesNotMatch(await render(), /forged|888|CSV|第 .* 版/);
    await links[0].onNavigate();
    assert.doesNotMatch(await render(), /forged|888|CSV|第 .* 版/);
  }
});

test("the real reader hides the clicked title while pending and after directory access is revoked", async () => {
  const { links, readerProps } = fixture("CSV（合成演示）");
  await links[0].onNavigate();
  const props = readerProps();
  assert.deepEqual([props.initialFileId, props.initialLineStart, props.initialLineEnd], ["f", 9, 9]);
  for (const revoked of [true, false]) {
    const slots = [], effects = [], requests = [];
    let cursor = 0;
    const reader = load("components/ProjectFileReader.tsx", {
      react: {
        useState(initial) {
          const i = cursor++;
          if (!(i in slots)) slots[i] = initial;
          return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
        },
        useEffect: effect => effects.push(effect),
      },
      "./AccessGate": { ErrorNotice: ({ message }) => React.createElement("p", null, message) },
      "@/lib/api/client": { errorMessage: error => error.message, api: {
        async listProjectFiles(id) {
          requests.push(id);
          if (revoked) throw new Error("无权访问");
          return [];
        },
      } },
    }).default;
    const pending = await renderHtml(reader(props));
    assert.match(pending, /加载解析结果/);
    assert.doesNotMatch(pending, /CSV/);
    const cleanups = effects.splice(0).map(run => run());
    await new Promise(setImmediate);
    cursor = 0;
    const settled = await renderHtml(reader(props));
    assert.deepEqual(requests, ["v1"]);
    assert.match(settled, revoked ? /无权访问/ : /CSV/);
    assert.doesNotMatch(settled, revoked ? /CSV|第 1 版/ : /合成演示/);
    for (const cleanup of cleanups) cleanup?.();
  }
});

test("a session revoked during navigation cannot publish a late title", async () => {
  const { links, render, session } = fixture();
  const pending = links[0].onNavigate();
  session.abort();
  await pending;
  assert.doesNotMatch(await render(), /CSV/);
});
