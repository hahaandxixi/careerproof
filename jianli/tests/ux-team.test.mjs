import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import { parse } from "postcss";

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
  assert.match(source, /name="member-management"/);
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
  assert.match(source, /可邀请多名 HR，默认 1 人/);
});

function renderTeam(view, codes, { confirm, deactivate, buttons = [], busy = false, hasHr = true } = {}) {
  const require = createRequire(import.meta.url);
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const source = read("HrTeamPanel.tsx");
  const { code } = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_t, key) => String(key) }) };
  const runtime = require("react/jsx-runtime");
  const modules = {
    react: { ...React, useState(initial) {
      const state = React.useState(initial);
      if (initial === "team") return [view, () => {}];
      if (initial === undefined) return [codes, () => {}];
      return state;
    } },
    "react/jsx-runtime": { ...runtime, jsx(type, props, ...rest) {
      if (type === "button" && typeof props.children === "string" && props.children.startsWith("停用 ")) buttons.push(props);
      return runtime.jsx(type, props, ...rest);
    } },
    "@/lib/api/client": { errorMessage: reason => String(reason) },
    "@/lib/departments": { departments: async () => [], issueCode: async () => ({}), joinCodes: async () => [], stopCode: async () => ({}) },
    "./JobAssignments": { __esModule: true, default: () => null },
    "./HrTeamPanel.module.css": styleSheet,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "window", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
    return modules[id];
  }, mod, mod.exports, { confirm, location: { hash: "" } });
  const members = [
    { userId: "u1", membershipId: "m1", displayName: "管理员甲", role: "owner", departmentName: null },
    { userId: "u2", membershipId: "m2", displayName: "HR 乙", role: "hr", departmentName: null },
    { userId: "u3", membershipId: "m3", displayName: "HR 丙", role: "hr", departmentName: null },
    { userId: "u4", membershipId: "m4", displayName: "丁", role: "reviewer", departmentName: "研发部" },
  ];
  return renderToStaticMarkup(React.createElement(mod.exports.default, {
    enterpriseName: "测试企业", members: hasHr ? members : members.filter(m => m.role !== "hr"),
    busy, refresh() {}, deactivate,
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
  assert.equal(invite.match(/>生成加入码</g)?.length, 1);
  assert.match(renderTeam("invite", []), /已有邀请 · 0 个有效/);
  assert.doesNotMatch(invite, /历史邀请|测试明文|停用加入码/);
  assert.doesNotMatch(invite, /旧码立即失效|选择分工生成加入码/);
  const replace = renderTeam("invite", [{ ...codes[3], role: "hr", departmentName: null }]);
  assert.match(replace, /重新生成后旧码立即失效，已加入的成员不受影响/);
  assert.match(page, /停用后不能再用此码加入，现有成员不受影响/);
});

test("没有 HR 时可邀请 HR、暂停部门加入码，仍允许主动停用", () => {
  const invitation = renderTeam("invite", [], { hasHr: false });
  assert.match(invitation, /HR 加入后才能邀请用人部门/);
  assert.match(invitation, /<option value="reviewer" disabled="">用人部门/);
  assert.doesNotMatch(invitation, /<option value="hr" disabled/);
  const paused = renderTeam("codes", [{
    id: "c", role: "reviewer", departmentName: "研发部", status: "paused", expiresAt: "2026-12-22T12:00:00Z",
  }], { hasHr: false });
  assert.match(paused, /0 个有效.*研发部.*暂停使用.*停用加入码/s);
  assert.doesNotMatch(paused, /暂无有效|历史邀请/);
  const team = renderTeam("team", []);
  assert.match(team, /最后一名核验人.*先邀请替补/s);
  assert.doesNotMatch(team, /最后一名 HR/);
});

test("HR team view renders multiple HR members without the old single-HR warning", () => {
  const html = renderTeam("team", []);
  assert.match(html, /团队成员与分工/);
  assert.match(html, /HR 乙/);
  assert.match(html, /HR 丙/);
  assert.doesNotMatch(html, /旧名单中有多名 HR|请只保留一人/);
});

test("成员管理默认收起停用入口，按角色说明交接，确认后只停用对应成员", () => {
  const buttons = [], calls = [], prompts = [];
  let accepted = false;
  const html = renderTeam("team", [], {
    buttons, confirm: message => { prompts.push(message); return accepted; },
    deactivate: id => calls.push(id),
  });
  const panels = html.match(/<details\b[^>]*>.*?<\/details>/gs);
  assert.equal(panels.length, 3);
  assert.doesNotMatch(html.replaceAll(/<details\b[^>]*>.*?<\/details>/gs, ""), /停用 (?:HR|丁)/);
  for (const panel of panels) {
    assert.doesNotMatch(panel, /<details[^>]*\bopen\b|管理员甲/);
    assert.match(panel, /<details[^>]*name="member-management"/);
    assert.match(panel, /<summary[^>]*>.*管理.*<\/summary>.*立即失去访问权限.*评分草稿.*停用 /s);
  }
  assert.deepEqual(buttons.map(button => button.children), ["停用 HR 乙", "停用 HR 丙", "停用 丁"]);
  assert.match(panels[0], /HR 乙.*岗位、约面与反馈.*请安排其他 HR 认领/s);
  assert.match(panels[2], /研发部.*核验与评分.*交回部门待办/s);
  buttons[0].onClick();
  assert.deepEqual(calls, []);
  assert.match(prompts[0], /HR 乙.*测试企业.*认领待办/s);
  accepted = true;
  buttons[2].onClick();
  assert.match(prompts[1], /丁.*研发部.*交回部门待办/s);
  assert.deepEqual(calls, ["m4"]);
  const locked = [];
  renderTeam("team", [], { busy: true, buttons: locked });
  assert.equal(locked.filter(button => button.disabled).length, 3);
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

test("招聘可操作列表只过渡底色和标题，键盘、选中与减弱动效保持独立", () => {
  for (const name of ["RecruitmentDesk", "RecruitmentDeskUx", "HrInterviewQueue", "HrTeamPanel",
    "ReviewQueue", "CandidateOverview", "TechnicalReview", "ApplicationBoard", "EnterpriseWorkspace", "JobAssignments"]) {
    const raw = read(name + ".module.css");
    const sheet = parse(raw);
    const rowHovers = [];
    sheet.walkRules(rule => {
      if (!rule.selector.includes(":hover")) return;
      rule.walkDecls(decl => {
        if (decl.value === "var(--matched-row-hover)") rowHovers.push(rule.selector);
        if (decl.value === "translateX(3px)") {
          assert.match(rule.selector, /small > span|> span\[aria-hidden\]/);
          assert.ok(raw.includes("transform: none;"));
        }
        assert.doesNotMatch(decl.value, /translateY|scale\(|--surface-hover-shadow/);
      });
    });
    assert.ok(rowHovers.length > 0, name);
    for (const hover of rowHovers) assert.match(hover, /:focus-(visible|within)/, name);
    assert.match(raw, /var\(--matched-title-hover\)/, name);
    assert.match(raw, /background-color 180ms ease-out/, name);
    assert.match(raw, /color 180ms ease-out/, name);
    assert.match(raw, /@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*transition: none/, name);
  }
  assert.match(read("RecruitmentDesk.module.css"), /\.teamProgress:has\(a,button:enabled\)/);
  assert.match(read("HrInterviewQueue.module.css"), /button:enabled:not\(\[aria-pressed="true"\]\)/);
  assert.match(read("RecruitmentDesk.tsx"), /查看结果 <span aria-hidden="true">→<\/span>/);
});
