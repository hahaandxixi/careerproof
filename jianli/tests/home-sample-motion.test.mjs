import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HOME_SAMPLE_IDS, HOME_SAMPLE_ROTATE_MS, nextHomeSampleId } from "../src/lib/home-sample-motion.ts";

const css = readFileSync(new URL("../src/app/Home.module.css", import.meta.url), "utf8");

test("the three-direction switch eases colors and reveals story pieces in a staggered beat", () => {
  for (const name of ["accent", "strong", "tint", "edge", "deep", "deep-bar", "deep-ink", "deep-muted", "bright", "deep-line"]) {
    assert.match(css, new RegExp(`@property --sample-${name} \\{ syntax: "<color>"; inherits: true; initial-value: transparent; \\}`), name);
  }
  assert.match(css, /transition:\s*--sample-accent 360ms var\(--ease-ui-out\),/);
  assert.match(css, /@keyframes story-settle/);
  assert.match(css, /@keyframes story-piece/);
  assert.match(css, /\.story > \* \{ animation: story-piece 380ms var\(--ease-ui-out\) both; \}/);
  assert.match(css, /\.story > \*:nth-child\(5\) \{ animation-delay: 130ms; \}/);
  assert.match(css, /\.examples input:checked \+ label \{[^}]*animation: tab-pop 300ms var\(--ease-ui-out\); \}/);
});

test("reduced motion keeps all three directions usable without transitions or reveals", () => {
  const reduce = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduce, /\.story > \*, \.examples input:checked \+ label \{ animation: none; \}/);
  assert.match(reduce, /\.paperStack \{ transition: none; \}/);
});

test("home sample auto-rotation loops data → ops → dev → data every 3000ms", () => {
  assert.equal(HOME_SAMPLE_ROTATE_MS, 3000);
  assert.deepEqual([...HOME_SAMPLE_IDS], ["sample-data", "sample-ops", "sample-dev"]);
  assert.equal(nextHomeSampleId("sample-data"), "sample-ops");
  assert.equal(nextHomeSampleId("sample-ops"), "sample-dev");
  assert.equal(nextHomeSampleId("sample-dev"), "sample-data");
  const component = readFileSync(new URL("../src/components/HomeSampleAutoRotate.tsx", import.meta.url), "utf8");
  assert.match(component, /window\.setTimeout\(/);
  assert.match(component, /prefers-reduced-motion: reduce/);
  assert.match(component, /fieldset\.addEventListener\("change", reset\)/);
  assert.match(component, /if \(reducedMotion \|\| hidden\) return;/);
  assert.doesNotMatch(component, /暂停轮播|继续轮播|autoplayToggle/);
  assert.doesNotMatch(css, /autoplayToggle/);
});
