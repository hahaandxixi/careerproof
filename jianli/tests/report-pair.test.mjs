import test from 'node:test';
import assert from 'node:assert/strict';
import { createReportPairSession, reportPairLabel } from '../src/lib/report-pair.ts';
const report = (id, extra = {}) => ({ id, jobId: 'job', candidateId: 'owner', createdAt: '2026-11-05T00:00:00Z', analysisMode: 'rules', materials: [{ id: 'fixed-version', kind: 'project', versionNumber: 2 }], ...extra });
const page = items => ({ items, page: 1, pageSize: 50, total: items.length });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };
function fixture(overrides = {}, initialBaseId = '') {
  let state, listCalls = 0, compareCalls = 0;
  const reports = ['a', 'b', 'c'].map(id => report(id));
  const api = { listReports: async (p, s, filters) => { listCalls++; assert.deepEqual(filters, { jobId: 'job', candidateId: 'owner', scope: 'product' }); return page(reports); }, getReport: async id => reports.find(r => r.id === id), compareReports: async (baseId, targetId) => { compareCalls++; return { baseId, targetId }; }, errorMessage: e => e.message, ...overrides };
  const session = createReportPairSession(reports[1], api, value => { state = value; }, initialBaseId);
  session.activate();
  return { session, get state() { return state; }, get listCalls() { return listCalls; }, get compareCalls() { return compareCalls; } };
}
test('A/B selects any distinct saved reports in the same candidate/job and shows fixed metadata', async () => {
  const h = fixture(); await h.session.loadMore();
  assert.equal(h.state.baseId, 'a'); assert.equal(h.state.targetId, 'b');
  h.session.select('targetId', 'c'); await h.session.compare();
  assert.equal(h.state.value.comparison.targetId, 'c'); assert.equal(h.compareCalls, 1);
  assert.match(reportPairLabel(report('abcd1234-more')), /项目 v2/);
  assert.doesNotMatch(reportPairLabel(report('abcd1234-more')), /abcd1234|fixed-ve|规则分析/);
  h.session.select('baseId', 'c'); await h.session.compare(); assert.equal(h.compareCalls, 1); assert.equal(h.state.value, null); assert.match(h.state.error, /不同/);
});
test('original report is preselected as A while the new report stays B', async () => {
  const h = fixture({}, 'a');
  assert.equal(h.state.baseId, 'a'); assert.equal(h.state.targetId, 'b');
  await h.session.loadMore(); assert.equal(h.state.baseId, 'a'); assert.equal(h.state.targetId, 'b');
  h.session.select('baseId', 'c'); assert.equal(h.state.baseId, 'c');
});
test('same-job candidate scope is checked in listing and again after authorization reads', async () => {
  const h = fixture({ listReports: async () => page([report('a'), report('other-job', { jobId: 'different' }), report('other-owner', { candidateId: 'different' })]), getReport: async id => report(id, { jobId: 'changed' }) });
  await h.session.loadMore(); assert.deepEqual(h.state.reports.map(r => r.id), ['b', 'a']);
  await h.session.compare(); assert.equal(h.state.value, null); assert.match(h.state.error, /不一致/);
});
test('late comparison after a changed selector cannot display the previous pair', async () => {
  const response = deferred();
  const h = fixture({ compareReports: () => response.promise }); await h.session.loadMore();
  const old = h.session.compare(); h.session.select('targetId', 'c'); response.resolve({ baseId: 'a', targetId: 'b' }); await old;
  assert.equal(h.state.value, null); assert.equal(h.state.targetId, 'c'); assert.equal(h.state.busy, false);
});
test('StrictMode setup -> pending load -> cleanup -> setup restarts and rejects late old load', async () => {
  const first = deferred(), second = deferred(); let calls = 0;
  const h = fixture({ listReports: () => (++calls === 1 ? first.promise : second.promise) });
  const old = h.session.loadMore(); assert.equal(h.state.listing, true);
  h.session.dispose(); h.session.activate(); const replay = h.session.loadMore(); assert.equal(calls, 2);
  first.resolve(page([report('stale')])); await old; assert.equal(h.state.listing, true); assert(!h.state.reports.some(r => r.id === 'stale'));
  second.resolve(page([report('a'), report('b')])); await replay; assert.equal(h.state.listing, false); assert.equal(h.state.baseId, 'a');
});
test('disposal rejects old failures and pagination merges authorized rows without duplicate IDs', async () => {
  const old = deferred(); const h = fixture({ listReports: () => old.promise }); const request = h.session.loadMore(); h.session.dispose(); const frozen = h.state;
  old.reject(new Error('old account')); await request; assert.equal(h.state, frozen);
  const pages = fixture({ listReports: async p => ({ items: p === 1 ? [report('a'), report('b')] : [report('a'), report('c')], page: p, pageSize: 2, total: 4 }) });
  await pages.session.loadMore(); await pages.session.loadMore(); assert.deepEqual(pages.state.reports.map(r => r.id), ['b', 'a', 'c']); assert.equal(pages.state.hasMore, false);
});

