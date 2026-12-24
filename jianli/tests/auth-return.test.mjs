import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { safeReturnPath, authEntry, roleReturnPath, checkedReturnPath, authReturnFromLocation, registrationDefaultRole } from "../src/lib/auth-return.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const React = require("react");

function withAuthPage(file, url, verify, overrides = {}) {
  const originalWindow = globalThis.window;
  const browser = {
    location: new URL(url, "https://local.invalid"),
    history: { replaceState(_s, _t, href) { browser.location = new URL(href, browser.location); } },
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.window = browser;
  const cells = [];
  let cursor = 0;
  const effects = [];
  const hooks = {
    Suspense: React.Suspense,
    useState(value) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = { value };
      return [cells[index].value, next => { cells[index].value = typeof next === "function" ? next(cells[index].value) : next; }];
    },
    useEffect(run, dependencies) {
      const index = cursor++;
      const existing = cells[index];
      if (!existing || dependencies.some((value, i) => existing.dependencies[i] !== value)) {
        cells[index] = { dependencies };
        effects.push(run);
      }
    },
  };
  const modules = {
    react: hooks, "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: props => React.createElement("a", props) },
    "next/navigation": { usePathname: () => window.location.pathname, useSearchParams: () => window.location.search, useRouter: () => ({}) },
    "@/lib/auth-return": { authEntry, authReturnFromLocation, checkedReturnPath, registrationDefaultRole, safeReturnPath },
    "@/components/AuthProvider": { useAuth: () => ({}) }, "@/lib/api/client": {},
    ...overrides,
  };
  function loadModule(path) {
    const code = transform(readFileSync(new URL(path, import.meta.url), "utf8"), {
      transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
    }).code;
    const mod = { exports: {} };
    new Function("require", "module", "exports", "window", code)(id => modules[id], mod, mod.exports, browser);
    return mod;
  }
  modules["@/lib/use-invitation"] = loadModule("../src/lib/use-invitation.ts").exports;
  modules["@/lib/departments"] ??= loadModule("../src/lib/departments.ts").exports;
  const walk = node => React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(walk)] : [];
  try {
    const loaded = loadModule(file);
    function render(props) {
      cursor = 0;
      const tree = loaded.exports.default(props);
      return tree.type === React.Suspense ? tree.props.children.type(tree.props.children.props) : tree;
    }
    return verify(props => {
      render(props);
      for (const effect of effects.splice(0)) effect();
      return walk(render(props));
    }, next => { browser.location = new URL(next, browser.location); }, browser);
  } finally { globalThis.window = originalWindow; }
}

test("header login and register render the current query as a real href after same-page search", () => {
  for (const register of [false, true]) {
    withAuthPage("../src/components/LoginLink.tsx", "/jobs", (render, navigate) => {
      const label = register ? "注册" : "登录";
      const href = () => render({ register, children: label })[0].props.href;
      assert.equal(href(), authEntry(register ? "/register" : "/login", "/jobs"));
      navigate("/jobs?q=SQL&direction=data");
      assert.equal(href(), authEntry(register ? "/register" : "/login", "/jobs?q=SQL&direction=data"));
      navigate("/demo?group=data");
      assert.equal(href(), authEntry(register ? "/register" : "/login", "/demo?group=data"));
      navigate("/demo?group=qa");
      assert.equal(href(), authEntry(register ? "/register" : "/login", "/demo?group=qa"));
    });
  }
});

test("the enterprise route preselects enterprise, and a manual role change survives editing the form", () => {
  withAuthPage("../src/app/register/page.tsx", "/register?next=%2Fjobs%2Fmine", render => {
    let nodes = render();
    const radio = role => nodes.find(node => node.type === "input" && node.props.name === "role" && node.props.value === role);
    assert.equal(radio("enterprise").props.checked, true);
    radio("student").props.onChange();
    nodes = render();
    nodes.find(node => node.type === "input" && node.props.type === "email").props.onChange({ target: { value: "demo@example.invalid" } });
    nodes = render();
    assert.equal(radio("student").props.checked, true);
    assert.equal(radio("enterprise").props.checked, false);
  });
});

