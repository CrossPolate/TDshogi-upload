'use strict';

const test = require('node:test');
const assert = require('node:assert');
const AE = require('../public/js/analysis');

function oneMove(recordId, createdAt, { blunder = false, depth = 12, engine = 'Fairy-Stockfish WASM' } = {}) {
  return {
    recordId, createdAt, depth, engine,
    positions: [
      { ply: 0, cp: 0 },
      { ply: 1, cp: blunder ? -400 : 0 },
    ],
  };
}

test('复盘摘要：空/坏数据不崩，零有效手数不计算密度', () => {
  const empty = AE.buildGrowthReport([]);
  assert.strictEqual(empty.games, 0);
  assert.strictEqual(empty.moves, 0);
  assert.strictEqual(empty.per100.key, null);
  assert.strictEqual(empty.trend.reason, 'empty');

  const bad = AE.buildGrowthReport([null, {}, { positions: [] }, { positions: [{ cp: 0 }] }, 42]);
  assert.strictEqual(bad.games, 0);
  assert.strictEqual(bad.moves, 0);
  assert.strictEqual(bad.trend.direction, null);

  const unknown = AE.buildGrowthReport([{
    recordId: 'unknown', createdAt: 1, depth: 12, engine: 'x',
    positions: [{ ply: 0, cp: null }, { ply: 1, cp: null }],
  }]);
  assert.strictEqual(unknown.games, 1);
  assert.strictEqual(unknown.moves, 0);
  assert.strictEqual(unknown.per100.key, null);
  assert.strictEqual(unknown.phases.opening.per100, null);
  assert.strictEqual(unknown.trend.reason, 'insufficient');
});

test('复盘摘要：按行棋方视角统计，阶段边界 30/31 与 80/81，分母只计可比较的有效手数', () => {
  assert.strictEqual(AE.phaseForPly(0), null);
  assert.strictEqual(AE.phaseForPly(1), 'opening');
  assert.strictEqual(AE.phaseForPly(30), 'opening');
  assert.strictEqual(AE.phaseForPly(31), 'middle');
  assert.strictEqual(AE.phaseForPly(80), 'middle');
  assert.strictEqual(AE.phaseForPly(81), 'endgame');

  const positions = Array.from({ length: 83 }, (_, i) => ({ ply: i, cp: 0 }));
  // 第 30 手后手失误（黑方视角 +400）、第 31 手先手失误（回到 0）；第 80/81 手为 160 的失误
  positions[30].cp = 400;
  positions[31].cp = 0;
  positions[80].cp = 160;
  positions[81].cp = 0;
  const rep = AE.buildGrowthReport([{ recordId: 'phases', createdAt: 100, depth: 12, engine: 'e', positions }]);
  assert.strictEqual(rep.games, 1);
  assert.strictEqual(rep.moves, 82);
  assert.strictEqual(rep.key, 4);
  assert.strictEqual(rep.blunders, 2);
  assert.strictEqual(rep.mistakes, 2);
  assert.strictEqual(rep.inaccuracies, 0);
  assert.strictEqual(rep.per100.key, 4.9);
  assert.strictEqual(rep.per100.blunder, 2.4);
  assert.strictEqual(rep.per100.mistake, 2.4);
  assert.deepStrictEqual(rep.phases.opening, { moves: 30, key: 1, per100: 3.3 });
  assert.deepStrictEqual(rep.phases.middle, { moves: 50, key: 2, per100: 4 });
  assert.deepStrictEqual(rep.phases.endgame, { moves: 2, key: 1, per100: 50 });
  // 单局不产生趋势比较
  assert.strictEqual(rep.trend.direction, null);
  assert.strictEqual(rep.trend.reason, 'insufficient');
  assert.deepStrictEqual(rep.comparable, { engine: 'e', depth: 12 });

  // 中间缺失评分的相邻手不进分母
  const holes = AE.buildGrowthReport([{
    recordId: 'holes', createdAt: 1, depth: 12, engine: 'e',
    positions: [
      { ply: 0, cp: 0 }, { ply: 1, cp: 0 }, { ply: 2, cp: null },
      { ply: 3, cp: null }, { ply: 4, cp: 0 }, { ply: 5, cp: 0 },
    ],
  }]);
  // 有效相邻对：0→1 (ply1), 4→5 (ply5) 共 2 手；1→2、2→3、3→4 因 null 跳过
  assert.strictEqual(holes.moves, 2);
  assert.strictEqual(holes.per100.key, 0);
});

