'use strict';

/**
 * 练习页（public/js/practice.js）异步状态与交互生命周期回归。
 * 完全隔离：不启动服务、不读写数据目录、不加载真实 WASM；假 DOM/棋盘/引擎/fetch/计时器直接驱动真实 View。
 * 断言页面控件、文案、棋盘可交互状态与服务端/引擎调用，不检查源码文本。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PracticeAI = require('../public/js/practice-ai');
const PRACTICE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'practice.js'), 'utf8');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function jsonResponse(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function okState(moves) {
  const list = Array.isArray(moves) ? moves.slice() : [];
  const count = list.length;
  return {
    moves: list,
    moveCount: count,
    turn: count % 2 === 0 ? 'b' : 'w',
    result: null,
    resultDetail: '',
    check: false,
    checkSquares: [],
    legalTargetsBySq: {},
    lastMove: null,
    board: {},
    hands: { b: [], w: [] },
  };
}

function defaultFetchHandler(call) {
  const body = call.body || {};
  if (call.path === '/state') {
    return Promise.resolve(jsonResponse(200, { ok: true, state: okState(body.moves) }));
  }
  if (call.path === '/move') {
    return Promise.resolve(jsonResponse(200, { ok: true, state: okState((body.moves || []).concat(body.usi)) }));
  }
  return Promise.resolve(jsonResponse(404, { ok: false, error: '未知接口' }));
}

function createFetchStub(handler) {
  let impl = handler || defaultFetchHandler;
  const calls = [];
  function fetchStub(url, options) {
    const opts = options || {};
    const call = {
      url,
      path: String(url).replace(/^\/api\/practice/, ''),
      body: opts.body ? JSON.parse(opts.body) : null,
      signal: opts.signal,
    };
    calls.push(call);
    return impl(call);
  }
  fetchStub.calls = calls;
  fetchStub.setHandler = (fn) => { impl = fn; };
  return fetchStub;
}

function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  function tick(ms) {
    const target = now + Math.max(0, Number(ms) || 0);
    for (let guard = 0; guard < 10000; guard += 1) {
      let next = null;
      for (const timer of timers.values()) {
        if (timer.due <= target && (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) next = timer;
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.due;
      next.fn(...next.args);
    }
    now = target;
  }
  return {
    setTimeout(fn, ms, ...args) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, due: now + Math.max(0, Number(ms) || 0), fn, args });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    tick,
    pending: () => timers.size,
  };
}

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    const want = force === undefined ? !this.set.has(name) : !!force;
    if (want) this.set.add(name); else this.set.delete(name);
    return want;
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(id) {
    this.id = id || '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.dataset = {};
    this.attrs = {};
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.scrollTop = 0;
    this.scrollHeight = 100;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { if (this.listeners.has(type)) this.listeners.get(type).delete(fn); }
  dispatchEvent(type, extra) {
    const evt = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, extra || {});
    for (const fn of Array.from(this.listeners.get(type) || [])) fn(evt);
  }
  click() {
    if (this.disabled) return false;
    this.dispatchEvent('click');
    return true;
  }
  focus() {}
}

const DOM_IDS = [
  'practiceAgain', 'practiceAiBar', 'practiceAiLevel', 'practiceAiRetry', 'practiceAiSide',
  'practiceBoard', 'practiceBottom', 'practiceBottomChar', 'practiceBottomHandPieces',
  'practiceBottomLabel', 'practiceBottomRole', 'practiceFlip', 'practiceHint', 'practiceMoves',
  'practicePage', 'practicePromote', 'practicePromoteCancel', 'practicePromoteNo',
  'practicePromoteText', 'practicePromoteYes', 'practiceRestart', 'practiceResult',
  'practiceResultDetail', 'practiceResultTitle', 'practiceRetry', 'practiceStage',
  'practiceStatus', 'practiceTop', 'practiceTopChar', 'practiceTopHandPieces',
  'practiceTopLabel', 'practiceTopRole', 'practiceTurn', 'practiceUndo',
];

function createDom() {
  const elements = new Map(DOM_IDS.map((id) => [id, new FakeElement(id)]));
  const modeButtons = ['duo', 'ai'].map((mode) => {
    const btn = new FakeElement('mode-' + mode);
    btn.attrs['data-practice-mode'] = mode;
    btn.attrs['aria-pressed'] = mode === 'duo' ? 'true' : 'false';
    if (mode === 'duo') btn.classList.add('active');
    return btn;
  });
  const el = (id) => elements.get(id);
  Object.assign(el('practiceAiBar'), { hidden: true });
  Object.assign(el('practiceAiRetry'), { hidden: true });
  Object.assign(el('practiceResult'), { hidden: true });
  Object.assign(el('practicePromote'), { hidden: true });
  Object.assign(el('practiceRetry'), { hidden: true });
  Object.assign(el('practiceUndo'), { disabled: true });
  Object.assign(el('practiceRestart'), { disabled: true });
  Object.assign(el('practiceFlip'), { disabled: true });
  Object.assign(el('practiceHint'), { disabled: true });
  el('practiceAiLevel').value = 'novice';
  el('practiceAiSide').value = 'b';
  el('practiceStatus').textContent = '正在准备棋盘…';
  el('practiceTurn').textContent = '正在准备棋盘…';
  return {
    el,
    modeBtn: (mode) => modeButtons.find((btn) => btn.getAttribute('data-practice-mode') === mode),
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: (selector) => (selector === '[data-practice-mode]' ? modeButtons : []),
    },
  };
}

function createFakeEngine() {
  const state = {
    handler: async () => '3c3d',
    calls: [],
    cancelCalls: 0,
    destroyCalls: 0,
    setHandler(fn) { state.handler = fn; },
  };
  const host = {
    bestMove(moves, levelKey) {
      state.calls.push({ moves: moves.slice(), levelKey });
      return Promise.resolve(state.handler(moves.slice(), levelKey));
    },
    cancel() { state.cancelCalls += 1; },
    destroy() { state.destroyCalls += 1; },
  };
  return { host, state };
}

async function createHarness(t, options = {}) {
  const clock = createClock();
  const dom = createDom();
  const fetchStub = createFetchStub(options.fetchHandler);
  const engine = createFakeEngine();
  if (options.engineHandler) engine.state.setHandler(options.engineHandler);
  const fbList = [];
  const boardList = [];

  class FakeShogiBoard {
    constructor() { this.destroyed = false; boardList.push(this); }
    destroy() { this.destroyed = true; }
  }
  class FakeFreeBoard {
    constructor(config) {
      Object.assign(this, {
        options: config, board: config.board, viewpoint: config.viewpoint || 'b',
        interactive: !!config.interactive, destroyed: false,
      });
      fbList.push(this);
    }
    attach() {}
    bindHands() {}
    setViewpoint(vp) { if (vp === 'b' || vp === 'w') this.viewpoint = vp; }
    setModel(model, lastMove) { this.model = model; this.lastMove = lastMove; }
    setCheck(check) { this.check = check; }
    setLegalTargets(targets) { this.legalTargets = targets; }
    setTurn(turn) { this.turn = turn; }
    setInteractive(value) { this.interactive = !!value; }
    render() {}
    destroy() { this.destroyed = true; if (this.board) this.board.destroy(); }
  }

  const settings = {
    listeners: new Set(),
    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
    emit(key) { for (const fn of Array.from(this.listeners)) fn(null, key); },
  };
  const windowListeners = new Map();
  let stageDestroyed = false;
  const sandbox = {
    document: dom.document,
    fetch: fetchStub,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    AbortController,
    console,
    Settings: settings,
    Stage: { bind: () => ({ destroy() { stageDestroyed = true; } }), fillCharacter() {}, setFlanks() {} },
    Anime: {
      allowCutin: () => false, activeChar: () => ({ id: 'b' }), opponentChar: () => ({ id: 'w' }),
      hideCutin() {}, isPromoteUsi: () => false, showCutin() {},
    },
    ShogiBoard: FakeShogiBoard,
    FreeBoard: FakeFreeBoard,
    PracticeAI: Object.assign({}, PracticeAI, { createEngine: () => engine.host }),
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { if (windowListeners.has(type)) windowListeners.get(type).delete(fn); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PRACTICE_SRC, sandbox, { filename: 'practice.js' });

  const view = sandbox.Practice.View;
  const h = {
    view,
    el: dom.el,
    settings,
    engine: engine.state,
    fetch: fetchStub,
    clock,
    fb: () => fbList[0],
    board: () => boardList[0],
    modeBtn: dom.modeBtn,
    click: (id) => dom.el(id).click(),
    modeClick: (mode) => dom.modeBtn(mode).click(),
    emit: (type) => { for (const fn of Array.from(windowListeners.get(type) || [])) fn({ type }); },
    listenerCount: () => Array.from(windowListeners.values()).reduce((n, set) => n + set.size, 0),
    stageDestroyed: () => stageDestroyed,
    setFetchHandler: fn => fetchStub.setHandler(fn),
    settle: () => settle(),
    async advance(ms) { clock.tick(ms); await settle(); },
    boardMove(usi) {
      assert.strictEqual(h.fb().interactive, true, `棋盘应可落子（${usi}）`);
      h.fb().options.onMove(usi);
    },
    openPromotion(usiMove, usiPromote) {
      assert.strictEqual(h.fb().interactive, true, '棋盘应可触发升变');
      h.fb().options.onPromoteChoice({ usiMove, usiPromote });
    },
    changeSide(value) {
      const sel = dom.el('practiceAiSide');
      assert.strictEqual(sel.disabled, false, '执子选择应可操作');
      sel.value = value;
      sel.dispatchEvent('change');
    },
  };
  if (t && t.after) t.after(() => { try { view.unmount(); } catch (_) { /* 收尾 */ } });
  view.mount();
  await settle();
  return h;
}

