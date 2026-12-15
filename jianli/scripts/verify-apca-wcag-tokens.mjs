#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

const TOKEN_FILE = new URL("../src/app/styles/tokens.css", import.meta.url);
const DIFF_KINDS = ["add", "del", "mod"];
const DIFF_ROLES = ["line", "word", "ink", "border"];
const REQUIRED_TOKENS = [
  "--diff-canvas",
  "--diff-body-ink",
  ...DIFF_KINDS.flatMap((kind) =>
    DIFF_ROLES.map((role) => `--diff-${kind}-${role}`),
  ),
];
const OPAQUE_HEX = /^#(?:[\da-f]{3}|[\da-f]{6})$/i;
const CSS_NUMBER = String.raw`[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?`;
const OKLCH = new RegExp(
  String.raw`^oklch\(\s*(${CSS_NUMBER})(%)?\s+(${CSS_NUMBER})(%)?\s+(?:(${CSS_NUMBER})(deg|grad|rad|turn)?|none)(?:\s*/\s*(${CSS_NUMBER})(%)?)?\s*\)$`,
  "i",
);
const RADIANS_PER_ANGLE_UNIT = {
  deg: Math.PI / 180,
  grad: Math.PI / 200,
  rad: 1,
  turn: 2 * Math.PI,
};
// biome-ignore lint/suspicious/noApproximativeNumericConstant: APCA-W3 specifies this exact exponent.
const APCA_BLACK_CLAMP_EXPONENT = 1.414;

function parseOklch(value) {
  const match = OKLCH.exec(value);
  if (!match) return undefined;

  const [
    ,
    l,
    lPercent,
    c,
    cPercent,
    h = "0",
    unit = "deg",
    alpha = "1",
    alphaPercent,
  ] = match;
  const lightness = Number(l) / (lPercent ? 100 : 1);
  const chroma = Number(c) * (cPercent ? 0.004 : 1);
  const hue = Number(h) * RADIANS_PER_ANGLE_UNIT[unit.toLowerCase()];
  const opacity = Number(alpha) / (alphaPercent ? 100 : 1);
  if ([lightness, chroma, hue, opacity].every(Number.isFinite))
    return { lightness, chroma, hue, opacity };
}

function oklchToSrgb(value) {
  const color = parseOklch(value);
  if (!color || color.opacity < 1) return undefined;
  const lightness = Math.min(1, Math.max(0, color.lightness));
  const chroma = Math.max(0, color.chroma);
  const { hue } = color;

  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);

  // Björn Ottosson's OKLab to linear sRGB matrices.
  // https://bottosson.github.io/posts/oklab/
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linearSrgb = [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ];
  return linearSrgb.map((channel) => {
    const srgb =
      channel <= 0.0031308
        ? 12.92 * channel
        : 1.055 * channel ** (1 / 2.4) - 0.055;
    return Math.min(1, Math.max(0, srgb));
  });
}

function rgbChannels(color) {
  if (typeof color !== "string" || !OPAQUE_HEX.test(color)) {
    const channels = typeof color === "string" && oklchToSrgb(color);
    if (channels) return channels;
    throw new TypeError(
      `Expected an opaque hex or OKLCH color, received ${color}`,
    );
  }

  const digits = color.slice(1);
  const channels =
    digits.length === 3
      ? [...digits].map((digit) => digit.repeat(2))
      : digits.match(/../g);
  return channels.map((channel) => Number.parseInt(channel, 16) / 255);
}

function displayHex(color) {
  if (OPAQUE_HEX.test(color)) return color;
  const hex = rgbChannels(color).map((channel) =>
    Math.round(255 * channel)
      .toString(16)
      .padStart(2, "0"),
  );
  return `#${hex.join("").toUpperCase()}`;
}

