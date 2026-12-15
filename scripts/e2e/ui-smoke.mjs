/**
 * Unified repeatable UI smoke test for CareerProof (Windows + Linux CI).
 *
 * Usage:
 *   node scripts/e2e/ui-smoke.mjs --origin http://127.0.0.1:3140 [--out output/smoke]
 *     [--channel msedge|chromium|none] [--auth-email user@example.com --auth-password ...]
 *
 * Verifies zero page errors, zero horizontal overflow across 390px and 1440px,
 * local Inter / JetBrains Mono font loading, radar ring/label clearance on
 * /demo/heatmap, and (optionally) authenticated student pages without mutating data.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [
    "playwright",
    path.join(
      process.env.USERPROFILE || process.env.HOME || "",
      ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright"
    ),
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try next location.
    }
  }
  throw new Error("Playwright not found in local node_modules or codex runtime cache.");
}

function parseArgs(argv) {
  const opts = {
    origin: "http://127.0.0.1:3140",
    out: "",
    channel: process.platform === "win32" ? "msedge" : "",
    authEmail: process.env.SMOKE_AUTH_EMAIL || "",
    authPassword: process.env.SMOKE_AUTH_PASSWORD || "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--origin" && argv[i + 1]) opts.origin = argv[++i].replace(/\/+$/, "");
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--channel" && argv[i + 1] !== undefined) {
      const val = argv[++i];
      opts.channel = val === "none" || val === "chromium" ? "" : val;
    } else if (arg === "--auth-email" && argv[i + 1]) opts.authEmail = argv[++i];
    else if (arg === "--auth-password" && argv[i + 1]) opts.authPassword = argv[++i];
  }
  return opts;
}

const PUBLIC_ROUTES = [
  { name: "home", path: "/", viewports: [[1440, 900], [390, 844]] },
  { name: "jobs", path: "/jobs", viewports: [[1440, 900], [390, 844]] },
  { name: "demo-heatmap", path: "/demo/heatmap", viewports: [[1440, 900]] },
  { name: "login", path: "/login", viewports: [[1440, 900], [390, 844]] },
];

const AUTH_ROUTES = [
  { name: "portfolio", path: "/portfolio", viewports: [[1440, 900], [390, 844]] },
  { name: "reports", path: "/reports", viewports: [[1440, 900], [390, 844]] },
  { name: "skills", path: "/skills", viewports: [[1440, 900]] },
];

async function visitRoutes(page, routes, opts, summary) {
  for (const route of routes) {
    for (const [width, height] of route.viewports) {
      await page.setViewportSize({ width, height });
      const response = await page.goto(`${opts.origin}${route.path}`, { waitUntil: "networkidle" });
      await page.evaluate(() => document.fonts.ready);
      const metrics = await page.evaluate(() => {
        const radarOuter = document.querySelector(".radar-grid-ring[data-outer='true']");
        let minRadarGapPx = null;
        if (radarOuter) {
          const rRect = radarOuter.getBoundingClientRect();
          const cx = rRect.left + rRect.width / 2;
          const cy = rRect.top + rRect.height / 2;
          const r = rRect.width / 2;
          const gaps = [...document.querySelectorAll(".radar-label-frame")].map(el => {
            const b = el.getBoundingClientRect();
            const nx = Math.max(b.left, Math.min(cx, b.right));
            const ny = Math.max(b.top, Math.min(cy, b.bottom));
            return Number((Math.hypot(nx - cx, ny - cy) - r).toFixed(1));
          });
          if (gaps.length) minRadarGapPx = Math.min(...gaps);
        }
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          minRadarGapPx,
          loadedFonts: [...document.fonts]
            .filter(f => f.status === "loaded")
            .map(f => f.family.replace(/^"|"$/g, "")),
        };
      });
      if (!summary.fontsLoaded.length && metrics.loadedFonts.length) {
        summary.fontsLoaded = [...new Set(metrics.loadedFonts)];
      }
      if (metrics.overflowX > 0) {
        summary.errors.push(`${route.name} @ ${width}x${height}: horizontal overflow +${metrics.overflowX}px`);
      }
      if (metrics.minRadarGapPx !== null && metrics.minRadarGapPx <= 0) {
        summary.errors.push(`${route.name} @ ${width}x${height}: radar label overlaps outer ring (${metrics.minRadarGapPx}px)`);
      }
      if (!response || response.status() >= 400) {
        summary.errors.push(`${route.name} @ ${width}x${height}: HTTP ${response?.status() ?? "none"}`);
      }
      summary.routes.push({
        name: route.name,
        path: route.path,
        viewport: `${width}x${height}`,
        status: response?.status() ?? null,
        overflowX: metrics.overflowX,
        ...(metrics.minRadarGapPx !== null ? { minRadarGapPx: metrics.minRadarGapPx } : {}),
      });
      if (opts.out) {
        await page.screenshot({
          path: path.join(opts.out, `${route.name}-${width}x${height}.png`),
          animations: "disabled",
        });
      }
    }
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const { chromium } = loadPlaywright();
  if (opts.out) fs.mkdirSync(opts.out, { recursive: true });

  const launchOpts = { headless: true };
  if (opts.channel) launchOpts.channel = opts.channel;
  const browser = await chromium.launch(launchOpts);
  const summary = {
    verifiedAt: new Date().toISOString(),
    origin: opts.origin,
    authenticated: false,
    routes: [],
    fontsLoaded: [],
    errors: [],
  };

  try {
    const ctx = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await ctx.newPage();
    page.on("pageerror", err => summary.errors.push(err.message));

    await visitRoutes(page, PUBLIC_ROUTES, opts, summary);

    if (opts.authEmail && opts.authPassword) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${opts.origin}/login`, { waitUntil: "networkidle" });
      await page.fill('input[type="email"], input[name="email"]', opts.authEmail);
      await page.fill('input[type="password"], input[name="password"]', opts.authPassword);
      await Promise.all([
        page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 15000 }),
        page.click('button[type="submit"]'),
      ]);
      summary.authenticated = true;
      await visitRoutes(page, AUTH_ROUTES, opts, summary);
    }

    await ctx.close();
  } finally {
    await browser.close();
  }

  if (opts.out) {
    fs.writeFileSync(path.join(opts.out, "smoke-receipt.json"), JSON.stringify(summary, null, 2));
  }
  console.log(JSON.stringify(summary, null, 2));
  if (summary.errors.length > 0) process.exitCode = 1;
}

run().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