test("登录提示按用户所选身份区分，保留非凭据错误", async () => {
  class ApiError extends Error { code = 4012; }
  let reason = new ApiError("校验未通过");
  await withAuthPage("../src/app/login/page.tsx", "/login", async render => {
    const submit = async () => {
      await render().find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
      return render().find(node => node.props.role === "alert").props.children;
    };
    const student = await submit();
    assert.match(student, /邮箱和密码/);
    assert.doesNotMatch(student, /密钥|加入码/);
    render().filter(node => node.props.name === "accountType")[1].props.onChange();
    assert.ok(!render().some(node => node.props.role === "alert"));
    assert.match(await submit(), /身份密钥.*联系企业管理员/);
    assert.ok(!render().some(node => String(node.props.children).includes("加入码")));
    assert.ok(!render().some(node => node.props.children === "转岗后重新加入"));
    assert.ok(render().some(node => node.props.placeholder === "输入个人身份密钥" && node.props.required));
    reason = new Error("请稍后再试");
    assert.equal(await submit(), reason.message);
  }, {
    "@/components/AuthProvider": { useAuth: () => ({ login: async () => { throw reason; } }) },
    "@/lib/api/client": { ApiError, errorMessage: err => err.message },
  });
});

test("打开邀请默认进入企业登录或注册，片段立即清除，切换入口仍保留邀请", () => {
  const token = "TECH-ABCDE-FGHJK-LMNPQ-RSTUV";
  for (const path of ["/login", "/register"]) {
    withAuthPage(`../src/app${path}/page.tsx`, path+"#invite="+token, (render, _navigate, browser) => {
      const nodes = render();
      assert.equal(browser.location.hash, "");
      assert.ok(!nodes.some(node => node.props.name === "role" || node.props.name === "accountType"));
      assert.ok(!nodes.some(node => node.props.placeholder?.includes("加入码")));
      const other = path === "/login" ? "/register" : "/login";
      assert.ok(nodes.some(node => node.type === "a" && node.props.href === browser.location.origin+other+"#invite="+token));
      if (path === "/login") assert.ok(nodes.some(node => node.props.placeholder === "输入个人身份密钥" && node.props.required));
    });
  }
});

test("畸形邀请链接不能切换企业或角色", () => {
  withAuthPage("../src/app/login/page.tsx", "/login#invite=ABCDE&role=hr", (render,_nav,browser) => {
    const nodes = render();
    assert.equal(browser.location.hash, "");
    assert.ok(nodes.some(node => node.props.role === "alert"));
    assert.equal(nodes.filter(node => node.type === "form").length, 0);
  });
});

test("转岗重入只使用链接中的令牌和个人密码，预览取消不发加入请求", async () => {
  const code = "DEPT-ABCDE-FGHJK-LMNPQ-RSTUV";
  const requests = [];
  await withAuthPage("../src/app/login/page.tsx", "/login#invite="+code, async (render, _navigate, browser) => {
    browser.confirm = message => { assert.match(message, /财务部.*青禾科技/); return false; };
    render().find(node => node.props.children === "转岗后重新加入").props.onClick();
    let nodes = render();
    assert.equal(nodes.filter(node => node.type === "input" && node.props.type === "password").length, 1);
    for (const [type, value] of [["email","staff@example.invalid"], ["password","secret-after-switch"]]) {
      nodes.find(node => node.type === "input" && node.props.type === type).props.onChange({ target: { value } });
    }
    await render().find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
    assert.deepEqual(requests, [{email:"staff@example.invalid",password:"secret-after-switch",code}]);
  }, {
    "@/lib/api/client": { ApiError: Error, errorMessage: e => { throw e; }, api: {
      previewRejoin: async payload => { requests.push(payload);return { role:"reviewer",departmentName:"财务部",name:"青禾科技" }; },
      rejoin: async () => assert.fail("cancelled"),
    }},
  });
});

test("return accepts only known internal pages and preserves selected materials and citation", () => {
  const target = "/jobs/owned-job?resumeVersionId=v1&projectVersionId=p1#matching";
  assert.equal(safeReturnPath(target), target);
  assert.equal(new URL(authEntry("/login", target), "https://local.invalid").searchParams.get("next"), target);
  assert.equal(new URL(authEntry("/register", target), "https://local.invalid").searchParams.get("next"), target);
});

test("external, encoded path, authentication loops and mutation endpoints cannot be return destinations", () => {
  for (const raw of ["//evil.test", "https://evil.test", "/\\evil.test", "/%2f%2fevil.test", "/login?next=/reports", "/register", "/backend/api/v1/applications", "/jobs/a\n", "/jobs/%61", "/demo-assets/a.zip", "/demo/heatmap", "/unknown", "javascript:alert(1)"]) assert.equal(safeReturnPath(raw), null, raw);
});