const shownMoves = (h) => Array.from(
  h.el('practiceMoves').innerHTML.matchAll(/practice-move-usi">([^<]+)</g),
  (m) => m[1],
);
const moveCalls = (h) => h.fetch.calls.filter((call) => call.path === '/move').length;
const isError = (h) => h.el('practiceStatus').classList.contains('practice-status--error');

async function enterAiMode(h) {
  assert.strictEqual(h.modeClick('ai'), true);
  await h.settle();
  assert.strictEqual(h.el('practiceAiBar').hidden, false);
}

/** 进入 AI 模式后走一手，经过延迟让 AI 开始思考（引擎处于 pending）。 */
async function startAiThink(h, pending) {
  await enterAiMode(h);
  h.engine.setHandler(() => pending.promise);
  await h.boardMove('7g7f');
  await h.settle();
  await h.advance(260);
  assert.strictEqual(h.engine.calls.length, 1);
  assert.strictEqual(h.el('practiceStatus').textContent, '本地 AI 思考中…');
}

// ==================================================================
// 双人标准模式与升变选择
// ==================================================================

test('标准双人：走子失败恢复、悔棋/重开命中快照、翻转仅改视角', async (t) => {
  const h = await createHarness(t);
  assert.strictEqual(h.el('practiceAiBar').hidden, true);
  assert.strictEqual(h.el('practiceRestart').disabled, false);
  assert.strictEqual(h.el('practiceUndo').disabled, true);
  assert.strictEqual(h.el('practiceTurn').textContent, '先手行棋');
  assert.strictEqual(h.el('practiceStatus').textContent, '点击棋子选择走法；点持驹可打入。');
  assert.strictEqual(h.fb().interactive, true);
  assert.strictEqual(h.modeBtn('duo').getAttribute('aria-pressed'), 'true');
  assert.deepStrictEqual(h.fetch.calls[0].body, { moves: [] });

  await h.boardMove('7g7f');
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['7g7f']);
  assert.strictEqual(h.el('practiceTurn').textContent, '后手行棋');

  let failOnce = true;
  h.setFetchHandler((call) => {
    if (call.path === '/move' && call.body.usi === '2g2f' && failOnce) {
      failOnce = false;
      return Promise.resolve(jsonResponse(400, { ok: false, error: '该着不合法，请重新选择' }));
    }
    return defaultFetchHandler(call);
  });
  h.boardMove('2g2f');
  assert.strictEqual(h.fb().interactive, false, '提交在途冻结棋盘');
  assert.strictEqual(h.el('practiceStatus').textContent, '正在确认走法…');
  assert.strictEqual(h.el('practiceUndo').disabled, true);
  assert.strictEqual(h.el('practiceRestart').disabled, true);
  assert.strictEqual(h.modeBtn('ai').disabled, true);
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['7g7f'], '失败不改变局面');
  assert.strictEqual(h.el('practiceStatus').textContent, '该着不合法，请重新选择');
  assert.strictEqual(isError(h), true);
  assert.strictEqual(h.el('practiceRetry').hidden, true, '已有局面时不显示重试加载');
  assert.strictEqual(h.fb().interactive, true, '失败恢复棋盘交互');
  assert.strictEqual(h.el('practiceUndo').disabled, false);
  assert.strictEqual(h.el('practiceRestart').disabled, false);
  assert.strictEqual(h.modeBtn('ai').disabled, false);

  await h.boardMove('2g2f');
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['7g7f', '2g2f']);
  assert.strictEqual(h.el('practiceTurn').textContent, '先手行棋');
  const fetches = h.fetch.calls.length;
  assert.strictEqual(h.click('practiceUndo'), true);
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['7g7f']);
  assert.strictEqual(h.el('practiceTurn').textContent, '后手行棋');
  assert.strictEqual(h.el('practiceStatus').textContent, '已悔棋。');
  assert.strictEqual(h.fetch.calls.length, fetches, '悔棋命中服务端快照');
  assert.strictEqual(h.click('practiceRestart'), true);
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), []);
  assert.strictEqual(h.el('practiceStatus').textContent, '已重新开始，轮到先手行棋。');
  assert.strictEqual(h.el('practiceUndo').disabled, true);
  assert.strictEqual(h.fetch.calls.length, fetches, '重开命中初始快照');
  assert.strictEqual(h.click('practiceFlip'), true);
  assert.strictEqual(h.fb().viewpoint, 'w');
  assert.strictEqual(h.el('practiceFlip').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(h.el('practiceBottomLabel').textContent, '后手');
});

