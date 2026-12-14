import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

const files = ["app/styles/base.css", "app/globals.css", "components/SiteHeader.module.css"];
const sheets = files.map(file => postcss.parse(readFileSync(new URL("../src/" + file, import.meta.url), "utf8")));

test("the assistant and panel share one fixed corner across pages and breakpoints", () => {
  for (const selector of [".quick-command-bubble", ".quick-command-dialog"]) {
    const geometry = {};
    for (const sheet of sheets) {
      sheet.walkRules(rule => {
        if (!rule.selector.includes(selector) || rule.selector.includes("bubble-icon")) return;
        rule.walkDecls(/^(position|right|bottom|top|left|width|height|border-radius)$/, decl => {
          if (rule.selector.includes(" kbd") || rule.selector.includes("trigger-label")) return;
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
    }
  }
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
