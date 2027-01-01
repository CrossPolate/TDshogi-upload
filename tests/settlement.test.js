'use strict';

/**
 * 对局结算数据一致性回归（task-1）
 *
 * 覆盖：
 *  - `_finalize` 幂等（重复调用 / 重复终局检查只落盘一次）
 *  - 重赛（双方投票后新局重新结算，旧局不重复计入、状态清零）
 *  - 单边异常（一方 addExp/addPoints 抛错不连累另一方）
 *  - 结算中途异常（段位结算抛错时双方 ELO/段位不半结算）
 *  - 评分表写失败（整批回滚、内存/磁盘都不污染，恢复后下一局只计一次）
 *  - 不计分对局（只加经验积分，不动 ELO/段位）
 *  - 公开 API 的失败契约（flush 布尔值、applyGameResult/addExp/addPoints 失败回滚）
 *
 * 全部使用隔离的临时 DATA_DIR，不触碰真实数据。
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-settlement-'));
process.env.DATA_DIR = DATA_DIR;

// ⚠️ 必须在 require ratings/rooms 之前包住 storage.writeJson：
// ratings.js 通过 storage 写入 ratings.json；这里只让 ratings.json 的写入可按需失败。
const storage = require('../src/storage');
const realWriteJson = storage.writeJson.bind(storage);
let failRatingsWrites = 0;
let throwRatingsWrites = 0;
let ratingsWriteCount = 0;
storage.writeJson = function writeJsonWithFailure(name, data) {
  if (String(name) === 'ratings.json' && failRatingsWrites > 0) {
    failRatingsWrites -= 1;
    return false;
  }
  if (String(name) === 'ratings.json' && throwRatingsWrites > 0) {
    throwRatingsWrites -= 1;
    throw new Error('injected ratings write exception');
  }
  if (String(name) === 'ratings.json') ratingsWriteCount += 1;
  return realWriteJson(name, data);
};

const { RoomManager } = require('../src/rooms');
const ratings = require('../src/ratings');
const ranks = require('../src/ranks');

after(() => {
  try { ratings.flush(); } catch (_) { /* ignore */ }
  // 先关闭隔离库句柄再删临时目录（Windows 上打开句柄会阻止删除）
  try { storage._getDb().close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

/** 新建一个只用于本测试的 RoomManager（stub broadcaster 收集消息；退出前清掉定时器） */
function freshManager() {
  const messages = [];
  const manager = new RoomManager((clientId, payload) => { messages.push({ clientId, payload }); });
  const cleanup = () => {
    for (const timer of [manager._snapshotTimer, manager._finishedCleanupTimer, manager._matchTimer]) {
      if (timer) clearInterval(timer);
    }
    for (const room of manager.rooms.values()) {
      try { manager._stopClock(room.id); } catch (_) { /* ignore */ }
    }
    for (const timers of manager._disconnectTimers.values()) {
      for (const timer of timers.values()) clearTimeout(timer);
    }
    manager._disconnectTimers.clear();
    manager.rooms.clear();
    manager.byCode.clear();
    manager.clientToRoom.clear();
    manager.clientToPlayer.clear();
    manager.playerToClient.clear();
  };
  return { manager, messages, cleanup };
}

/** 建一个双人已开局房间（默认 10:00 计分），返回 room */
function openRoom(manager, idA, idB, { timeControl = '10:00', opts = {}, password } = {}) {
  const created = manager.createRoom({ clientId: `${idA}:c`, playerId: idA, name: idA }, timeControl, opts);
  assert.ok(created.ok, `createRoom 失败: ${created.error}`);
  const joined = manager.joinRoom({ clientId: `${idB}:c`, playerId: idB, name: idB }, created.code, password);
  assert.ok(joined.ok, `joinRoom 失败: ${joined.error}`);
  const room = manager._room(created.roomId);
  assert.ok(room, '房间应存在');
  return room;
}

/** 认输终局：默认后手认输（先手胜） */
function finishByResign(manager, room, loserSeat = 'w') {
  const loser = room.players[loserSeat];
  assert.ok(loser, `座位 ${loserSeat} 应有玩家`);
  const res = manager.resign(loser.clientId);
  assert.ok(res.ok, `resign 失败: ${res.error}`);
  assert.strictEqual(room.status, 'FINISHED');
  return res;
}

function ratingSnapshot(playerId) {
  const p = ratings.profile(playerId);
  return {
    rating: p.rating,
    games: p.games,
    wins: p.wins,
    losses: p.losses,
    draws: p.draws,
    exp: p.exp,
    points: p.points,
    rankKey: p.rank.key,
    rankProvisional: p.rank.provisional,
    rankHistory: p.rank.history.length,
    historyLen: p.history.length,
    categoryGames: p.categories.standard.games,
    categoryRating: p.categories.standard.rating,
  };
}

function diskRecord(playerId) {
  return storage.readJson('ratings.json', {})[playerId];
}

test('幂等：重复 _finalize / _checkGameOver 只结算一次（ELO、经验、积分、棋谱均不重复）', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'idem_a', 'idem_b');
  finishByResign(manager, room, 'w');
  const firstRecordId = room.recordId;
  const firstRankChanges = room.rankChanges;
  assert.ok(firstRecordId, '首局应保存棋谱');
  assert.ok(firstRankChanges && firstRankChanges.b && firstRankChanges.w, '首局应返回段位结算结果');
  const a0 = ratingSnapshot('idem_a');
  const b0 = ratingSnapshot('idem_b');
  assert.strictEqual(a0.games, 1);
  assert.strictEqual(a0.exp, 1);
  assert.strictEqual(a0.points, 1);
  assert.strictEqual(b0.games, 1);

  // 直接重复 _finalize + 重复走终局检查：不得再次改分/加经验/加积分/保存棋谱
  manager._finalize(room);
  manager._checkGameOver(room);
  manager._finalize(room);

  assert.deepStrictEqual(ratingSnapshot('idem_a'), a0);
  assert.deepStrictEqual(ratingSnapshot('idem_b'), b0);
  assert.strictEqual(room.recordId, firstRecordId);
  assert.strictEqual(room.rankChanges, firstRankChanges);
  assert.strictEqual(storage.listSummaries({ playerId: 'idem_a' }).length, 1, '棋谱只保存一次');
  assert.strictEqual(storage.listSummaries({ playerId: 'idem_b' }).length, 1, '棋谱只保存一次');
});

