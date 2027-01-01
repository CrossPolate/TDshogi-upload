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
