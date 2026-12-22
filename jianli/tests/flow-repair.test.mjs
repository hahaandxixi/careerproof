import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { revealEvidenceAnchor } from '../src/lib/evidence-anchor.ts';
const require = createRequire(import.meta.url), React = require('react'), { transform } = require('sucrase');
const nodes = node => !node || typeof node !== 'object' ? [] : [node, ...React.Children.toArray(node.props?.children).flatMap(nodes)];
function fixture({ hash = '', getClientRects = () => [{ height: 24 }], position = 'static', headerHeight = 64 } = {}) {
  let tree, scrollY = 0, stateIndex = 0, refIndex = 0;
  const listeners = new Map(), frames = [], targets = new Map(), focus = [], scrolls = [], effects = [];
  const observers = new Map(), indicator = new Map(), rootStyles = new Map();
  const states = [], refs = [];
  let measureDirectory, stopMeasuring;
  const directoryTop = 120;
  const paperTop = position === 'sticky' ? directoryTop : directoryTop + 52;
  const paper = { getBoundingClientRect: () => ({ top: paperTop - scrollY }) };
  const siteHeader = { getBoundingClientRect: () => ({ top: 0, bottom: headerHeight, height: headerHeight }) };
  const sourceLink = {
    hash: '#report-materials/sql/2', getClientRects, closest: () => null,
    focus: () => focus.push('original-source'), scrollIntoView: () => focus.push('center'),
  };
  const root = {
    contains: () => true,
    querySelectorAll: selector => selector === 'a.report-source-link' ? [sourceLink] : [],
    querySelector: selector => selector === '[data-report-paper]' ? paper : null,
    style: { setProperty: (name, value) => rootStyles.set(name, value) },
  };
  const original = {
    window: globalThis.window, document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, getComputedStyle: globalThis.getComputedStyle,
    ResizeObserver: globalThis.ResizeObserver,
  };
  const windowObject = {
    location: { hash },
    get scrollY() { return scrollY; },
    scrollTo: ({ top }) => { scrollY = top; scrolls.push(top); },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name),
    dispatchEvent: event => { listeners.get(event.type)?.(event); return true; },
  };
  globalThis.window = windowObject;
  globalThis.document = {
    getElementById: id => targets.get(id) ?? null,
    querySelector: selector => selector === '.site-header' ? siteHeader : null,
  };
  globalThis.requestAnimationFrame = fn => { frames.push(fn); return frames.length; };
  globalThis.cancelAnimationFrame = () => {};
  const sections = ['report-matching', 'report-materials', 'report-supplement', 'report-sharing'].map((id, index) => {
    const panel = { id, closest() { return panel; }, parentElement: null, scrollIntoView() {}, focus() { focus.push(id); } }; targets.set(id, panel);
    return { id, label: ['岗位对照', '材料来源', '补充证据', '投递授权'][index], content: React.createElement('input', { defaultValue: 'draft-' + id }) };
  });
  sections[3].defer = true;
  const linkBoxes = sections.map((_, index) => ({ offsetLeft: 4 + index * 88, offsetWidth: 84, hash: "#" + sections[index].id, focus: () => focus.push(index) }));
  sections[1].renderSource = id => React.createElement('div', { 'data-fixed-source': id });
  const activeLink = () => nodes(tree).find(node => node.type === 'a' && node.props['aria-current'] === 'location');
  const directory = {
    dataset: {}, clientWidth: 356, clientLeft: 0, setPointerCapture() {},
    style: { setProperty: (name, value) => indicator.set(name, value) },
    getBoundingClientRect() {
      const offset = parseFloat(rootStyles.get('--report-sticky-offset'));
      const top = position === 'sticky' ? Math.max(offset, directoryTop - scrollY) : directoryTop - scrollY;
      return { left: 0, top, bottom: top + 44, height: 44 };
    },
    querySelector: () => linkBoxes[sections.findIndex(section => activeLink().props.href === '#' + section.id)],
    querySelectorAll: () => linkBoxes,
  };
  globalThis.getComputedStyle = element => ({
    position: element === directory ? position : 'static',
    getPropertyValue: name => element === root ? rootStyles.get(name) ?? '' : '',
  });
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.set(this, new Set()); }
    observe(target) { observers.get(this).add(target); }
    disconnect() { observers.delete(this); }
  };
  const details = { tagName: 'DETAILS', open: false, parentElement: null };
  targets.set('citation-x', { id: 'citation-x', closest: selector => selector === '[data-report-section]' ? targets.get('report-matching') : null, getClientRects, parentElement: details, getBoundingClientRect: () => ({ top: 220 - scrollY }), scrollIntoView() {}, focus() { focus.push('citation-x'); } });
  const modules = {
    react: {
      useState(initial) {
        const index = stateIndex++;
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
        return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
      },
      useRef: current => refs[refIndex++] ??= { current },
      useEffect: fn => { effects.push(fn); },
      useLayoutEffect: fn => { measureDirectory = fn; },
    },
    'react/jsx-runtime': require('react/jsx-runtime'),
    'react-dom': { flushSync: fn => fn() },
    '@/lib/evidence-anchor': {
      revealEvidenceAnchor,
      navigateEvidenceFragment: next => {
        if (windowObject.location.hash === next) return;
        windowObject.location.hash = next;
        listeners.get('hashchange')?.();
      },
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', transform(readFileSync(new URL('../src/components/ReportSections.tsx', import.meta.url), 'utf8'), { transforms: ['typescript', 'jsx', 'imports'], jsxRuntime: 'automatic', production: true }).code)(id => modules[id], mod, mod.exports);
  const render = () => {
    stateIndex = refIndex = 0;
    tree = mod.exports.default({
      sections, versions: '项目 V2 · 固定编号',
      header: React.createElement('header', { id: 'report-title' }, '共享报告身份'),
    });
    tree.props.ref.current = root;
    nodes(tree).find(node => node.props?.className === 'report-section-directory').props.ref.current = directory;
    stopMeasuring?.();
    stopMeasuring = measureDirectory();
    return tree;
  };
  render();
  const cleanups = effects.map(fn => fn());
  while (frames.length) frames.splice(0).forEach(fn => fn());
  tree = render();
  const flush = () => { while (frames.length) frames.splice(0).forEach(fn => fn()); };
  return {
    render, sections, details, focus, scrolls, flush, indicator, directory, linkBoxes,
    get nav() { return nodes(tree).find(node => node.props?.className === 'report-section-directory').props; },
    get sharing() { return this.panels[3]; },
    get scrollY() { return scrollY; },
    get offset() { return rootStyles.get('--report-sticky-offset'); },
    get panels() { return nodes(tree).filter(node => node.props?.['data-report-section'] !== undefined); },
    get header() { return nodes(tree).find(node => node.props?.id === 'report-title'); },
    get active() { return activeLink().props.href; },
    get indicatorNode() { return nodes(tree).find(node => node.props?.className === 'report-section-directory-indicator'); },
    resize(target) { for (const [observer, observed] of observers) if (observed.has(target)) observer.callback(); },
    click(id) { nodes(tree).find(node => node.type === 'a' && node.props.href === '#' + id).props.onClick({ preventDefault() {} }); flush(); render(); },
    hash(next) { windowObject.location.hash = next; listeners.get('hashchange')(); flush(); render(); },
    cleanup() {
      stopMeasuring?.();
      cleanups.forEach(fn => fn?.());
      assert.equal(listeners.size, 0);
      assert.equal(observers.size, 0);
      Object.assign(globalThis, original);
    },
    scrollTo(value) { scrollY = value; },
  };
}
test('the four report pages switch in place and preserve visited form state', () => {
  const h = fixture(); try {
    assert.equal(h.active, '#report-matching');
    assert.equal(h.header.props.children, '共享报告身份');
    assert.equal(h.panels.length, 4);
    h.click('report-materials');
    assert.equal(h.active, '#report-materials');
    assert.equal(h.sharing.props.children, false, 'defer consent until opened');
    h.click('report-sharing');
    assert.equal(h.active, '#report-sharing');
    assert.deepEqual(h.panels.map(panel => panel.props.hidden), [true, true, true, false]);
    h.hash('#report-materials');
    assert.equal(h.active, '#report-materials');
    h.click('report-supplement');
    assert.equal(h.active, '#report-supplement');
    assert.ok(h.sharing.props.hidden);
    for (let i = 0; i < h.panels.length; i++) assert.equal(h.panels[i].props.children, h.sections[i].content);
  } finally { h.cleanup(); }
});
test('capsule follows a primary pointer without activating until release, and cancels safely', () => {
  const h = fixture(); try {
    const pointer = { currentTarget: h.directory, pointerId: 1, isPrimary: true, button: 0, clientX: 12 };
    h.nav.onPointerDown(pointer);
    h.nav.onPointerMove({ ...pointer, clientX: 15 });
    assert.equal(h.directory.dataset.dragging, undefined);
    h.nav.onPointerMove({ ...pointer, clientX: 300 });
    assert.equal(h.indicator.get('--report-section-indicator-x'), '258px');
    assert.equal(h.active, '#report-matching');
    h.nav.onPointerCancel({ ...pointer, type: 'pointercancel' });
    assert.equal(h.indicator.get('--report-section-indicator-x'), '4px');
    h.nav.onPointerDown(pointer);
    h.nav.onPointerMove({ ...pointer, clientX: 300 });
    h.nav.onLostPointerCapture({ ...pointer, type: 'lostpointercapture', target: h.linkBoxes[0] });
    assert.equal(h.directory.dataset.dragging, '', 'a touch link passes capture to the track');
    h.nav.onPointerUp({ ...pointer, clientX: 300, type: 'pointerup' });
    h.flush(); h.render();
    assert.equal(h.active, '#report-sharing');
    assert.equal(h.focus.at(-1), 3);
    assert.equal(h.directory.dataset.dragging, undefined);
  } finally { h.cleanup(); }
});
test('direct material reading restores the source and exact scroll on browser back and in-page return', () => {
  const h = fixture();
  try {
    for (const back of ['', '#report-matching']) {
      h.scrollTo(476);
      h.hash('#report-materials/sql/2');
      assert.equal(h.active, '#report-materials');
      assert.equal(h.panels[1].props.children.props['data-fixed-source'], 'report-materials/sql/2');
      h.hash(back);
      assert.equal(h.active, '#report-matching');
      assert.equal(h.focus.at(-1), 'original-source');
      assert.equal(h.scrollY, 476);
    }
    h.click('report-materials');
    assert.equal(h.panels[1].props.children, h.sections[1].content);
  } finally { h.cleanup(); }
});
test('the directory measures its active link and remeasures when an earlier link changes size', () => {
  const h = fixture();
  try {
    const indicatorBox = () => [
      h.indicator.get('--report-section-indicator-x'),
      h.indicator.get('--report-section-indicator-width'),
    ];
    assert.equal(h.indicatorNode.type, 'span');
    assert.equal(h.indicatorNode.props['aria-hidden'], 'true');
    assert.equal(h.directory.dataset.indicatorReady, '');
    assert.deepEqual(indicatorBox(), ['4px', '84px']);

    h.linkBoxes[1].offsetWidth = 108;
    h.click('report-materials');
    assert.deepEqual(indicatorBox(), ['92px', '108px']);
    h.linkBoxes[0].offsetWidth += 20;
    h.linkBoxes[1].offsetLeft += 20;
    h.resize(h.linkBoxes[0]);
    assert.deepEqual(indicatorBox(), ['112px', '108px']);
  } finally { h.cleanup(); }
});
for (const [position, headerHeight, offset, readingStart] of [
  ['static', 64, '80px', 40],
  ['sticky', 72, '88px', 32],
]) {
  test(`${position} directory keeps a visible start and restores it below the measured header when scrolled away`, () => {
    const h = fixture({ position, headerHeight });
    try {
      assert.equal(h.offset, offset);
      h.scrollTo(readingStart - 4);
      h.click('report-materials');
      assert.deepEqual(h.scrolls, []);
      assert.equal(h.scrollY, readingStart - 4);

      h.scrollTo(600);
      h.click('report-supplement');
      assert.deepEqual(h.scrolls, [readingStart]);
      assert.equal(h.active, '#report-supplement');

      h.scrollTo(600);
      h.click('report-supplement');
      assert.deepEqual(h.scrolls, [readingStart, readingStart]);
      assert.equal(h.focus.length, 0, 'directory switching must not steal focus from the active link');
    } finally { h.cleanup(); }
  });
}
test('source bookmark, disclosure opening, sharing bookmark, back to no hash and focus remain coherent', () => {
  const h = fixture({ hash: '#application-submit' }); try {
    assert.equal(h.active, '#report-sharing');
    assert.equal(h.sharing.props.hidden, false);
    assert.equal(h.scrollY, 0);
    h.hash('#citation-x'); assert.equal(h.active, '#report-matching'); assert.equal(h.details.open, true); assert.equal(h.focus.at(-1), 'citation-x');
    assert.equal(h.sharing.props.hidden, true);
    assert.equal(h.scrollY, 140);
    h.hash('#report-materials'); assert.equal(h.active, '#report-materials'); h.hash(''); assert.equal(h.active, '#report-matching');
    h.hash('#report-materials');
    revealEvidenceAnchor('citation-x'); h.render(); assert.equal(h.active, '#report-matching');
  } finally { h.cleanup(); }
});
test('a deferred bookmark waits for its target to have a layout box before focusing it', () => {
  let reads = 0;
  const h = fixture({ hash: '#citation-x', getClientRects: () => ++reads < 3 ? [] : [{ height: 24 }] });
  try {
    assert.equal(reads, 3);
    assert.deepEqual(h.focus, ['citation-x']);
  } finally { h.cleanup(); }
});
test('the persistent five-step flow guide is fully removed from the product source', () => {
  // 常驻五步条已取消：源码不再存在任何挂载点或实现文件。
  const here = new URL('.', import.meta.url);
  for (const removed of ['../src/components/StudentFlowGuide.tsx', '../src/components/FlowSteps.tsx', '../src/lib/flow-steps.ts']) {
    assert.equal(existsSync(new URL(removed, here)), false, `${removed} 必须删除，不能只隐藏`);
  }
  const layout = readFileSync(new URL('../src/app/layout.tsx', here), 'utf8');
  assert.doesNotMatch(layout, /StudentFlowGuide|FlowSteps/);
});


