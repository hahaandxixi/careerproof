import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import { verifySurfaceTokens } from "../scripts/verify-apca-wcag-tokens.mjs";

const FRONT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.join(FRONT_ROOT, "src");

function walkSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkSourceFiles(full));
    else if (/\.(ts|tsx|css)$/.test(entry.name)) results.push(full);
  }
  return results;
}

test("Fusion Plan E semantic tokens and accessibility/CJK typography guardrails exist", () => {
  const tokens = fs.readFileSync(path.join(SRC_ROOT, "app/styles/tokens.css"), "utf8");
  for (const requiredToken of [
    "--bg-canvas: #F6F5F1;",
    "--ink-primary: #102D44;",
    "--tone-amber-edge: #B77928;",
    "--status-success: #237965;",
    "--bg-surface: #ffffff;",
    "--bg-subtle: #f5f6f5;",
    "--bg-code-light: #f7fafd;",
    "--bg-pulse-row: #dceafe;",
    "--bg-anchor-dark: #081c30;",
    "--border-hairline: #dadbd7;",
    "--border-control: #747f85;",
    "--accent-primary: #102D44;",
    "--sem-verified-fg: #065f46;",
    "--sem-guardrail-fg: #9a3412;",
    "--sem-revoked-fg: #991b1b;",
    "--sem-rag-sem-fg: #1e40af;",
    "--sem-rag-lex-fg: #7c2d12;",
  ]) {
    assert.ok(tokens.includes(requiredToken), `Missing token in tokens.css: ${requiredToken}`);
  }

  const base = fs.readFileSync(path.join(SRC_ROOT, "app/styles/base.css"), "utf8");
  assert.match(base, /scroll-padding-top:\s*calc\(var\(--nav-h,\s*68px\)\s*\+\s*20px\)/);
  assert.match(base, /text-autospace:\s*normal;/);
  assert.match(base, /font-variant-ligatures:\s*none;/);
  assert.match(base, /font-weight:\s*600;/);

  const tailwindConfig = fs.readFileSync(path.join(FRONT_ROOT, "tailwind.config.ts"), "utf8");
  for (const key of ["canvas", "surface", "subtle", "codeLight", "pulseRow", "anchorDark", "hairline", "controlBorder"]) {
    assert.ok(tailwindConfig.includes(`${key}:`), `Missing Tailwind token bridge: ${key}`);
  }
});

test("Anti-slop guardrail: zero cyber/warm-paper cliché tokens or backdrop-blur in jianli/src", () => {
  const forbiddenPatterns = [
    /\bindigo-\d+/i,
    /\bpurple-\d+/i,
    /\bviolet-\d+/i,
    /\bbackdrop-blur\b/i,
    /\bbg-clip-text\b/i,
    /#cc785c\b/i,
    /#f6f5f2\b/i,
    /#94a3b8\b/i,
    /backdrop-filter\s*:/i,
  ];
  const violations = [];
  for (const file of walkSourceFiles(SRC_ROOT)) {
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(FRONT_ROOT, file).replace(/\\/g, "/");
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(content)) {
        violations.push(`${rel} matched ${pattern}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("frontend styles keep literal colors in the root or dark token palette", () => {
  const palette = path.join(SRC_ROOT, "app/styles/tokens.css");
  const literal = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[.\d-]/i;
  const violations = [];
  for (const file of walkSourceFiles(SRC_ROOT).filter(name => name.endsWith(".css"))) {
    const sheet = postcss.parse(fs.readFileSync(file, "utf8"), { from: file });
    sheet.walkDecls(declaration => {
      if (file === palette) {
        if (!declaration.prop.startsWith("--") || ![":root", '[data-theme="dark"]'].includes(declaration.parent.selector)) {
          violations.push(`tokens.css:${declaration.source.start.line} ${declaration.prop}`);
        }
      } else if (literal.test(declaration.value)) {
        violations.push(`${path.relative(SRC_ROOT, file)}:${declaration.source.start.line} ${declaration.prop}`);
      }
    });
  }
  assert.deepEqual(violations, []);
});

test("page canvas, progress and evidence count tokens meet the surface contrast thresholds", () => {
  const tokens = fs.readFileSync(path.join(SRC_ROOT, "app/styles/tokens.css"), "utf8");
  const result = verifySurfaceTokens(tokens);
  assert.deepEqual(result.pairs.filter(pair => !pair.passed), []);
  assert.equal(result.passed, true);
  assert.match(tokens, /--font-display:\s*"Noto Serif SC",\s*"Source Han Serif SC",\s*"Songti SC",\s*"STSong",\s*"SimSun",\s*Georgia,\s*serif;/);
});
