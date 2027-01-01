'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ranks = require('../src/ranks');

function entry(overrides) {
  return Object.assign({
    rating: 1500, games: 0, wins: 0, losses: 0, draws: 0, points: 0, exp: 0, level: 0,
    rankKey: null, rankHighestKey: null, rankProtect: 0, categories: {}, history: [],
  }, overrides || {});
}

test('段位映射：定级中、级位与段位边界', () => {
  const fresh = ranks.view(entry({ games: 0 }));
  assert.strictEqual(fresh.provisional, true);
  assert.strictEqual(fresh.label, '定级中');
  assert.strictEqual(fresh.gamesNeeded, 10);
  assert.strictEqual(fresh.key, null);

  assert.strictEqual(ranks.rankForElo(0).key, 'kyu5');
  assert.strictEqual(ranks.rankForElo(1199).key, 'kyu5');
  assert.strictEqual(ranks.rankForElo(1200).key, 'kyu4');
  assert.strictEqual(ranks.rankForElo(1500).key, 'kyu1');
  assert.strictEqual(ranks.rankForElo(1599).key, 'kyu1');
  assert.strictEqual(ranks.rankForElo(1600).key, 'dan1');
  assert.strictEqual(ranks.rankForElo(2100).key, 'dan6');
  assert.strictEqual(ranks.rankForElo(9999).key, 'dan6');

  // 功能上线前的老玩家：已满 10 局但没有 rank 字段 → 只读视图按当前 ELO 推导，不显示定级中
  const legacy = ranks.view(entry({ rating: 1710, games: 42 }));
  assert.strictEqual(legacy.key, 'dan2');
  assert.strictEqual(legacy.label, '二段');
  assert.strictEqual(legacy.provisional, false);
  assert.strictEqual(legacy.highest.key, 'dan2');
  assert.strictEqual(legacy.stored, false);
  assert.strictEqual(legacy.next.key, 'dan3');
});

test('定级：第 10 场计入 ELO 的对局完成后按新 ELO 定级', () => {
  const e = entry({ rating: 1610, games: 10 });
  const res = ranks.settle(e, { oldRating: 1598, elo: 1610, gamesBefore: 9, now: 1000 });
  assert.strictEqual(res.direction, 'placed');
  assert.strictEqual(res.placed, true);
  assert.strictEqual(res.promoted, false);
  assert.strictEqual(res.prev, null);
  assert.deepStrictEqual(res.current, { key: 'dan1', label: '初段' });
  assert.strictEqual(res.at, 1000);
  assert.strictEqual(e.rankKey, 'dan1');
  assert.strictEqual(e.rankHighestKey, 'dan1');
  assert.strictEqual(res.rank.provisional, false);
  assert.strictEqual(res.rank.next.need, 90);

  // 第 9 场仍未定级
  const p = entry({ rating: 1508, games: 9 });
  const pre = ranks.settle(p, { oldRating: 1500, elo: 1508, gamesBefore: 8, now: 1000 });
  assert.strictEqual(pre.direction, 'none');
  assert.strictEqual(pre.changed, false);
  assert.strictEqual(p.rankKey, null);
});

test('升段：跨过门槛立即晋升并保留历史最高段位', () => {
  const e = entry({ rating: 1612, games: 22, rankKey: 'kyu1', rankHighestKey: 'kyu1' });
  const res = ranks.settle(e, { oldRating: 1542, elo: 1612, gamesBefore: 21, now: 5000 });
  assert.strictEqual(res.direction, 'up');
  assert.strictEqual(res.promoted, true);
  assert.strictEqual(res.changed, true);
  assert.deepStrictEqual(res.prev, { key: 'kyu1', label: '一级' });
  assert.deepStrictEqual(res.current, { key: 'dan1', label: '初段' });
  assert.strictEqual(res.at, 5000);
  assert.strictEqual(e.rankKey, 'dan1');
  assert.strictEqual(e.rankHighestKey, 'dan1');
  assert.strictEqual(res.rank.protection.threshold, 1570);
  assert.strictEqual(res.rank.protection.losses, 0);

  // 已经到过初段再升再回落后：highest 不跟随下降
  const e2 = entry({ rating: 1690, games: 60, rankKey: 'dan1', rankHighestKey: 'dan2', rankProtect: 0 });
  const same = ranks.settle(e2, { oldRating: 1702, elo: 1690, gamesBefore: 59, now: 6000 });
  assert.strictEqual(same.direction, 'same');
  assert.strictEqual(same.highest || ranks.view(e2).highest.key, 'dan2');
  assert.strictEqual(ranks.view(e2).highest.key, 'dan2');
});