test('复盘摘要：最近/此前两组各至少 3 局才比较趋势；引擎/深度不一致时不比较', () => {
  const build = (entries) => AE.buildGrowthReport(entries);
  // 最近 3 局无关键手，此前 3 局每局 1 个恶手（每局 1 手 → 此前每百手 100）
  const entries = [
    oneMove('old1', 1, { blunder: true }),
    oneMove('old2', 2, { blunder: true }),
    oneMove('old3', 3, { blunder: true }),
    oneMove('new1', 10, { blunder: false }),
    oneMove('new2', 20, { blunder: false }),
    oneMove('new3', 30, { blunder: false }),
  ];
  const better = build(entries);
  assert.strictEqual(better.games, 6);
  assert.strictEqual(better.per100.key, 50);
  assert.strictEqual(better.trend.direction, 'better');
  assert.strictEqual(better.trend.recentGames, 3);
  assert.strictEqual(better.trend.earlierGames, 3);
  assert.strictEqual(better.trend.recentPer100, 0);
  assert.strictEqual(better.trend.earlierPer100, 100);
  assert.strictEqual(better.trend.changePct, -100);

  // 相反方向 → worse
  const worse = build(entries.map((e) => {
    const copy = { ...e, positions: e.positions.map((p) => ({ ...p })) };
    copy.positions[1].cp = copy.positions[1].cp === 0 ? -400 : 0;
    return copy;
  }));
  assert.strictEqual(worse.trend.direction, 'worse');
  assert.strictEqual(worse.trend.changePct, 100);

  // 不到 6 局 → 样本不足，不出方向
  const few = build(entries.slice(0, 5));
  assert.strictEqual(few.trend.direction, null);
  assert.strictEqual(few.trend.reason, 'insufficient');
  assert.strictEqual(few.trend.recentGames, 0);

  // 混入不同深度 → 不做趋势比较
  const mixedEntries = entries.map((e) => ({ ...e }));
  mixedEntries[0].depth = 8;
  const mixed = build(mixedEntries);
  assert.strictEqual(mixed.comparable, null);
  assert.strictEqual(mixed.trend.direction, null);
  assert.strictEqual(mixed.trend.reason, 'mixed_config');
});

