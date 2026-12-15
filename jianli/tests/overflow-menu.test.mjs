import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");

test("overflow dismisses on outside pointerdown, focus leave and Escape", () => {
  const source = readFileSync(new URL("../src/components/OverflowMenu.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  let focusSummary = 0;
  const doc = new EventTarget();
  const inside = {};
  const disclosure = { ownerDocument: doc, open: true, contains: node => node === inside,
    querySelector: () => ({ focus: () => { focusSummary++; } }),
  };
  let clear;
  const hooks = { useRef: () => ({ current: disclosure }), useEffect: effect => { clear = effect(); } };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => id === "react" ? hooks : require(id), mod, mod.exports);
  const menu = mod.exports.default({ label: "更多操作", name: "items", className: "menu", popoverClassName: "popover" });
  const pointer = path => doc.dispatchEvent(Object.assign(new Event("pointerdown"), { composedPath: () => path }));

  pointer([inside, disclosure, doc]);
  assert.equal(disclosure.open, true);
  pointer([doc]);
  assert.equal(disclosure.open, false);
  disclosure.open = true;
  menu.props.onBlur({ currentTarget: disclosure, relatedTarget: inside });
  assert.equal(disclosure.open, true);
  menu.props.onBlur({ currentTarget: disclosure, relatedTarget: {} });
  assert.equal(disclosure.open, false);
  assert.equal(focusSummary, 0);

  disclosure.open = true;
  let prevented = false;
  menu.props.onKeyDown({ key: "Escape", currentTarget: disclosure, preventDefault() { prevented = true; } });
  assert.equal(disclosure.open, false);
  assert.equal(focusSummary, 1);
  assert.equal(prevented, true);
  clear();
  disclosure.open = true;
  pointer([doc]);
  assert.equal(disclosure.open, true);
});
