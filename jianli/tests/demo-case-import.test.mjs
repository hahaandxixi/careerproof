import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as client from "../src/lib/api/client.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/DemoCaseImport.tsx", import.meta.url), "utf8");
const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
const sample = {
  resumeName: "测试简历", resumeFilename: "sample.txt",
  projectName: "测试项目", projectFilename: "sample.zip",
};
const archivedResume = {
  id: "saved-resume", title: sample.resumeName, isArchived: true,
  versions: [{ originalFilename: sample.resumeFilename, status: "completed" }],
};
const archivedProject = {
  id: "saved-project", name: sample.projectName, isArchived: true,
  description: demoPresentation.sampleProjectDescription, versions: [],
};
const resumeArchive = "/materials/resume/saved-resume/archive";
const projectArchive = "/materials/project/saved-project/archive";

function renderImport(user) {
  let notice;
  let settled;
  const finished = new Promise(resolve => { settled = resolve; });
  const setters = [value => { if (!value) settled(); }, value => { notice = value; }];
  const modules = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react": { useRef: current => ({ current }), useState: value => [value, setters.shift()] },
    "next/link": { __esModule: true, default: () => null },
    "@/lib/api/client": client,
    "@/lib/demo-display-identity.js": demoPresentation,
    "./AuthProvider": { useAuth: () => ({ user }) },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  const parent = mod.exports.default({ sample });
  const button = parent.type(parent.props).props.children[0];
  return async () => {
    button.props.onClick();
    await finished;
    return notice;
  };
}

const envelope = data => Response.json({ code: 0, message: "", data, requestId: "test-request" });

test("DemoCaseImport checks the live student cookie before each write, even without a storage event", async t => {
  const scenarios = [
    { name: "resume upload blocked after downloading assets", switchAt: "assets", expectedWrites: [] },
    { name: "resume unarchive blocked after downloading assets", switchAt: "assets", resumes: [archivedResume], expectedWrites: [] },
    { name: "project creation blocked after uploading resume", switchAt: "/resumes", expectedWrites: ["/resumes"] },
    { name: "project unarchive blocked after unarchiving resume", switchAt: resumeArchive, resumes: [archivedResume], projects: [archivedProject], expectedWrites: [resumeArchive] },
    { name: "project version upload blocked after unarchiving project", switchAt: projectArchive, projects: [archivedProject], expectedWrites: ["/resumes", projectArchive] },
    { name: "logged-out cookie blocked", switchAt: "assets", replacement: "guest", expectedWrites: [] },
    { name: "non-student cookie with matching ID blocked", switchAt: "assets", replacement: "enterprise", expectedWrites: [] },
    { name: "same student can finish all three writes", expectedWrites: ["/resumes", "/projects", "/projects/new-project/versions"] },
  ];

  for (const { name, switchAt, replacement, resumes = [], projects = [], expectedWrites } of scenarios) {
    await t.test(name, async subtest => {
      const user = { id: randomUUID(), role: "student" };
      let cookieUser = user;
      const nextCookieUser = replacement === "guest" ? null : replacement === "enterprise"
        ? { id: user.id, role: "enterprise" } : { id: randomUUID(), role: "student" };
      const writes = [];
      const probes = [];
      const originalFetch = globalThis.fetch;
      subtest.after(() => { globalThis.fetch = originalFetch; client.setApiSessionUser(null); });
      client.setApiSessionUser(user.id);
      globalThis.fetch = async (url, init) => {
        if (url.startsWith("/demo-assets/cases/")) {
          if (switchAt === "assets") cookieUser = nextCookieUser;
          return new Response("sample bytes");
        }
        const path = url.replace("/backend/api/v1", "");
        if (path === "/auth/session") {
          assert.equal(init.cache, "no-store");
          assert.equal(init.credentials, "include");
          probes.push(cookieUser);
          return envelope({ authenticated: !!cookieUser, hasRefreshSession: !!cookieUser, user: cookieUser });
        }
        if (path === "/resumes?includeArchived=true") return envelope(resumes);
        if (path === "/projects?includeArchived=true") return envelope(projects);
        assert.ok(["POST", "PATCH"].includes(init.method), path);
        writes.push([path, cookieUser]);
        if (switchAt === path) cookieUser = nextCookieUser;
        return envelope({ id: "new-project" });
      };

      const notice = await renderImport(user)();
      assert.deepEqual(writes, expectedWrites.map(path => [path, user]));
      assert.deepEqual(probes, switchAt ? [...expectedWrites.map(() => user), nextCookieUser] : expectedWrites.map(() => user));
      if (switchAt) assert.equal(notice, "登录账号已切换，请刷新页面后重试");
      else assert.match(notice, /材料已导入/);
    });
  }
});
