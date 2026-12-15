// With the existing V2 build running on 3145: node jianli/scripts/e2e-v2-enterprise-return.mjs
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCliArgs, resolveChromeExecutable } from "./e2e-chromium-v2-check.mjs";

const { baseUrl, help } = parseCliArgs();
if (help) {
  console.log("node jianli/scripts/e2e-v2-enterprise-return.mjs [--base-url=http://127.0.0.1:3145]");
  process.exit(0);
}
const require = createRequire(import.meta.url);
const { chromium, expect } = require(require.resolve("playwright/test", {
  paths: [dirname(fileURLToPath(import.meta.url)), dirname(process.execPath)],
}));
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const job = { id: id(100), title: "企业对照验收岗位" };
const board = "/jobs/" + job.id + "/applications";
// Reduced from the return-review-20261120 enterprise fixture. Each snapshot has its own evidence.
const dimensions = ["Python", "SQL", "pytest"].map((skill, i) => ({
  skill, requirementId: id(i + 1), title: "核对 " + skill, weight: 3, score: 65,
  verdict: "supported", formulaVersion: "evidence-v3",
}));
const applications = ["林禾", "陈舟"].map((candidateName, i) => {
  const row = {
    id: id(10 + i), reportId: id(20 + i), candidateId: id(30 + i), candidateName,
    jobId: job.id, jobTitle: job.title, companyName: "验收企业", status: "viewed",
    createdAt: "2026-11-20T08:00:00Z", comparisonBasis: "fixture", fixedRequirementBasisComplete: true,
    dimensions, overallScore: 65, events: [], replyReferences: [],
  };
  const items = dimensions.map((d, n) => ({
    ...d, requirementTitle: d.title, finalScore: 65, confirmationStatus: "pending", aiStatus: "not_used",
    aiCitationIds: [], evidenceList: [{ filePath: candidateName + "/verify.py", lineStart: n + 1,
      lineEnd: n + 1, snippet: "# " + candidateName + " · " + d.skill, provenance: "portfolio" }],
  }));
  return { row, detail: { ...row, report: { id: row.reportId, jobId: job.id, jobTitle: job.title,
    candidateId: row.candidateId, candidateName, createdAt: row.createdAt, analysisMode: "rules",
    summary: candidateName + "的固定快照", aiFallbackUsed: false, materials: [], items } } };
});
const pair = [applications[1].row, applications[0].row]; // Select in the reverse of list order.
const responses = new Map();
const user = { id: id(201), displayName: "验收企业", role: "enterprise" };
responses.set("GET /auth/session", { authenticated: true, user });
responses.set("GET /users/me", user);
responses.set("GET /notifications/unread-count", { unreadCount: 0 });
responses.set("GET /jobs/" + job.id, job);
responses.set("GET " + board, { items: applications.map(({ row }) => row), total: 2, page: 1, pageSize: 20 });
for (const { row, detail } of applications) {
  responses.set("GET /applications/" + row.id, detail);
  responses.set("GET /applications/" + row.id + "/verification", null);
  responses.set("POST /applications/" + row.id + "/view", detail); // Replay only, no persistence.
}