// https://www.w3.org/TR/WCAG22/#dfn-relative-luminance
export function relativeLuminance(color) {
  const [red, green, blue] = rgbChannels(color).map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

export function wcagContrastRatio(foreground, background) {
  const text = relativeLuminance(foreground);
  const surface = relativeLuminance(background);
  return (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
}

function apcaLuminance(color) {
  const [red, green, blue] = rgbChannels(color).map((value) => value ** 2.4);
  const luminance = 0.2126729 * red + 0.7151522 * green + 0.072175 * blue;
  return luminance < 0.022
    ? luminance + (0.022 - luminance) ** APCA_BLACK_CLAMP_EXPONENT
    : luminance;
}

// APCA-W3 0.0.98G-4g, https://github.com/Myndex/apca-w3/blob/master/src/apca-w3.js
export function apcaContrast(foreground, background) {
  const text = apcaLuminance(foreground);
  const surface = apcaLuminance(background);
  if (Math.abs(surface - text) < 0.0005) return 0;

  if (surface > text) {
    const contrast = (surface ** 0.56 - text ** 0.57) * 1.14;
    return contrast < 0.1 ? 0 : (contrast - 0.027) * 100;
  }

  const contrast = (surface ** 0.65 - text ** 0.62) * 1.14;
  return contrast > -0.1 ? 0 : (contrast + 0.027) * 100;
}

function unescapeCssIdentifiers(css) {
  // Normalize escaped identifier characters before PostCSS classifies !important.
  // Keep escaped punctuation intact so it cannot become a new CSS delimiter.
  return css.replace(
    /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\f\r]))/gi,
    (escaped, hex, literal) => {
      const code = hex ? Number.parseInt(hex, 16) : literal.codePointAt(0);
      if (code > 0x10ffff || code === 0 || (code >= 0xd800 && code <= 0xdfff))
        return "\uFFFD";
      const character = String.fromCodePoint(code);
      return /[\w-]/.test(character) || code >= 128 ? character : escaped;
    },
  );
}