test('降段保护：跌出下限 30 分内保持，低于保护线连续 3 场才降一级', () => {
  const e = entry({
    rating: 1590, games: 30, rankKey: 'dan1', rankHighestKey: 'dan1', rankProtect: 0,
  });
  // 1590 低于初段下限 1600，但高于保护线 1570（缓冲 30 分内）→ 保持，计数清零
  let r = ranks.settle(e, { oldRating: 1600, elo: 1590, gamesBefore: 29, now: 1 });
  assert.strictEqual(r.direction, 'same');
  assert.strictEqual(e.rankKey, 'dan1');
  assert.strictEqual(e.rankProtect, 0);

  // 低于 1570：第一场、第二场保持并累计
  r = ranks.settle(e, { oldRating: 1590, elo: 1565, gamesBefore: 30, now: 2 });
  assert.strictEqual(r.direction, 'same');
  assert.strictEqual(e.rankKey, 'dan1');
  assert.strictEqual(e.rankProtect, 1);
  assert.strictEqual(r.rank.protection.remaining, 2);
  r = ranks.settle(e, { oldRating: 1565, elo: 1560, gamesBefore: 31, now: 3 });
  assert.strictEqual(r.direction, 'same');
  assert.strictEqual(e.rankProtect, 2);

  // 第三场仍在保护线下 → 降一级
  r = ranks.settle(e, { oldRating: 1560, elo: 1555, gamesBefore: 32, now: 4 });
  assert.strictEqual(r.direction, 'down');
  assert.strictEqual(r.demoted, true);
  assert.strictEqual(r.promoted, false);
  assert.deepStrictEqual(r.prev, { key: 'dan1', label: '初段' });
  assert.deepStrictEqual(r.current, { key: 'kyu1', label: '一级' });
  assert.strictEqual(e.rankKey, 'kyu1');
  assert.strictEqual(e.rankHighestKey, 'dan1');
  assert.strictEqual(e.rankProtect, 0);

  // 中途回到保护线以上会清零计数
  const e2 = entry({ rating: 1568, games: 40, rankKey: 'dan1', rankHighestKey: 'dan1', rankProtect: 2 });
  r = ranks.settle(e2, { oldRating: 1568, elo: 1572, gamesBefore: 39, now: 10 });
  assert.strictEqual(r.direction, 'same');
  assert.strictEqual(e2.rankProtect, 0);
});

test('最低段位不降段；旧玩家无 rankKey 时按赛前 ELO 基准判定', () => {
  const low = entry({ rating: 1100, games: 25, rankKey: 'kyu5', rankHighestKey: 'kyu5', rankProtect: 2 });
  const r = ranks.settle(low, { oldRating: 1110, elo: 1080, gamesBefore: 24, now: 1 });
  assert.strictEqual(r.direction, 'same');
  assert.strictEqual(low.rankKey, 'kyu5');
  assert.strictEqual(low.rankProtect, 0);

  const legacy = entry({ rating: 1609, games: 12 });
  const res = ranks.settle(legacy, { oldRating: 1598, elo: 1609, gamesBefore: 11, now: 7 });
  assert.strictEqual(res.direction, 'up');
  assert.strictEqual(legacy.rankKey, 'dan1');
  assert.strictEqual(legacy.rankHighestKey, 'dan1');
});

test('ELO 结算接入：10 场有效对局后 profile 返回段位，其余档案字段不变', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-ranks-'));
  process.env.DATA_DIR = dir;
  const ratings = require('../src/ratings');
  try {
    ratings.resetPlayer('playerA');
    ratings.resetPlayer('playerB');
    const before = ratings.profile('playerA');
    assert.strictEqual(before.rank.provisional, true);
    assert.strictEqual(before.rating, 1500);

    for (let i = 0; i < 9; i += 1) {
      const out = ratings.applyGameResult('playerA', 'playerB', 'b', { timeControl: '10:00' });
      assert.strictEqual(out.ranks.b.direction, 'none');
      assert.strictEqual(ratings.profile('playerA').rank.provisional, true);
    }
    const tenth = ratings.applyGameResult('playerA', 'playerB', 'b', { timeControl: '10:00' });
    assert.strictEqual(tenth.ranks.b.direction, 'placed');
    assert.strictEqual(tenth.ranks.w.direction, 'placed');
    const pa = ratings.profile('playerA');
    const pb = ratings.profile('playerB');
    assert.strictEqual(pa.games, 10);
    assert.strictEqual(pa.rank.key, ranks.rankForElo(pa.rating).key);
    assert.strictEqual(pb.rank.key, ranks.rankForElo(pb.rating).key);
    assert.strictEqual(pa.level, before.level);
    // 返回的 ranks 字段与 profile 里的段位一致
    assert.strictEqual(tenth.ranks.b.rank.key, pa.rank.key);
    // 排行榜总榜带段位、分时制榜不混放总段位
    const lb = ratings.leaderboard('playerA', 10, 'overall');
    assert.ok(lb.list.find((x) => x.id === 'playerA').rankInfo);
    const lbStandard = ratings.leaderboard('playerA', 10, 'standard');
    assert.strictEqual(lbStandard.list.find((x) => x.id === 'playerA').rankInfo, null);
    ratings.flush();
  } finally {
    ratings.flush();
    // Windows 上 SQLite 句柄在测试进程退出前仍持有文件锁：清理失败不影响断言
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 留给系统临时目录清理 */ }
  }
});