const build = (await readFile(new URL("../.next/BUILD_ID", import.meta.url), "utf8")).trim();
const manifest = await fetch(baseUrl + "/_next/static/" + build + "/_buildManifest.js");
assert.ok(manifest.ok && (await manifest.text()).includes("__BUILD_MANIFEST"), "V2 build manifest");
const root = fileURLToPath(new URL("../../output/", import.meta.url));
await mkdir(root, { recursive: true });
const output = await mkdtemp(join(root, "v2-enterprise-return-"));
const receipt = { baseUrl, build, data: "controlled read-only API replay", runs: [] };
const browser = await chromium.launch({ executablePath: resolveChromeExecutable() });
try {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 1920, height: 1080 }]) {
    const context = await browser.newContext({ viewport, serviceWorkers: "block" });
    const page = await context.newPage();
    const run = { viewport, steps: [], requests: [], errors: [], captures: [] };
    receipt.runs.push(run);
    page.on("pageerror", error => run.errors.push(error.message));
    await context.route("**/backend/**", async route => {
      const request = route.request();
      const key = request.method() + " " + new URL(request.url()).pathname.replace(/^\/backend\/api\/v1/, "");
      run.requests.push(key);
      if (!responses.has(key)) {
        run.errors.push("Unexpected API request " + key);
        return route.abort();
      }
      return route.fulfill({ json: { code: 0, data: responses.get(key), message: "" } });
    });
    async function capture(name) {
      const filename = viewport.width + "-" + name + ".png";
      await page.screenshot({ path: join(output, filename) });
      run.captures.push(filename);
    }
    try {
      const response = await page.goto(baseUrl + board);
      assert.equal(response.status(), 200);
      assert.ok((await response.text()).includes(build), "enterprise page must use the same V2 build");
      for (const candidate of pair) await page.getByRole("checkbox", { name: "加入对照：" + candidate.candidateName }).check();
      await page.getByRole("button", { name: "双人对照", exact: true }).click();
      await page.getByRole("button", { name: "打开两份授权报告" }).click();

      const sources = page.locator(".pair-workbench-sources");
      const tabs = sources.locator(".pair-source-tabs button[aria-pressed]");
      const reports = sources.locator("[data-pair-report]");
      const rowTitle = page.locator(".pair-current-requirement h3");
      const requirements = page.locator('[aria-label="双人共同岗位要求"]');
      const b = pair[1];
      const bTrigger = sources.locator('[data-pair-report="' + b.id + '"]');
      async function checkPair() {
        await expect(tabs).toHaveText(pair.map((c, i) => (i ? "B" : "A") + " · " + c.candidateName));
        const orderedIds = await reports.evaluateAll(nodes => nodes.map(n => n.dataset.pairReport));
        assert.deepEqual(orderedIds, pair.map(c => c.id));
        await expect(rowTitle).toHaveText("核对 SQL");
        await expect(requirements.locator('[aria-pressed="true"]')).toHaveText("SQL");
        const selectedTab = sources.locator('.pair-source-tabs button[aria-pressed="true"]');
        await expect(selectedTab).toHaveText("B · " + b.candidateName);
        await expect(sources).toHaveAttribute("data-reading", "single");
        await expect(sources.locator(".pair-source-column:visible")).toHaveCount(1);
        await expect(bTrigger).toBeVisible();
        return { orderedIds, tabs: await tabs.allTextContents(), requirement: await rowTitle.innerText(),
          reading: await sources.getAttribute("data-reading"), selected: await selectedTab.innerText() };
      }
      await expect(rowTitle).toHaveText("核对 Python");
      await requirements.getByRole("button", { name: "SQL", exact: true }).click();
      await tabs.nth(1).click();
      run.before = await checkPair();
      run.pair = pair.map(({ candidateName, id, reportId }) => ({ candidateName, applicationId: id, reportId }));
      run.steps.push("selected SQL and B in single-source mode");
      await capture("pair-B-SQL");

      await bTrigger.press("Enter");
      const fixed = page.locator("#selected-application-report:visible");
      const evidence = fixed.locator(".enterprise-fixed-source");
      await expect(fixed.getByRole("heading", { name: b.candidateName + " · 投递时固定报告" })).toBeVisible();
      await expect(evidence.getByRole("heading")).toHaveText("核对 SQL");
      await expect(evidence).toContainText("# " + b.candidateName + " · SQL");
      const otherRequirement = fixed.getByRole("button", { name: /^pytest/ });
      await expect(otherRequirement).toBeVisible();
      run.steps.push("opened B fixed report on SQL");
      await capture("fixed-B-SQL");
      await otherRequirement.press("Enter");
      await expect(evidence.getByRole("heading")).toHaveText("核对 pytest");
      await expect(evidence).toContainText("# " + b.candidateName + " · pytest");
      run.steps.push("switched B fixed report to pytest");
      await capture("fixed-B-pytest");

      await page.getByRole("button", { name: "返回核对视图" }).press("Enter");
      await expect(fixed).toHaveCount(0);
      run.after = await checkPair();
      assert.deepEqual(run.after, run.before);
      await expect(bTrigger).toBeFocused();
      run.focus = await page.locator(":focus").evaluate(el => ({ applicationId: el.dataset.pairReport, text: el.textContent }));
      run.steps.push("returned to original ordered pair, SQL, B-only reading and original B report button focus");
      await capture("returned-B-SQL");
      assert.deepEqual(run.errors, []);
    } catch (error) {
      run.failure = error.message;
      await capture("failure");
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(receipt, null, 2));
  console.log(output);
}