test('重赛：单方投票不重置；双方同意后新局重新结算、旧局不重复计入、状态清零', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'rm_a', 'rm_b');
  finishByResign(manager, room, 'w');
  const oldRecordId = room.recordId;
  const oldRankChanges = room.rankChanges;
  const firstB = room.players.b.playerId;
  const firstW = room.players.w.playerId;
  const a0 = ratingSnapshot(firstB);
  const b0 = ratingSnapshot(firstW);

  // 仅一方投票：不重置、不再结算
  assert.ok(manager.rematch(room.players.b.clientId).ok);
  assert.strictEqual(room.status, 'FINISHED');
  assert.strictEqual(room._finalized, true);
  manager._finalize(room);
  assert.deepStrictEqual(ratingSnapshot(firstB), a0);
  assert.deepStrictEqual(ratingSnapshot(firstW), b0);
  assert.strictEqual(room.recordId, oldRecordId);
  assert.strictEqual(room.rankChanges, oldRankChanges);

  // 第二方同意 → 新局：座位互换、守卫复位、旧局字段清空
  assert.ok(manager.rematch(room.players.w.clientId).ok);
  assert.strictEqual(room.status, 'PLAYING');
  assert.strictEqual(room._finalized, false);
  assert.strictEqual(room.recordId, null);
  assert.strictEqual(room.rankChanges, null);
  assert.strictEqual(room.rematchVotes && Object.keys(room.rematchVotes).length, 0);
  assert.strictEqual(room.players.b.playerId, firstW, '重赛先后手互换');
  assert.strictEqual(room.players.w.playerId, firstB, '重赛先后手互换');

  // 第二局结束：双方各 2 局、2 经验、2 积分，棋谱新增一张，rankChanges 只属于第二局
  finishByResign(manager, room, 'w');
  for (const id of [firstB, firstW]) {
    const p = ratings.profile(id);
    assert.strictEqual(p.games, 2);
    assert.strictEqual(p.exp, 2);
    assert.strictEqual(p.points, 2);
    assert.strictEqual(storage.listSummaries({ playerId: id }).length, 2, '每局一张棋谱');
  }
  assert.ok(room.recordId && room.recordId !== oldRecordId, '第二局生成新棋谱');
  assert.ok(room.rankChanges && room.rankChanges !== oldRankChanges, '第二局重新下发段位结果');
  assert.strictEqual(room._finalized, true);
  // 磁盘与内存一致（第二局两胜/一胜一负都只应计 2 局）
  const disk = storage.readJson('ratings.json', {});
  assert.strictEqual(disk[firstB].games, 2);
  assert.strictEqual(disk[firstW].games, 2);
  assert.strictEqual(disk[firstB].points, 2);
  assert.strictEqual(disk[firstW].points, 2);
});

