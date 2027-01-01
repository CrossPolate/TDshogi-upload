'use strict';

const test = require('node:test');
const assert = require('node:assert');
const PracticeAI = require('../public/js/practice-ai');

test('本地 AI 难度档位与 bestmove 清洗', () => {
  assert.deepStrictEqual(Object.keys(PracticeAI.LEVELS), ['novice', 'easy', 'normal', 'hard']);
  for (const lvl of Object.values(PracticeAI.LEVELS)) {
    assert.ok(lvl.depth >= 1 && lvl.depth <= 30);
    assert.ok(lvl.movetime >= 50 && lvl.movetime <= 5000);
  }
  assert.strictEqual(PracticeAI.levelFor('不存在的档位').key, 'novice');
  assert.strictEqual(PracticeAI.cleanBestmove('7g7f'), '7g7f');
  assert.strictEqual(PracticeAI.cleanBestmove('8h2b+'), '8h2b+');
  assert.strictEqual(PracticeAI.cleanBestmove('P*5e'), 'P*5e');
  for (const bad of ['', 'none', 'resign', '(none)', '0000', '7g7f extra', 'Z*5e', null, 7]) {
    assert.strictEqual(PracticeAI.cleanBestmove(bad), '', JSON.stringify(bad));
  }
  assert.strictEqual(PracticeAI.other('b'), 'w');
  assert.strictEqual(PracticeAI.other('w'), 'b');
});

test('AI 模式悔棋定位：一次退回玩家自己的上一手，不替 AI 悔棋', () => {
  const U = PracticeAI.undoPointer;
  // 人执先手
  assert.strictEqual(U({ moveCount: 0, turn: 'b' }, 'b', 'ai'), null);
  assert.strictEqual(U({ moveCount: 1, turn: 'w' }, 'b', 'ai'), 0); // 刚走完、AI 还没走
  assert.strictEqual(U({ moveCount: 2, turn: 'b' }, 'b', 'ai'), 0); // AI 已回一手
  assert.strictEqual(U({ moveCount: 3, turn: 'b' }, 'b', 'ai'), 1); // 两回合后
  assert.strictEqual(U({ moveCount: 2, turn: 'b', result: 'w' }, 'b', 'ai'), 0); // AI 将死，退到人类失着前
  assert.strictEqual(U({ moveCount: 3, turn: 'w', result: 'b' }, 'b', 'ai'), 2); // 人类将死 AI，退到人类落子前
  // 人执后手：AI 先走了一步但玩家还没走 → 不能悔
  assert.strictEqual(U({ moveCount: 1, turn: 'w' }, 'w', 'ai'), null);
  assert.strictEqual(U({ moveCount: 2, turn: 'b' }, 'w', 'ai'), 1);
  assert.strictEqual(U({ moveCount: 3, turn: 'w' }, 'w', 'ai'), 1);
  assert.strictEqual(U({ moveCount: 2, turn: 'b', result: 'w' }, 'w', 'ai'), 1); // 人执后手将死 AI，退到落子前
  assert.strictEqual(U({ moveCount: 3, turn: 'b', result: 'b' }, 'w', 'ai'), 1); // AI（先手）将死，退到人类失着前
  // 同屏双人模式不走 AI 悔棋规则
  assert.strictEqual(U({ moveCount: 2, turn: 'b' }, 'b', 'duo'), null);
  assert.strictEqual(U(null, 'b', 'ai'), null);
});

test('本地引擎宿主：复用 EngineSession，传入档位、局面与完整着法前缀', async () => {
  const calls = [];
  class FakeSession {
    constructor() {
      this.dead = false;
      this.sent = [];
      this.analyzed = [];
      FakeSession.last = this;
    }
    async start() { return this; }
    async waitLine() { return 'ok'; }
    send(line) { this.sent.push(line); }
    async analyzePosition(sfen, moves, opts) {
      calls.push({ sfen, moves, opts, sent: this.sent.slice() });
      return { bestmove: this.nextResult === undefined ? '7g7f' : this.nextResult };
    }
    destroy() { this.dead = true; }
  }
  const host = PracticeAI.createEngine({
    AnalysisEngine: { EngineSession: FakeSession, DEFAULT_SFEN: 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1' },
  });
  const move = await host.bestMove(['7g7f', '3c3d'], 'easy');
  assert.strictEqual(move, '7g7f');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].moves.join(' '), '7g7f 3c3d');
  assert.strictEqual(calls[0].opts.depth, 4);
  assert.ok(calls[0].sent.includes('usi'));
  assert.ok(calls[0].sent.includes('setoption name UCI_Variant value shogi'));
  assert.ok(calls[0].sent.includes('isready'));
  const sameSession = FakeSession.last;
  const move2 = await host.bestMove([], 'hard');
  assert.strictEqual(move2, '7g7f');
  assert.strictEqual(FakeSession.last, sameSession, '同一宿主复用会话，不重复启动 worker');
  assert.strictEqual(calls[1].opts.depth, 12);
  assert.strictEqual(calls[1].opts.movetime, 900);

  sameSession.nextResult = 'none';
  await assert.rejects(() => host.bestMove([], 'novice'), (err) => err.code === 'ENGINE_NO_MOVE');
  host.destroy();
  assert.strictEqual(sameSession.dead, true);
});

