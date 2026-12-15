import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "postcss";

const sheet = name => parse(readFileSync(new URL("../src/components/" + name + ".module.css", import.meta.url), "utf8"));
const tabs = sheet("ApplicantWorkbench");
const hr = sheet("RecruitmentDesk");
const department = sheet("ApplicationBoard");

function at(scope, name, params) {
  const block = scope.nodes.find(node => node.type === "atrule" && node.name === name && node.params === params);
  assert.ok(block, params);
  return block;
}

function style(scope, selector) {
  const rules = scope.nodes.filter(node => node.type === "rule" && node.selectors.includes(selector));
  assert.ok(rules.length, selector);
  return Object.fromEntries(rules.flatMap(rule => rule.nodes.filter(node => node.type === "decl")
    .map(node => [node.prop, node.value])));
}

test("窄屏工作台五个入口按 3 + 2 分行，加载数量时不挤走投递记录", () => {
  const narrow = at(tabs, "media", "(max-width: 560px)");
  const bar = style(narrow, ".tabBar");
  const link = style(narrow, ".tab");
  const first = style(narrow, '.tab[data-workbench-tab="overview"]');
  const count = style(narrow, ".tab .count");
  assert.equal(style(tabs, ".tabBar")["flex-wrap"], "wrap");
  assert.equal(style(narrow, ".tracking")["margin-inline-start"], "0");
  assert.equal(link["min-inline-size"], "0");
  assert.equal(link["min-block-size"], "44px");
  assert.equal(link["flex-wrap"], "wrap");
  assert.equal(link["white-space"], "normal");
  assert.equal(count["max-inline-size"], "100%");
  assert.equal(count["overflow-wrap"], "anywhere");
  assert.equal(count["white-space"], "normal");

  // Available widths vary by page gutters and classic scrollbars.
  const gap = parseFloat(bar["column-gap"]);
  const basis = parseFloat(link.flex.split(" ").at(-1)) / 100;
  const lead = parseFloat(first["flex-basis"]) / 100;
  for (const width of [213, 221, 257, 291, 327, 342, 358, 480]) {
    const free = width - (lead + 2 * basis) * width - 2 * gap;
    assert.ok(free >= 0 && free < basis * width + gap, "only three links on the first line at " + width);
    assert.ok(lead * width + free / 3 >= 44, "overview touch target at " + width);
    assert.ok(2 * basis * width + gap <= width, "two links on the second line at " + width);
  }
});

test("HR 长报告仅在桌面双栏时固定名单，键盘焦点留在滚动区内", () => {
  const desktop = at(hr, "media", "screen and (min-width: 1024px)");
  const split = at(desktop, "container", "desk (width > 690px)");
  const sticky = style(split, ".workspace .roster");
  assert.equal(sticky.position, "sticky");
  assert.equal(sticky["inset-block-start"], "calc(var(--nav-h) + 16px)");
  assert.equal(sticky["max-height"], "calc(100dvh - var(--nav-h) - 32px)");
  assert.equal(style(hr, ".roster")["overflow-y"], "auto");
  assert.equal(sticky["scroll-padding-block"], "16px");
  assert.equal(style(split, ".workspace .roster :focus-visible")["scroll-margin-block"], "16px");
  const single = at(hr, "container", "desk (max-width: 690px)");
  assert.equal(style(single, ".roster")["max-height"], "220px");
  assert.equal(style(single, ".workspace")["grid-template-columns"], "minmax(0, 1fr)");
});

test("HR 与用人部门的授权材料按相同字号分组，长标题可换行", () => {
  const reader = ' > section[aria-label="本次授权材料"] > section';
  const report = ".board :global(#selected-application-report)";
  for (const [scope, heading, spacing] of [[department, report, report], [hr, ".detail", ".desk .detail"]]) {
    const title = style(scope, heading + reader + " > h3");
    assert.equal(title["font-size"], "16px");
    assert.equal(title["line-height"], "1.5");
    assert.equal(title["overflow-wrap"], "anywhere");
    assert.equal(style(scope, spacing + reader + " + section")["margin-block-start"], "20px");
  }
});

test("助手移入页头后，两端释放阅读区右侧留白", () => {
  const narrow = scope => at(scope, "media", "(max-width: 840px)");
  const frame = ":global(main#main-content):has(.board)";
  assert.equal(style(narrow(hr), ".desk")["padding-inline-end"], "0");
  assert.equal(style(narrow(department), frame)["padding-inline-end"], "1.5rem");
  assert.equal(style(at(department, "media", "(max-width: 639px)"), frame)["padding-inline-end"], "1rem");
});

const globalStyles = parse(readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8"));

test("候选人对照示例允许页面列缩小，宽表保留内层横向滚动", () => {
  const page = style(globalStyles, ".demo-heatmap-page");
  assert.equal(page["grid-template-columns"], "minmax(0, 1fr)");
  assert.ok(!page["overflow-x"] && !page.overflow);
  const demo = readFileSync(new URL("../src/components/HeatmapDemo.tsx", import.meta.url), "utf8");
  assert.match(demo, /className="overflow-x-auto">\s*<table/);
});

test("岗位描述框获得键盘焦点时给视口底部留出阅读空间", () => {
  const job = readFileSync(new URL("../src/components/JobForm.tsx", import.meta.url), "utf8");
  assert.match(job, /<textarea ref=\{descriptionRef\} className="[^"]*job-description-field/);
  const focus = style(globalStyles, "html:has(.job-description-field:focus-visible)");
  assert.equal(focus["scroll-padding-block-end"], "min(20vh, 150px)");
});