test('单边异常：一方经验结算抛错，不丢另一方的经验与双方积分', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'expa_a', 'expa_b');
  const bId = room.players.b.playerId;
  const wId = room.players.w.playerId;
  const origAddExp = ratings.addExp;
  const origAddPoints = ratings.addPoints;
  ratings.addExp = function addExpOneSideThrows(id, ...args) {
    if (id === bId) throw new Error('injected exp failure');
    return origAddExp.call(this, id, ...args);
  };
  try {
    finishByResign(manager, room, 'w');
  } finally {
    ratings.addExp = origAddExp;
    ratings.addPoints = origAddPoints;
  }
  const pb = ratings.profile(bId);
  const pw = ratings.profile(wId);
  // ELO 已按规则结算（与经验/积分互相独立）
  assert.strictEqual(pb.games, 1);
  assert.strictEqual(pw.games, 1);
  assert.ok(pb.rating > 1500);
  assert.ok(pw.rating < 1500);
  // 抛错方的经验未写入，但另一方经验不能丢；积分双方都应到账
  assert.strictEqual(pb.exp, 0);
  assert.strictEqual(pw.exp, 1, '单边 addExp 异常不得吞掉另一方的经验');
  assert.strictEqual(pb.points, 1);
  assert.strictEqual(pw.points, 1);
  const disk = storage.readJson('ratings.json', {});
  assert.strictEqual(disk[wId].exp, 1, '另一方经验应已落盘');
  assert.strictEqual(disk[wId].points, 1);
  assert.strictEqual(disk[bId].points, 1);
});

test('单边异常：一方积分结算抛错，不丢另一方的积分与双方经验', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'pts_a', 'pts_b');
  const bId = room.players.b.playerId;
  const wId = room.players.w.playerId;
  const origAddExp = ratings.addExp;
  const origAddPoints = ratings.addPoints;
  ratings.addPoints = function addPointsOneSideThrows(id, ...args) {
    if (id === bId) throw new Error('injected points failure');
    return origAddPoints.call(this, id, ...args);
  };
  try {
    finishByResign(manager, room, 'w');
  } finally {
    ratings.addExp = origAddExp;
    ratings.addPoints = origAddPoints;
  }
  const pb = ratings.profile(bId);
  const pw = ratings.profile(wId);
  assert.strictEqual(pb.games, 1);
  assert.strictEqual(pw.games, 1);
  assert.strictEqual(pb.exp, 1);
  assert.strictEqual(pw.exp, 1);
  assert.strictEqual(pb.points, 0);
  assert.strictEqual(pw.points, 1, '单边 addPoints 异常不得吞掉另一方的积分');
  const disk = storage.readJson('ratings.json', {});
  assert.strictEqual(disk[wId].points, 1, '另一方积分应已落盘');
  assert.strictEqual(disk[wId].exp, 1);
  assert.strictEqual(disk[bId].exp, 1);
});

