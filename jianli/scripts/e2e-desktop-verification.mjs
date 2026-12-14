import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium, expect } = require(process.env.PLAYWRIGHT_MODULE
  ? join(process.env.PLAYWRIGHT_MODULE, "test.js") : "playwright/test");
const baseURL = "http://127.0.0.1:3199";
const prefix = "/backend/api/v1";
const viewport = { width: 1280, height: 900 };
const output = resolve(process.env.DESKTOP_E2E_OUTPUT || "../output/p0-p1-batch2-r11-20261206");
const dist = process.env.NEXT_DIST_DIR || ".next-candidate-desktop-r11";
const python = process.env.DESKTOP_E2E_PYTHON || "python";
const buildId = (await readFile(join(dist, "BUILD_ID"), "utf8")).trim();
const receipt = {
  buildId, baseURL, viewport, deviceScaleFactor: 1, channel: "chrome",
  backend: "Real FastAPI, isolated SQLite, real upload and rules workers; external AI disabled",
  screenshots: [], checks: {}, errors: [], expectedHttpConsoleMessages: [],
};

async function listening() {
  const socket = createConnection({ host: "127.0.0.1", port: 3199 });
  try { await once(socket, "connect"); return true; }
  catch (error) { if (error.code !== "ECONNREFUSED") throw error; return false; }
  finally { socket.destroy(); }
}

async function data(response, expected) {
  if (expected) assert.equal(response.status(), expected, response.url());
  assert.ok(response.ok(), `${response.status()} ${response.url()} ${await response.text()}`);
  const body = await response.json();
  assert.equal(body.code, 0);
  return body.data;
}

async function clicked(page, method, path, action) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === prefix + path && res.request().method() === method),
    action(),
  ]);
  return response;
}

async function register(context, role, displayName) {
  await data(await context.request.post(prefix + "/auth/register", { data: {
    email: `${role}-${randomBytes(6).toString("hex")}@example.com`,
    password: randomBytes(24).toString("hex"), role, displayName,
  } }), 201);
  const session = await data(await context.request.get(prefix + "/auth/session"));
  assert.equal(session.user.role, role);
  return session.user;
}

async function completed(context, taskId) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const task = await data(await context.request.get(`${prefix}/analysis-tasks/${taskId}`));
    if (task.status === "completed") return task;
    assert.ok(["pending", "running"].includes(task.status), JSON.stringify(task.steps));
    await delay(500);
  }
  throw new Error(`Task ${taskId} did not complete`);
}

