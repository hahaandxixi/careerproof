import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "./api/domain" ? "./api/domain.ts" : specifier, context);
  },
});
const {
  EMPTY_MANAGED_FILTER, managedJobListHref, managedJobListQuery, readManagedJobEntry, saveManagedJobEntry,
} = await import("../src/lib/managed-job-navigation.ts");

function tab(search = "") {
  const location = new URL("/jobs/mine" + search, "https://fixture.invalid");
  return {
    scrollY: 571.5, location,
    history: {
      state: { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["jobs", "mine"], unrelated: 42 },
      replaceState(next, _, url) {
        this.state = structuredClone(next);
        location.href = new URL(url, location);
      },
    },
  };
}

test("按部门筛选与方向组合，按原岗位返回，重置后清除部门", () => {
  const departmentId = "1c3a2422-0123-4567-8888-57cf44648a3d";
  const selected = {...EMPTY_MANAGED_FILTER, departmentId, category: "software", city: "广州"};
  const view = tab("");
  saveManagedJobEntry("hr", selected, 2, "job-8", view);
  const query = managedJobListQuery(selected, 2);
  assert.match(query, /departmentId=1c3a2422/);
  assert.equal(readManagedJobEntry("hr", query).filter.departmentId, departmentId);
  assert.equal(readManagedJobEntry("hr", "departmentId=wrong").filter.departmentId, "");
  assert.equal(managedJobListQuery(EMPTY_MANAGED_FILTER, 1), "");
});

const filter = { departmentId: "", q: "数据开发", category: "data_analysis", city: "广州", employmentType: "internship" };
const defaults = { filter: EMPTY_MANAGED_FILTER, page: 1, target: undefined };

test("Back and reload use the owner's list entry before the first fetch, preserving router state", () => {
  const view = tab();
  const router = structuredClone(view.history.state);
  saveManagedJobEntry("owner-1", filter, 2, "job-19", view);
  const { managedJobs, ...rest } = view.history.state;
  assert.deepEqual(rest, router);
  assert.equal(managedJobs.ownerId, "owner-1");
  for (const initial of ["", "q=obsolete", view.location.search]) {
    assert.deepEqual(readManagedJobEntry("owner-1", initial, view), {
      filter, page: 2, target: { jobId: "job-19", scrollY: 571.5 },
    });
  }
});

test("free text stays out of the list address and unrelated candidate fields stay out of the return entry", () => {
  const view = tab();
  const search = { ...filter, q: "自由姓名", city: "其他输入", candidateName: "机密姓名", report: "私有报告" };
  saveManagedJobEntry("owner-1", search, 2, "job-1", view);
  assert.equal(view.location.search, "?category=data_analysis&employmentType=internship&page=2");
  assert.doesNotMatch(decodeURIComponent(JSON.stringify(view.history.state)), /机密姓名|私有报告|candidateName|report/);
  assert.equal(readManagedJobEntry("owner-1", "", view).filter.q, "自由姓名");
});

test("a different user, anonymous user and other tabs cannot pick up the first tab's position", () => {
  const left = tab(), right = tab();
  saveManagedJobEntry("owner-1", filter, 2, "job-1", left);
  assert.deepEqual(readManagedJobEntry("owner-2", "q=old", left), defaults);
  assert.deepEqual(readManagedJobEntry("", "q=old", left), defaults);
  assert.deepEqual(readManagedJobEntry("owner-1", "", right), defaults);
  saveManagedJobEntry("owner-1", { ...filter, q: "Java" }, 3, "job-2", right);
  assert.equal(readManagedJobEntry("owner-1", "", left).target.jobId, "job-1");
  assert.equal(readManagedJobEntry("owner-1", "", right).filter.q, "Java");
});

test("changing filters, page correction and explicit reset discard the previous target", () => {
  const view = tab();
  saveManagedJobEntry("owner-1", filter, 3, "job-29", view);
  saveManagedJobEntry("owner-1", filter, 2, undefined, view);
  assert.deepEqual(readManagedJobEntry("owner-1", "", view), { filter, page: 2, target: undefined });
  saveManagedJobEntry("owner-1", EMPTY_MANAGED_FILTER, 1, undefined, view);
  assert.deepEqual(readManagedJobEntry("owner-1", "?q=stale", view), defaults);
  assert.equal(view.location.pathname + view.location.search, "/jobs/mine");
});

test("old direct and explicit manage return links still parse with the current URL taking precedence", () => {
  const legacy = managedJobListQuery(filter, 2);
  assert.equal(managedJobListHref(legacy), "/jobs/mine?" + legacy);
  const expected = { filter, page: 2, target: undefined };
  assert.deepEqual(readManagedJobEntry("owner-1", "q=outdated", tab("?" + legacy)), expected);
  assert.deepEqual(readManagedJobEntry("owner-1", legacy), expected);
});

test("damaged history cannot inject arbitrary controls, filters, page numbers or off-page writes", () => {
  const view = tab();
  view.history.state.managedJobs = {
    ownerId: "owner-1", query: "q=" + "x".repeat(250) + "&category=constructor&employmentType=x&page=-1",
    jobId: "foo#bad", scrollY: Infinity,
  };
  assert.deepEqual(readManagedJobEntry("owner-1", "", view), {
    ...defaults, filter: { ...EMPTY_MANAGED_FILTER, q: "x".repeat(200) },
  });
  const previous = structuredClone(view.history.state);
  view.location.pathname = "/jobs/job-2/applications";
  saveManagedJobEntry("owner-1", filter, 2, "job-1", view);
  assert.deepEqual(view.history.state, previous);
  assert.equal(view.location.pathname, "/jobs/job-2/applications");
});
