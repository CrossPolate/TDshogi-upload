'use strict';

const test = require('node:test');
const assert = require('node:assert');
const AnalysisEngine = require('../public/js/analysis');

test('引擎以 usi 协议启动，并拿到完整走法', async (t) => {
  const sent = [];
  class FakeWorker {
    constructor() { setImmediate(() => this.onmessage({ data: { t: 'ready' } })); }

    postMessage({ line }) {
      if (!line) return;
      sent.push(line);
      const reply = (l) => setImmediate(() => this.onmessage({ data: { t: 'line', line: l } }));
      if (line === 'usi') reply('usiok');
      if (line === 'isready') reply('readyok');
      if (line.startsWith('go ')) reply('bestmove 7g7f');
    }

    terminate() {}
  }
  const stubs = { Worker: FakeWorker, location: { href: 'http://localhost/' }, localStorage: undefined };
  for (const [name, value] of Object.entries(stubs)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }

  await AnalysisEngine.analyze({ id: 'x', moves: ['7g7f', '3c3d'] });

  assert.strictEqual(sent[0], 'usi');
  assert.ok(sent.some((l) => l.startsWith('position sfen ') && l.endsWith(' moves 7g7f 3c3d')), sent.join('\n'));
});

/** 构造 analyze 形态的 positions（索引 = 手数，0 为初始局面）；extra 按下标覆盖字段 */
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

test('deriveMistakes：按行棋方视角计算损失、类型、实战着法与走错前局面的推荐着法', () => {
  const data = {
    positions: makePositions([0, 0, 50, -100, 250, 100], [
      { bestmove: '7g7f', pv: ['7g7f', '3c3d'] },
      { bestmove: '2b3c', pv: ['2b3c'] },
      // 第 3 手（先手）走前局面：bestmove 缺失 → 应退回 pv 首选 7g7f
      { bestmove: '', pv: ['7g7f', '3c3d'] },
      { bestmove: '2b3c', pv: ['2b3c'] },
      { bestmove: '5i5h', pv: ['5i5h'] },
      // 第 5 手走后的 bestmove 是对手的应手，绝不能被当成第 5 手的推荐
      { bestmove: '7g7f', pv: ['7g7f'] },
    ]),
  };
  const record = { id: 'r1', moves: ['7g7f', '3c3d', '2g2f', '8h2b+', '2g2f'] };
  const out = AnalysisEngine.deriveMistakes(record, data);

  assert.deepStrictEqual(out, [
    // 第 2 手（后手）：走前黑评 0 → 走后黑评 +50，后手视角损失 50 = 不精确
    { ply: 2, mover: 'w', played: '3c3d', best: '2b3c', loss: 50, tag: 'inaccuracy' },
    // 第 3 手（先手）：+50 → -100，损失 150 = 失误；bestmove 空时退回 pv[0]
    { ply: 3, mover: 'b', played: '2g2f', best: '7g7f', loss: 150, tag: 'mistake' },
    // 第 4 手（后手）：黑评 -100 → +250，后手视角 100 → -250，损失 350 = 恶手
    { ply: 4, mover: 'w', played: '8h2b+', best: '2b3c', loss: 350, tag: 'blunder' },
    // 第 5 手（先手）：+250 → +100，损失 150 = 失误
    { ply: 5, mover: 'b', played: '2g2f', best: '5i5h', loss: 150, tag: 'mistake' },
  ]);
});

test('deriveMistakes：普通损失阈值（49 不报；50/150/300 分别为不精确/失误/恶手）', () => {
  const cases = [
    [0, -49, null],
    [0, -50, 'inaccuracy'],
    [0, -149, 'inaccuracy'],
    [0, -150, 'mistake'],
    [0, -299, 'mistake'],
    [0, -300, 'blunder'],
  ];
  for (const [before, after, expectedTag] of cases) {
    const out = AnalysisEngine.deriveMistakes(
      { moves: ['7g7f'] },
      { positions: makePositions([before, after]) },
    );
    if (expectedTag === null) {
      assert.deepStrictEqual(out, [], `损失 ${before - after} 不应报问题手`);
    } else {
      assert.strictEqual(out.length, 1);
      assert.strictEqual(out[0].tag, expectedTag);
      assert.strictEqual(out[0].loss, before - after);
      assert.strictEqual(out[0].ply, 1);
      assert.strictEqual(out[0].mover, 'b');
      assert.strictEqual(out[0].played, '7g7f');
      assert.strictEqual(out[0].best, '');
    }
  }
});