function readThemeDeclarations(css) {
  const declarations = [];
  const unsupported = new Map();
  const conditionalBlocks = new Set();
  const root = postcss.parse(unescapeCssIdentifiers(css));
  root.walkAtRules(/^supports$/i, (block) => {
    if (!/\boklch\s*\(/i.test(block.params)) return;
    const probe = /^\(\s*color\s*:\s*(oklch\([^()]*\))\s*\)$/i.exec(
      block.params,
    );
    const color = probe && parseOklch(probe[1]);
    if (color?.lightness !== 0 || color.chroma !== 0 || color.opacity !== 1)
      throw new Error(
        `Unrecognized OKLCH @supports condition: ${block.params}`,
      );
    conditionalBlocks.add(block);
  });
  root.walkDecls(/^--/, (declaration) => {
    const { parent: rule, prop } = declaration;
    if (declaration.important)
      unsupported.set(prop, "!important precedence override");
    const darkSelector =
      /^(:root)?\[\s*data-theme\s*=\s*(["']?)dark\2\s*\]$/.exec(rule.selector);
    if (rule.selector !== ":root" && !darkSelector) {
      unsupported.set(prop, "unrecognized selector or conditional block");
      return;
    }
    let darkOnly = Boolean(darkSelector);
    let oklchOnly = false;
    for (let block = rule.parent; block !== root; block = block.parent) {
      if (conditionalBlocks.has(block)) oklchOnly = true;
      else if (
        block.type === "atrule" &&
        block.name.toLowerCase() === "media" &&
        /^\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/i.test(block.params)
      )
        darkOnly = true;
      else {
        unsupported.set(prop, "unrecognized selector or conditional block");
        return;
      }
    }
    declarations.push({
      prop,
      value: declaration.value.trim(),
      darkOnly,
      oklchOnly,
      specificity: darkSelector?.[1] ? 2 : 1,
    });
  });
  return { declarations, unsupported };
}

function resolveColor(
  tokens,
  theme,
  name,
  variant,
  unsupported,
  visited = new Set(),
) {
  if (unsupported.has(name))
    throw new Error(`Cannot verify ${name}: ${unsupported.get(name)}`);
  const value = tokens.get(name)?.value;
  if (value === undefined) throw new Error(`Missing ${theme} token ${name}`);
  if (OPAQUE_HEX.test(value)) return value;
  if (variant === "oklch" && parseOklch(value)?.opacity >= 1) return value;

  const alias = /^var\(\s*(--[\w-]+)\s*\)$/.exec(value);
  if (!alias) {
    const expected = variant === "fallback" ? "hex" : "hex or opaque OKLCH";
    throw new Error(
      `Expected a ${expected} color for ${theme} token ${name}, found ${value}`,
    );
  }

  if (visited.has(name))
    throw new Error(`Circular alias for ${theme} token ${name}`);
  visited.add(name);
  return resolveColor(tokens, theme, alias[1], variant, unsupported, visited);
}

function resolveDiffTokens(
  { declarations, unsupported },
  variant,
  formatColor,
) {
  const palettes = {};
  for (const theme of ["light", "dark"]) {
    const tokens = new Map();
    const explicitlyDeclared = new Set();
    for (const entry of declarations) {
      if (entry.oklchOnly && variant !== "oklch") continue;
      if (entry.darkOnly && theme !== "dark") continue;
      if (entry.darkOnly === (theme === "dark"))
        explicitlyDeclared.add(entry.prop);
      // Equal-specificity rules on the root element win in stylesheet order.
      if (entry.specificity >= (tokens.get(entry.prop)?.specificity ?? 0))
        tokens.set(entry.prop, entry);
    }
    palettes[theme] = Object.fromEntries(
      REQUIRED_TOKENS.map((name) => {
        if (!explicitlyDeclared.has(name))
          throw new Error(`Missing ${theme} token ${name}`);
        const color = resolveColor(tokens, theme, name, variant, unsupported);
        return [name, formatColor ? formatColor(color) : color];
      }),
    );
  }
  return palettes;
}

export function parseDiffTokens(
  css,
  variant = "fallback",
  { asHex = true } = {},
) {
  return resolveDiffTokens(
    readThemeDeclarations(css),
    variant,
    asHex ? displayHex : undefined,
  );
}

export function verifyDiffTokens(css) {
  const pairs = [];
  const declarations = readThemeDeclarations(css);
  for (const variant of ["fallback", "oklch"]) {
    for (const [theme, tokens] of Object.entries(
      resolveDiffTokens(declarations, variant),
    )) {
      for (const kind of DIFF_KINDS) {
        const line = `--diff-${kind}-line`;
        const word = `--diff-${kind}-word`;
        const ink = `--diff-${kind}-ink`;
        const border = `--diff-${kind}-border`;
        const checks = [
          ["body-on-line", "--diff-body-ink", line, 7, 75],
          ["ink-on-line", ink, line, 7, 75],
          ["body-on-word", "--diff-body-ink", word, 7, 75],
          ["ink-on-word", ink, word, 7, 75],
          ["border-on-canvas", border, "--diff-canvas", 3, null],
          ["border-on-line", border, line, 3, null],
        ];

        for (const [
          pair,
          foregroundToken,
          backgroundToken,
          minWcag,
          minAbsLc,
        ] of checks) {
          const foreground = tokens[foregroundToken];
          const background = tokens[backgroundToken];
          const wcag = wcagContrastRatio(foreground, background);
          const lc = apcaContrast(foreground, background);
          const absLc = Math.abs(lc);
          const passed =
            wcag >= minWcag && (minAbsLc === null || absLc >= minAbsLc);

          pairs.push({
            variant,
            theme,
            kind,
            pair,
            foreground: displayHex(foreground),
            background: displayHex(background),
            wcag,
            lc,
            absLc,
            minWcag,
            minAbsLc,
            passed,
          });
        }
      }
    }
  }

  return { passed: pairs.every((pair) => pair.passed), pairs };
}

export function verifySurfaceTokens(css) {
  const { declarations, unsupported } = readThemeDeclarations(css);
  const tokens = new Map(
    declarations
      .filter(({ darkOnly, oklchOnly }) => !darkOnly && !oklchOnly)
      .map((entry) => [entry.prop, entry]),
  );
  const checks = [
    ["--ink-primary", "--bg-paper", 7, 75],
    ["--ink-muted", "--bg-paper", 4.5, 75],
    ["--sem-verified-fg", "--paper-bg", 7, 75],
    ["--ink-muted", "--paper-bg", 7, 75],
    ["--tone-amber-ink", "--paper-bg", 7, 75],
    ["--sem-guardrail-fg", "--paper-bg", 7, 75],
    ["--sem-guardrail-fg", "--sem-guardrail-bg", 4.5, 75],
    ["--sem-verified-fg", "--sem-verified-bg", 7, 75],
    ["--ink-nav", "--ink-line", 3, null],
    ["--progress-done", "--ink-line", 3, null],
    ["--evidence-support-bar", "--paper-bg", 3, null],
    ["--evidence-claim-bar", "--paper-bg", 3, null],
    ["--evidence-gap-bar", "--paper-bg", 3, null],
  ];
  const pairs = checks.map(
    ([foregroundToken, backgroundToken, minWcag, minAbsLc]) => {
      const foreground = resolveColor(
        tokens,
        "light",
        foregroundToken,
        "fallback",
        unsupported,
      );
      const background = resolveColor(
        tokens,
        "light",
        backgroundToken,
        "fallback",
        unsupported,
      );
      const wcag = wcagContrastRatio(foreground, background);
      const lc = apcaContrast(foreground, background);
      return {
        foregroundToken,
        backgroundToken,
        wcag,
        lc,
        minWcag,
        minAbsLc,
        passed:
          wcag >= minWcag && (minAbsLc === null || Math.abs(lc) >= minAbsLc),
      };
    },
  );
  return { passed: pairs.every((pair) => pair.passed), pairs };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const css = readFileSync(TOKEN_FILE, "utf8");
    const diff = verifyDiffTokens(css);
    const surfaces = verifySurfaceTokens(css);
    const result = {
      passed: diff.passed && surfaces.passed,
      pairs: [...diff.pairs, ...surfaces.pairs],
    };
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) {
    console.error(JSON.stringify({ passed: false, error: error.message }));
    process.exitCode = 1;
  }
}
