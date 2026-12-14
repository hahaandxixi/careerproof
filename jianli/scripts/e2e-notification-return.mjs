// Offline component regression: node jianli/scripts/e2e-notification-return.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveChromeExecutable } from "./e2e-chromium-v2-check.mjs";

const require = createRequire(import.meta.url);
const { chromium, expect } = require(require.resolve("playwright/test", {
  paths: [dirname(fileURLToPath(import.meta.url)), dirname(process.execPath)],
}));
const { transform } = require("sucrase");
const origin = "http://notification-fixture.test";
const target = "/jobs/00000000-0000-4000-8000-000000000001/applications#application-00000000-0000-4000-8000-000000000002";
const start = "/notifications?other=keep&other=second#list";

function packageCode(pkg, file) {
  return readFileSync(join(dirname(require.resolve(`${pkg}/package.json`)), "cjs", file), "utf8");
}

function sourceCode(path) {
  return transform(readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
}

const modules = {
  react: packageCode("react", "react.production.js"),
  "react/jsx-runtime": packageCode("react", "react-jsx-runtime.production.js"),
  "react-dom": packageCode("react-dom", "react-dom.production.js"),
  "react-dom/client": packageCode("react-dom", "react-dom-client.production.js"),
  scheduler: packageCode("scheduler", "scheduler.production.js"),
  "@/lib/notification-session": sourceCode("lib/notification-session.ts"),
  "@/lib/list-pagination.js": sourceCode("lib/list-pagination.js"),
  "./ListPagination": sourceCode("components/ListPagination.tsx"),
  NotificationCenter: sourceCode("components/NotificationCenter.tsx"),
};

function mount(sources) {
  const cache = new Map();
  function load(id) {
    if (cache.has(id)) return cache.get(id);
    if (!Object.hasOwn(sources, id)) throw new Error(`Missing fixture module: ${id}`);
    const loaded = { exports: {} };
    new Function("require", "module", "exports", sources[id])(load, loaded, loaded.exports);
    cache.set(id, loaded.exports);
    return loaded.exports;
  }
  const { createElement: h, useSyncExternalStore } = load("react");
  const { createRoot } = load("react-dom/client");
  const embedded = location.pathname === "/applications";
  const subscribe = listener => {
    addEventListener("urlchanged", listener);
    addEventListener("popstate", listener);
    return () => {
      removeEventListener("urlchanged", listener);
      removeEventListener("popstate", listener);
    };
  };
  // Model the App Router's subscription while retaining Chromium's real history stack.
  for (const method of ["pushState", "replaceState"]) {
    const write = history[method].bind(history);
    history[method] = (...args) => { write(...args); dispatchEvent(new Event("urlchanged")); };
  }
  const router = { push: href => location.assign(href), replace: href => location.replace(href) };
  async function request(path, method = "GET") {
    const response = await fetch(`/fixture-api${path}`, { method });
    if (!response.ok) throw new Error(`Unexpected fixture request: ${method} ${path}`);
    return response.json();
  }
  cache.set("next/navigation", {
    useRouter: () => router,
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => location.search)),
  });
  cache.set("next/link", ({ href, className, children }) => h("a", { href, className }, children));
  cache.set("./AccessGate", ({ children }) => children);
  cache.set("./AuthProvider", { useAuth: () => ({ user: { id: "controlled", role: embedded ? "student" : "enterprise" } }) });
  cache.set("@/lib/demo-display-identity.js", { displayJobCompany: String, displayJobTitle: String });
  cache.set("@/lib/api/client", {
    errorMessage: error => error.message,
    api: {
      notifications: (page, unread, pageSize) => request(`?page=${page}&unread=${unread}&pageSize=${pageSize}`),
      notificationTarget: id => request(`/${id}/target`),
      readNotification: id => request(`/${id}/read`, "POST"),
    },
  });
  const { default: NotificationCenter, NotificationWorkspace } = load("NotificationCenter");
  const root = createRoot(document.getElementById("root"));
  if (embedded) root.render(h(NotificationWorkspace, { onApplication() {} }));
  else if (location.pathname === "/notifications") root.render(h(NotificationCenter));
  else root.render(h("a", { href: "/notifications" }, "通知"));
}

let browser;
before(async () => { browser = await chromium.launch({ executablePath: resolveChromeExecutable(), headless: true }); });
after(async () => { await browser?.close(); });

