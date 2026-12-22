import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transform } from "sucrase";

const authSource = readFileSync(new URL("../src/components/AuthProvider.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const clientSource = readFileSync(new URL("../src/lib/api/client.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const visualSource = readFileSync(new URL("../src/components/VisualEvidencePanel.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const materialSource = readFileSync(new URL("../src/components/MaterialPreview.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function compileReload(api) {
  const start = authSource.indexOf("  const reload = useCallback");
  const end = authSource.indexOf("  useEffect(", start);
  assert.ok(start >= 0 && end > start);
  const code = transform(authSource.slice(start, end), { transforms: ["typescript"] }).code;
  let user = null;
  let status = "loading";
  const fn = Function(
    "operation", "useCallback", "ApiError", "errorMessage", "setUser", "setError", "setStatus", "api", "setApiSessionUser",
    `${code}; return reload;`
  );
  const reload = fn(
    { current: 0 },
    cb => cb,
    class ApiError extends Error { constructor(s) { super("err"); this.status = s; } },
    String,
    next => { user = next; },
    () => {},
    next => { status = typeof next === "function" ? next(status) : next; },
    api,
    () => {},
  );
  return { reload, getState: () => ({ user, status }) };
}

test("AuthProvider skips /users/me when /auth/session confirms guest without refresh cookie", async () => {
  let getMeCalls = 0;
  let getSessionCalls = 0;
  const { reload, getState } = compileReload({
    async getSession() {
      getSessionCalls += 1;
      return { authenticated: false, hasRefreshSession: false, user: null };
    },
    async getMe() {
      getMeCalls += 1;
      throw new Error("should not probe /users/me as guest");
    },
  });

  await reload();
  assert.equal(getSessionCalls, 1);
  assert.equal(getMeCalls, 0);
  assert.deepEqual(getState(), { user: null, status: "unauthenticated" });
});

test("AuthProvider calls getMe to trigger refresh rotation when hasRefreshSession is true", async () => {
  let getMeCalls = 0;
  const { reload, getState } = compileReload({
    async getSession() {
      return { authenticated: false, hasRefreshSession: true, user: null };
    },
    async getMe() {
      getMeCalls += 1;
      return { id: "u1", email: "a@example.com", displayName: "A", role: "student", isActive: true };
    },
  });

  await reload();
  assert.equal(getMeCalls, 1);
  assert.equal(getState().status, "authenticated");
  assert.equal(getState().user.id, "u1");
});

test("api.getSession targets /auth/session without auto-refresh", () => {
  assert.match(clientSource, /getSession\(\)\s*\{\s*return request<SessionStatus>\("\/auth\/session",\s*\{\},\s*false\)/);
});

test("MaterialPreview guards VisualEvidencePanel for multi-file zips and VisualEvidencePanel skips non-image versions", () => {
  assert.match(materialSource, /supportsSingleFileVisualPanel/);
  assert.match(visualSource, /IMAGE_FILENAME_RE/);
  assert.match(visualSource, /api\.listProjects\(true\)/);
});

test("an unavailable image review consumes only the current consent", async () => {
  const fn = visualSource.slice(visualSource.indexOf("  async function observe()"),
    visualSource.indexOf("  async function review("));
  const state = Function("api", `
    let busy = false, consent = false, result, error, selected;
    const setBusy = v => busy = v, setConsent = v => consent = v,
      setResult = v => result = v, setError = v => error = v,
      setSelected = v => selected = v, versionId = 'image', errorMessage = String;
    ${fn}
    return { observe, setConsent, snapshot: () => ({ consent, busy }) };
  `);
  for (const networkError of [false, true]) {
    let calls = 0;
    const ui = state({ async observeImage(id) {
      assert.equal(id, "image");
      calls++;
      if (networkError) throw new Error("offline");
      return { status: "unavailable" };
    } });
    await ui.observe();
    assert.equal(calls, 0);
    ui.setConsent(true);
    await ui.observe();
    assert.deepEqual(ui.snapshot(), { consent: false, busy: false });
    await ui.observe();
    assert.equal(calls, 1);
    ui.setConsent(true);
    await ui.observe();
    assert.equal(calls, 2);
  }
});