test('中途异常：段位结算在任一方抛错时，双方 ELO/战绩/段位/分时评均不半结算', (t) => {
  for (const throwOn of [1, 2]) {
    const { manager, cleanup } = freshManager();
    const aId = `half${throwOn}_a`;
    const bId = `half${throwOn}_b`;
    // 先各下 9 局，让本局成为第 10 局（会触发定级写段位字段/历史），更能暴露“先改一半”的污染
    for (let i = 0; i < 9; i += 1) {
      ratings.applyGameResult(aId, bId, 'b', { timeControl: '10:00' });
    }
    ratings.flush();
    const beforeA = ratingSnapshot(aId);
    const beforeB = ratingSnapshot(bId);
    assert.strictEqual(beforeA.games, 9);

    const room = openRoom(manager, aId, bId);
    const origSettle = ranks.settle;
    let calls = 0;
    ranks.settle = function settleThrowsForOne(entry, opts) {
      calls += 1;
      if (calls === throwOn) throw new Error('injected rank settle failure');
      return origSettle.call(ranks, entry, opts);
    };
    try {
      finishByResign(manager, room, 'w');
    } finally {
      cleanup();
      ranks.settle = origSettle;
    }

    const afterA = ratingSnapshot(aId);
    const afterB = ratingSnapshot(bId);
    // ELO/战绩/段位/历史/分时评：双方都必须保持赛前状态（不能一方改了、另一方没改）
    for (const [before, after, label] of [[beforeA, afterA, 'A'], [beforeB, afterB, 'B']]) {
      assert.strictEqual(after.rating, before.rating, `${label} rating 不应半结算`);
      assert.strictEqual(after.games, before.games, `${label} games 不应半结算`);
      assert.strictEqual(after.wins, before.wins, `${label} wins 不应半结算`);
      assert.strictEqual(after.losses, before.losses, `${label} losses 不应半结算`);
      assert.strictEqual(after.rankKey, before.rankKey, `${label} rankKey 不应半结算`);
      assert.strictEqual(after.rankProvisional, before.rankProvisional);
      assert.strictEqual(after.rankHistory, before.rankHistory, `${label} rankHistory 不应半结算`);
      assert.strictEqual(after.historyLen, before.historyLen, `${label} ELO history 不应半结算`);
      assert.strictEqual(after.categoryGames, before.categoryGames, `${label} 分时评不应半结算`);
      assert.strictEqual(after.categoryRating, before.categoryRating);
      // 经验/积分是独立副作用：ELO 失败不阻断它们
      assert.strictEqual(after.exp, before.exp + 1, `${label} 经验应独立到账`);
      assert.strictEqual(after.points, before.points + 1, `${label} 积分应独立到账`);
    }
    assert.strictEqual(calls, throwOn, '段位结算确实在目标调用处失败');
    // 磁盘同样不能留下半结算：ELO/段位与内存一致，奖励已落盘
    const diskA = diskRecord(aId);
    const diskB = diskRecord(bId);
    assert.strictEqual(diskA.rating, beforeA.rating);
    assert.strictEqual(diskA.games, beforeA.games);
    assert.strictEqual(diskB.rating, beforeB.rating);
    assert.strictEqual(diskB.games, beforeB.games);
    assert.strictEqual(diskA.rankKey || null, beforeA.rankKey, 'A 的定级结果不应落盘');
    assert.strictEqual(diskA.rankHistory ? diskA.rankHistory.length : 0, beforeA.rankHistory);
    assert.strictEqual(diskA.exp, beforeA.exp + 1);
    assert.strictEqual(diskB.exp, beforeB.exp + 1);
    assert.strictEqual(diskA.points, beforeA.points + 1);
  }
});