test('升变未决冻结棋盘：设置重绘不解除，取消不提交、选择后恢复', async (t) => {
  const h = await createHarness(t);
  h.openPromotion('7g7f', '7g7f+');
  assert.strictEqual(h.el('practicePromote').hidden, false);
  assert.strictEqual(h.el('practiceStatus').textContent, '请选择是否升变。');
  assert.strictEqual(h.fb().interactive, false);
  h.settings.emit('showCoords');
  assert.strictEqual(h.fb().interactive, false, '设置重绘不得解除升变选择中的冻结');
  assert.strictEqual(h.click('practicePromoteCancel'), true);
  assert.strictEqual(h.el('practicePromote').hidden, true);
  assert.strictEqual(h.fb().interactive, true);
  assert.strictEqual(moveCalls(h), 0);
  h.openPromotion('7g7f', '7g7f+');
  assert.strictEqual(h.click('practicePromoteYes'), true);
  await h.settle();
  assert.deepStrictEqual(h.fetch.calls[1].body, { moves: [], usi: '7g7f+' });
  assert.deepStrictEqual(shownMoves(h), ['7g7f+']);
  assert.strictEqual(h.fb().interactive, true);
});

// ==================================================================
// 初始加载失败 / 超时 / 重试
// ==================================================================

for (const mode of ['http', 'timeout', 'body-timeout']) {
  test(`初始加载失败（${mode}）：保持可解释状态，重试后恢复`, async (t) => {
    const pending = [];
    const waitAbort = (call) => new Promise((resolve, reject) => {
      pending.push(call);
      call.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    const h = await createHarness(t, {
      fetchHandler: (call) => {
        if (mode === 'http') return Promise.resolve(jsonResponse(500, { ok: false, error: '服务暂不可用' }));
        if (mode === 'timeout') return waitAbort(call);
        // 响应头先返回、读取响应体时挂起：超时也必须覆盖 res.json()
        return Promise.resolve({ ok: true, status: 200, json: () => waitAbort(call) });
      },
    });
    if (mode === 'http') {
      assert.strictEqual(h.el('practiceStatus').textContent, '服务暂不可用');
    } else {
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].signal.aborted, false);
      await h.advance(10000);
      assert.strictEqual(pending[0].signal.aborted, true, `${mode}: 超时应中止挂起请求/响应体读取`);
      assert.strictEqual(h.el('practiceStatus').textContent, '请求超时，请检查网络后重试。');
    }
    assert.strictEqual(isError(h), true);
    assert.strictEqual(h.el('practiceRetry').hidden, false);
    assert.strictEqual(h.el('practiceRestart').disabled, true);
    assert.strictEqual(h.modeBtn('ai').disabled, true);
    assert.strictEqual(h.fb().interactive, false);
    assert.deepStrictEqual(shownMoves(h), []);

    h.setFetchHandler(defaultFetchHandler);
    assert.strictEqual(h.click('practiceRetry'), true);
    await h.settle();
    assert.strictEqual(h.el('practiceStatus').textContent, '点击棋子选择走法；点持驹可打入。');
    assert.strictEqual(isError(h), false);
    assert.strictEqual(h.el('practiceRetry').hidden, true);
    assert.strictEqual(h.el('practiceRestart').disabled, false);
    assert.strictEqual(h.fb().interactive, true);
    assert.strictEqual(h.fetch.calls.length, 2);
  });
}