test('deriveMistakes：将死评价 MATE_CP 不溢出、不误报', () => {
  const M = AnalysisEngine.MATE_CP;
  const one = (beforeCp, afterCp) => AnalysisEngine.deriveMistakes(
    { moves: ['7g7f'] },
    { positions: makePositions([beforeCp, afterCp]) },
  );
  // 走前走后都是己方必胜（±MATE_CP 已折叠距离）：损失 0，不误报
  assert.deepStrictEqual(one(M, M), []);
  // 走前走后都是己方被将死：损失 0，不误报
  assert.deepStrictEqual(one(-M, -M), []);
  // 本来被将死 → 脱困成优势：损失为负，按 0 处理，不误报
  assert.deepStrictEqual(one(-M, 500), []);
  // 必胜之局走成被将死：原始差 60000 应封顶为 MATE_CP，有限值 + 恶手
  const swing = one(M, -M);
  assert.strictEqual(swing.length, 1);
  assert.strictEqual(swing[0].tag, 'blunder');
  assert.strictEqual(swing[0].loss, M);
  assert.ok(Number.isFinite(swing[0].loss));
  // 丢掉必胜但仍有胜势：损失 29500，恶手
  const thrown = one(M, 500);
  assert.strictEqual(thrown.length, 1);
  assert.strictEqual(thrown[0].loss, M - 500);
  assert.strictEqual(thrown[0].tag, 'blunder');
  // 旧缓存/异常数据里超出范围的评分夹到 ±MATE_CP：不会 Infinity/NaN
  const huge = one(999999, -999999);
  assert.strictEqual(huge.length, 1);
  assert.strictEqual(huge[0].loss, M);
  assert.strictEqual(huge[0].tag, 'blunder');
  assert.deepStrictEqual(one(-999999, 999999), []);
});

test('deriveMistakes：后手视角的将死评价同样按行棋方取符号', () => {
  const M = AnalysisEngine.MATE_CP;
  // 第 2 手是后手；positions[1] 走前 / positions[2] 走后（cp 均为先手视角）
  // positions[0] 同样是先手被将死（-M），保证第 1 手不产生损失；第 2 手走前/走后先手均为 +M
  const dataBefore = makePositions([-M, M, M]);
  // 走前后手都被先手将死：后手视角均为 -M，损失 0，不误报
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({ moves: ['7g7f', '3c3d'] }, { positions: dataBefore }), []);

  // 走前后手本有必胜（先手视角 -M），走成被先手将死（先手视角 +M）：后手视角 +M → -M，恶手
  const dataSwing = makePositions([-M, -M, M]);
  const out = AnalysisEngine.deriveMistakes({ moves: ['7g7f', '3c3d'] }, { positions: dataSwing });
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].ply, 2);
  assert.strictEqual(out[0].mover, 'w');
  assert.strictEqual(out[0].played, '3c3d');
  assert.strictEqual(out[0].loss, M);
  assert.strictEqual(out[0].tag, 'blunder');
});

test('deriveMistakes：缺失/旧缓存 bestmove 安全降级（pv 首选兜底，再缺则 best 为空）', () => {
  const record = { moves: ['2g2f'] };
  const withPv = AnalysisEngine.deriveMistakes(record, {
    positions: makePositions([0, -200], [{ bestmove: '', pv: ['7g7f', '3c3d'] }, {}]),
  });
  assert.strictEqual(withPv.length, 1);
  assert.strictEqual(withPv[0].best, '7g7f');
  assert.strictEqual(withPv[0].played, '2g2f');
  assert.strictEqual(withPv[0].loss, 200);
  assert.strictEqual(withPv[0].tag, 'mistake');

  // 占位符 / 空字符串 / pv 首项无效：继续找 pv 里的有效着法；全缺则 ''，仍列出问题手
  const placeholder = AnalysisEngine.deriveMistakes(record, {
    positions: makePositions([0, -300], [
      { bestmove: '(none)', pv: ['(none)', '', 'P*5e'] },
      {},
    ]),
  });
  assert.strictEqual(placeholder.length, 1);
  assert.strictEqual(placeholder[0].best, 'P*5e');

  // 旧版缓存：position 只有 cp，没有 bestmove / pv 字段
  const legacy = AnalysisEngine.deriveMistakes(record, {
    positions: [{ ply: 0, cp: 0 }, { ply: 1, cp: -300 }],
  });
  assert.strictEqual(legacy.length, 1);
  assert.strictEqual(legacy[0].best, '');
  assert.strictEqual(legacy[0].tag, 'blunder');
  assert.strictEqual(legacy[0].played, '2g2f');

  // 推荐着法必须来自走错前局面（positions[0]），不能取走后局面的 bestmove（对手应手）
  const afterBest = AnalysisEngine.deriveMistakes(record, {
    positions: makePositions([0, -300], [
      { bestmove: '7g7f', pv: [] },
      { bestmove: '3c3d', pv: [] },
    ]),
  });
  assert.strictEqual(afterBest[0].best, '7g7f');
  assert.notStrictEqual(afterBest[0].best, '3c3d');
});