test('写失败：结算整批回滚（内存/磁盘都不污染），恢复后下一局只计一次', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'pf_a', 'pf_b');
  const bId = room.players.b.playerId;
  const wId = room.players.w.playerId;

  failRatingsWrites = 1000;
  try {
    finishByResign(manager, room, 'w');
  } finally {
    failRatingsWrites = 0;
  }

  // 内存：ELO/经验/积分/段位一概保持赛前状态，不能“写失败但内存已改”
  for (const id of [bId, wId]) {
    const p = ratings.profile(id);
    assert.strictEqual(p.rating, 1500, `${id} 内存 rating 不应污染`);
    assert.strictEqual(p.games, 0, `${id} 内存 games 不应污染`);
    assert.strictEqual(p.exp, 0, `${id} 内存 exp 不应污染`);
    assert.strictEqual(p.points, 0, `${id} 内存 points 不应污染`);
    assert.strictEqual(p.rank.provisional, true);
    assert.strictEqual(p.history.length, 0);
  }
  assert.strictEqual(room.rankChanges, null, '未落盘时不得下发升段/定级结果');
  // 磁盘：不能有半结算记录
  for (const id of [bId, wId]) assert.strictEqual(diskRecord(id), undefined, `${id} 不应写入半结算记录`);

  // 恢复写入后重赛：新局只计一次（失败那局已被完整回滚，不会在后续写入时被顺带落盘）
  assert.strictEqual(ratings.flush(), true, '写入恢复后 flush 应成功');
  assert.ok(manager.rematch(room.players.b.clientId).ok);
  assert.ok(manager.rematch(room.players.w.clientId).ok);
  assert.strictEqual(room.status, 'PLAYING');
  finishByResign(manager, room, 'w');

  for (const id of [bId, wId]) {
    const p = ratings.profile(id);
    assert.strictEqual(p.games, 1, `${id} 只应计入恢复后的那一局`);
    assert.strictEqual(p.exp, 1, `${id} 只应计入恢复后的那一局经验`);
    assert.strictEqual(p.points, 1, `${id} 只应计入恢复后的那一局积分`);
    assert.strictEqual(p.history.length, 1);
    assert.ok(p.rating !== 1500);
    // 磁盘与内存一致，且是单局结果（零和）
    const d = diskRecord(id);
    assert.ok(d, `${id} 应已落盘`);
    assert.strictEqual(d.games, 1);
    assert.strictEqual(d.exp, 1);
    assert.strictEqual(d.points, 1);
    assert.strictEqual(d.rating, p.rating);
  }
  const db = ratings.getCache();
  assert.strictEqual(db[bId].rating + db[wId].rating, 3000, '零和：双方 ELO 之和保持 3000');
});

test('不计分对局：只加经验/积分，不结算 ELO/段位；重赛同样只计一次', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  const room = openRoom(manager, 'unrated_a', 'unrated_b', {
    opts: { isPrivate: true }, password: 'pass1234',
  });
  assert.strictEqual(room.rated, false);
  finishByResign(manager, room, 'w');
  for (const id of ['unrated_a', 'unrated_b']) {
    const p = ratingSnapshot(id);
    assert.strictEqual(p.rating, 1500, '不计分不应改 ELO');
    assert.strictEqual(p.games, 0);
    assert.strictEqual(p.rankProvisional, true);
    assert.strictEqual(p.exp, 1, '不计分仍加经验');
    assert.strictEqual(p.points, 1, '不计分仍加积分');
    assert.strictEqual(diskRecord(id).rating, 1500);
  }
  assert.strictEqual(room.rankChanges, null, '不计分不应产生段位结算结果');

  assert.ok(manager.rematch(room.players.b.clientId).ok);
  assert.ok(manager.rematch(room.players.w.clientId).ok);
  finishByResign(manager, room, 'w');
  for (const id of ['unrated_a', 'unrated_b']) {
    const p = ratingSnapshot(id);
    assert.strictEqual(p.rating, 1500);
    assert.strictEqual(p.games, 0);
    assert.strictEqual(p.exp, 2);
    assert.strictEqual(p.points, 2);
    assert.strictEqual(storage.listSummaries({ playerId: id }).length, 2);
  }
});

test('公开 API 契约：flush 返回布尔值；写失败不清坏内存；恢复后 flush 可重试成功', () => {
  ratings.removePlayer('flush_a');
  ratings.resetPlayer('flush_a');
  ratings.addPoints('flush_a', 1);
  assert.strictEqual(ratings.flush(), true, '正常落盘 flush 应返回 true');
  assert.strictEqual(storage.readJson('ratings.json', {}).flush_a.points, 1);

  failRatingsWrites = 1;
  let ok;
  try {
    ok = ratings.flush();
  } finally {
    failRatingsWrites = 0;
  }
  assert.strictEqual(ok, false, '写失败时 flush 应返回 false');
  // 失败不误清内存：已有记录仍可读、不被重置
  assert.strictEqual(ratings.getCache().flush_a.points, 1);
  assert.strictEqual(ratings.profile('flush_a').points, 1);
  assert.strictEqual(storage.readJson('ratings.json', {}).flush_a.points, 1, '失败不应破坏先前已落盘的数据');

  // 写恢复后重试成功
  assert.strictEqual(ratings.flush(), true);
});

