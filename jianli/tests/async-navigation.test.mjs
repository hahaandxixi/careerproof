import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as identity from "../src/lib/demo-display-identity.js";
import { interviewHref } from "../src/lib/report-navigation.ts";
import { matchTaskHref } from "../src/lib/task-navigation.ts";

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
    "next/link": { __esModule: true, default: () => null },
    "@/lib/matching-funnel": { matchedJob() {} },
    "@/lib/applicant-workbench": { workbenchMaterials: () => ({ resumeVersionId: "version", projectVersionIds: [] }) },
    "@/lib/demo-display-identity.js": identity,
    "@/lib/report-navigation": { interviewHref },
    "@/lib/api/client": { errorMessage: reason => reason?.message ?? String(reason), api: {
      listResumes: async () => [{ versions: [{ id: "version", status: "completed" }] }], listProjects: async () => [],
      createMatch: () => response, createInterviewSession: () => response,
    } },
    "@/lib/job-application-status": { bindJobApplicationStatusLifecycle() {}, createJobApplicationStatusSession: () => ({}) },
    "@/lib/recommendation-selection": { resolveInitialMaterialSelection: () => ({ resumeVersionId: "version", projectVersionIds: [] }), unavailableRequestedMaterials: () => [] },
    "@/lib/task-navigation": { matchTaskHref },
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

for (const leaveEarly of [false, true]) {
  test(`match and practice navigate once only while mounted (leave early: ${leaveEarly})`, async t => {
    const previous = { window: globalThis.window, document: globalThis.document };
    Object.assign(globalThis, { window: {}, document: {} });
    t.after(() => Object.assign(globalThis, previous));

    const match = mount("JobDetailView", "MatchForm", {
      job: { id: "job", requirements: [] }, initialResumeVersionId: "version", initialProjectVersionIds: [],
    });
    const tree = await match.start();
    assert.equal(descendants(tree).filter(node => node.type === "input" && (node.props.type === "radio" || node.props.type === "checkbox")).length, 0, "no upfront AI or history selection");
    const form = descendants(tree).find(node => node.type === "form");
    assert.ok(form, "the local direct-match form renders once materials load");
    const saving = form.props.onSubmit({ preventDefault() {} });
    if (leaveEarly) match.unmount();
    match.finish({ taskId: "match" });
    await saving;
    assert.deepEqual(match.navigation, leaveEarly ? [] : ["/tasks/match?openReport=1"]);

    const practice = mount("PracticeEntry", null, { reportId: "report", requirementId: "requirement" });
    const button = descendants(await practice.start()).find(node => node.type === "button");
    button.props.onClick();
    if (leaveEarly) practice.unmount();
    practice.finish({ session: { id: "practice" } });
    await new Promise(setImmediate);
    assert.deepEqual(practice.navigation, leaveEarly ? [] : ["/interview/practice"]);
  });
}
