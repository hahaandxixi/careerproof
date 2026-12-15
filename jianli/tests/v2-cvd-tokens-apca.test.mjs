import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import autoprefixer from "autoprefixer";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import {
  apcaContrast,
  parseDiffTokens,
  relativeLuminance,
  verifyDiffTokens,
  wcagContrastRatio,
} from "../scripts/verify-apca-wcag-tokens.mjs";

const frontendRoot = fileURLToPath(new URL("../", import.meta.url));
const biomeCli = join(frontendRoot, "node_modules/@biomejs/biome/bin/biome");
const colorRule = "biome-rules/no-hardcoded-colors.grit";

const tokens = readFileSync(
  new URL("../src/app/styles/tokens.css", import.meta.url),
  "utf8",
);
const diffStyles = readFileSync(
  new URL("../src/app/styles/cvd-diff.css", import.meta.url),
  "utf8",
);

function assertNear(actual, expected) {
  assert.ok(
    Math.abs(actual - expected) < 1e-12,
    `Expected ${expected}, received ${actual}`,
  );
}

function runBiome(cwd, ...args) {
  const result = spawnSync(process.execPath, [biomeCli, ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

test("WCAG 2.2 luminance uses both sRGB transfer branches and the three channel weights", () => {
  assert.equal(relativeLuminance("#000"), 0);
  assert.equal(relativeLuminance("#FFF"), 1);
  assert.equal(relativeLuminance("#f00"), 0.2126);
  assert.equal(relativeLuminance("#0F0"), 0.7152);
  assert.equal(relativeLuminance("#00f"), 0.0722);
  assertNear(relativeLuminance("#0A0A0A"), 0.003035269835488375);
  assertNear(relativeLuminance("#0B0B0B"), 0.003346535763899161);
});

test("WCAG contrast is symmetric, including identical colors and the 21:1 limit", () => {
  assert.equal(wcagContrastRatio("#000", "#FFF"), 21);
  assert.equal(wcagContrastRatio("#ffffff", "#000000"), 21);
  assert.equal(wcagContrastRatio("#abc", "#AABBCC"), 1);
  assertNear(wcagContrastRatio("#777", "#fff"), 4.478089453577214);
});

test("APCA-W3 returns signed reference contrasts and clips low contrast in both polarities", () => {
  assertNear(apcaContrast("#000", "#FFF"), 106.04067321268862);
  assertNear(apcaContrast("#FFF", "#000"), -107.88473318309848);
  assert.equal(apcaContrast("#abc", "#AABBCC"), 0);
  assert.equal(apcaContrast("#0A0A0A", "#0B0B0B"), 0);
  assert.equal(apcaContrast("#888", "#949494"), 0);
  assert.equal(apcaContrast("#949494", "#888"), 0);
});

test("the contrast functions reject non-hex and transparent inputs", () => {
  for (const invalid of [
    "",
    "#ab",
    "#abcd",
    "#aabbccdd",
    "#ggg",
    "rgb(0 0 0)",
    null,
  ]) {
    assert.throws(() => relativeLuminance(invalid), TypeError);
    assert.throws(() => apcaContrast("#fff", invalid), TypeError);
  }
});

test("token parsing resolves fallback hex and converts the conditional OKLCH declarations", () => {
  const palettes = parseDiffTokens(tokens);
  assert.equal(palettes.light["--diff-canvas"].toUpperCase(), "#F7FAFD");
  assert.equal(palettes.dark["--diff-canvas"], "#0F1924");
  assert.equal(palettes.light["--diff-body-ink"], "#0F172A");
  assert.equal(palettes.dark["--diff-body-ink"], "#DDE4EB");
  for (const [theme, kind, ...colors] of [
    ["light", "add", "#E5F2FD", "#D9EDFD", "#084E82", "#0C74B7"],
    ["light", "del", "#FDEEE5", "#FDE8DC", "#8A2E0D", "#C15627"],
    ["light", "mod", "#E9EDF2", "#DDE3E9", "#38424E", "#606A76"],
    ["dark", "add", "#0C2234", "#0B334F", "#AFDAFD", "#50A0DD"],
    ["dark", "del", "#331A0F", "#482311", "#FDC9AB", "#E68A58"],
    ["dark", "mod", "#1E2226", "#2A3035", "#CFD5DC", "#8E96A0"],
  ]) {
    assert.deepEqual(
      ["line", "word", "ink", "border"].map(
        (role) => palettes[theme][`--diff-${kind}-${role}`],
      ),
      colors,
    );
  }
  assert.match(tokens, /--bg-anchor-dark:\s*#081c30;/i);
  assert.match(tokens, /--ease-ui-out:\s*cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  for (const [token, color] of [
    ["add-line", "oklch(0.955 0.020 244)"],
    ["add-ink", "oklch(0.415 0.107 248)"],
    ["del-line", "oklch(0.958 0.020 52)"],
    ["del-ink", "oklch(0.435 0.132 38)"],
  ]) {
    assert.ok(tokens.includes(`--diff-${token}: ${color};`));
  }
  assert.deepEqual(parseDiffTokens(tokens, "oklch"), palettes);
  const withUnits = tokens.replace(
    "oklch(0.955 0.020 244)",
    "oklch(95.5% 5% 244deg / 100%)",
  );
  assert.equal(
    parseDiffTokens(withUnits, "oklch").light["--diff-add-line"],
    "#E5F2FD",
  );
  assert.doesNotMatch(
    tokens,
    /#(?:94a3b8|cc785c|f6f5f2)\b|\b(?:indigo-|purple-|violet-|backdrop-blur)/i,
  );
});

test("token parsing requires explicit values for both themes and catches invalid aliases", () => {
  assert.throws(
    () => parseDiffTokens(tokens.replace("--diff-del-word: #482311;", "")),
    /Missing dark token --diff-del-word/,
  );
  assert.throws(
    () =>
      parseDiffTokens(
        tokens.replace(
          "--diff-add-line: #E5F2FD;",
          "--diff-add-line: oklch(0.955 0.020 244);",
        ),
      ),
    /Expected a hex color for light token --diff-add-line/,
  );
  assert.throws(
    () =>
      parseDiffTokens(
        tokens.replace("var(--bg-code-light)", "var(--diff-canvas)"),
      ),
    /Circular alias for light token --diff-canvas/,
  );
});

test("all 65 pre-diff design tokens remain in the unconditional root theme", () => {
  const baseline = `
    nav-h bg-canvas bg-surface bg-subtle bg-code-light bg-pulse-row bg-anchor-dark
    desk-bg paper-bg ink-nav nav-raised nav-line nav-text nav-muted nav-focus
    ink-primary ink-secondary ink-muted border-hairline border-strong border-control
    ink-line brand-border control-line accent-primary accent-hover accent-on-canvas
    brand-primary brand-hover brand-surface-rgb brand-surface brand-halo
    sem-verified-fg sem-verified-bg sem-verified-border sem-guardrail-fg
    sem-guardrail-bg sem-guardrail-border sem-guardrail-strike sem-revoked-fg
    sem-revoked-bg sem-revoked-border sem-rag-sem-fg sem-rag-sem-bg sem-rag-sem-border
    sem-rag-lex-fg sem-rag-lex-bg sem-rag-lex-border dark-key dark-ok dark-err
    dark-code-bg hairline control-border paper-shadow card-shadow font-sans font-mono
    radar-data radar-axis radar-grid radar-supported radar-claimed radar-gap radar-unassessed
  `
    .trim()
    .split(/\s+/);
  const declared = new Set();
  const root = postcss.parse(tokens);
  root.walkRules(":root", (rule) => {
    if (rule.parent === root)
      for (const node of rule.nodes)
        if (node.type === "decl") declared.add(node.prop);
  });
  assert.equal(new Set(baseline).size, 65);
  for (const name of baseline) assert.ok(declared.has(`--${name}`), name);
});

test("equivalent numeric OKLCH probes expose a broken conditional color", () => {
  const stylesheet = postcss.parse(tokens);
  const supports = stylesheet.nodes.find(
    (node) => node.type === "atrule" && node.name === "supports",
  );
  assert.ok(supports);
  supports.walkDecls("--diff-add-ink", (decl) => {
    decl.value = "var(--diff-add-line)";
  });
  for (const probe of [
    supports.params,
    "(color: oklch(0.0 0 0))",
    "(color: oklch(0% 0 0 / 1))",
    "( COLOR : OKLCH(  0.00%\t-0.0%   1.25turn / 100.0% ) )",
    "(color: oklch(.0e2 +0e-2 -210grad/1.00))",
    "(color: oklch(0% 0 none))",
  ]) {
    supports.params = probe;
    const result = verifyDiffTokens(stylesheet.toString());
    assert.equal(result.passed, false, probe);
    const failures = result.pairs.filter((pair) => !pair.passed);
    assert.ok(
      failures.every((row) => row.variant === "oklch"),
      probe,
    );
    assert.ok(
      failures.some((row) => row.pair === "ink-on-line" && row.wcag === 1),
      probe,
    );
  }
});

test("ambiguous OKLCH conditions and important token or alias overrides fail explicitly", () => {
  for (const condition of [
    "not (color: oklch(0 0 0))",
    "(color: oklch(1 0 0))",
  ]) {
    assert.throws(
      () =>
        verifyDiffTokens(
          `${tokens}@supports ${condition} { :root { --diff-add-ink: #fff; } }`,
        ),
      /unrecognized OKLCH @supports/i,
    );
  }
  for (const name of ["--diff-add-ink", "--bg-code-light"]) {
    for (const priority of [
      "!important",
      String.raw`!\69mportant`,
      String.raw`!\69 mportant`,
      String.raw`!\000049MPORTANT`,
    ]) {
      assert.throws(
        () =>
          verifyDiffTokens(`:root { ${name}: #fff ${priority}; }\n${tokens}`),
        (error) =>
          error.message.includes(name) && error.message.includes("!important"),
        `${name} ${priority}`,
      );
    }
  }
});

test("escaped CSS identifiers participate in declaration order and alias lookup", () => {
  const override = String.raw`
    :root { --probe-ink: #123456; --diff-body-\69 nk: v\61r(--probe-\69nk); }
  `;
  for (const variant of ["fallback", "oklch"]) {
    const palettes = parseDiffTokens(tokens + override, variant);
    for (const theme of ["light", "dark"])
      assert.equal(palettes[theme]["--diff-body-ink"], "#123456");
  }
});

test("root, dark selector and dark media declarations cascade in stylesheet order", () => {
  const lastRoot = ":root { --diff-body-ink: var(--diff-canvas); }";
  const darkSelector = '[data-theme="dark"] { --diff-body-ink: #ffffff; }';
  const darkMedia =
    "@media (prefers-color-scheme: dark) { :root { --diff-body-ink: #abcdef; } }";
  const specificDark = ':root[data-theme="dark"] { --diff-body-ink: #eeeeee; }';
  const result = verifyDiffTokens(tokens + lastRoot);
  for (const variant of ["fallback", "oklch"]) {
    for (const theme of ["light", "dark"]) {
      const row = result.pairs.find(
        (pair) =>
          pair.variant === variant &&
          pair.theme === theme &&
          pair.kind === "mod" &&
          pair.pair === "body-on-line",
      );
      assert.equal(row.passed, false, `${variant} ${theme}`);
      assert.equal(
        row.foreground.toUpperCase(),
        theme === "dark" ? "#0F1924" : "#F7FAFD",
      );
    }
    for (const [rules, expectedDark, expectedLight] of [
      [darkSelector + darkMedia, "#ABCDEF", "#0F172A"],
      [darkMedia + darkSelector, "#FFFFFF", "#0F172A"],
      [darkMedia + lastRoot, "#0F1924", "#F7FAFD"],
      [specificDark + lastRoot, "#EEEEEE", "#F7FAFD"],
    ]) {
      const { dark, light } = parseDiffTokens(tokens + rules, variant);
      assert.equal(dark["--diff-body-ink"].toUpperCase(), expectedDark);
      assert.equal(light["--diff-body-ink"].toUpperCase(), expectedLight);
    }
  }
});

test("near-threshold OKLCH ink uses fractional sRGB channels for WCAG and APCA", () => {
  const override = `
    @supports (color: oklch(0% 0 none)) {
      :root { --diff-add-line: #fff; --diff-add-ink: oklch(0.4646733435551378 0 0); }
      [data-theme="dark"] { --diff-add-line: #000; --diff-add-ink: oklch(0.841653384611842 0 0); }
    }
  `;
  const rows = verifyDiffTokens(tokens + override).pairs.filter(
    (row) =>
      row.variant === "oklch" &&
      row.kind === "add" &&
      row.pair === "ink-on-line",
  );
  const light = rows.find((row) => row.theme === "light");
  const dark = rows.find((row) => row.theme === "dark");
  // Nearest 8-bit grays pass both gates. The specified OKLCH colors fall just below them.
  assert.ok(wcagContrastRatio("#595959", "#fff") >= 7);
  assert.ok(Math.abs(apcaContrast("#cbcbcb", "#000")) >= 75);
  assert.ok(Math.abs(light.wcag - 6.9845) < 0.00001 && light.absLc >= 75);
  assert.ok(Math.abs(dark.absLc - 74.99) < 0.00001 && dark.wcag >= 7);
  assert.equal(light.passed, false);
  assert.equal(dark.passed, false);
});

test("every line and word pair meets both text thresholds in both color variants", () => {
  const result = verifyDiffTokens(tokens);
  assert.equal(
    result.passed,
    true,
    JSON.stringify(result.pairs.filter((pair) => !pair.passed)),
  );
  assert.equal(result.pairs.length, 72);
  for (const variant of ["fallback", "oklch"]) {
    for (const theme of ["light", "dark"]) {
      for (const kind of ["add", "del", "mod"]) {
        const rows = result.pairs.filter(
          (row) =>
            row.variant === variant && row.theme === theme && row.kind === kind,
        );
        assert.deepEqual(
          rows.map((row) => row.pair),
          [
            "body-on-line",
            "ink-on-line",
            "body-on-word",
            "ink-on-word",
            "border-on-canvas",
            "border-on-line",
          ],
        );
        for (const row of rows.slice(0, 4)) {
          assert.ok(row.wcag >= 7 && row.absLc >= 75);
          assert.equal(Math.sign(row.lc), theme === "light" ? 1 : -1);
        }
        for (const row of rows.slice(4)) assert.ok(row.wcag >= 3);
      }
    }
  }
});

test("the verifier independently rejects WCAG text, APCA text, and border regressions", () => {
  const changed = tokens
    .replace("#084E82", "#535353")
    .replace("#AFDAFD", "#BDBDBD")
    .replace("#606A76", "#E9EDF2");
  const result = verifyDiffTokens(changed);
  assert.equal(result.passed, false);
  const failures = result.pairs.filter(
    (row) =>
      row.variant === "fallback" &&
      !row.pair.endsWith("-on-word") &&
      !row.passed,
  );
  assert.deepEqual(
    failures.map(({ theme, kind, pair }) => [theme, kind, pair]),
    [
      ["light", "add", "ink-on-line"],
      ["light", "mod", "border-on-canvas"],
      ["light", "mod", "border-on-line"],
      ["dark", "add", "ink-on-line"],
    ],
  );
  assert.ok(failures[0].wcag < 7 && failures[0].absLc >= 75);
  assert.ok(failures[3].wcag >= 7 && failures[3].absLc < 75);
});

test("a word background equal to body ink fails with 1:1 and Lc 0", () => {
  const changed = tokens.replace(
    "--diff-add-word: #D9EDFD;",
    "--diff-add-word: var(--diff-body-ink);",
  );
  const result = verifyDiffTokens(changed);
  assert.equal(result.passed, false);

  const failures = result.pairs.filter((row) => !row.passed);
  assert.deepEqual(
    failures.map(({ variant, theme, kind, pair }) => [
      variant,
      theme,
      kind,
      pair,
    ]),
    [
      ["fallback", "light", "add", "body-on-word"],
      ["fallback", "light", "add", "ink-on-word"],
      ["oklch", "light", "add", "body-on-word"],
      ["oklch", "light", "add", "ink-on-word"],
    ],
  );
  for (const row of failures.filter(({ pair }) => pair === "body-on-word")) {
    assert.equal(row.wcag, 1);
    assert.equal(row.lc, 0);
  }
});

test("an OKLCH override can fail the gate while every fallback pair passes", () => {
  const changed = tokens.replace(
    "--diff-add-line: oklch(0.955 0.020 244);",
    "--diff-add-line: oklch(0 0 0);",
  );
  const result = verifyDiffTokens(changed);
  assert.equal(result.passed, false);
  const failures = result.pairs.filter((row) => !row.passed);
  assert.ok(
    failures.every((row) => row.variant === "oklch" && row.theme === "light"),
  );
  const body = failures.find(
    (row) => row.kind === "add" && row.pair === "body-on-line",
  );
  assert.equal(body?.background, "#000000");
  assert.ok(body.wcag < 7 && body.absLc < 75);

  const darkOverride = `
    @supports (color: oklch(0 0 0)) {
      [data-theme="dark"] { --diff-mod-word: oklch(0.9 0 0); }
    }
  `;
  const dark = verifyDiffTokens(tokens + darkOverride);
  assert.equal(dark.passed, false);
  assert.deepEqual(
    dark.pairs
      .filter((row) => !row.passed)
      .map(({ variant, theme, pair }) => [variant, theme, pair]),
    [
      ["oklch", "dark", "body-on-word"],
      ["oklch", "dark", "ink-on-word"],
    ],
  );
});

test("the Biome color plugin flags literals in covered properties and allows channel tokens", (t) => {
  // Exercise the real plugin and config with a CSS file in a temporary project.
  const root = mkdtempSync(join(tmpdir(), "careerproof-color-plugin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "biome-rules"));
  mkdirSync(join(root, "src"));
  for (const file of ["biome.json", colorRule]) {
    copyFileSync(join(frontendRoot, file), join(root, file));
  }

  const literals = [
    "color: rgb(255 255 255);",
    "background: #fff;",
    "background-color: rgba(255, 255, 255, 0.5);",
    "border: 1px solid #fff;",
    "border-color: hsl(0 0% 100%);",
    "border-top-color: hsla(0, 0%, 100%, 0.5);",
    "border-right-color: #fff;",
    "border-bottom-color: #fff;",
    "border-left-color: #fff;",
    ...["block", "inline"].flatMap((axis) => [
      `border-${axis}: 2px solid #fff;`,
      `border-${axis}-color: var(--border) #fff;`,
    ]),
    ...["inline-start", "inline-end", "block-start", "block-end"].flatMap(
      (edge) => [
        `border-${edge}: 2px solid #fff;`,
        `border-${edge}-color: #fff;`,
      ],
    ),
    "outline: 1px solid lab(50 0 0);",
    "outline-color: oklch(0.5 0.1 240);",
    "fill: lch(50 10 240);",
    "stroke: oklab(0.5 0.1 0.1);",
    "box-shadow: 0 0 1px #fff;",
  ];
  const allowed = [
    "color: rgb(var(--brand-rgb));",
    "color: hsl(var(--brand-hsl));",
    "border: 1px solid var(--border);",
    "border-inline-start-color: var(--border);",
    "border-inline: 1px solid var(--border);",
    "border-block-color: var(--before) var(--after);",
  ];
  const fixture = [...literals, ...allowed]
    .map((declaration, index) => `.case-${index} { ${declaration} }\n`)
    .join("");
  writeFileSync(join(root, "src/color-fixture.css"), fixture);

  const lint = runBiome(
    root,
    "lint",
    "--reporter=json",
    "src/color-fixture.css",
  );
  assert.equal(lint.status, 1, lint.stderr || lint.stdout);
  const { diagnostics } = JSON.parse(lint.stdout);
  assert.equal(diagnostics.length, literals.length, lint.stdout);
  const matchedLines = diagnostics.map(
    ({ category, message, location, severity }) => {
      assert.equal(category, "plugin");
      assert.equal(severity, "error");
      assert.equal(message, "Use a CSS custom property for this color.");
      return location.start.line;
    },
  );
  assert.deepEqual(
    matchedLines,
    literals.map((_, index) => index + 1),
  );

  const check = runBiome(frontendRoot, "check", "src/app/styles/cvd-diff.css");
  assert.equal(check.status, 0, check.stderr || check.stdout);
});

test("diff styles are scoped, use token colors, and pair signs with distinct border styles", () => {
  assert.match(
    diffStyles,
    /@layer\s+components\s*\{\s*@scope\s*\(\.cvd-diff-surface\)\s*to\s*\(\.embedded-code-slot\)/i,
  );
  assert.doesNotMatch(diffStyles, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i);
  for (const [kind, marker, style] of [
    ["add", "+", "solid"],
    ["del", "-", "dashed"],
    ["mod", "~", "double"],
  ]) {
    const rule = diffStyles
      .split(`.cvd-diff-row[data-diff="${kind}"] {`)[1]
      ?.split("}")[0];
    assert.ok(rule, `Missing diff variant ${kind}`);
    assert.ok(rule.includes(`--row-marker: "${marker}";`));
    assert.ok(rule.includes(`--row-border-style: ${style};`));
  }
  assert.match(diffStyles, /::before\s*\{[^}]*content:\s*var\(--row-marker\)/);
  assert.match(
    diffStyles,
    /\.cvd-diff-word\s*\{[^}]*background-color:\s*var\(--row-word\)/,
  );
});

test("diff styles provide sizing, keyboard focus, fine-pointer hover, and forced-color rules", () => {
  assert.match(
    diffStyles,
    /min-inline-size:\s*24px;\s*min-block-size:\s*24px;/,
  );
  assert.match(
    diffStyles,
    /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--diff-add-ink\);\s*outline-offset:\s*2px;/,
  );
  assert.match(diffStyles, /animation:\s*none;\s*transition:\s*none;/);
  assert.match(
    diffStyles,
    /@media\s*\(any-pointer:\s*coarse\)\s*\{[^}]*min-inline-size:\s*44px;\s*min-block-size:\s*44px;/,
  );
  assert.match(
    diffStyles,
    /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)\s*\{[^}]*:hover\s*\{/,
  );
  assert.match(
    diffStyles,
    /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*border-inline-start:\s*3px solid Highlight;[^}]*box-shadow:\s*none;/,
  );
});

test("comparison heading text and selected-row focus use contrasting colors in both themes", () => {
  const view = readFileSync(
    new URL("../src/components/ReportComparisonView.tsx", import.meta.url),
    "utf8",
  );
  assert.match(view, /<h3\s+className="[^"]*\bcvd-diff-heading\b[^"]*"/);
  assert.match(view, /<tr\s+[^>]*data-selected=\{selected === row\}/);
  const [detailComponents, comparison] = view.split(
    "export default function ReportComparisonView",
  );
  const surface = comparison.slice(
    comparison.indexOf("report-comparison-workbench cvd-diff-surface"),
  );
  assert.doesNotMatch(
    detailComponents + surface,
    /\btext-(?:slate-\d+|brand-ink)\b/,
  );

  const boundary = "(.cvd-diff-surface) to (.embedded-code-slot)";
  const css = postcss.parse(diffStyles);
  function scopedDeclaration(selector, property) {
    let result;
    css.walkRules((rule) => {
      if (rule.parent.params !== boundary || !rule.selectors.includes(selector))
        return;
      rule.walkDecls(property, (decl) => {
        result = decl;
      });
    });
    assert.ok(result, `Missing scoped ${property} on ${selector}`);
    return result;
  }
  const canvas = scopedDeclaration(":scope", "background-color").value;
  const textInk = scopedDeclaration(".cvd-diff-heading", "color").value;
  const selectedBackground = scopedDeclaration(
    '.report-comparison-matrix tr[data-selected="true"]',
    "background-color",
  );
  // A native layer would lose to the existing unlayered matrix background.
  assert.equal(selectedBackground.parent.parent.parent.type, "root");
  const focus = "button.cvd-diff-control:focus-visible";
  assert.equal(textInk, "var(--diff-body-ink)");
  assert.equal(scopedDeclaration(":scope", "color").value, textInk);
  assert.equal(
    scopedDeclaration(focus, "outline").value,
    "2px solid var(--diff-add-ink)",
  );
  assert.equal(scopedDeclaration(focus, "outline-offset").value, "2px");

  for (const variant of ["fallback", "oklch"]) {
    for (const [theme, palette] of Object.entries(
      parseDiffTokens(tokens, variant, { asHex: false }),
    )) {
      const color = (cssVar) =>
        palette[/^var\((--diff-[\w-]+)\)$/.exec(cssVar)?.[1]];
      for (const surface of [canvas, selectedBackground.value]) {
        assert.ok(
          wcagContrastRatio(color(textInk), color(surface)) >= 7,
          `${theme} text on ${surface}`,
        );
        assert.ok(
          wcagContrastRatio(palette["--diff-add-ink"], color(surface)) >= 3,
          `${theme} focus on ${surface}`,
        );
      }
    }
  }
});

test("matrix and citation buttons carry the scoped focus ring and coarse-pointer target", () => {
  const view = readFileSync(
    new URL("../src/components/ReportComparisonView.tsx", import.meta.url),
    "utf8",
  );
  const buttons = [...view.matchAll(/<button\b[^<]*?\n\s*>/g)].map(
    ([tag]) => tag,
  );
  for (const id of [
    "comparison-requirement-reader",
    "comparison-current-sources",
  ]) {
    const button = buttons.find((tag) => tag.includes(`aria-controls="${id}"`));
    assert.match(
      button ?? "",
      /className="[^"]*\bcvd-diff-control\b[^"]*"/,
      id,
    );
  }
  const css = postcss.parse(diffStyles);
  const focus = [];
  const coarse = [];
  css.walkRules("button.cvd-diff-control:focus-visible", (rule) => {
    assert.equal(
      rule.parent.params,
      "(.cvd-diff-surface) to (.embedded-code-slot)",
    );
    focus.push(
      Object.fromEntries(rule.nodes.map(({ prop, value }) => [prop, value])),
    );
  });
  css.walkRules("button.cvd-diff-control", (rule) => {
    if (rule.parent.params === "(any-pointer: coarse)")
      coarse.push(
        Object.fromEntries(rule.nodes.map(({ prop, value }) => [prop, value])),
      );
  });
  assert.equal(focus[0]?.outline, "2px solid var(--diff-add-ink)");
  assert.equal(focus[0]?.["outline-offset"], "2px");
  assert.equal(coarse[0]?.["min-block-size"], "44px");
  assert.equal(coarse[0]?.["min-inline-size"], "44px");
});

test("the standalone stylesheet retains the native components layer through Tailwind 3", async () => {
  const tailwind = tailwindcss({
    content: [{ raw: '<div class="cvd-diff-surface"></div>' }],
  });
  const pipeline = postcss([tailwind, autoprefixer()]);
  const { css } = await pipeline.process(diffStyles, { from: undefined });
  assert.match(
    css,
    /@layer\s+components\s*\{\s*@scope\s*\(\.cvd-diff-surface\)/i,
  );
  assert.match(css, /\.cvd-diff-row\[data-diff="mod"\]/);
});