// ==================================================================
// AI 失败恢复与重试
// ==================================================================

for (const fault of [
  { source: 'engine', message: '引擎初始化失败', expected: '本地 AI 暂时无法走子：引擎初始化失败' },
  { source: 'post', message: '请求过于频繁，请稍后再试', expected: '本地 AI 暂时无法走子：请求过于频繁，请稍后再试' },
]) {
  test(`AI 走子失败（${fault.source}）：错误与重试跨重绘保留，重试成功后恢复行棋`, async (t) => {
    const h = await createHarness(t);
    await enterAiMode(h);
    let failed = false;
    if (fault.source === 'engine') {
      h.engine.setHandler(async () => {
        if (!failed) { failed = true; throw new Error(fault.message); }
        return '3c3d';
      });
    } else {
      h.setFetchHandler((call) => {
        if (call.path === '/move' && !failed && call.body.usi === '3c3d') {
          failed = true;
          return Promise.resolve(jsonResponse(429, { ok: false, error: fault.message }));
        }
        return defaultFetchHandler(call);
      });
    }
    await h.boardMove('7g7f');
    await h.settle();
    await h.advance(260);
    assert.strictEqual(h.el('practiceStatus').textContent, fault.expected);
    assert.strictEqual(isError(h), true);
    assert.strictEqual(h.el('practiceAiRetry').hidden, false);
    assert.strictEqual(h.fb().interactive, false, 'AI 回合失败后棋盘仍不可点');
    assert.strictEqual(h.el('practiceUndo').disabled, false);
    assert.strictEqual(h.el('practiceRestart').disabled, false);
    assert.strictEqual(h.modeBtn('duo').disabled, false);
    assert.deepStrictEqual(shownMoves(h), ['7g7f']);

    h.emit('tdshogi-features');
    assert.strictEqual(h.el('practiceStatus').textContent, fault.expected, '无关重绘不得抹掉失败提示');
    assert.strictEqual(isError(h), true);
    assert.strictEqual(h.el('practiceAiRetry').hidden, false);

    assert.strictEqual(h.click('practiceAiRetry'), true);
    assert.strictEqual(h.el('practiceAiRetry').hidden, true, '点击重试立即收起按钮');
    assert.strictEqual(h.el('practiceStatus').textContent, '等待本地 AI 走子…');
    assert.strictEqual(isError(h), false);
    await h.advance(30);
    assert.strictEqual(h.engine.calls.length, 2);
    await h.settle();
    assert.deepStrictEqual(shownMoves(h), ['7g7f', '3c3d']);
    assert.strictEqual(h.el('practiceTurn').textContent, '先手行棋');
    assert.strictEqual(h.fb().interactive, true);
    assert.strictEqual(h.el('practiceAiRetry').hidden, true);
    assert.strictEqual(h.el('practiceStatus').textContent, '轮到你走子；需要参考可点「提示」。');
    assert.strictEqual(isError(h), false);
  });
}