test("auth entry round trips preserve public search and the material-library group", async () => {
  for (const [pathname, search] of [["/jobs", "?q=SQL&direction=data"], ["/", "?q=FastAPI"], ["/demo", "?group=data"]]) {
    const target = pathname + search;
    const login = new URL(authEntry("/login", authReturnFromLocation(pathname, search)), "https://local.invalid");
    const register = new URL(authEntry("/register", authReturnFromLocation(login.pathname, login.search)), "https://local.invalid");
    const back = authReturnFromLocation(register.pathname, register.search);
    assert.equal(back, target);
    assert.equal(await checkedReturnPath(back, "student", {}), target);
  }
});

test("only allowed employer tools make enterprise the initial registration role", () => {
  for (const target of ["/jobs/manage", "/jobs/mine?view=published", "/jobs/new", "/jobs/abc/applications#application-1", "/jobs/abc/edit"]) {
    assert.equal(registrationDefaultRole(target), "enterprise", target);
    assert.equal(roleReturnPath(target, "student"), "/portfolio", target);
  }
  for (const target of [undefined, "/jobs", "/jobs/abc", "/demo?group=data", "/jobs?q=/jobs/mine", "//foreign.example/jobs/mine", "/jobs/%61bc/edit"]) {
    assert.equal(registrationDefaultRole(target), "student", target);
  }
});

test("role defaults cannot land a student in enterprise tools or enterprise in private material work", () => {
  assert.equal(roleReturnPath("/jobs/abc/applications", "student"), "/portfolio");
  // Enterprise starts at the home shell, then the real workspace chooses from verified memberships.
  assert.equal(roleReturnPath(null, "enterprise"), "/");
  assert.equal(roleReturnPath("/growth/abc", "enterprise"), "/");
  assert.equal(roleReturnPath("/reports/abc", "enterprise"), "/");
  assert.equal(roleReturnPath("/tasks/abc", "enterprise"), "/");
  assert.equal(roleReturnPath(null, "admin"), "/jobs");
  assert.equal(roleReturnPath("/jobs/abc?resumeVersionId=v1", "student"), "/jobs/abc?resumeVersionId=v1");
});

test("owned saved resources are checked with read-only calls; denied resources fall back", async () => {
  const calls = [];
  const api = new Proxy({}, { get: (_, name) => async (...args) => { calls.push([name, ...args]); if (args[0] === "other-owner") throw { status: 404 }; } });
  assert.equal(await checkedReturnPath("/growth/owned#private-answer", "student", api), "/growth/owned#private-answer");
  assert.deepEqual(calls, [["growthTask", "owned"]]);
  assert.equal(await checkedReturnPath("/reports/other-owner", "student", api), "/portfolio");
  assert.equal(await checkedReturnPath("/jobs/owned/applications", "enterprise", api), "/jobs/owned/applications");
  assert.deepEqual(calls.at(-1), ["jobApplications", "owned", 1, 1]);
  assert.ok(calls.every(([name]) => !/create|view|readNotification|reply|save|analyze|withdraw/.test(name)));
});

test("temporary connection failure keeps recoverable destination rather than pretending access was denied", async () => {
  const api = { getReport: async () => { throw new Error("offline"); } };
  assert.equal(await checkedReturnPath("/reports/owned#citation-R1-E1", "student", api), "/reports/owned#citation-R1-E1");
});

test("header auth links retain the original task and edit routes verify company ownership", async () => {
  const original = "/growth/owned#private-answer";
  assert.equal(authReturnFromLocation("/login", "?next=" + encodeURIComponent(original)), original);
  assert.equal(authReturnFromLocation("/register", "?next=//evil.test"), null);
  assert.equal(authReturnFromLocation("/jobs/owned", "?resumeVersionId=v1", "#matching"), "/jobs/owned?resumeVersionId=v1#matching");
  assert.equal(roleReturnPath("/jobs/owned/edit", "student"), "/portfolio");
  const calls = [];
  const api = { jobApplications: async (...args) => { calls.push(args); } };
  assert.equal(await checkedReturnPath("/jobs/owned/edit", "enterprise", api), "/jobs/owned/edit");
  assert.deepEqual(calls, [["owned", 1, 1]]);
});

test("admin edit return uses job access without requesting enterprise-only candidates", async () => {
  const calls = [];
  const api = {
    getJob: async (id) => { calls.push(["getJob", id]); },
    jobApplications: async () => { throw { status: 403 }; },
  };
  assert.equal(await checkedReturnPath("/jobs/owned/edit", "admin", api), "/jobs/owned/edit");
  assert.deepEqual(calls, [["getJob", "owned"]]);
  api.getJob = async () => { throw { status: 404 }; };
  assert.equal(await checkedReturnPath("/jobs/missing/edit", "admin", api), "/jobs");
});