test('a same-owner, same-job baseline beyond the loaded list can be selected and compared', async () => {
  const h = fixture({ listReports: async () => page([report('b')]), getReport: async id => report(id) }, 'older');
  await h.session.loadMore();
  assert.deepEqual(h.state.reports.map(value => value.id), ['b', 'older']);
  assert.equal(h.state.baseId, 'older');
  await h.session.compare();
  assert.equal(h.state.value.base.id, 'older');
  assert.equal(h.compareCalls, 1);
});

test('an unavailable baseline remains unselected without comparing a different report', async () => {
  const h = fixture({ listReports: async () => page([report('a'), report('b')]), getReport: async id => report(id, { candidateId: 'other' }) }, 'older');
  await h.session.loadMore();
  assert.equal(h.state.baseId, '');
  assert.match(h.state.error, /无法读取链接指定的基准报告/);
  assert.deepEqual(h.state.reports.map(value => value.id), ['b', 'a']);
  assert.equal(h.compareCalls, 0);
});

test('a manual selector change cancels return recovery before or during its reads', async () => {
  const saved = { baseId: 'c', targetId: 'a', filter: 'all', requirementId: 'pytest', side: 'A', hash: '#report-comparison' };
  const listed = deferred();
  const before = fixture({ listReports: () => listed.promise });
  const pendingList = before.session.loadMore(saved);
  before.session.select('targetId', 'c');
  listed.resolve(page([report('a'), report('b'), report('c')]));
  await pendingList;
  assert.equal(before.compareCalls, 0);
  assert.equal(before.state.targetId, 'c');

  const compared = deferred();
  const during = fixture({ compareReports: () => compared.promise });
  const pendingPair = during.session.loadMore(saved);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(during.state.busy, true);
  during.session.select('targetId', 'c');
  compared.resolve({ baseId: 'c', targetId: 'a' });
  await pendingPair;
  assert.equal(during.state.value, null);
  assert.equal(during.state.targetId, 'c');
  assert.equal(during.state.busy, false);
});

test('return recovery rejects a scoped-looking pair whose fresh report belongs to another candidate', async () => {
  const saved = { baseId: 'c', targetId: 'a', filter: 'all', requirementId: 'pytest', side: 'B', hash: '#report-comparison' };
  const h = fixture({ getReport: async id => report(id, id === 'c' ? { candidateId: 'other' } : {}) });
  await h.session.loadMore(saved);
  assert.equal(h.state.value, null);
  assert.match(h.state.error, /不一致/);
  assert.equal(h.state.targetId, 'b');
});

test("history only compares the selected pair when explicitly opened, never substitutes an invalid base", async () => {
  const h = fixture({}, "c");
  await h.session.loadMore(undefined, true);
  assert.equal(h.compareCalls, 1);
  assert.deepEqual([h.state.value.base.id, h.state.value.current.id], ["c", "b"]);
  for (const other of [{ jobId: "another" }, { candidateId: "other" }, { recordProvenance: "test_fixture" }]) {
    const rejected = fixture({ getReport: async id => report(id, other) }, "unknown");
    await rejected.session.loadMore(undefined, true);
    assert.equal(rejected.compareCalls, 0);
    assert.match(rejected.state.error, /无法读取/);
  }
});

test("Back restores only a distinct visible pair without requesting comparison again", async () => {
  for (const [baseId, targetId, valid] of [["c", "a", true], ["c", "c", false], ["other", "a", false]]) {
    const h = fixture();
    await h.session.loadMore({ baseId, targetId });
    assert.deepEqual([h.state.baseId, h.state.targetId], valid ? ["c", "a"] : ["a", "b"]);
    assert.equal(h.compareCalls, 0);
    assert.equal(h.listCalls, 1);
  }
});