test('deriveMistakes：缺数据/坏数据不抛错、不修改入参、不改变缓存结构', () => {
  const M = AnalysisEngine.MATE_CP;
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes(null, null), []);
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({}, {}), []);
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({ moves: [] }, { positions: [] }), []);
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({ moves: ['7g7f'] }, { positions: [{ ply: 0, cp: 0 }] }), []);
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({ moves: ['7g7f', '3c3d'] }, {
    positions: [null, { ply: 1, cp: null }, { ply: 2, cp: -500 }, { ply: 3 }],
  }), []);
  assert.deepStrictEqual(AnalysisEngine.deriveMistakes({ moves: ['7g7f'] }, {
    positions: [{ ply: 0, cp: 0 }, { ply: 1, cp: 'not-a-number' }],
  }), []);
  // record 没有 moves：仍能按 positions 派生，实战着法安全降级为空字符串
  const noMoves = AnalysisEngine.deriveMistakes(null, {
    positions: makePositions([0, -200], [{ bestmove: '7g7f' }, {}]),
  });
  assert.strictEqual(noMoves.length, 1);
  assert.strictEqual(noMoves[0].played, '');
  assert.strictEqual(noMoves[0].best, '7g7f');

  // 入参不被修改；返回项字段固定
  const record = { id: 'r1', moves: ['2g2f'], extra: { keep: true } };
  const data = {
    recordId: 'r1',
    positions: makePositions([0, -200], [{ bestmove: '7g7f', pv: ['7g7f'] }, { bestmove: '3c3d' }]),
    summary: { mistakes: 1 },
    createdAt: 123,
  };
  const recSnap = JSON.stringify(record);
  const dataSnap = JSON.stringify(data);
  const out = AnalysisEngine.deriveMistakes(record, data);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(Object.keys(out[0]).sort(), ['best', 'loss', 'mover', 'played', 'ply', 'tag']);
  assert.strictEqual(JSON.stringify(record), recSnap);
  assert.strictEqual(JSON.stringify(data), dataSnap);
  assert.strictEqual(data.positions.length, 2);
  assert.ok(!('mistakes' in data));
  // MATE_CP 导出值保持 30000，缓存版本前缀不变（未改既有缓存结构）
  assert.strictEqual(M, 30000);
});

// ------------------------------------------------------------------
// EngineSession 生命周期与 analyze 取消（假 worker/定时器/存储）
// ------------------------------------------------------------------

const flush = () => new Promise((resolve) => setImmediate(resolve));

function stubGlobals(t, stubs) {
  for (const [name, value] of Object.entries(stubs)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }
}

function fakeTimers(t) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let nextId = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { id, fn, ms: Number(ms) || 0, args });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  t.after(() => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  });
  return {
    get size() { return timers.size; },
    delays() { return Array.from(timers.values()).map((x) => x.ms); },
    fire(ms) {
      for (const timer of Array.from(timers.values())) {
        if (timer.ms === ms) {
          timers.delete(timer.id);
          timer.fn(...timer.args);
          return true;
        }
      }
      return false;
    },
  };
}