test('公开 API 契约：applyGameResult 写失败回滚且返回失败；addExp/addPoints 写失败同样回滚', () => {
  ratings.removePlayer('unit_a');
  ratings.removePlayer('unit_b');

  failRatingsWrites = 3; // 足够覆盖本次结算的整批写入
  let res;
  try {
    res = ratings.applyGameResult('unit_a', 'unit_b', 'b', { timeControl: '10:00' });
  } finally {
    failRatingsWrites = 0;
  }
  assert.ok(res && res.ok === false, '落盘失败应返回 ok:false');
  assert.strictEqual(ratings.getCache().unit_a, undefined, '写失败不得在内存留下 A 的记录');
  assert.strictEqual(ratings.getCache().unit_b, undefined, '写失败不得在内存留下 B 的记录');
  assert.strictEqual(diskRecord('unit_a'), undefined);
  assert.strictEqual(diskRecord('unit_b'), undefined);

  // 写恢复后重试：从原始 1500 正常结算（没有残留半结算）
  const ok = ratings.applyGameResult('unit_a', 'unit_b', 'b', { timeControl: '10:00' });
  assert.ok(ok && ok.ranks && ok.ranks.b && ok.ranks.w, '重试应成功返回段位结果');
  assert.strictEqual(ratings.profile('unit_a').games, 1);
  assert.strictEqual(ratings.profile('unit_a').rating, 1500 + ok.deltaA);
  assert.strictEqual(ratings.profile('unit_b').rating, 1500 + ok.deltaB);
  assert.strictEqual(diskRecord('unit_a').rating, 1500 + ok.deltaA);

  // addExp / addPoints 写失败：返回失败并回滚内存
  ratings.resetPlayer('unit_a');
  ratings.flush();
  failRatingsWrites = 1;
  let expRes;
  try { expRes = ratings.addExp('unit_a', 1, 'game'); } finally { failRatingsWrites = 0; }
  assert.strictEqual(expRes.ok, false);
  assert.strictEqual(ratings.profile('unit_a').exp, 0, '经验写失败不应留在内存');
  assert.strictEqual(diskRecord('unit_a').exp, 0);

  failRatingsWrites = 1;
  let ptsRes;
  try { ptsRes = ratings.addPoints('unit_a', 1); } finally { failRatingsWrites = 0; }
  assert.strictEqual(ptsRes.ok, false);
  assert.strictEqual(ratings.profile('unit_a').points, 0, '积分写失败不应留在内存');
  assert.strictEqual(diskRecord('unit_a').points, 0);
});

test('调用方持有的评级记录引用在常规改动与终局结算中保持有效（失败时原地回滚）', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  ratings.removePlayer('ref_a');
  ratings.removePlayer('ref_b');
  assert.ok(ratings.adminSetPlayer('ref_a', {}).ok);
  assert.ok(ratings.adminSetPlayer('ref_b', {}).ok);
  ratings.flush();
  const refA = ratings.getCache().ref_a;
  const refB = ratings.getCache().ref_b;
  assert.ok(refA && refB);

  // 常规改动：原地更新同一记录对象
  assert.ok(ratings.addExp('ref_a', 1, 'game').ok);
  assert.strictEqual(ratings.getCache().ref_a, refA, 'addExp 不应替换记录对象');
  assert.strictEqual(refA.exp, 1);
  assert.ok(ratings.addPoints('ref_a', 1).ok);
  assert.strictEqual(ratings.getCache().ref_a, refA);
  assert.strictEqual(refA.points, 1);
  ratings.flush(); // 清掉去抖窗口，确保后续结算记录独立

  // 终局结算：ELO/经验/积分仍写在同一对象上，调用方旧引用读到最新值
  const room = openRoom(manager, 'ref_a', 'ref_b');
  finishByResign(manager, room, 'w');
  assert.strictEqual(ratings.getCache().ref_a, refA, '终局结算不应替换记录对象');
  assert.strictEqual(ratings.getCache().ref_b, refB, '终局结算不应替换记录对象');
  assert.strictEqual(refA.games, 1);
  assert.strictEqual(refA.exp, 2);
  assert.strictEqual(refA.points, 2);
  assert.ok(refA.rating !== 1500);
  assert.ok(refB.games === 1 && refB.exp === 1 && refB.points === 1);

  // 写失败回滚：仍恢复同一对象，不留下改了一半的字段
  const beforeA = ratingSnapshot('ref_a');
  const beforeB = ratingSnapshot('ref_b');
  assert.ok(manager.rematch(room.players.b.clientId).ok);
  assert.ok(manager.rematch(room.players.w.clientId).ok);
  failRatingsWrites = 1000;
  try {
    finishByResign(manager, room, 'w');
  } finally {
    failRatingsWrites = 0;
  }
  assert.strictEqual(ratings.getCache().ref_a, refA, '回滚后仍是同一记录对象');
  assert.strictEqual(ratings.getCache().ref_b, refB, '回滚后仍是同一记录对象');
  assert.deepStrictEqual(ratingSnapshot('ref_a'), beforeA);
  assert.deepStrictEqual(ratingSnapshot('ref_b'), beforeB);
});