test('复盘摘要：同一棋谱去重保留最新、时间降序分组与 ±10% 持平容差', () => {
  // 同一 recordId 两条：旧的 1 个恶手、新的 0 个；去重后只计新的一条
  const dedupe = AE.buildGrowthReport([
    oneMove('same', 1, { blunder: true }),
    oneMove('same', 5, { blunder: false }),
  ]);
  assert.strictEqual(dedupe.games, 1);
  assert.strictEqual(dedupe.key, 0);
  assert.strictEqual(dedupe.latestAt, 5);

  // 最近 5 局：100 手 1 个关键手（1/百手）；此前 3 局：100 手各 1 个（1/百手）→ 持平
  const positionsWithOneKeyPer100 = (recordId, createdAt) => {
    const positions = Array.from({ length: 101 }, (_, i) => ({ ply: i, cp: 0 }));
    for (let i = 1; i < positions.length; i += 1) positions[i].cp = -160; // 第 1 手黑方失误，此后保持评价水平（对手无损失）
    return { recordId, createdAt, depth: 12, engine: 'e', positions };
  };
  const flat = (recordId, createdAt) => ({
    recordId, createdAt, depth: 12, engine: 'e',
    positions: Array.from({ length: 101 }, (_, i) => ({ ply: i, cp: 0 })),
  });
  // 最近 5 局每局 1 个关键手/100 有效手；此前 3 局每局 0 个 → 之前 0 → 变多，属 worse
  const recentMore = [
    flat('e1', 1), flat('e2', 2), flat('e3', 3),
    positionsWithOneKeyPer100('r1', 11), positionsWithOneKeyPer100('r2', 12), positionsWithOneKeyPer100('r3', 13),
    positionsWithOneKeyPer100('r4', 14), positionsWithOneKeyPer100('r5', 15),
  ];
  // 注意：记录数 8（此前 3 + 最近 5），assert 分组 5/3
  const rep = AE.buildGrowthReport(recentMore);
  assert.strictEqual(rep.trend.recentGames, 5);
  assert.strictEqual(rep.trend.earlierGames, 3);
  assert.strictEqual(rep.trend.earlierPer100, 0);
  assert.strictEqual(rep.trend.recentPer100, 1);
  assert.strictEqual(rep.trend.direction, 'worse');
  assert.strictEqual(rep.trend.changePct, 100);

  // 持平容差：此前 1/百手，最近 1.1/百手以内不得判为变差（用 100 手得到 1 vs 1 难以构造小数；直接构造 10 手）
  // 此前：10 手 1 个关键手 → 10/百手；最近：10 手 1 个关键手 → 10/百手 → flat
  const keyInTen = (recordId, createdAt) => {
    const positions = Array.from({ length: 11 }, (_, i) => ({ ply: i, cp: 0 }));
    for (let i = 1; i < positions.length; i += 1) positions[i].cp = -300; // 第 1 手恶手，10 个有效手（1..10）
    return { recordId, createdAt, depth: 12, engine: 'e', positions };
  };
  const flatRep = AE.buildGrowthReport([
    keyInTen('f1', 1), keyInTen('f2', 2), keyInTen('f3', 3),
    keyInTen('g1', 11), keyInTen('g2', 12), keyInTen('g3', 13), keyInTen('g4', 14), keyInTen('g5', 15),
  ]);
  assert.strictEqual(flatRep.trend.earlierPer100, 10);
  assert.strictEqual(flatRep.trend.recentPer100, 10);
  assert.strictEqual(flatRep.trend.direction, 'flat');
  assert.strictEqual(flatRep.trend.changePct, 0);
});

test('recentAnalyses：只读 v2 缓存、按保存时间降序、跳过坏数据与旧版本、不修改存储', (t) => {
  const store = new Map([
    ['tdshogi_analysis_v2_a', JSON.stringify({ recordId: 'a', createdAt: 10, positions: [{ cp: 0 }, { cp: 0 }] })],
    ['tdshogi_analysis_v2_b', JSON.stringify({ createdAt: 30, positions: [{ cp: 0 }, { cp: 0 }] })],
    ['tdshogi_analysis_v2_bad', '{not json'],
    ['tdshogi_analysis_v2_empty', JSON.stringify({ positions: [] })],
    ['tdshogi_analysis_v1_old', JSON.stringify({ recordId: 'old', createdAt: 99, positions: [{ cp: 0 }, { cp: 0 }] })],
    ['other', 'x'],
  ]);
  const fake = {
    get length() { return store.size; },
    key(i) { return [...store.keys()][i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: fake, configurable: true, writable: true });
  t.after(() => (before ? Object.defineProperty(globalThis, 'localStorage', before) : delete globalThis.localStorage));

  const list = AE.recentAnalyses(20);
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].recordId, 'b');
  assert.strictEqual(list[1].recordId, 'a');
  assert.strictEqual(store.size, 6, '读取不新增/删除缓存');
  assert.strictEqual(AE.recentAnalyses(1).length, 1);
  assert.strictEqual(AE.recentAnalyses(1)[0].recordId, 'b');
});
