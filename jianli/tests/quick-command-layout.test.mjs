import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

const files = ["app/styles/base.css", "app/globals.css", "components/SiteHeader.module.css"];
const sheets = files.map(file => postcss.parse(readFileSync(new URL("../src/" + file, import.meta.url), "utf8")));
const home = postcss.parse(readFileSync(new URL("../src/app/Home.module.css", import.meta.url), "utf8"));
const header = sheets[2];
const launcher = ".account :global(.quick-command-bubble)";

test("report controls leave room for the fixed launcher above the header breakpoint", () => {
  const sidebar = postcss.parse(readFileSync(new URL("../src/components/SiteSidebar.module.css", import.meta.url), "utf8"));
  const insets = [];
  sidebar.walkRules(rule => {
    if (!rule.selector.includes(":has(.applicant-report-workspace)")) return;
    rule.walkDecls("padding-inline-end", decl => insets.push([rule.parent.params, decl.value]));
  });
  assert.deepEqual(insets, [["(min-width: 841px)", "68px"]]);
});

function narrowRule(sheet, maxWidth, selector) {
  const style = {};
  sheet.walkAtRules("media", media => {
    if (media.params !== `(max-width: ${maxWidth}px)`) return;
    media.walkRules(rule => {
      if (rule.selectors.includes(selector)) {
        rule.walkDecls(decl => { style[decl.prop] = decl.value; });
      }
    });
  });
  assert.ok(Object.keys(style).length, `${selector} at ${maxWidth}px`);
  return style;
}

test("投递记录和推荐岗位仅在助手移入页头后释放右侧留白", () => {
  const recommendations = postcss.parse(readFileSync(new URL("../src/components/RecommendationResults.module.css", import.meta.url), "utf8"));
  const tracking = "#main-content:has(.student-job-workspace)";
  const desktop = "#main-content:has(.report-workspace, .enterprise-review-page, .student-job-workspace)";
  assert.equal(narrowRule(sheets[0], 1399, desktop)["padding-inline-end"], "68px");
  assert.equal(narrowRule(sheets[0], 840, tracking)["padding-inline"], "24px");
  assert.equal(narrowRule(recommendations, 1279, ".workspace")["margin-inline-end"], "48px");
  assert.equal(narrowRule(recommendations, 840, ".workspace")["margin-inline-end"], "0");
});

test("the desktop launcher and fixed dialog share a corner and only the narrow launcher moves", () => {
  for (const selector of [".quick-command-bubble", ".quick-command-dialog"]) {
    const geometry = {};
    for (const sheet of sheets) {
      sheet.walkRules(rule => {
        if (!rule.selector.includes(selector) || rule.selector.includes("bubble-icon")) return;
        rule.walkDecls(/^(position|inset|right|bottom|top|left|width|max-width|height|border-radius)$/, decl => {
          if (rule.selector.includes(" kbd") || rule.selector.includes("trigger-label")) return;
          if (sheet === header && rule.selector === launcher) {
            assert.equal(rule.parent.name, "media");
            assert.equal(rule.parent.params, "(max-width: 840px)");
            return;
          }
          assert.ok(rule.selectors.includes(selector), rule.selector);
          assert.equal(rule.parent.type, "root", rule.selector);
          geometry[decl.prop] = decl.value;
        });
      });
    }
    assert.equal(geometry.position, "fixed");
    assert.equal(geometry.bottom, "24px");
    assert.equal(geometry.right, "14px");
    assert.equal(geometry.top, undefined);
    if (selector === ".quick-command-bubble") {
      assert.equal(geometry.width, "48px");
      assert.equal(geometry.height, geometry.width);
      assert.equal(geometry["border-radius"], "50%");
    } else {
      // A classic scrollbar may consume part of 100vw. Use the containing block as a cap.
      assert.equal(geometry["max-width"], "calc(100% - 28px)");
    }
  }
});

test("窄屏助手在吸顶账户栏内保留 44px 触控区，真实快捷提示避开两行导航", () => {
  const source = readFileSync(new URL("../src/components/SiteHeader.tsx", import.meta.url), "utf8");
  assert.match(source, /<div className=\{styles\.account\}>\s*<QuickCommandPalette membership=\{membership\}\s*\/>/);
  const bubble = narrowRule(header, 840, launcher);
  assert.equal(bubble.position, "relative");
  assert.equal(bubble.inset, "auto");
  assert.equal(bubble.flex, "0 0 44px");
  assert.equal(bubble.width, "44px");
  assert.equal(bubble.height, bubble.width);
  assert.equal(bubble.transition, undefined);
  assert.equal(bubble.transform, undefined);
  assert.equal(bubble.animation, undefined);
  for (const hint of [":global(.quick-command-trigger-label)", "kbd"]) {
    const style = narrowRule(header, 840, `${launcher} ${hint}`);
    assert.equal(style.top, "calc(100% + var(--assistant-hint-gap, 10px))");
    assert.equal(style.bottom, "auto");
  }
  for (const [width, selector] of [
    [799, ".header:not([data-public-home]) .account"],
    [680, ".header[data-public-home] .account"],
  ]) {
    assert.ok(parseFloat(narrowRule(header, width, selector)["--assistant-hint-gap"]) >= 44);
  }
});

test("极窄屏示例将岗位要求标签和正文分行，避免四字标签被挤断", () => {
  const row = narrowRule(home, 374, ".requirement");
  const label = narrowRule(home, 374, ".requirement > strong");
  assert.equal(row["flex-direction"], "column");
  assert.equal(row.gap, "4px");
  assert.equal(label.flex, "none");
  assert.equal(label["white-space"], "nowrap");
});

test("the assistant hint is hidden at rest and visible on hover or keyboard focus", () => {
  const visibility = new Map();
  sheets[0].walkRules(/quick-command-trigger-label/, rule => {
    rule.walkDecls("visibility", decl => visibility.set(decl.value, rule.selector));
  });
  assert.match(visibility.get("hidden"), /kbd/);
  assert.match(visibility.get("visible"), /:hover/);
  assert.match(visibility.get("visible"), /:focus-visible/);
});

test("the launcher and panel use the same white display face for the assistant mark", () => {
  const icon = {};
  sheets[0].walkRules(".quick-command-bubble-icon", rule => {
    rule.walkDecls(decl => { icon[decl.prop] = decl.value; });
  });
  assert.equal(icon.font, "700 24px/1 var(--font-display)");
  assert.equal(icon.color, "var(--paper-bg)");
});