async function capture(page, file, fullPage = false) {
  await page.evaluate(() => document.fonts.ready);
  const bytes = await page.screenshot({ path: join(output, file), animations: "disabled", fullPage });
  receipt.screenshots.push({ file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
}

const jobTitle = "数据处理实习生 · 桌面回归";
const candidateName = "林禾";
const source = [
  "from fastapi import FastAPI", "", "app = FastAPI()", "",
  "def clean_rows(rows):", "    return [row.strip() for row in rows if row.strip()]", "",
  ...Array(6).fill(""), "@app.get('/clean')", "def clean_endpoint():",
  "    rows = clean_rows([' input ', ''])", "    return {'clean_rows': rows}", "",
].join("\n");
const checkNames = [
  ["FastAPI", "编写 FastAPI 数据清洗接口"], ["SQL", "用 SQL 汇总并检查异常数据"],
  ["pytest", "编写 pytest 测试"], ["Python", "用 Python 清洗输入数据"],
  ...["Docker", "Redis", "Kafka", "Airflow", "Spark", "Excel", "Pandas", "PostgreSQL",
    "GitLab", "Kubernetes", "Power BI", "Prometheus", "Grafana", "Jenkins", "Go", "Hadoop",
    "dbt", "Tableau", "ClickHouse", "Flink"].map(skill => [skill, `核对 ${skill} 在数据处理中的使用`]),
];
const requirements = checkNames.map(([skillName, rawText]) => ({ skillName, rawText, isRequired: true, weight: 1 }));
const archive = () => execFileSync(python, ["-c", [
  "import io, json, sys, zipfile",
  "output = io.BytesIO()",
  'with zipfile.ZipFile(output, "w") as archive:',
  "    for name, content in json.load(sys.stdin).items():",
  "        archive.writestr(name, content)",
  "sys.stdout.buffer.write(output.getvalue())",
].join("\n")], { input: JSON.stringify({
  "workflows/daily/quality_gate/transform_and_validate_incoming_payloads.py": source,
  "sql/check_counts.sql": "SELECT status, COUNT(*) FROM events GROUP BY status;\n",
}), windowsHide: true });

async function verifyFlow(browser) {
  const applicant = await browser.newContext({ baseURL, viewport, deviceScaleFactor: 1, locale: "zh-CN" });
  const employer = await browser.newContext({ baseURL, viewport, deviceScaleFactor: 1, locale: "zh-CN" });
  const candidate = await applicant.newPage();
  const hr = await employer.newPage();
  let applicationPath;
  let checkingRevocation = false;
  for (const page of [candidate, hr]) {
    page.setDefaultTimeout(20000);
    page.on("pageerror", error => receipt.errors.push(error.message));
    page.on("console", message => {
      if (message.type() !== "error") return;
      const url = message.location().url;
      if (checkingRevocation && url && new URL(url).pathname === prefix + applicationPath &&
          /Failed to load resource.*(?:403|404|410)/.test(message.text())) {
        receipt.expectedHttpConsoleMessages.push(message.text());
      } else receipt.errors.push(message.text());
    });
  }
  await hr.addInitScript(() => {
    window.__printCalls = 0;
    // Suppress the native dialog so the runner can inspect and print the actual DOM.
    window.print = () => { window.__printCalls++; };
  });
  const student = await register(applicant, "student", candidateName);
  const enterprise = await register(employer, "enterprise", "田然");
  const org = await data(await employer.request.post(prefix + "/enterprises", {
    data: { name: "澄源数据", description: "桌面回归使用的虚构组织" },
  }));
  const job = await data(await employer.request.post(prefix + "/jobs", { data: {
    enterpriseId: org.id, companyName: org.name, title: jobTitle, category: "software",
    employmentType: "internship", description: "核对日常数据清洗、异常汇总、自动化测试及固定证据。",
    status: "published", requirements,
  } }));
  assert.equal(job.createdBy, enterprise.id);
  assert.deepEqual(await data(await applicant.request.get(prefix + "/resumes")), []);
  assert.deepEqual(await data(await applicant.request.get(prefix + "/projects")), []);
  await candidate.goto("/jobs");
  await candidate.getByRole("link", { name: jobTitle, exact: true }).click();
  await candidate.getByRole("link", { name: "上传第一份简历并回到此岗位" }).click();
  await expect(candidate).toHaveURL(new RegExp(`/portfolio\\?returnJob=${job.id}`));
  receipt.checks.emptyAccountPickedJob = true;
  await candidate.getByRole("button", { name: "添加材料", exact: true }).click();
  await candidate.getByRole("button", { name: "上传简历", exact: true }).click();
  await candidate.getByLabel("简历名称").fill("数据处理简历");
  await candidate.locator("#resume-file").setInputFiles({
    name: "resume.txt", mimeType: "text/plain",
    buffer: Buffer.from("林禾\n使用 Python、FastAPI 清洗数据并使用 SQL 汇总异常。\n"),
  });
  const resume = await data(await clicked(candidate, "POST", "/resumes",
    () => candidate.getByRole("button", { name: "上传并解析简历" }).click()));
  await completed(applicant, resume.taskId);
  const returnLink = candidate.getByRole("link", { name: /回到「.*」生成报告/ });
  await expect(returnLink).toBeVisible();
  const returnHref = await returnLink.getAttribute("href");
  await candidate.getByRole("button", { name: "添加材料", exact: true }).click();
  await candidate.getByRole("button", { name: "上传项目", exact: true }).click();
  await candidate.getByLabel("项目名称").fill("数据质检项目");
  await candidate.locator("#project-file").setInputFiles({
    name: "data-quality.zip", mimeType: "application/zip", buffer: archive(),
  });
  const [projectResponse] = await Promise.all([
    candidate.waitForResponse(res => /\/projects\/[^/]+\/versions$/.test(new URL(res.url()).pathname) &&
      res.request().method() === "POST"),
    candidate.locator("#add-materials button[type=submit]").click(),
  ]);
  const project = await data(projectResponse);
  await completed(applicant, project.taskId);
  await expect(returnLink).toHaveAttribute("href", returnHref);
  await returnLink.click();
  await expect(candidate).toHaveURL(new RegExp(`/jobs/${job.id}\\?resumeVersionId=${resume.versionId}`));
  receipt.checks.uploadedAndReturned = true;
  const prepare = candidate.getByRole("button", { name: "生成我的匹配报告" });
  const picker = candidate.getByRole("region", { name: "项目或作品版本选择" });
  await picker.getByText(/选择或更换项目版本/).click();
  await picker.getByText(/数据质检项目/).click();
  await picker.getByRole("checkbox", { name: "第 1 版" }).check();
  const task = await data(await clicked(candidate, "POST", "/matches", () => prepare.click()));
  const { reportId } = await completed(applicant, task.taskId);
  await candidate.goto(`/reports/${reportId}`);
  await expect(candidate.locator("#report-title")).toBeVisible();
  const report = await data(await applicant.request.get(`${prefix}/match-reports/${reportId}`));
  assert.equal(report.analysisMode, "rules");
  assert.equal(report.items.length, requirements.length);
  assert.deepEqual(report.materials.map(item => item.id).sort(), [project.versionId, resume.versionId].sort());
  await candidate.locator('a[aria-controls="report-sharing"]').click();
  const sharing = candidate.locator("#application-submit");
  await sharing.getByRole("checkbox").check();
  const application = await data(await clicked(candidate, "POST", "/applications",
    () => sharing.getByRole("button", { name: "确认投递" }).click()), 201);
  assert.equal(application.reportId, reportId);
  assert.ok(application.consentAt);
  applicationPath = "/applications/" + application.id;
  receipt.checks.ruleReportAndAuthorizationPersisted = true;
  await expect(sharing.getByRole("link", { name: /查看投递进度/ })).toBeVisible();
  await capture(candidate, "04-full-flow-report-r11.png");

  await hr.goto(`/jobs/${job.id}/applications`);
  const cited = report.items.find(item => item.verdict === "supported" && item.evidenceList.some(e => e.projectVersionId));
  assert.ok(cited, "Expected synthetic project to yield an authorized citation");
  const count = hr.getByRole("button", { name: `${cited.requirementTitle} · 有证据支持 1 人`, exact: true });
  await count.click();
  const roster = hr.locator("#enterprise-evidence-roster");
  await expect(roster.locator("[data-overview-report]")).toHaveCount(1);
  const opened = await data(await clicked(hr, "POST", applicationPath + "/view",
    () => roster.getByRole("button", { name: candidateName, exact: true }).click()));
  const fixed = hr.locator("#selected-application-report");
  const snippet = fixed.locator(".enterprise-fixed-source .evidence-snippet").first();
  const evidence = opened.report.items.find(item => item.requirementId === cited.requirementId).evidenceList[0];
  await expect(snippet.locator(".evidence-line-number").first()).toHaveText(String(evidence.lineStart));
  await expect(snippet.locator(".evidence-line-number").last()).toHaveText(String(evidence.lineEnd));
  const displayedSource = await snippet.locator(".evidence-code-text").allTextContents();
  assert.deepEqual(displayedSource.map(line => line.trim()), evidence.snippet.split("\n").map(line => line.trim()));
  receipt.checks.hrCountCandidateAndSourceLines = true;

  const print = fixed.getByRole("button", { name: "打印核验摘要" });
  await expect(fixed.getByLabel("正在加载雷达图")).toHaveCount(0);
  await print.scrollIntoViewIfNeeded();
  await expect(fixed.getByRole("button", { name: "下载本次授权简历" })).toBeVisible();
  await capture(hr, "01-enterprise-fixed-report-r11.png");
  await print.click();
  await expect.poll(() => hr.evaluate(() => window.__printCalls)).toBe(1);
  await hr.emulateMedia({ media: "print" });
  await hr.evaluate(() => window.scrollTo(0, 0));
  const sheet = hr.locator(".verification-print-sheet");
  await expect(sheet.locator("time")).toHaveAttribute("datetime", application.consentAt);
  const rows = await sheet.locator(".verification-print-item").evaluateAll(elements => elements.map(item => ({
    title: item.querySelector("h2").textContent.trim(),
    lines: [...item.querySelectorAll(".verification-print-lines")].map(line => ({
      text: line.textContent, nowrap: getComputedStyle(line).whiteSpace, hasRoom: line.scrollWidth <= line.clientWidth,
    })),
    noCitation: !item.querySelector("ul") && item.textContent.includes("暂无引用"),
    breakInside: getComputedStyle(item).breakInside,
  })));
  assert.equal(rows.length, opened.report.items.length);
  for (const [index, row] of rows.entries()) {
    const item = opened.report.items[index];
    assert.equal(row.title, `${String(index + 1).padStart(2, "0")} ${item.requirementTitle}`);
    assert.equal(row.breakInside, "avoid");
    assert.equal(row.noCitation, item.evidenceList.length === 0);
    assert.deepEqual(row.lines.map(line => line.text), item.evidenceList.map(line => `L${line.lineStart}–L${line.lineEnd}`));
    assert.ok(row.lines.every(line => line.nowrap === "nowrap" && line.hasRoom));
  }
  await expect(fixed).toBeHidden();
  assert.equal(await sheet.locator("pre").count(), 0);
  await capture(hr, "02-print-summary-preview-r11.png", true);
  const pdf = await hr.pdf({ path: join(output, "verification-summary-r11.pdf"), printBackground: true });
  const pdfPages = Array.from(pdf.toString("latin1").matchAll(/\/Type\s*\/Page\b/g)).length;
  assert.ok(pdfPages > 1);
  receipt.checks.printLayout = {
    items: rows.length, ranges: rows.flatMap(row => row.lines.map(line => line.text)),
    pdfBytes: pdf.length, pdfPages, fixedOrder: true, noWrappedRanges: true, breakInside: "avoid",
  };
  await hr.emulateMedia({ media: "screen" });
  await hr.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(sheet).toHaveCount(0);

  await candidate.locator("#application-submit").getByRole("link", { name: /查看投递进度/ }).click();
  const card = candidate.locator(`#application-${application.id}`);
  await card.getByRole("button", { name: "撤回授权", exact: true }).click();
  const withdrawn = await data(await clicked(candidate, "POST", applicationPath + "/withdraw",
    () => card.getByRole("button", { name: "确认撤回授权" }).click()));
  assert.equal(withdrawn.status, "withdrawn");
  await expect(print).toBeVisible();
  checkingRevocation = true;
  const release = Promise.withResolvers();
  const isDetailURL = url => url.pathname === prefix + applicationPath;
  await hr.route(isDetailURL, async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  const denied = await clicked(hr, "GET", applicationPath, async () => {
    try {
      await Promise.all([
        hr.waitForRequest(request => request.method() === "GET" && isDetailURL(new URL(request.url()))),
        print.click(),
      ]);
      await hr.getByRole("button", { name: "单人核对", exact: true }).click();
      await expect(print).toHaveCount(0);
    } finally {
      release.resolve();
    }
  });
  assert.equal(denied.status(), 404);
  const denial = await denied.json();
  assert.equal(denial.code, 4049);
  assert.deepEqual(denial.data, {});
  const alert = hr.getByRole("alert").filter({ hasText: "该候选人已撤回投递授权，无法导出核验摘要" });
  await expect(alert).toBeVisible();
  await expect(fixed).toHaveCount(0);
  await expect(sheet).toHaveCount(0);
  await expect(hr.getByText("选择一名候选人，查看个人雷达。", { exact: true })).toBeVisible();
  await expect(hr.getByRole("heading", { name: "正在加载投递列表" })).toHaveCount(0);
  await expect(alert).toBeInViewport();
  await expect.poll(() => hr.evaluate(() => window.__printCalls)).toBe(1);
  assert.ok(!(await hr.locator("body").innerText()).includes("return {'clean_rows': rows}"));
  await capture(hr, "03-revoked-export-blocked-r11.png");
  receipt.checks.revocation = { httpStatus: denied.status(), switchedViewWhilePending: true,
    printCallsAfterRevocation: 0, reportDomCleared: true };
  receipt.checks.candidateIdMatched = student.id === opened.candidateId;
  assert.equal(receipt.checks.candidateIdMatched, true);
}

assert.equal(await listening(), false, "Port 3199 is already in use");
await mkdir(output, { recursive: true });
const runtime = await mkdtemp(join(output, ".desktop-runtime-"));
const server = fork(fileURLToPath(new URL("./desktop-verification-server.mjs", import.meta.url)), [runtime], {
  env: { ...process.env, NEXT_DIST_DIR: dist, NEXT_TELEMETRY_DISABLED: "1", NODE_ENV: "production" },
  windowsHide: true,
});
const stopped = once(server, "exit");
let browser;
try {
  const [message] = await Promise.race([
    once(server, "message", { signal: AbortSignal.timeout(60000) }),
    stopped.then(([code]) => { throw new Error(`Desktop server exited early with ${code}`); }),
  ]);
  assert.equal(message, "ready");
  assert.equal((await fetch(`${baseURL}/_next/static/${buildId}/_buildManifest.js`)).status, 200);
  const savedDemo = await fetch(`${baseURL}/demo/enterprise-scenario`);
  assert.equal(savedDemo.status, 200);
  assert.match(await savedDemo.text(), /企业审阅示例.*使用 Python 清洗输入数据/s);
  receipt.checks.savedDemoReadableWithoutKey = true;
  browser = await chromium.launch({ channel: "chrome" });
  receipt.browserVersion = browser.version();
  await verifyFlow(browser);
  assert.deepEqual(receipt.errors, []);
} catch (error) {
  receipt.failure = error.message;
  throw error;
} finally {
  await browser?.close();
  if (server.connected) server.send("stop");
  const [exitCode] = await stopped;
  receipt.consoleAndPageErrors = receipt.errors.length;
  receipt.portClosed = !(await listening());
  receipt.serverExitCode = exitCode;
  await writeFile(join(output, "desktop-e2e.json"), JSON.stringify(receipt, null, 2) + "\n");
  assert.equal(dirname(resolve(runtime)), output);
  await rm(runtime, { recursive: true, force: true });
  assert.equal(exitCode, 0);
  assert.equal(receipt.portClosed, true);
}