test('本地引擎宿主：缺少 AnalysisEngine 时明确报错', () => {
  assert.throws(() => PracticeAI.createEngine({}), (err) => err.code === 'ENGINE_UNSUPPORTED');
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 防止回归时在途 promise 永不结束把整个测试文件挂住 */
function within(promise, label, ms = 400) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}（${ms}ms 未结束）`)), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

test('本地引擎宿主：cancel 及时结束在途分析，旧会话迟到失败不覆盖新会话', async () => {
  const sessions = [];
  class FakeSession {
    constructor() {
      this.dead = false;
      this.destroyed = false;
      this.analyzeCalls = [];
      sessions.push(this);
    }
    async start() { return this; }
    async waitLine() { return 'ok'; }
    send() {}
    analyzePosition(sfen, moves, opts) {
      const d = deferred();
      this.analyzeCalls.push({ sfen, moves: moves.slice(), opts, deferred: d });
      return d.promise;
    }
    destroy() {
      this.dead = true;
      this.destroyed = true;
    }
  }
  const host = PracticeAI.createEngine({
    AnalysisEngine: { EngineSession: FakeSession, DEFAULT_SFEN: 'start' },
  });
  assert.strictEqual(typeof host.cancel, 'function', '宿主应提供取消在途 AI 运算的入口');
  assert.strictEqual(typeof host.destroy, 'function');

  const first = host.bestMove(['7g7f'], 'easy');
  await flush();
  assert.strictEqual(sessions.length, 1);
  const firstSession = sessions[0];
  assert.strictEqual(firstSession.analyzeCalls.length, 1);
  const firstRejected = assert.rejects(first, (err) => err.code === 'ENGINE_CANCELLED');
  host.cancel();
  await within(firstRejected, 'cancel 未及时拒绝在途 bestMove');
  assert.strictEqual(firstSession.destroyed, true, '取消应销毁在途引擎会话');
  assert.strictEqual(firstSession.dead, true);

  const second = host.bestMove(['7g7f', '3c3d'], 'hard');
  await flush();
  assert.strictEqual(sessions.length, 2, '取消后下一次调用重建引擎会话');
  const secondSession = sessions[1];
  assert.strictEqual(secondSession.analyzeCalls.length, 1);

  // 旧会话的 analyze 在新会话已启动后迟到失败：不得清空新会话的引用
  firstSession.analyzeCalls[0].deferred.reject(Object.assign(new Error('引擎分析超时'), { code: 'ENGINE_TIMEOUT' }));
  await flush();
  secondSession.analyzeCalls[0].deferred.resolve({ bestmove: '8h2b+', info: null });
  assert.strictEqual(await second, '8h2b+');

  const third = host.bestMove([], 'novice');
  await flush();
  assert.strictEqual(sessions.length, 2, '新会话仍被复用，未被旧失败清空');
  assert.strictEqual(secondSession.analyzeCalls.length, 2);
  secondSession.analyzeCalls[1].deferred.resolve({ bestmove: '7g7f', info: null });
  assert.strictEqual(await third, '7g7f');

  host.destroy();
  assert.strictEqual(secondSession.destroyed, true);
  assert.strictEqual(secondSession.dead, true);
});

test('本地引擎宿主：启动阶段 cancel 立即结束，迟到 start 不会顶替新会话', async () => {
  const sessions = [];
  class SlowStartSession {
    constructor() {
      this.dead = false;
      this.destroyed = false;
      this.startDeferred = deferred();
      this.waiters = [];
      this.analyzeCalls = [];
      sessions.push(this);
    }
    start() { return this.startDeferred.promise; }
    waitLine(predicate) {
      const d = deferred();
      this.waiters.push({ predicate, deferred: d });
      return d.promise;
    }
    send(line) {
      // 只模拟引擎对 usi/isready 的应答行，而不是把命令原样回显
      const response = line === 'usi' ? 'usiok' : line === 'isready' ? 'readyok' : null;
      if (!response) return;
      for (const waiter of this.waiters.slice()) {
        if (waiter.predicate(response)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.deferred.resolve(response);
        }
      }
    }
    analyzePosition(sfen, moves, opts) {
      const d = deferred();
      this.analyzeCalls.push({ sfen, moves: moves.slice(), opts, deferred: d });
      return d.promise;
    }
    destroy() {
      this.dead = true;
      this.destroyed = true;
    }
  }
  const host = PracticeAI.createEngine({
    AnalysisEngine: { EngineSession: SlowStartSession, DEFAULT_SFEN: 'start' },
  });
  assert.strictEqual(typeof host.cancel, 'function', '宿主应提供取消在途 AI 运算的入口');

  const first = host.bestMove(['7g7f'], 'easy');
  await flush();
  assert.strictEqual(sessions.length, 1);
  const firstSession = sessions[0];
  assert.strictEqual(firstSession.analyzeCalls.length, 0, '仍停在启动阶段');
  const firstRejected = assert.rejects(first, (err) => err.code === 'ENGINE_CANCELLED');
  host.cancel();
  await within(firstRejected, '启动阶段 cancel 未及时拒绝在途 bestMove');
  assert.strictEqual(firstSession.destroyed, true, '启动中的会话也要销毁');

  // 迟到的 start 完成：旧启动流程必须自行退出，不能成为可用会话
  firstSession.startDeferred.resolve(firstSession);
  await flush();
  assert.strictEqual(firstSession.analyzeCalls.length, 0, '已取消的启动不得继续分析');

  const second = host.bestMove([], 'easy');
  await flush();
  assert.strictEqual(sessions.length, 2, '应创建新的引擎会话');
  const secondSession = sessions[1];
  secondSession.startDeferred.resolve(secondSession);
  await flush();
  assert.strictEqual(secondSession.analyzeCalls.length, 1, '新会话完成握手后进入分析');
  secondSession.analyzeCalls[0].deferred.resolve({ bestmove: '7g7f', info: null });
  assert.strictEqual(await second, '7g7f');
  host.destroy();
});

test('本地引擎宿主：destroy 结束在途分析并销毁旧会话；启动失败后可重建', async () => {
  const sessions = [];
  let attempts = 0;
  class FlakySession {
    constructor() {
      attempts += 1;
      this.attempt = attempts;
      this.dead = false;
      this.destroyed = false;
      this.analyzeCalls = [];
      sessions.push(this);
    }
    async start() {
      if (this.attempt === 1) throw new Error('worker 启动失败');
      return this;
    }
    async waitLine() { return 'ok'; }
    send() {}
    analyzePosition(sfen, moves, opts) {
      const d = deferred();
      this.analyzeCalls.push({ moves: moves.slice(), opts, deferred: d });
      return d.promise;
    }
    destroy() {
      this.dead = true;
      this.destroyed = true;
    }
  }
  const host = PracticeAI.createEngine({
    AnalysisEngine: { EngineSession: FlakySession, DEFAULT_SFEN: 'start' },
  });
  assert.strictEqual(typeof host.cancel, 'function', '宿主应提供取消在途 AI 运算的入口');
  await assert.rejects(() => host.bestMove([], 'easy'), (err) => err.message === 'worker 启动失败');
  assert.strictEqual(sessions[0].destroyed, true);

  const pending = host.bestMove([], 'easy');
  await flush();
  assert.strictEqual(sessions.length, 2);
  const secondSession = sessions[1];
  assert.strictEqual(secondSession.analyzeCalls.length, 1);
  const pendingRejected = assert.rejects(pending, (err) => err.code === 'ENGINE_CANCELLED');
  host.destroy();
  await within(pendingRejected, 'destroy 未及时拒绝在途 bestMove');
  assert.strictEqual(secondSession.destroyed, true, 'destroy 应结束在途分析并销毁会话');
});