// ==================================================================
// AI 思考/提示中的取消与过期结果
// ==================================================================

for (const action of ['undo', 'restart']) {
  test(`AI 思考中${action === 'undo' ? '悔棋' : '重开'}：取消旧思考，迟到结果不污染状态`, async (t) => {
    const h = await createHarness(t);
    const pending = deferred();
    await startAiThink(h, pending);
    assert.strictEqual(h.fb().interactive, false);
    assert.strictEqual(h.el('practiceUndo').disabled, false, 'AI 思考中可悔棋取消');
    assert.strictEqual(h.el('practiceRestart').disabled, false, 'AI 思考中可重开取消');
    assert.strictEqual(h.modeBtn('duo').disabled, false, 'AI 思考中可切回双人');
    assert.strictEqual(h.el('practiceAiSide').disabled, false, 'AI 思考中可换边');
    assert.strictEqual(h.el('practiceHint').disabled, true);

    assert.strictEqual(h.click(action === 'undo' ? 'practiceUndo' : 'practiceRestart'), true);
    const expectedMessage = action === 'undo' ? '已悔棋，轮到你重新考虑。' : '已重新开始，你执先手。';
    assert.strictEqual(h.engine.cancelCalls, 1, '应通知引擎宿主中止');
    assert.deepStrictEqual(shownMoves(h), []);
    assert.strictEqual(h.el('practiceStatus').textContent, expectedMessage);
    assert.strictEqual(isError(h), false);
    assert.strictEqual(h.fb().interactive, true);
    assert.strictEqual(h.el('practiceUndo').disabled, true);
    assert.strictEqual(h.el('practiceRestart').disabled, false);
    assert.strictEqual(h.el('practiceAiRetry').hidden, true);
    assert.strictEqual(moveCalls(h), 1);

    if (action === 'undo') pending.resolve('3c3d');
    else pending.reject(new Error('旧引擎超时'));
    await h.settle();
    assert.strictEqual(h.engine.calls.length, 1, '取消后不应再发起 AI 思考');
    assert.strictEqual(moveCalls(h), 1, '迟到结果不得提交走法');
    assert.deepStrictEqual(shownMoves(h), []);
    assert.strictEqual(h.el('practiceStatus').textContent, expectedMessage);
    assert.strictEqual(isError(h), false);
    assert.strictEqual(h.el('practiceAiRetry').hidden, true);
    assert.strictEqual(h.fb().interactive, true);
  });
}

