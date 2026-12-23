import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { displayJobTitle } from "../src/lib/demo-display-identity.js";
import { practiceStatusLabel } from "../src/lib/interview-practice.ts";

const require = createRequire(import.meta.url);
const { Children } = require("react");
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/InterviewHub.tsx", import.meta.url), "utf8");
const { code } = transform(`${source}\nexport { Sessions };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
const children = node => Children.toArray(node?.props?.children);
function Pagination() { return null; }
const nodes = node => typeof node.type === "function" && node.type !== Pagination
  ? nodes(node.type(node.props))
  : [node, ...children(node).flatMap(nodes)];
const links = tree => tree.filter(node => node.type === "a").map(node => [node.props.href, node.props.children]);
const disclosure = group => children(group).find(node => node.type === "details");
const practiceLink = (group, id) => nodes(group).find(node => node.type === "a" && node.props.href === `/interview/${id}`);

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function withSessions(path, check, {
  itemsForPage = () => [], skills = ["Python", "C++", "SQL"], ownerId = "student-a", entryState = null, document,
} = {}) {
  let url = new URL(path, "http://localhost");
  let cursor = 0;
  const cells = [];
  const effects = [];
  const reads = [];
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const history = {
    state: entryState,
    replaceState(state, _title, value) {
      this.state = state;
      if (value) window.location = url = new URL(value, url);
    },
  };
  globalThis.document = document;
  globalThis.window = { location: url, history };
  const changed = (previous, deps) => !previous || deps.some((value, index) => value !== previous.deps[index]);
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
    useCallback(value, deps) {
      const index = cursor++;
      if (changed(cells[index], deps)) cells[index] = { value, deps };
      return cells[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (changed(cells[index], deps)) {
        cells[index]?.cleanup?.();
        cells[index] = { deps };
        effects.push(() => { cells[index].cleanup = effect(); });
      }
    },
  };
  const modules = {
    react: hooks, "react/jsx-runtime": require("react/jsx-runtime"), "next/link": { __esModule: true, default: "a" },
    "next/navigation": { useSearchParams: () => url.searchParams },
    "@/lib/api/client": { api: { async listInterviewSessions(page, pageSize, status, skill) {
      reads.push({ page, pageSize, status, skill });
      return { page, pageSize, total: 30, items: itemsForPage(page), skills };
    } }, ApiError, errorMessage: error => error.message },
    "@/lib/demo-display-identity.js": { displayJobTitle }, "@/lib/report-workspace": {}, "@/lib/list-pagination.js": {},
    "@/lib/interview-practice": { practiceStatusLabel },
    "./AccessGate": { ErrorNotice: ({ message }) => require("react/jsx-runtime").jsx("p", { children: message }) }, "./AuthProvider": {},
    "./ListPagination": { __esModule: true, default: Pagination }, "./PracticeEntry": {},
  };
  const loaded = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], loaded, loaded.exports);
  const render = () => {
    cursor = 0;
    return nodes(loaded.exports.Sessions({ ownerId }));
  };
  const settle = async () => {
    let tree = render();
    while (effects.length) {
      while (effects.length) effects.shift()();
      await Promise.resolve();
      tree = render();
    }
    const groups = children(tree.find(node => node.type === "ul"));
    return { groups, filter: tree.find(node => node.type === "select"),
      buttons: tree.filter(node => node.type === "button"), pager: tree.find(node => node.type === Pagination) };
  };
  try { await check({ settle, reads, history, url: () => url }); }
  finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
}

function savedPractice(id, overrides = {}) {
  return { id, jobId: "job-a", reportId: "report-a", jobTitle: "后端实习生", requirementId: "requirement-a",
    requirementTitle: "数据处理", skill: "Python", status: "completed", needsAttention: false,
    updatedAt: "2026-12-01T10:00:00+08:00", ...overrides };
}

for (const status of ["pending", "completed"]) {
  test(`saved ${status} practice keeps the first entry visible and links the older attempt in a native disclosure`, async () => {
    const first = savedPractice("first", { status: status === "pending" ? "in_progress" : "completed" });
    const older = savedPractice("older", {
      reportId: "report-b", updatedAt: "2026-11-30T09:15:00+08:00",
      ...(status === "pending" && { status: "draft", needsAttention: true }),
    });
    await withSessions(`/interview?practiceStatus=${status}`, async ({ settle }) => {
      const { groups } = await settle();
      assert.equal(groups.length, 1);
      const entries = children(groups[0]);
      assert.deepEqual(links(entries.filter(node => node.type !== "details").flatMap(nodes)), [
        ["/interview/first", status === "pending" ? "继续练习" : "查看小结"],
      ]);
      const disclosure = entries.find(node => node.type === "details");
      assert.ok(disclosure, "同组第二笔练习需要可展开的入口");
      assert.ok(!disclosure.props.open);
      assert.equal(children(disclosure)[0].type, "summary");
      const history = nodes(disclosure);
      assert.deepEqual(links(history), [["/interview/older", status === "pending" ? "读取保存状态" : "查看小结"]]);
      const time = history.find(node => node.type === "time");
      assert.equal(time.props.dateTime, older.updatedAt);
      assert.equal(time.props.children, new Date(older.updatedAt).toLocaleString("zh-CN"));
    }, { itemsForPage: () => [first, older] });
  });
}

test("missing requirements and identical job names on different jobs still produce separate single entries", async () => {
  const items = [savedPractice("job-a"), savedPractice("no-requirement-1", { requirementId: null, requirementTitle: null }),
    savedPractice("job-b", { jobId: "job-b" }), savedPractice("no-requirement-2", { requirementId: null, requirementTitle: null })];
  await withSessions("/interview?practiceStatus=completed", async ({ settle }) => {
    const { groups } = await settle();
    assert.deepEqual(groups.map(group => links(nodes(group))), items.map(item => [[`/interview/${item.id}`, "查看小结"]]));
    assert.ok(groups.flatMap(nodes).every(node => node.type !== "details"));
  assert.ok(groups.every(group => nodes(group).filter(node => node.type === "time").length === 1));
  }, { itemsForPage: () => items });
});

test("saved practice opens the exact filtered page from its URL and pagination keeps the criteria", async () => {
  const secondPage = [savedPractice("page-2-first"), savedPractice("page-2-older", { updatedAt: "2026-11-30T09:15:00+08:00" })];
  const thirdPage = [savedPractice("page-3", { updatedAt: "2026-11-29T09:15:00+08:00" })];
  await withSessions("/interview?practiceStatus=completed&practiceSkill=Python&practicePage=2&other=1#saved-interviews", async ({ settle, reads, history, url }) => {
    const { groups, filter, buttons, pager } = await settle();
    assert.equal(filter.props.value, "Python");
    assert.equal(buttons.find(button => button.props.children === "已完成").props["aria-pressed"], true);
    assert.deepEqual(reads, [{ page: 2, pageSize: 12, status: "completed", skill: "Python" }]);
    assert.equal(groups.length, 1);
    assert.equal(pager.props.value.total, 30);
    assert.equal(pager.props.value.items.length, 2);
    practiceLink(groups[0], "page-2-older").props.onNavigate();
    pager.props.onPage(3);
    const next = await settle();
    assert.equal(history.state?.interviewPracticeReturn, undefined);
    assert.deepEqual(reads.at(-1), { page: 3, pageSize: 12, status: "completed", skill: "Python" });
    assert.equal(url().searchParams.get("practicePage"), "3");
    assert.equal(url().searchParams.get("other"), "1");
    assert.equal(url().hash, "#saved-interviews");
    assert.deepEqual(links(next.groups.flatMap(nodes)), [["/interview/page-3", "查看小结"]]);
    assert.ok(next.groups.flatMap(nodes).every(node => node.type !== "details"));
  }, { itemsForPage: page => page === 2 ? secondPage : thirdPage });
});

test("changing skill resets page and changing status also clears skill", async () => {
  await withSessions("/interview?practiceStatus=completed&practiceSkill=Python&practicePage=2", async ({ settle, reads, url }) => {
    const { filter } = await settle();
    filter.props.onChange({ target: { value: "C++" } });
    const { buttons } = await settle();
    assert.deepEqual(reads.at(-1), { page: 1, pageSize: 12, status: "completed", skill: "C++" });
    assert.equal(url().search, "?practiceStatus=completed&practiceSkill=C%2B%2B");
    buttons.find(button => button.props.children === "待继续").props.onClick();
    const pending = await settle();
    assert.deepEqual(reads.at(-1), { page: 1, pageSize: 12, status: "pending", skill: "" });
    assert.equal(pending.filter.props.value, "");
    assert.equal(url().pathname + url().search, "/interview");
  });
});

const historyPath = "/interview?practiceSkill=SQL&practicePage=2";
const historyPage = [
  savedPractice("latest", { skill: "SQL", status: "in_progress" }),
  savedPractice("older", { skill: "SQL", status: "draft" }),
  savedPractice("other-latest", { jobId: "job-b", skill: "SQL", status: "draft" }),
  savedPractice("other-older", { jobId: "job-b", skill: "SQL", status: "draft" }),
];
const returnTarget = { ownerId: "student-a", groupKey: JSON.stringify(["job-a", "requirement-a"]), sessionId: "older" };

test("the older link records its session on this entry and closing its group clears it", async () => {
  await withSessions(historyPath, async ({ settle, history, url }) => {
    const { groups } = await settle();
    assert.equal(groups.length, 2);
    assert.ok(groups.every(group => !disclosure(group).props.open));
    assert.equal(history.state?.interviewPracticeReturn, undefined);
    const older = practiceLink(groups[0], "older");
    assert.equal(practiceLink(groups[1], "other-older").props.id, "saved-practice-other-older");
    older.props.onNavigate();
    assert.deepEqual(history.state, { unrelated: true, interviewPracticeReturn: returnTarget });
    assert.equal(url().pathname + url().search, historyPath);
    const closed = { currentTarget: { open: false } };
    disclosure(groups[1]).props.onToggle(closed);
    assert.deepEqual(history.state.interviewPracticeReturn, returnTarget);
    disclosure(groups[0]).props.onToggle(closed);
    assert.equal(history.state.interviewPracticeReturn, null);
    older.props.onNavigate();
    practiceLink(groups[0], "latest").props.onNavigate();
    assert.equal(history.state.interviewPracticeReturn, null);
  }, { itemsForPage: () => historyPage, entryState: { unrelated: true } });
});

test("a matching entry state opens the exact older link from the current list", async () => {
  const details = { open: false };
  const body = {};
  const link = {
    closest(tag) { assert.equal(tag, "details"); return details; },
    focus() { assert.equal(details.open, true); document.activeElement = link; },
  };
  const document = {
    body, activeElement: body,
    getElementById(id) { assert.equal(id, "saved-practice-older"); return link; },
  };
  await withSessions(historyPath, async ({ settle, history }) => {
    const { groups } = await settle();
    assert.equal(practiceLink(groups[0], "older").props.id, "saved-practice-older");
    assert.equal(details.open, true);
    assert.equal(document.activeElement, link);
    assert.deepEqual(history.state.interviewPracticeReturn, returnTarget);
  }, { itemsForPage: () => historyPage, entryState: { interviewPracticeReturn: returnTarget }, document });
});

const invalidReturns = {
  removed: () => historyPage.filter(item => item.id !== "older"),
  regrouped: () => historyPage.map(item => item.id === "older" ? { ...item, jobId: "job-b" } : item),
  forbidden: () => { throw new ApiError("Forbidden", 403); },
  "different user": () => historyPage,
};
for (const [reason, itemsForPage] of Object.entries(invalidReturns)) {
  test(`the entry state is cleared for an invalid practice target: ${reason}`, async () => {
    await withSessions(historyPath, async ({ settle, history }) => {
      await settle();
      assert.equal(history.state.interviewPracticeReturn, null);
    }, {
      itemsForPage,
      ownerId: reason === "different user" ? "student-b" : "student-a",
      entryState: { interviewPracticeReturn: returnTarget },
      document: { getElementById() { assert.fail("invalid target reached the DOM lookup"); } },
    });
  });
}

test("a temporary list failure preserves the saved return target for a retry", async () => {
  await withSessions(historyPath, async ({ settle, history }) => {
    await settle();
    assert.deepEqual(history.state.interviewPracticeReturn, returnTarget);
  }, {
    itemsForPage() { throw new ApiError("Temporarily unavailable", 503); },
    entryState: { interviewPracticeReturn: returnTarget },
    document: { getElementById() { assert.fail("a failed list read reached the DOM lookup"); } },
  });
});


test("completed practice lists one skill mention, no duplicate status, and only useful filters", async () => {
  const completed = savedPractice("summary", { requirementTitle: "用 Python 清洗输入" });
  await withSessions("/interview?practiceStatus=completed", async ({ settle }) => {
    const { groups, filter } = await settle();
    assert.equal(filter, undefined);
    const rows = nodes(groups[0]);
    assert.equal(rows.find(node => node.props?.className === "interview-session-status"), undefined);
    assert.deepEqual(links(rows), [["/interview/summary", "查看小结"]]);
    const job = rows.find(node => node.type === "p");
    assert.equal(children(job).join(""), "后端实习生");
  }, { skills: ["Python"], itemsForPage: () => [completed] });
  await withSessions("/interview?practiceStatus=completed&practiceSkill=SQL", async ({ settle }) => {
    const { groups, filter } = await settle();
    assert.equal(filter.props.value, "SQL");
    const job = nodes(groups[0]).find(node => node.type === "p");
    assert.equal(children(job).join(""), "后端实习生 · SQL");
  }, { skills: ["SQL"], itemsForPage: () => [savedPractice("one", { skill: "SQL", requirementTitle: "查询 MySQL" })] });
});
