import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as identity from "../src/lib/demo-display-identity.js";
import { practiceBridge } from "./practice-bridge-modules.mjs";

const require = createRequire(import.meta.url);
const React = require("react");
const { transform } = require("sucrase");
const descendants = node => !node || typeof node !== "object" ? []
  : [node, ...React.Children.toArray(node.props?.children).flatMap(descendants)];

function mount(name, exportName, props) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const code = transform(source + (exportName ? `\nexport { ${exportName} };` : ""), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const cells = [];
  const cleanup = [];
  const effects = [];
  const navigation = [];
  let cursor = 0;
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const react = {
    useState(value) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = value;
      return [cells[index], next => { cells[index] = next; }];
    },
    useRef(value) { return cells[cursor++] ??= { current: value }; },
    useMemo(fn) { return cells[cursor++] ??= fn(); },
    useEffect(fn) { if (!(cursor in cells)) effects.push(fn); cells[cursor++] = true; },
  };
  const modules = {
    react, "react/jsx-runtime": require("react/jsx-runtime"),
    "./ResumeVersionPicker": () => null,
    "./ProjectVersionPicker": () => null,
    "./PublicMatchExample": () => null,
    "next/navigation": { useRouter: () => ({ push: href => navigation.push(href) }) },
    "@/lib/demo-display-identity.js": identity,
    "@/lib/practice-bridge": practiceBridge,
    "@/lib/api/client": { api: {
      listResumes: async () => [{ versions: [{ id: "version", status: "completed" }] }], listProjects: async () => [],
      createMatch: () => response, createInterviewSession: () => response,
    } },
    "@/lib/job-application-status": { bindJobApplicationStatusLifecycle() {}, createJobApplicationStatusSession: () => ({}) },
    "@/lib/recommendation-selection": { resolveInitialMaterialSelection: () => ({ resumeVersionId: "version", projectVersionIds: [] }), unavailableRequestedMaterials: () => [] },
    "@/lib/task-navigation": { matchTaskHref: id => `/tasks/${id}` },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id] ?? {}, mod, mod.exports);
  const render = () => { cursor = 0; return mod.exports[exportName ?? "default"](props); };
  return {
    async start() {
      render();
      cleanup.push(...effects.map(effect => effect()).filter(Boolean));
      await new Promise(setImmediate);
      return render();
    },
    unmount() { cleanup.forEach(unsubscribe => unsubscribe()); },
    finish, navigation, render,
  };
}

test("starting practice rejects another report or requirement, keeping the chosen record ready for retry", async () => {
  const skillOrigin = "/skills?report=old&requirement=req&skill=redis&filter=claimed_only&source=2";
  for (const [reportId, requirementId] of [["old", "req"], ["old", "another"], ["new", "req"]]) {
    const entry = mount("PracticeEntry", null, { reportId: "old", requirementId: "req", skillOrigin, quick: true });
    const button = descendants(await entry.start()).find(node => node.type === "button");
    assert.deepEqual(entry.navigation, []);
    button.props.onClick();
    entry.finish({ session: { id: "session", reportId, requirementId } });
    await new Promise(setImmediate);
    if (reportId === "old" && requirementId === "req") {
      const url = new URL(entry.navigation[0], "https://careerproof.invalid");
      assert.equal(url.pathname, "/interview/session");
      assert.equal(url.searchParams.get("from"), skillOrigin);
    } else {
      assert.deepEqual(entry.navigation, []);
      const body = descendants(entry.render());
      assert.equal(body.find(node => node.type === "button").props.disabled, false);
      assert.match(body.find(node => node.props.role === "alert").props.children, /不一致/);
    }
    entry.unmount();
  }
});

for (const leaveEarly of [false, true]) {
  test(`match and practice navigate once only while mounted (leave early: ${leaveEarly})`, async t => {
    const previous = { window: globalThis.window, document: globalThis.document };
    Object.assign(globalThis, { window: {}, document: {} });
    t.after(() => Object.assign(globalThis, previous));

    const match = mount("JobDetailView", "MatchForm", {
      job: { id: "job", requirements: [] }, initialResumeVersionId: "version", initialProjectVersionIds: [],
    });
    const consent = descendants(await match.start()).find(node => node.type === "input" && node.props.type === "checkbox");
    consent.props.onChange({ target: { checked: true } });
    const form = descendants(match.render()).find(node => node.type === "form");
    const saving = form.props.onSubmit({ preventDefault() {} });
    if (leaveEarly) match.unmount();
    match.finish({ taskId: "match" });
    await saving;
    assert.deepEqual(match.navigation, leaveEarly ? [] : ["/tasks/match"]);

    const practice = mount("PracticeEntry", null, { reportId: "report", requirementId: "requirement" });
    const button = descendants(await practice.start()).find(node => node.type === "button");
    button.props.onClick();
    if (leaveEarly) practice.unmount();
    practice.finish({ session: { id: "practice", reportId: "report", requirementId: "requirement" } });
    await new Promise(setImmediate);
    assert.deepEqual(practice.navigation, leaveEarly ? [] : ["/interview/practice"]);
  });
}