async function withPage(check) {
  const page = await browser.newPage();
  const items = Array.from({ length: 54 }, (_, index) => ({
    id: String(index + 1), title: `通知 ${index + 1}`, createdAt: "2026-12-01T09:00:00Z",
    readAt: index < 52 ? null : "2026-12-01T10:00:00Z", accessible: true,
  }));
  const script = `(${mount.toString()})(${JSON.stringify(modules)});`;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/fixture.js") return route.fulfill({ contentType: "application/javascript", body: script });
    if (route.request().resourceType() === "document") {
      return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div><script src="/fixture.js"></script>' });
    }
    const method = route.request().method();
    const item = items.find(item => url.pathname.startsWith(`/fixture-api/${item.id}/`));
    if (method === "GET" && item && url.pathname.endsWith("/target")) return route.fulfill({ json: { href: target } });
    if (method === "POST" && item && url.pathname.endsWith("/read")) {
      item.readAt = "2026-12-01T11:00:00Z";
      return route.fulfill({ json: {} });
    }
    if (method !== "GET" || url.pathname !== "/fixture-api") return route.abort();
    const unread = items.filter(item => !item.readAt);
    const selected = url.searchParams.get("unread") === "true" ? unread : items;
    const pageSize = Number(url.searchParams.get("pageSize"));
    const actualPage = Math.min(Number(url.searchParams.get("page")), Math.max(1, Math.ceil(selected.length / pageSize)));
    return route.fulfill({ json: {
      page: actualPage, pageSize, total: selected.length, unreadCount: unread.length,
      items: selected.slice((actualPage - 1) * pageSize, actualPage * pageSize),
    } });
  });
  try { await check(page); }
  finally { await page.close(); }
}

const button = (page, name) => page.getByRole("button", { name, exact: true });
const size = page => page.getByLabel("每页通知数");
const notice = (page, id) => page.getByRole("heading", { name: `通知 ${id}`, exact: true });

async function chooseSecondPage(page) {
  await page.goto(origin + start);
  await button(page, "未读").click();
  await size(page).selectOption("50");
  await button(page, "下一页").click();
  await expectSecondPage(page);
}

async function expectSecondPage(page, firstId = 51) {
  await expect(button(page, "未读")).toHaveAttribute("aria-pressed", "true");
  await expect(size(page)).toHaveValue("50");
  await expect(notice(page, firstId)).toBeVisible();
  await expect(page.getByRole("navigation", { name: "通知分页" })).toContainText("第 2 / 2 页");
}

test("enterprise notification criteria survive browser reload and filter back/forward", () => withPage(async page => {
  await chooseSecondPage(page);
  await page.reload();
  await expectSecondPage(page);
  await button(page, "刷新").click();
  await expectSecondPage(page);
  const saved = new URL(page.url());
  assert.deepEqual(saved.searchParams.getAll("other"), ["keep", "second"]);
  assert.equal(saved.hash, "#list");
  await page.goBack();
  await expect(notice(page, 1)).toBeVisible();
  await expect(size(page)).toHaveValue("50");
  await page.goBack();
  await expect(size(page)).toHaveValue("20");
  await page.goBack();
  await expect(button(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await page.goForward();
  await page.goForward();
  await page.goForward();
  await expectSecondPage(page);
  await expect(page).toHaveURL(saved.href);
}));

test("return from an application restores the unread list and reading its last row corrects the URL", () => withPage(async page => {
  await chooseSecondPage(page);
  const saved = page.url();
  await button(page, "查看投递").first().click();
  await expect(page).toHaveURL(origin + target);
  await page.goBack();
  await expectSecondPage(page, 52);
  await expect(page).toHaveURL(saved);
  await page.goForward();
  await expect(page).toHaveURL(origin + target);
  await page.goBack();
  await expectSecondPage(page, 52);
  const historyLength = await page.evaluate(() => history.length);
  await button(page, "标为已读").click();
  await expect(notice(page, 1)).toBeVisible();
  await expect(notice(page, 52)).toHaveCount(0);
  const corrected = new URL(page.url());
  assert.equal(corrected.searchParams.get("page"), null);
  assert.equal(corrected.searchParams.get("pageSize"), "50");
  assert.equal(corrected.searchParams.get("unread"), "1");
  assert.deepEqual(corrected.searchParams.getAll("other"), ["keep", "second"]);
  assert.equal(corrected.hash, "#list");
  assert.equal(await page.evaluate(() => history.length), historyLength);
  await page.goForward();
  await expect(page).toHaveURL(origin + target);
  await page.goBack();
  await expect(page).toHaveURL(corrected.href);
  await expect(notice(page, 1)).toBeVisible();
}));

test("an out-of-range URL is corrected and an ordinary navigation still opens defaults", () => withPage(async page => {
  await page.goto(origin + "/");
  await page.getByRole("link", { name: "通知" }).click();
  await expect(button(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(size(page)).toHaveValue("20");
  await expect(notice(page, 1)).toBeVisible();
  await expect(page).toHaveURL(origin + "/notifications");
  await page.goto(origin + "/notifications?unread=1&pageSize=50&page=99&other=keep#list");
  await expectSecondPage(page);
  await expect(page).toHaveURL(origin + "/notifications?unread=1&pageSize=50&page=2&other=keep#list");
}));

test("embedded student notifications keep criteria local to the workspace", () => withPage(async page => {
  const url = origin + "/applications?messages=1&unread=1&pageSize=50&page=2#outer";
  await page.goto(url);
  await expect(button(page, "全部")).toHaveAttribute("aria-pressed", "true");
  await expect(size(page)).toHaveValue("20");
  await expect(notice(page, 1)).toBeVisible();
  await button(page, "未读").click();
  await size(page).selectOption("50");
  await button(page, "下一页").click();
  await expectSecondPage(page);
  await expect(page).toHaveURL(url);
}));