test('非终局高频改动保留去抖合并写：窗口内多次 addPoints 只在前沿与 flush 各写一次', () => {
  ratings.removePlayer('coalesce_a');
  ratings.flush();
  const before = ratingsWriteCount;
  const r1 = ratings.addPoints('coalesce_a', 1); // 前沿写（窗口第一次）
  const r2 = ratings.addPoints('coalesce_a', 2); // 窗口内第二次：合并，不立即写
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(ratings.getCache().coalesce_a.points, 3);
  assert.strictEqual(ratingsWriteCount - before, 1, '窗口内后续改动应合并，而不是每次整表写');
  assert.strictEqual(ratings.flush(), true);
  assert.strictEqual(ratingsWriteCount - before, 2, '前沿写 + flush 共两次写入');
  assert.strictEqual(diskRecord('coalesce_a').points, 3);
});

test('终局写失败不误伤去抖窗口内尚未落盘的非终局改动，且该改动之后仍可恢复落盘', (t) => {
  const { manager, cleanup } = freshManager();
  t.after(cleanup);
  ratings.removePlayer('mix_a');
  ratings.removePlayer('mix_b');
  assert.ok(ratings.adminSetPlayer('mix_a', {}).ok);
  assert.ok(ratings.adminSetPlayer('mix_b', {}).ok);
  ratings.flush();
  const room = openRoom(manager, 'mix_a', 'mix_b');

  // 制造去抖窗口：第一次 addPoints 前沿写已落盘，第二次合并待写（内存 6、磁盘 5）
  assert.ok(ratings.addPoints('mix_a', 5).ok); // 前沿写 -> 磁盘 5，开窗口
  assert.ok(ratings.addPoints('mix_a', 1).ok); // 窗口内 -> pending，磁盘仍 5，内存 6
  assert.strictEqual(ratings.profile('mix_a').points, 6);
  assert.strictEqual(diskRecord('mix_a').points, 5);

  // 终局强制提交失败：只回滚本局结算，不吞掉更早已成功接受的非终局改动
  failRatingsWrites = 1000;
  try {
    finishByResign(manager, room, 'w');
  } finally {
    failRatingsWrites = 0;
  }
  const pa = ratings.profile('mix_a');
  const pb = ratings.profile('mix_b');
  assert.strictEqual(pa.games, 0, '本局 ELO 未落盘');
  assert.strictEqual(pa.exp, 0, '本局经验未落盘');
  assert.strictEqual(pa.points, 6, '既有待写积分仍在内存');
  assert.strictEqual(pb.games, 0);
  assert.strictEqual(pb.points, 0);
  assert.strictEqual(diskRecord('mix_a').games, 0);
  assert.strictEqual(diskRecord('mix_a').points, 5);
  assert.ok(ratings.flush());
  assert.strictEqual(diskRecord('mix_a').points, 6, '恢复后既有积分待写可落盘');
  assert.strictEqual(diskRecord('mix_a').games, 0, '失败局的 ELO 不应被顺带写盘');
  assert.strictEqual(diskRecord('mix_b').games, 0);
  assert.strictEqual(diskRecord('mix_b').points, 0);
});