test('AI 思考中切回双人：作废旧结果并恢复双人交互', async (t) => {
  const h = await createHarness(t);
  const pending = deferred();
  await startAiThink(h, pending);
  assert.strictEqual(h.modeClick('duo'), true);
  assert.strictEqual(h.engine.cancelCalls, 1);
  assert.strictEqual(h.el('practiceAiBar').hidden, true);
  assert.strictEqual(h.modeBtn('duo').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(h.el('practiceStatus').textContent, '已重新开始，轮到先手行棋。');
  assert.strictEqual(h.fb().interactive, true);
  pending.resolve('3c3d');
  await h.settle();
  assert.strictEqual(h.engine.calls.length, 1);
  assert.strictEqual(moveCalls(h), 1);
  assert.deepStrictEqual(shownMoves(h), []);
  assert.strictEqual(h.el('practiceStatus').textContent, '已重新开始，轮到先手行棋。');
  assert.strictEqual(h.fb().interactive, true);
});

test('AI 思考中换边：取消旧思考，按新执子重开并重新等待 AI 先手', async (t) => {
  const h = await createHarness(t);
  const first = deferred();
  await startAiThink(h, first);
  h.changeSide('w');
  assert.strictEqual(h.engine.cancelCalls, 1);
  assert.strictEqual(h.fb().viewpoint, 'w');
  assert.strictEqual(h.el('practiceBottomLabel').textContent, '你 · 后手');
  assert.strictEqual(h.el('practiceTopLabel').textContent, '本地 AI · 先手');
  assert.deepStrictEqual(shownMoves(h), []);
  assert.strictEqual(h.el('practiceStatus').textContent, '已重新开始，你执后手。');
  assert.strictEqual(h.fb().interactive, false, 'AI 先手回合棋盘不可点');
  assert.strictEqual(h.el('practiceUndo').disabled, true);

  const second = deferred();
  h.engine.setHandler(() => second.promise);
  await h.advance(260);
  assert.strictEqual(h.engine.calls.length, 2);
  assert.deepStrictEqual(h.engine.calls[1].moves, []);
  assert.strictEqual(h.el('practiceStatus').textContent, '本地 AI 思考中…');

  first.resolve('4c4d');
  await h.settle();
  assert.strictEqual(moveCalls(h), 1, '旧 AI 结果不得提交');
  assert.strictEqual(h.el('practiceStatus').textContent, '本地 AI 思考中…');
  assert.strictEqual(h.fb().interactive, false);

  second.resolve('3c3d');
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['3c3d']);
  assert.strictEqual(h.el('practiceTurn').textContent, '后手行棋');
  assert.strictEqual(h.el('practiceStatus').textContent, '轮到你走子；需要参考可点「提示」。');
  assert.strictEqual(h.fb().interactive, true);
  assert.strictEqual(h.el('practiceUndo').disabled, true, '玩家尚未走子不能悔棋');
  assert.strictEqual(moveCalls(h), 2);
  assert.deepStrictEqual(h.fetch.calls.at(-1).body, { moves: [], usi: '3c3d' });
});

