'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

require('../public/js/review-analysis');
const ReviewAnalysis = global.ReviewAnalysis;
const AnalysisEngine = require('../public/js/analysis');

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const onNow = force === undefined ? !set.has(c) : !!force;
      if (onNow) set.add(c); else set.delete(c);
      return onNow;
    },
  };
}

function makeElement(id, extra) {
  const attrs = {};
  const el = {
    id,
    style: {},
    dataset: {},
    classList: makeClassList(),
    hidden: false,
    value: '',
    innerHTML: '',
    textContent: '',
    disabled: false,
    focused: false,
    parentNode: null,
    children: [],
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? String(attrs[k]) : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    contains() { return true; },
    focus() { el.focused = true; },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    removeChild(child) {
      const i = el.children.indexOf(child);
      if (i >= 0) el.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
  };
  return Object.assign(el, extra || {});
}

function makePositions(cps, extra) {
  return cps.map((cp, i) => Object.assign({
    ply: i,
    cp,
    score: null,
    bestmove: null,
    pv: [],
    depth: 12,
  }, extra && extra[i] ? extra[i] : {}));
}

/** 模拟 review.js 的挂载环境：fake DOM 元素 + ctx 注入 + 可控时钟/游标 */
function createHarness(options = {}) {
  const handlers = [];
  const elements = Object.assign({}, options.elementOverrides || {});
  const get = (id) => {
    if (!Object.prototype.hasOwnProperty.call(elements, id)) elements[id] = makeElement(id);
    return elements[id];
  };
  const filterKey = makeElement('filter-key');
  filterKey.setAttribute('data-type-filter', 'key');
  filterKey.classList.add('active');
  filterKey.setAttribute('aria-pressed', 'true');
  const filterAll = makeElement('filter-all');
  filterAll.setAttribute('data-type-filter', 'all');
  filterAll.setAttribute('aria-pressed', 'false');
  get('rvMistakeType').querySelectorAll = (sel) => (sel === '[data-type-filter]' ? [filterKey, filterAll] : []);

  let cursor = options.cursor || 0;
  let viewpoint = options.viewpoint || 'b';
  let freeMode = false;
  let alive = true;
  let review = options.review === undefined ? null : options.review;
  const playbackPositions = options.positions || Array.from({ length: 8 }, (_, i) => ({ idx: i, board: [] }));
  const navigations = [];
  const formatCalls = [];
  const moveText = { '7g7f': '７六歩', '3c3d': '３四歩', '2g2f': '２六歩', '8h2b+': '８二角成', '2b3c': '２三歩', '5i5h': '５八金' };
  let api = null;

  function on(el, ev, fn) {
    if (!el) return;
    handlers.push({ el, ev, fn });
  }

  function fire(el, ev, event) {
    for (const h of handlers.slice()) {
      if (h.el === el && h.ev === ev) h.fn(event);
    }
  }

  const ctx = {
    $: get,
    tr: (text, vars) => {
      if (!vars) return text;
      return String(text).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    },
    renderMoveList: () => {},
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    recordId: 'r1',
    on,
    navigate: (n) => {
      // 模拟 review.js navigate()：自由摆放中先 stopFreePlace()（旧游标下重绘一次）再定位
      if (freeMode) {
        freeMode = false;
        if (api && typeof api.syncMistakes === 'function') api.syncMistakes();
      }
      cursor = n;
      navigations.push(n);
      if (api && typeof api.syncMistakes === 'function') api.syncMistakes();
    },
    formatMove: (usi, beforePos) => {
      formatCalls.push({ usi, beforePos });
      return moveText[usi] || usi;
    },
    get cursor() { return cursor; },
    get review() { return review; },
    get alive() { return alive; },
    get positions() { return playbackPositions; },
    get viewpoint() { return viewpoint; },
    get freeMode() { return freeMode; },
  };

  let readyResolve = null;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  global.FEATURES = {
    isOn: (name) => name === 'analysis' && options.feature !== false,
    ready,
  };
  const engineCalls = { analyze: 0, loadCached: 0 };
  const engine = Object.assign({}, AnalysisEngine, {
    isSupported: options.supported === false ? () => false : () => true,
    loadCached: () => { engineCalls.loadCached += 1; return options.cached || null; },
    analyze: async () => {
      engineCalls.analyze += 1;
      if (options.analyzeError) throw options.analyzeError;
      return options.analyzed || null;
    },
  });
  global.AnalysisEngine = engine;
  // 模拟 review.js 模板里的初始隐藏态（真实页面由 inline style 控制）
  get('rvAnalysisCard').style.display = 'none';
  get('rvAnalysisBody').style.display = 'none';

  api = ReviewAnalysis.init(ctx);

  return {
    api,
    ctx,
    get,
    fire,
    on,
    engineCalls,
    navigations,
    formatCalls,
    filterKey,
    filterAll,
    readyResolve,
    setReview(next) { review = next; },
    setCursor(n) { cursor = n; if (api && api.syncMistakes) api.syncMistakes(); },
    setViewpoint(vp) { viewpoint = vp; if (api && api.syncMistakes) api.syncMistakes(); },
    setFreeMode(onNow) { freeMode = !!onNow; if (api && api.syncMistakes) api.syncMistakes(); },
    setAlive(onNow) { alive = !!onNow; },
    get cursor() { return cursor; },
    get review() { return review; },
    get handlers() { return handlers; },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function cleanupGlobals(t) {
  t.after(() => {
    delete global.FEATURES;
    delete global.AnalysisEngine;
    delete global.document;
  });
}

function clickFilter(harness, btn) {
  const typeBox = harness.get('rvMistakeType');
  harness.fire(typeBox, 'click', {
    target: { closest: (sel) => (sel === '[data-type-filter]' ? btn : null) },
    detail: 1,
  });
}

function clickItem(harness, ply) {
  const listEl = harness.get('rvMistakeList');
  const btn = {
    getAttribute: (k) => (k === 'data-ply' ? String(ply) : null),
  };
  harness.fire(listEl, 'click', {
    target: { closest: (sel) => (sel === '.rv-growth-item' ? btn : null) },
    detail: 1,
  });
}

function changeSide(harness, value) {
  const sideEl = harness.get('rvMistakeSide');
  sideEl.value = value;
  harness.fire(sideEl, 'change', { target: sideEl });
}

function analyzeData() {
  const record = { id: 'r1', moves: ['7g7f', '3c3d', '2g2f', '8h2b+', '2g2f'] };
  const positions = makePositions([0, 0, 50, -100, 250, 100], [
    { bestmove: '7g7f', pv: ['7g7f', '3c3d'] },
    { bestmove: '2b3c', pv: ['2b3c'] },
    { bestmove: '', pv: ['7g7f', '3c3d'] },
    { bestmove: '2b3c', pv: ['2b3c'] },
    { bestmove: '5i5h', pv: ['5i5h'] },
    { bestmove: '7g7f', pv: ['7g7f'] },
  ]);
  return {
    record,
    playbackPositions: Array.from({ length: 6 }, (_, i) => ({ idx: i, board: [] })),
    data: {
      recordId: 'r1',
      engine: 'Fairy-Stockfish WASM',
      depth: 12,
      movetime: 250,
      positions,
      summary: AnalysisEngine.summarize(positions),
      createdAt: 123,
    },
  };
}

test('review-analysis 纯函数：筛选默认关键手、全部与己方视角', () => {
  const list = [
    { ply: 1, mover: 'b', tag: 'inaccuracy' },
    { ply: 2, mover: 'w', tag: 'mistake' },
    { ply: 3, mover: 'b', tag: 'blunder' },
    { ply: 4, mover: 'w', tag: 'inaccuracy' },
    { ply: 5, mover: 'b', tag: 'inaccuracy' },
  ];
  const { filterFindings } = ReviewAnalysis._pure;
  assert.deepStrictEqual(filterFindings(list, { type: 'key' }).map((m) => m.ply), [2, 3]);
  assert.deepStrictEqual(filterFindings(list, {}).map((m) => m.ply), [2, 3]);
  assert.deepStrictEqual(filterFindings(list, { type: 'all' }).map((m) => m.ply), [1, 2, 3, 4, 5]);
  // 己方 = 当前棋盘视角一方；翻转视角后随之切换
  assert.deepStrictEqual(filterFindings(list, { type: 'all', side: 'mine', viewpoint: 'b' }).map((m) => m.ply), [1, 3, 5]);
  assert.deepStrictEqual(filterFindings(list, { type: 'all', side: 'mine', viewpoint: 'w' }).map((m) => m.ply), [2, 4]);
  // 显式先手 / 后手筛选不受视角影响
  assert.deepStrictEqual(filterFindings(list, { type: 'all', side: 'w', viewpoint: 'b' }).map((m) => m.ply), [2, 4]);
  assert.deepStrictEqual(filterFindings(list, { type: 'key', side: 'b', viewpoint: 'w' }).map((m) => m.ply), [3]);
  // 脏数据安全忽略
  assert.deepStrictEqual(filterFindings(null, { type: 'all' }), []);
  assert.deepStrictEqual(filterFindings([null, { ply: 'x' }, { ply: 1, mover: 'x', tag: 'blunder' }], { type: 'all' }), []);
});

test('review-analysis 纯函数：损失文本与 USI 拆格', () => {
  const { formatLoss, parseUsiSquares, TAG_TEXT, KEY_TAGS } = ReviewAnalysis._pure;
  assert.strictEqual(formatLoss(49), '-0.5');
  assert.strictEqual(formatLoss(50), '-0.5');
  assert.strictEqual(formatLoss(150), '-1.5');
  assert.strictEqual(formatLoss(350), '-3.5');
  assert.strictEqual(formatLoss(30000), '绝杀级');
  assert.strictEqual(formatLoss(30000, (s) => `T:${s}`), 'T:绝杀级');
  assert.strictEqual(formatLoss(Infinity), '—');
  assert.strictEqual(formatLoss(NaN), '—');
  assert.deepStrictEqual(parseUsiSquares('7g7f'), { drop: false, from: '7g', to: '7f' });
  assert.deepStrictEqual(parseUsiSquares('8h2b+'), { drop: false, from: '8h', to: '2b' });
  assert.deepStrictEqual(parseUsiSquares('P*5e'), { drop: true, to: '5e' });
  assert.strictEqual(parseUsiSquares('(none)'), null);
  assert.strictEqual(parseUsiSquares('resign'), null);
  assert.strictEqual(parseUsiSquares(''), null);
  assert.strictEqual(parseUsiSquares(null), null);
  assert.deepStrictEqual(TAG_TEXT, { inaccuracy: '不精确', mistake: '失误', blunder: '恶手' });
  assert.deepStrictEqual(KEY_TAGS, { mistake: true, blunder: true });
});

test('旧缓存载入后渲染「关键手/问题手」：默认只含失误+恶手，点击定位到走错前局面并高亮', async (t) => {
  cleanupGlobals(t);
  const { record, data, playbackPositions } = analyzeData();
  const h = createHarness({ review: record, positions: playbackPositions, cached: data });
  h.readyResolve();
  await flush();

  const card = h.get('rvAnalysisCard');
  assert.strictEqual(card.style.display, '');
  assert.strictEqual(h.get('rvAnalysisBody').style.display, '');
  assert.strictEqual(h.get('btnAnalyze').disabled, true);
  assert.ok(h.api.analysisData);
  assert.ok(h.get('rvGrowth').innerHTML.includes('关键手'), '应构建关键手面板骨架');

  // 默认「关键手」：展示失误（第 3、5 手）与恶手（第 4 手），不展示第 2 手不精确
  const listEl = h.get('rvMistakeList');
  let html = listEl.innerHTML;
  assert.strictEqual((html.match(/<button /g) || []).length, 3);
  assert.ok(html.includes('data-ply="3"'));
  assert.ok(html.includes('data-ply="4"'));
  assert.ok(html.includes('data-ply="5"'));
  assert.ok(!html.includes('data-ply="2"'));
  assert.ok(html.includes('恶手'));
  assert.ok(html.includes('失误'));
  assert.ok(!html.includes('不精确'));
  // 手数 / 先后手 / 实战 / 推荐 / 损失 / 日式格式化文本
  assert.ok(html.includes('▲ 先手'));
  assert.ok(html.includes('△ 後手'));
  assert.ok(html.includes('７六歩'), '推荐着法应使用 formatMove 的日式文本');
  assert.ok(html.includes('８二角成'), '实战着法应使用 formatMove 的日式文本');
  assert.ok(html.includes('-3.5'), '恶手损失应以 −X.X 展示');
  assert.ok(html.indexOf('data-ply="3"') < html.indexOf('data-ply="4"'), '列表应按手数升序');
  assert.strictEqual(h.filterKey.classList.contains('active'), true);
  assert.strictEqual(h.filterAll.classList.contains('active'), false);
  assert.strictEqual(h.get('rvMistakeSide').value, 'both');
  assert.strictEqual(h.get('rvMistakeEmpty').hidden, true);
  // 推荐着法取走错前局面：第 3 手推荐 7g7f（pv 兜底），传给 formatMove 的是第 3 手走前局面 positions[2]
  assert.ok(h.formatCalls.some((c) => c.usi === '7g7f' && c.beforePos === playbackPositions[2]));
  // 第 5 手推荐 5i5h 来自 positions[4]，不是走后 positions[5] 的 7g7f
  assert.ok(h.formatCalls.some((c) => c.usi === '5i5h' && c.beforePos === playbackPositions[4]));

  // 点击第 4 手恶手：navigate(ply-1=3)，列表重建后该项高亮
  clickItem(h, 4);
  assert.deepStrictEqual(h.navigations, [3]);
  assert.strictEqual(h.cursor, 3);
  html = listEl.innerHTML;
  assert.ok(/class="rv-growth-item rv-growth-blunder is-active" data-ply="4" aria-pressed="true"/.test(html));
  assert.ok(/class="rv-growth-item rv-growth-mistake" data-ply="3" aria-pressed="false"/.test(html));
  // 键盘触发（detail=0）后焦点回到当前项
  const activeBtn = makeElement('active-item');
  listEl.querySelector = (sel) => (sel === '.rv-growth-item.is-active' ? activeBtn : null);
  const keyboardBtn = { getAttribute: (k) => (k === 'data-ply' ? '5' : null) };
  h.fire(listEl, 'click', {
    target: { closest: (sel) => (sel === '.rv-growth-item' ? keyboardBtn : null) },
    detail: 0,
  });
  assert.deepStrictEqual(h.navigations, [3, 4]);
  assert.strictEqual(h.cursor, 4);
  assert.strictEqual(activeBtn.focused, true);
  assert.ok(/data-ply="5" aria-pressed="true"/.test(listEl.innerHTML));

  // 仍停在走错前局面（cursor 4 = 第 5 手 - 1）时高亮保持；离开到走后（cursor 5）后自动清除
  h.setCursor(4);
  assert.ok(/data-ply="5" aria-pressed="true"/.test(listEl.innerHTML));
  h.setCursor(5);
  assert.ok(!listEl.innerHTML.includes('is-active'));
  // 非法 data-ply 忽略
  clickItem(h, 0);
  clickItem(h, 'abc');
  assert.deepStrictEqual(h.navigations, [3, 4]);

  // 切到「全部」：第 2 手不精确出现，共 4 项
  clickFilter(h, h.filterAll);
  html = listEl.innerHTML;
  assert.strictEqual((html.match(/<button /g) || []).length, 4);
  assert.ok(html.includes('data-ply="2"'));
  assert.ok(html.includes('不精确'));
  assert.strictEqual(h.filterAll.classList.contains('active'), true);
  assert.strictEqual(h.filterAll.getAttribute('aria-pressed'), 'true');
  assert.strictEqual(h.filterKey.classList.contains('active'), false);
  assert.strictEqual(h.filterKey.getAttribute('aria-pressed'), 'false');
  // 此前的选中项已清除
  assert.ok(!listEl.innerHTML.includes('is-active'));

  // 阵营筛选：先手 / 后手 / 己方（当前视角）
  changeSide(h, 'b');
  html = listEl.innerHTML;
  assert.ok(html.includes('data-ply="3"') && html.includes('data-ply="5"'));
  assert.ok(!html.includes('data-ply="2"') && !html.includes('data-ply="4"'));
  changeSide(h, 'mine');
  assert.strictEqual(h.get('rvMistakeSide').value, 'mine');
  html = listEl.innerHTML;
  // 视角默认先手 → 己方 = 先手（第 3、5 手）
  assert.ok(html.includes('data-ply="3"') && html.includes('data-ply="5"'));
  assert.ok(!html.includes('data-ply="2"') && !html.includes('data-ply="4"'));
  // 翻转棋盘视角：己方筛选自动换边
  h.setViewpoint('w');
  html = listEl.innerHTML;
  assert.ok(html.includes('data-ply="2"') && html.includes('data-ply="4"'));
  assert.ok(!html.includes('data-ply="3"'));
  h.setViewpoint('b');
  html = listEl.innerHTML;
  assert.ok(html.includes('data-ply="3"') && html.includes('data-ply="5"'));
  changeSide(h, 'both');
  clickFilter(h, h.filterKey);
  assert.strictEqual((listEl.innerHTML.match(/<button /g) || []).length, 3);

  // 自由摆放时收起箭头/高亮；自由摆放中点击问题手会先退出自由摆放，仍应定位并重新高亮
  clickItem(h, 4);
  assert.ok(listEl.innerHTML.includes('is-active'));
  h.setFreeMode(true);
  assert.ok(!listEl.innerHTML.includes('is-active'));
  h.setCursor(0);
  h.setFreeMode(false);
  h.setFreeMode(true);
  clickItem(h, 4);
  assert.strictEqual(h.cursor, 3);
  assert.strictEqual(h.ctx.freeMode, false);
  assert.ok(/data-ply="4" aria-pressed="true"/.test(listEl.innerHTML), '退出自由摆放后仍应高亮刚点击的问题手');
  h.setFreeMode(false);

  // 生成内容无 inline 事件处理器（CSP）
  assert.ok(!/\sonclick\s*=/.test(listEl.innerHTML));
  assert.ok(!/\sonclick\s*=/.test(h.get('rvGrowth').innerHTML));
});

test('「全部」里只有不精确时：默认空态提示且不报错；切到全部可查看', async (t) => {
  cleanupGlobals(t);
  const record = { id: 'r1', moves: ['7g7f', '3c3d'] };
  const positions = makePositions([0, 0, 50]);
  const cached = {
    recordId: 'r1',
    depth: 10,
    positions,
    summary: AnalysisEngine.summarize(positions),
    createdAt: 1,
  };
  const h = createHarness({
    review: record,
    positions: [{ idx: 0, board: [] }, { idx: 1, board: [] }, { idx: 2, board: [] }],
    cached,
  });
  h.readyResolve();
  await flush();

  const listEl = h.get('rvMistakeList');
  const emptyEl = h.get('rvMistakeEmpty');
  assert.strictEqual(listEl.innerHTML, '');
  assert.strictEqual(emptyEl.hidden, false);
  assert.strictEqual(emptyEl.style.display, '');
  assert.ok(emptyEl.textContent.includes('没有失误或恶手'));
  // 全部里有 1 条不精确
  clickFilter(h, h.filterAll);
  assert.strictEqual((listEl.innerHTML.match(/<button /g) || []).length, 1);
  assert.ok(listEl.innerHTML.includes('data-ply="2"'));
  assert.ok(listEl.innerHTML.includes('不精确'));
  assert.strictEqual(emptyEl.hidden, true);
  assert.strictEqual(emptyEl.style.display, 'none');
  // 点开不精确项同样定位到 ply-1
  clickItem(h, 2);
  assert.deepStrictEqual(h.navigations, [1]);
  assert.strictEqual(h.cursor, 1);
});

test('零问题手 / 旧缓存缺 bestmove：不报错、显示「未记录」并安全降级', async (t) => {
  cleanupGlobals(t);
  // 零问题手
  const zero = createHarness({
    review: { id: 'r1', moves: ['7g7f'] },
    positions: [{ idx: 0, board: [] }, { idx: 1, board: [] }],
    cached: {
      recordId: 'r1',
      positions: [{ ply: 0, cp: 0 }, { ply: 1, cp: 20 }],
      summary: { inaccuracies: 0, mistakes: 0, blunders: 0, moves: [] },
      createdAt: 2,
    },
  });
  zero.readyResolve();
  await flush();
  assert.strictEqual(zero.get('rvMistakeList').innerHTML, '');
  assert.strictEqual(zero.get('rvMistakeEmpty').hidden, false);
  assert.ok(zero.get('rvMistakeEmpty').textContent.includes('没有发现明显问题手'));

  // 旧缓存：无 bestmove / pv / summary 字段，仍有损失 → 仍列出并显示未记录
  const old = createHarness({
    review: { id: 'r1', moves: ['7g7f'] },
    positions: [{ idx: 0, board: [] }, { idx: 1, board: [] }],
    cached: {
      recordId: 'r1',
      positions: [{ ply: 0, cp: 0 }, { ply: 1, cp: -300 }],
      createdAt: 3,
    },
  });
  old.readyResolve();
  await flush();
  const oldList = old.get('rvMistakeList').innerHTML;
  assert.strictEqual((oldList.match(/<button /g) || []).length, 1);
  assert.ok(oldList.includes('data-ply="1"'));
  assert.ok(oldList.includes('恶手'));
  assert.ok(oldList.includes('未记录'));
  assert.ok(oldList.includes('rv-growth-best is-missing'));
  assert.ok(oldList.includes('７六歩'), '旧缓存仍能格式化实战着法');
  assert.ok(!oldList.includes('undefined'));
  // 缺 bestmove 时点击仍可用（定位到 ply-1=0）
  clickItem(old, 1);
  assert.deepStrictEqual(old.navigations, [0]);
  assert.strictEqual(old.cursor, 0);
});

test('引擎可用性与功能开关：关闭 FEATURE_ANALYSIS 或引擎不支持时隐藏卡片与新 UI', async (t) => {
  cleanupGlobals(t);
  const { record, data, playbackPositions } = analyzeData();

  const off = createHarness({ review: record, positions: playbackPositions, cached: data, feature: false });
  off.readyResolve();
  await flush();
  assert.strictEqual(off.get('rvAnalysisCard').style.display, 'none');
  assert.strictEqual(off.get('rvGrowth').innerHTML, '');
  assert.strictEqual(off.get('rvMistakeList').innerHTML, '');
  assert.ok(!off.handlers.some((h) => h.el === off.get('btnAnalyze') && h.ev === 'click'));
  assert.strictEqual(off.api.analysisData, null);
  // 关闭开关时手动再调 setup 也不会显示
  off.api.setupAnalysis();
  assert.strictEqual(off.get('rvAnalysisCard').style.display, 'none');

  const unsupported = createHarness({ review: record, positions: playbackPositions, cached: data, supported: false });
  unsupported.readyResolve();
  await flush();
  assert.strictEqual(unsupported.get('rvAnalysisCard').style.display, 'none');
  assert.strictEqual(unsupported.get('rvGrowth').innerHTML, '');
  assert.strictEqual(unsupported.api.analysisData, null);
  assert.ok(!unsupported.handlers.some((h) => h.el === unsupported.get('btnAnalyze') && h.ev === 'click'));

  // 两者都满足 → 正常显示并载入缓存
  const onHarness = createHarness({ review: record, positions: playbackPositions, cached: data });
  onHarness.readyResolve();
  await flush();
  assert.strictEqual(onHarness.get('rvAnalysisCard').style.display, '');
  assert.strictEqual(onHarness.engineCalls.loadCached, 1);
  assert.ok(onHarness.get('rvGrowth').innerHTML.includes('关键手 / 问题手'));
});

test('分析完成后（无缓存）自动渲染列表；分析失败保留错误态且不抛错', async (t) => {
  cleanupGlobals(t);
  const { record, data, playbackPositions } = analyzeData();
  const h = createHarness({ review: record, positions: playbackPositions, cached: null, analyzed: data });
  h.readyResolve();
  await flush();
  assert.strictEqual(h.get('rvAnalysisCard').style.display, '');
  assert.strictEqual(h.get('rvAnalysisBody').style.display, 'none');
  assert.strictEqual(h.get('btnAnalyze').disabled, false);
  assert.strictEqual(h.get('btnAnalyze').textContent, '开始分析');
  assert.strictEqual(h.get('rvAnalysisState').textContent, '尚未分析');
  assert.strictEqual(h.get('rvMistakeList').innerHTML, '');

  // 触发「开始分析」
  h.fire(h.get('btnAnalyze'), 'click', {});
  assert.strictEqual(h.get('btnAnalyze').disabled, true);
  assert.ok(h.get('rvAnalysisState').textContent.includes('分析中'));
  await flush();
  await flush();
  assert.strictEqual(h.engineCalls.analyze, 1);
  assert.strictEqual(h.get('btnAnalyze').disabled, true);
  assert.strictEqual(h.get('btnAnalyze').textContent, '已完成');
  assert.strictEqual(h.get('rvAnalysisState').textContent, '已完成');
  assert.strictEqual(h.get('rvAnalysisBody').style.display, '');
  assert.strictEqual((h.get('rvMistakeList').innerHTML.match(/<button /g) || []).length, 3);
  assert.ok(h.get('rvAnalysisSummary').innerHTML.includes('失误'));

  // 分析抛错：显示错误态、按钮可重试，列表不崩
  const err = createHarness({
    review: record,
    positions: playbackPositions,
    cached: null,
    analyzeError: new Error('引擎启动失败'),
  });
  err.readyResolve();
  await flush();
  err.fire(err.get('btnAnalyze'), 'click', {});
  await flush();
  await flush();
  assert.strictEqual(err.get('rvAnalysisState').textContent, '引擎启动失败');
  assert.strictEqual(err.get('rvAnalysisState').classList.contains('err'), true);
  assert.strictEqual(err.get('btnAnalyze').disabled, false);
  assert.strictEqual(err.get('btnAnalyze').textContent, '重试');
  assert.strictEqual(err.get('rvMistakeList').innerHTML, '');
});

test('棋盘箭头：点击问题手后在棋盘覆盖层绘制实战(红)/推荐(绿)箭头与打子标记，离开后移除', async (t) => {
  cleanupGlobals(t);
  const { record, data, playbackPositions } = analyzeData();
  // 最小棋盘 DOM：覆盖层只靠 data-sq 找格子坐标，不必真的铺 81 格
  function makeArrowBoard() {
    const boardEl = makeElement('board');
    const sqs = ['7g', '7f', '5e', '2g', '2f', '8h', '2b', '2b', '3c', '5i', '5h'];
    const cellNodes = [];
    sqs.forEach((sq, i) => {
      const x = 12 + (i % 9) * 40;
      const y = 12 + Math.floor(i / 9) * 40;
      const cell = makeElement(`cell-${sq}-${i}`);
      cell.setAttribute('data-sq', sq);
      cell.getBoundingClientRect = () => ({ left: x, top: y, width: 40, height: 40 });
      cell.closest = (sel) => (sel === '.shogi-board' ? boardEl : null);
      cellNodes.push(cell);
    });
    boardEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 384, height: 96 });
    boardEl.querySelectorAll = (sel) => {
      if (sel === '.cell[data-sq]') return cellNodes;
      if (sel === '.rv-arrow-layer') return boardEl.children.filter((c) => c.className === 'rv-arrow-layer');
      return [];
    };
    const boardHost = makeElement('boardContainer');
    boardHost.querySelector = (sel) => (sel === '.shogi-board' ? boardEl : null);
    boardHost.querySelectorAll = (sel) => (sel === '.rv-arrow-layer'
      ? boardEl.children.filter((c) => c.className === 'rv-arrow-layer')
      : []);
    return { boardEl, boardHost };
  }
  global.document = { createElement: (tag) => makeElement(tag) };

  const { boardEl, boardHost } = makeArrowBoard();
  const h = createHarness({
    review: record,
    positions: playbackPositions,
    cached: data,
    elementOverrides: { boardContainer: boardHost },
  });
  h.readyResolve();
  await flush();
  // 未选中任何问题手时不画箭头
  assert.strictEqual(boardEl.children.length, 0);

  // 第 4 手恶手：实战 8h2b+（红箭头），推荐 2b3c（绿箭头）；导航到走错前 cursor=3
  clickItem(h, 4);
  assert.deepStrictEqual(h.navigations, [3]);
  assert.strictEqual(h.cursor, 3);
  let layers = boardEl.children.filter((c) => c.className === 'rv-arrow-layer');
  assert.strictEqual(layers.length, 1);
  let svg = layers[0].innerHTML;
  assert.ok(layers[0].getAttribute('aria-hidden') === 'true');
  assert.ok(layers[0].style.cssText.includes('pointer-events:none'));
  assert.ok(svg.includes('<line '), '应有实战/推荐箭头线');
  assert.ok(svg.includes('<polygon '), '应有箭头头部');
  assert.ok(svg.includes('#d94832'), '实战着法用红色');
  assert.ok(svg.includes('#1f8f5b'), '推荐着法用绿色');
  assert.ok(svg.includes('viewBox="0 0 384.0 96.0"'));

  // 换选第 5 手：旧层替换为新层，不累积；实战 2g2f / 推荐 5i5h 仍是两条箭头
  clickItem(h, 5);
  assert.deepStrictEqual(h.navigations, [3, 4]);
  layers = boardEl.children.filter((c) => c.className === 'rv-arrow-layer');
  assert.strictEqual(layers.length, 1);
  svg = layers[0].innerHTML;
  assert.ok(svg.includes('#d94832') && svg.includes('#1f8f5b'));
  assert.ok(!h.get('rvMistakeList').innerHTML.includes('data-ply="4" aria-pressed="true"'));

  // 离开走错前局面（cursor 4 → 5）后箭头层被移除
  h.setCursor(5);
  layers = boardEl.children.filter((c) => c.className === 'rv-arrow-layer');
  assert.strictEqual(layers.length, 0);

  // 打子标记：实战 7g7f（红箭头）+ 推荐 P*5e（绿落点圆环）
  const dropBoard = makeArrowBoard();
  const drop = createHarness({
    review: { id: 'r1', moves: ['7g7f'] },
    positions: [{ idx: 0, board: [] }, { idx: 1, board: [] }],
    cached: {
      recordId: 'r1',
      positions: makePositions([0, -300], [{ bestmove: 'P*5e', pv: ['P*5e'] }, {}]),
      summary: { inaccuracies: 0, mistakes: 0, blunders: 1, moves: [] },
      createdAt: 4,
    },
    elementOverrides: { boardContainer: dropBoard.boardHost },
  });
  drop.readyResolve();
  await flush();
  clickItem(drop, 1);
  assert.deepStrictEqual(drop.navigations, [0]);
  const dropLayers = dropBoard.boardEl.children.filter((c) => c.className === 'rv-arrow-layer');
  assert.strictEqual(dropLayers.length, 1);
  const dropSvg = dropLayers[0].innerHTML;
  assert.ok(dropSvg.includes('<circle '), '打子推荐应画落点圆环');
  assert.ok(dropSvg.includes('#d94832') && dropSvg.includes('#1f8f5b'));
  assert.ok(dropSvg.includes('<line '), '实战着法仍是箭头');

  // 自由摆放 / 卸载后不残留箭头
  drop.setFreeMode(true);
  assert.strictEqual(dropBoard.boardEl.children.length, 0);
  drop.setAlive(false);
});

test('review-analysis 源码不含 inline 事件处理器（CSP）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'review-analysis.js'), 'utf8');
  assert.ok(!/\sonclick\s*=/.test(src));
  assert.ok(!/<script/i.test(src));
  assert.ok(!/\beval\s*\(/.test(src));
});

test('复盘卸载：取消在途分析信号，取消/迟到的结果都不写界面', async (t) => {
  cleanupGlobals(t);
  const { record, data, playbackPositions } = analyzeData();

  // 场景 1：卸载时中止信号，底层按取消拒绝 → 不进入错误/重试态、不渲染
  const h = createHarness({ review: record, positions: playbackPositions, cached: null });
  h.readyResolve();
  await flush();
  let captured = null;
  global.AnalysisEngine.analyze = (rec, opts) => new Promise((resolve, reject) => {
    captured = { opts, resolve, reject };
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('本地引擎已取消'), { code: 'ENGINE_CANCELLED' })), { once: true });
    }
  });
  h.fire(h.get('btnAnalyze'), 'click', {});
  assert.ok(captured && captured.opts && captured.opts.signal, '分析应传入可取消信号');
  assert.strictEqual(captured.opts.signal.aborted, false);
  assert.strictEqual(h.get('btnAnalyze').disabled, true);
  assert.ok(h.get('rvAnalysisState').textContent.includes('分析中'));
  const listBefore = h.get('rvMistakeList').innerHTML;
  h.setAlive(false);
  h.api.dispose();
  assert.strictEqual(captured.opts.signal.aborted, true, '复盘卸载应取消在途分析');
  await flush();
  await flush();
  assert.strictEqual(h.api.analysisData, null, '取消不得应用半成品');
  assert.strictEqual(h.get('rvMistakeList').innerHTML, listBefore);
  assert.strictEqual(h.get('rvAnalysisBody').style.display, 'none');
  assert.strictEqual(h.get('rvAnalysisState').classList.contains('err'), false, '卸载后的取消失败不得显示错误态');
  assert.notStrictEqual(h.get('btnAnalyze').textContent, '重试');

  // 场景 2：底层忽略取消、迟到返回完整结果 → 卸载后仍不得写入页面
  const h2 = createHarness({ review: record, positions: playbackPositions, cached: null });
  h2.readyResolve();
  await flush();
  let resolveLate = null;
  global.AnalysisEngine.analyze = () => new Promise((resolve) => { resolveLate = resolve; });
  h2.fire(h2.get('btnAnalyze'), 'click', {});
  assert.strictEqual(typeof resolveLate, 'function');
  h2.setAlive(false);
  h2.api.dispose();
  resolveLate(data);
  await flush();
  await flush();
  assert.strictEqual(h2.api.analysisData, null);
  assert.strictEqual(h2.get('rvMistakeList').innerHTML, '');
  assert.strictEqual(h2.get('rvAnalysisBody').style.display, 'none');
  assert.strictEqual(h2.get('btnAnalyze').disabled, true, '卸载后迟到结果不得把按钮改成已完成');
  assert.strictEqual(h2.get('btnAnalyze').textContent, '分析中…');
});
