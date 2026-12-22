import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";

const read = path => readFileSync(new URL(`../src/components/${path}`, import.meta.url), "utf8");

test("HR team panel exposes three hash-addressable views with in-page links", () => {
  const source = read("HrTeamPanel.tsx");
  assert.match(source, /hash === "#invite" \? "invite" : hash === "#codes" \? "codes" : "team"/);
  assert.match(source, /addEventListener\("hashchange", sync\)/);
  assert.match(source, /view === "team" && <div className=\{styles\.team\}>[\s\S]*id="members"[\s\S]*<JobAssignments key=[\s\S]*?<\/div>/);
  assert.match(source, /view === "invite" && <section/);
  assert.match(source, /view === "codes" && <section/);
  assert.match(source, /aria-label="成员邀请"/);
  assert.match(source, /href="#invite"[^>]*>新建邀请/);
  assert.match(source, /href="#codes"[^>]*>已有邀请/);
  assert.match(source, /停用成员/);
  assert.match(source, /重新生成加入码？旧码将立即失效/);
  assert.match(source, /停用加入码/);
  assert.match(source, /\/hr-team#invite">去邀请成员/);
  assert.match(source, /重新生成后旧码立即失效/);
  assert.match(source, /加入码只在这里显示一次/);
  assert.doesNotMatch(source, /旧名单中有多名 HR|请只保留一人|每家企业限一位 HR/);
});

test("HR invite keeps multiple HR allowed with configurable HR maxUses defaulting to one", () => {
  const source = read("HrTeamPanel.tsx");
  assert.match(source, /useState<"reviewer" \| "hr">\("hr"\)/);
  assert.doesNotMatch(source, /role = hr \? "reviewer" : kind/);
  assert.match(source, /<option value="hr">HR<\/option>/);
  assert.doesNotMatch(source, /value="hr" disabled/);
  assert.match(source, /const \[hrLimit, setHrLimit\] = useState\("1"\)/);
  assert.match(source, /value=\{role === "hr" \? hrLimit : limit\}/);
  assert.match(source, /maxUses: role === "hr" \? Number\(hrLimit\) : Number\(limit\)/);
  assert.match(source, /可邀请多名 HR/);
  assert.match(source, /HR 加入码默认 1 人可用，可按需调整人数/);
});

function renderTeam(view, codes) {
  const require = createRequire(import.meta.url);
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const source = read("HrTeamPanel.tsx");
  const { code } = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_t, key) => String(key) }) };
  const modules = {
    react: { ...React, useState(initial) {
      if (initial === "team") return [view, () => {}];
      if (initial === undefined) return [codes, () => {}];
      return React.useState(initial);
    } },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/api/client": { errorMessage: reason => String(reason) },
    "@/lib/departments": { departments: async () => [], issueCode: async () => ({}), joinCodes: async () => [], stopCode: async () => ({}) },
    "./JobAssignments": { __esModule: true, default: () => null },
    "./HrTeamPanel.module.css": styleSheet,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports);
  const members = [
    { userId: "u1", membershipId: "m1", displayName: "管理员甲", role: "owner", departmentName: null },
    { userId: "u2", membershipId: "m2", displayName: "HR 乙", role: "hr", departmentName: null },
    { userId: "u3", membershipId: "m3", displayName: "HR 丙", role: "hr", departmentName: null },
  ];
  return renderToStaticMarkup(React.createElement(mod.exports.default, {
    members, busy: false, refresh() {}, deactivate() {},
  }));
}

test("成员邀请保留有效码和历史，历史记录只显示状态，不允许复制或再次停用", () => {
  const codes = ["expired", "revoked", "full", "active"].map((status, id) => ({
    id: String(id), role: "reviewer", departmentName: "部门" + id, usedCount: 1,
    maxUses: 2, expiresAt: "2026-12-21T10:00:00Z", code: "测试明文", status,
  }));
  const page = renderTeam("codes", codes);
  assert.match(page, /成员邀请.*已有邀请.*1 个有效.*部门3.*停用加入码/s);
  assert.equal(page.match(/>停用加入码</g)?.length, 1);
  assert.match(page, /历史邀请 · 3.*部门0.*已到期.*部门1.*已停用.*部门2.*人数已满/s);
  assert.doesNotMatch(page, /复制加入码|测试明文|生成加入码/);
  const invite = renderTeam("invite", codes);
  assert.match(invite, /成员邀请.*新建邀请.*已有邀请 · 1 个有效.*生成加入码/s);
  assert.match(renderTeam("invite", []), /已有邀请 · 0 个有效/);
  assert.doesNotMatch(invite, /历史邀请|测试明文|停用加入码/);
});

test("HR team view renders multiple HR members without the old single-HR warning", () => {
  const html = renderTeam("team", []);
  assert.match(html, /团队成员与分工/);
  assert.match(html, /HR 乙/);
  assert.match(html, /HR 丙/);
  assert.doesNotMatch(html, /旧名单中有多名 HR|请只保留一人/);
});

test("HR job list keeps 岗位分工 as a separate hash view and publish/edit links", () => {
  const source = read("JobList.tsx");
  assert.match(source, /window\.location\.hash === "#assignments" \? "assignments" : "jobs"/);
  assert.match(source, /view === "assignments"[\s\S]*<JobAssignments \/>[\s\S]*<ManagedJobList/);
  assert.match(source, /<Link className="btn" href="\/jobs\/new">发布新岗位<\/Link>/);
  assert.match(source, /href="\/jobs">查看公开岗位<\/Link>/);
  assert.match(source, /href=\{editHref\}>编辑岗位<\/Link>/);
  assert.match(source, /addEventListener\("hashchange", sync\)/);
});

test("team views keep token-only styles, reduced motion, and no candidate data controls", () => {
  const css = read("HrTeamPanel.module.css");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /transition:[^;]*200ms/);
  const panel = read("HrTeamPanel.tsx");
  const list = read("JobList.tsx");
  assert.doesNotMatch(panel + list, /candidate|applicant|候选人详情/i);
});