test('AI 提示：不自动落子；升变未决时禁用；提示计算中悔棋取消并忽略迟到推荐', async (t) => {
  const h = await createHarness(t);
  await enterAiMode(h);
  h.engine.setHandler(async () => '3c3d');
  await h.boardMove('7g7f');
  await h.settle();
  await h.advance(260);
  await h.settle();
  assert.deepStrictEqual(shownMoves(h), ['7g7f', '3c3d']);
  const movesBefore = moveCalls(h);
  const engineBefore = h.engine.calls.length;

  h.engine.setHandler(async (moves) => {
    assert.deepStrictEqual(moves, ['7g7f', '3c3d']);
    return '2g2f';
  });
  assert.strictEqual(h.click('practiceHint'), true);
  assert.strictEqual(h.el('practiceStatus').textContent, '正在计算提示…');
  assert.strictEqual(h.fb().interactive, false, '提示计算中冻结棋盘');
  await h.settle();
  assert.strictEqual(h.el('practiceStatus').textContent, '提示：推荐着法 2g2f（本地引擎建议，可自行决定）');
  assert.strictEqual(h.fb().interactive, true);
  assert.deepStrictEqual(shownMoves(h), ['7g7f', '3c3d'], '提示不自动落子');
  assert.strictEqual(moveCalls(h), movesBefore);

  h.openPromotion('2g2f', '2g2f+');
  assert.strictEqual(h.el('practiceHint').disabled, true, '升变未决时禁用提示');
  assert.strictEqual(h.click('practiceHint'), false);
  assert.strictEqual(h.engine.calls.length, engineBefore + 1);
  assert.strictEqual(h.el('practiceStatus').textContent, '请选择是否升变。');
  assert.strictEqual(h.click('practicePromoteCancel'), true);
  assert.strictEqual(h.fb().interactive, true);
  assert.strictEqual(h.el('practiceHint').disabled, false);

  const pending = deferred();
  h.engine.setHandler(() => pending.promise);
  assert.strictEqual(h.click('practiceHint'), true);
  assert.strictEqual(h.el('practiceStatus').textContent, '正在计算提示…');
  assert.strictEqual(h.el('practiceUndo').disabled, false, '提示计算中可悔棋取消');
  assert.strictEqual(h.click('practiceUndo'), true);
  assert.strictEqual(h.engine.cancelCalls, 1);
  assert.deepStrictEqual(shownMoves(h), []);
  assert.strictEqual(h.el('practiceStatus').textContent, '已悔棋，轮到你重新考虑。');
  assert.strictEqual(h.fb().interactive, true);
  pending.resolve('8h2b+');
  await h.settle();
  assert.strictEqual(h.el('practiceStatus').textContent, '已悔棋，轮到你重新考虑。', '迟到推荐不得覆盖悔棋状态');
  assert.strictEqual(isError(h), false);
  assert.deepStrictEqual(shownMoves(h), []);
  assert.strictEqual(moveCalls(h), movesBefore);
  assert.strictEqual(h.engine.calls.length, engineBefore + 2);
});