test('EngineSession：启动超时/销毁清掉未决 promise、定时器与 worker，迟到 ready 被忽略', async (t) => {
  const timers = fakeTimers(t);
  const workers = [];
  class SilentWorker {
    constructor() {
      this.terminated = false;
      this.sent = [];
      workers.push(this);
    }
    postMessage(msg) { this.sent.push(msg); }
    terminate() { this.terminated = true; }
  }
  stubGlobals(t, { Worker: SilentWorker, location: { href: 'http://localhost/' }, localStorage: undefined });

  const timedOut = new AnalysisEngine.EngineSession();
  const timedOutReject = assert.rejects(timedOut.start(100), (err) => err.code === 'ENGINE_TIMEOUT');
  assert.deepStrictEqual(timers.delays(), [100]);
  assert.strictEqual(timers.fire(100), true);
  await timedOutReject;
  assert.strictEqual(timedOut.dead, true);
  assert.strictEqual(timedOut.worker, null);
  assert.strictEqual(workers[0].terminated, true, '启动超时应释放 worker');
  assert.strictEqual(timers.size, 0, '启动超时后不应残留定时器');

  const destroyed = new AnalysisEngine.EngineSession();
  const destroyedReject = assert.rejects(destroyed.start(30000), (err) => err.code === 'ENGINE_CANCELLED');
  assert.strictEqual(timers.size, 1);
  destroyed.destroy();
  assert.strictEqual(destroyed.dead, true);
  assert.strictEqual(destroyed.worker, null);
  assert.strictEqual(timers.size, 0, '启动阶段 destroy 应清掉超时定时器并立即拒绝');
  await destroyedReject;
  assert.strictEqual(workers[1].terminated, true);
  // 已销毁后迟到的 ready 不得复活会话
  if (workers[1].onmessage) workers[1].onmessage({ data: { t: 'ready' } });
  assert.strictEqual(destroyed._ready, null);
  assert.strictEqual(destroyed.worker, null);
});

test('EngineSession：waitLine/analyzePosition 超时与销毁清理等待队列、定时器和会话', async (t) => {
  const timers = fakeTimers(t);
  const workers = [];
  class ProtocolWorker {
    constructor() {
      this.terminated = false;
      this.sent = [];
      workers.push(this);
      setImmediate(() => { if (!this.terminated) this.onmessage({ data: { t: 'ready' } }); });
    }
    postMessage(msg) {
      const line = msg && msg.line;
      if (!line) return;
      this.sent.push(line);
      const reply = (l) => setImmediate(() => {
        if (!this.terminated) this.onmessage({ data: { t: 'line', line: l } });
      });
      if (line === 'usi') reply('usiok');
      if (line === 'isready') reply('readyok');
    }
    terminate() { this.terminated = true; }
  }
  stubGlobals(t, { Worker: ProtocolWorker, location: { href: 'http://localhost/' }, localStorage: undefined });

  const s1 = new AnalysisEngine.EngineSession();
  await s1.start();
  assert.strictEqual(timers.size, 0, '就绪后启动超时定时器应清理');

  const waitTimeout = assert.rejects(s1.waitLine(() => false, 50), (err) => err.code === 'ENGINE_TIMEOUT');
  assert.deepStrictEqual(timers.delays(), [50]);
  assert.strictEqual(timers.fire(50), true);
  await waitTimeout;
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(s1.waiters.length, 0, '超时 waiter 应从队列移除');
  assert.strictEqual(s1.dead, false);

  const waitCancel = assert.rejects(s1.waitLine(() => false, 8000), (err) => err.code === 'ENGINE_CANCELLED');
  assert.strictEqual(timers.size, 1);
  s1.destroy();
  assert.strictEqual(timers.size, 0, 'destroy 应清理在途 waitLine 定时器');
  await waitCancel;
  assert.strictEqual(s1.dead, true);
  assert.strictEqual(workers[0].terminated, true);

  const s2 = new AnalysisEngine.EngineSession();
  await s2.start();
  const analyzeCancel = assert.rejects(
    s2.analyzePosition(AnalysisEngine.DEFAULT_SFEN, ['7g7f'], { depth: 1, movetime: 50 }),
    (err) => err.code === 'ENGINE_CANCELLED',
  );
  assert.strictEqual(timers.size, 1);
  s2.destroy();
  assert.strictEqual(timers.size, 0, 'destroy 应清理在途分析超时定时器');
  await analyzeCancel;
  assert.strictEqual(s2.current, null);
  assert.strictEqual(workers[1].terminated, true);

  const s3 = new AnalysisEngine.EngineSession();
  await s3.start();
  const analyzeTimeout = assert.rejects(
    s3.analyzePosition(AnalysisEngine.DEFAULT_SFEN, ['7g7f'], { depth: 1, movetime: 50 }),
    (err) => err.code === 'ENGINE_TIMEOUT',
  );
  assert.strictEqual(timers.size, 1);
  const delay = timers.delays()[0];
  assert.strictEqual(timers.fire(delay), true);
  await analyzeTimeout;
  assert.strictEqual(timers.size, 0, '分析超时后不应残留定时器');
  assert.strictEqual(s3.dead, true, '分析超时废弃会话，避免迟到 bestmove 污染下一次分析');
  assert.strictEqual(s3.current, null);
  assert.strictEqual(workers[2].terminated, true);
  await assert.rejects(
    () => s3.analyzePosition(AnalysisEngine.DEFAULT_SFEN, [], { depth: 1, movetime: 50 }),
    (err) => err.code === 'ENGINE_CANCELLED',
  );
});