test('写盘抛异常（非返回 false）同样隔离：终局回滚且不影响棋谱/广播', (t) => {
  const { manager, messages, cleanup } = freshManager();
  t.after(cleanup);
  ratings.removePlayer('throw_a');
  ratings.removePlayer('throw_b');
  assert.ok(ratings.adminSetPlayer('throw_a', {}).ok);
  assert.ok(ratings.adminSetPlayer('throw_b', {}).ok);
  ratings.flush();
  const room = openRoom(manager, 'throw_a', 'throw_b');
  const beforeA = ratingSnapshot('throw_a');
  const beforeB = ratingSnapshot('throw_b');

  throwRatingsWrites = 1000;
  try {
    // 写盘抛异常时应被 _writeNow 兜住，不冒泡打断 _checkGameOver / _finalize
    assert.doesNotThrow(() => finishByResign(manager, room, 'w'));
  } finally {
    throwRatingsWrites = 0;
  }
  assert.deepStrictEqual(ratingSnapshot('throw_a'), beforeA, '抛异常时不应半结算');
  assert.deepStrictEqual(ratingSnapshot('throw_b'), beforeB, '抛异常时不应半结算');
  assert.strictEqual(room.rankChanges, null);
  assert.ok(room.recordId, '棋谱保存是独立副作用，不应被评级写异常阻断');
  assert.ok(messages.some((m) => m.payload && m.payload.type === 'game_over'), '终局广播仍应发出');
  assert.ok(ratings.flush(), '写恢复后 flush 正常');
});

test('flush 失败不丢去抖窗口内待落盘改动，恢复后重试可写全量', () => {
  ratings.removePlayer('retry_a');
  ratings.flush();
  assert.ok(ratings.addPoints('retry_a', 1).ok); // 前沿写 -> 磁盘 1
  assert.ok(ratings.addPoints('retry_a', 2).ok); // 窗口内 -> pending，内存 3，磁盘仍 1
  assert.strictEqual(diskRecord('retry_a').points, 1);
  failRatingsWrites = 1;
  try {
    assert.strictEqual(ratings.flush(), false, '写失败 flush 应返回 false');
  } finally {
    failRatingsWrites = 0;
  }
  assert.strictEqual(ratings.getCache().retry_a.points, 3, '失败不清内存中的待写改动');
  assert.strictEqual(ratings.profile('retry_a').points, 3);
  assert.strictEqual(diskRecord('retry_a').points, 1, '失败不破坏上次已落盘值');
  assert.strictEqual(ratings.flush(), true, '恢复后 flush 成功');
  assert.strictEqual(diskRecord('retry_a').points, 3, '待写改动恢复后完整落盘');
});

test('applyGameResult 拒绝同 ID 结算：返回失败且不新建/不改动该玩家记录与磁盘', () => {
  // ① 该 ID 尚无评级记录：拒绝后不得创建空记录
  ratings.removePlayer('self_new');
  const fresh = ratings.applyGameResult('self_new', 'self_new', 'b', { timeControl: '10:00' });
  assert.strictEqual(fresh.ok, false);
  assert.strictEqual(fresh.code, 'INVALID_PLAYER');
  assert.strictEqual(ratings.getCache().self_new, undefined);
  assert.strictEqual(diskRecord('self_new'), undefined);

  // ② 该 ID 已有记录：拒绝后内存/磁盘完全不变（ELO、局数、历史、段位历史、分时评都不动）
  ratings.removePlayer('self_old');
  assert.ok(ratings.adminSetPlayer('self_old', { rating: 1610 }).ok);
  ratings.flush();
  const before = ratingSnapshot('self_old');
  const beforeRef = ratings.getCache().self_old;
  const rejected = ratings.applyGameResult('self_old', 'self_old', 'b', { timeControl: '10:00' });
  assert.strictEqual(rejected.ok, false);
  assert.strictEqual(rejected.code, 'INVALID_PLAYER');
  assert.strictEqual(ratings.getCache().self_old, beforeRef, '拒绝时不得替换记录对象');
  assert.deepStrictEqual(ratingSnapshot('self_old'), before);
  assert.strictEqual(diskRecord('self_old').rating, 1610);
  assert.strictEqual(diskRecord('self_old').games, 0);
  assert.strictEqual(diskRecord('self_old').history.length, 0);
});