// ==================================================================
// 卸载生命周期
// ==================================================================

for (const phase of ['headers', 'body']) {
  test(`卸载中止在途局面请求（${phase}）并清理超时定时器，迟到响应不写页面`, async (t) => {
    const pending = [];
    const waitAbort = (call) => new Promise((resolve, reject) => {
      pending.push({ call, resolve });
      call.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
    const h = await createHarness(t, {
      fetchHandler: (call) => {
        if (phase === 'headers') return waitAbort(call);
        return Promise.resolve({ ok: true, status: 200, json: () => waitAbort(call) });
      },
    });
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].call.signal.aborted, false);
    assert.ok(h.clock.pending() >= 1, '请求超时定时器在途');
    h.view.unmount();
    assert.strictEqual(pending[0].call.signal.aborted, true, '卸载应中止在途请求/响应体读取');
    await h.settle();
    assert.strictEqual(h.clock.pending(), 0, '请求收尾应清理超时定时器');
    const status = h.el('practiceStatus').textContent;
    pending[0].resolve(phase === 'headers' ? jsonResponse(200, { ok: true, state: okState([]) }) : { ok: true, state: okState([]) });
    await h.settle();
    assert.strictEqual(h.el('practiceStatus').textContent, status, '迟到响应不得写页面');
    assert.strictEqual(h.el('practiceRestart').disabled, true);
    assert.strictEqual(h.fetch.calls.length, 1);
  });
}

test('卸载取消 AI 思考、销毁引擎/棋盘、移除监听，迟到失败不再提交', async (t) => {
  const h = await createHarness(t);
  const pending = deferred();
  await startAiThink(h, pending);
  const statusBefore = h.el('practiceStatus').textContent;
  h.view.unmount();
  assert.strictEqual(h.engine.destroyCalls, 1, '卸载销毁引擎宿主');
  assert.strictEqual(h.fb().destroyed, true);
  assert.strictEqual(h.board().destroyed, true);
  assert.strictEqual(h.stageDestroyed(), true);
  assert.strictEqual(h.settings.listeners.size, 0, '取消设置订阅');
  assert.strictEqual(h.listenerCount(), 0, '移除全局监听');
  assert.strictEqual(h.clock.pending(), 0);
  pending.reject(new Error('迟到超时'));
  await h.settle();
  assert.strictEqual(h.el('practiceStatus').textContent, statusBefore);
  assert.strictEqual(moveCalls(h), 1);
  assert.strictEqual(h.clock.pending(), 0);
});

test('卸载清除尚未触发的 AI 延迟定时器，不再发起引擎或网络请求', async (t) => {
  const h = await createHarness(t);
  await enterAiMode(h);
  await h.boardMove('7g7f');
  await h.settle();
  assert.ok(h.clock.pending() >= 1, 'AI 延迟已排队');
  const fetches = h.fetch.calls.length;
  h.view.unmount();
  assert.strictEqual(h.clock.pending(), 0, '卸载应清除 AI 延迟定时器');
  await h.advance(1000);
  assert.strictEqual(h.engine.calls.length, 0, '卸载后不得再发起引擎调用');
  assert.strictEqual(h.fetch.calls.length, fetches, '卸载后不得再发请求');
});