test('analyze：取消在途分析立即拒绝、不写半份缓存；成功仍按原缓存结构保存并可命中', async (t) => {
  const store = new Map();
  const writes = [];
  const fakeStorage = {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] || null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); writes.push(k); },
    removeItem(k) { store.delete(k); },
  };
  const workers = [];
  let hangOnGo = false;
  class ReplyWorker {
    constructor() {
      this.terminated = false;
      this.sent = [];
      workers.push(this);
      setImmediate(() => { if (!this.terminated) this.onmessage({ data: { t: 'ready' } }); });
    }
    postMessage(msg) {
      const line = msg && msg.line;
      if (!line) return;
      this.sent.push(line);
      const reply = (l) => setImmediate(() => {
        if (!this.terminated) this.onmessage({ data: { t: 'line', line: l } });
      });
      if (line === 'usi') reply('usiok');
      if (line === 'isready') reply('readyok');
      if (line.startsWith('go ') && !hangOnGo) {
        reply('info depth 2 score cp 25 pv 7g7f');
        reply('bestmove 7g7f');
      }
    }
    terminate() { this.terminated = true; }
  }
  stubGlobals(t, { Worker: ReplyWorker, location: { href: 'http://localhost/' }, localStorage: fakeStorage });

  // 1) 第一手进度回调内取消：不得继续下一手、不得写缓存
  const ctrl = new AbortController();
  await assert.rejects(
    AnalysisEngine.analyze({ id: 'cancel-progress', moves: ['7g7f', '3c3d', '2g2f'] }, {
      signal: ctrl.signal,
      onProgress: (done) => { if (done === 1) ctrl.abort(); },
    }),
    (err) => err.code === 'ENGINE_CANCELLED',
  );
  assert.strictEqual(writes.length, 0, '取消不得保存半份缓存');
  assert.strictEqual(store.size, 0);
  assert.strictEqual(workers[0].terminated, true, '取消应终止 worker');

  // 2) 等待引擎 bestmove 期间取消：立即拒绝，不等到分析超时
  hangOnGo = true;
  const ctrl2 = new AbortController();
  const pending = AnalysisEngine.analyze({ id: 'cancel-inflight', moves: ['7g7f'] }, { signal: ctrl2.signal });
  for (let i = 0; i < 20 && !workers[1].sent.some((l) => l.startsWith('go ')); i += 1) await flush();
  assert.ok(workers[1].sent.some((l) => l.startsWith('go ')), '已发起引擎分析');
  ctrl2.abort();
  await assert.rejects(pending, (err) => err.code === 'ENGINE_CANCELLED');
  assert.strictEqual(workers[1].terminated, true);
  assert.strictEqual(writes.length, 0);
  assert.strictEqual(store.size, 0, '在途取消不得留下缓存键');

  // 3) 成功路径兼容：缓存键/结构不变，二次调用直接命中缓存
  hangOnGo = false;
  const record = { id: 'ok-1', moves: ['7g7f', '3c3d'] };
  const data = await AnalysisEngine.analyze(record);
  assert.strictEqual(data.recordId, 'ok-1');
  assert.strictEqual(data.positions.length, 3);
  assert.strictEqual(data.positions[0].ply, 0);
  assert.strictEqual(data.positions[1].bestmove, '7g7f');
  assert.ok(data.summary && typeof data.summary.blunders === 'number');
  assert.deepStrictEqual(writes, ['tdshogi_analysis_v2_ok-1']);
  const cached = AnalysisEngine.loadCached('ok-1');
  assert.deepStrictEqual(cached, data);
  const workerCount = workers.length;
  const again = await AnalysisEngine.analyze(record);
  assert.deepStrictEqual(again, data);
  assert.strictEqual(workers.length, workerCount, '命中缓存不应重新启动 worker');
});
