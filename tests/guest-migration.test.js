'use strict';

/**
 * 注册落盘 / 游客资料迁移 / 昵称扣积分的失败保护回归（task-8）
 *
 * 全部使用隔离的临时 DATA_DIR、测试身份与测试密码，不触碰真实数据/密钥。
 * 写失败注入：在 storage.writeJson / storage.putRecord 上按 key/时机返回 false 或抛异常，
 * 验证 SQLite 同步事务能整批回滚、不误报成功、不丢未落盘评级、不误删游客会话。
 */

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-migrate-'));
process.env.DATA_DIR = DATA_DIR;

// ⚠️ 先包住 storage 的写入函数再加载业务模块：业务模块运行期都经 storage.writeJson/putRecord
// 调用，因此这里能按 key 注入失败且不影响正常路径。
const storage = require('../src/storage');
const realWriteJson = storage.writeJson.bind(storage);
const realPutRecord = storage.putRecord.bind(storage);

let writeHook = null; // (name, data) => false（失败）/ Error（抛出）/ undefined（放行）
storage.writeJson = function writeJsonWithHook(name, data) {
  if (writeHook) {
    const verdict = writeHook(String(name), data);
    if (verdict === false) return false;
    if (verdict instanceof Error) throw verdict;
  }
  return realWriteJson(name, data);
};
let putRecordHook = null; // (rec) => false/Error/undefined
storage.putRecord = function putRecordWithHook(rec) {
  if (putRecordHook) {
    const verdict = putRecordHook(rec);
    if (verdict === false) throw new Error('injected putRecord failure');
    if (verdict instanceof Error) throw verdict;
  }
  return realPutRecord(rec);
};

const auth = require('../src/auth');
const ratings = require('../src/ratings');
const accounts = require('../src/accounts');

after(() => {
  try { ratings.flush(); } catch (_) { /* ignore */ }
  try { storage._getDb().close(); } catch (_) { /* ignore */ }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

function withWriteHook(hook, fn) {
  const prev = writeHook;
  writeHook = hook;
  try { return fn(); } finally { writeHook = prev; }
}
function withPutRecordHook(hook, fn) {
  const prev = putRecordHook;
  putRecordHook = hook;
  try { return fn(); } finally { putRecordHook = prev; }
}

/**
 * 注入 SQLite COMMIT 失败：在真实事务里执行完回调的全部 SQL 写入后抛错，
 * 让 better-sqlite3 回滚磁盘，同时模拟“扣分/写入已成功、提交阶段才失败”的窗口。
 */
function withCommitFailure(fn) {
  const realGetDb = storage._getDb;
  storage._getDb = function getDbForCommitFailure() {
    const realDb = realGetDb.call(storage);
    return {
      transaction: (txFn) => () => realDb.transaction(() => {
        txFn();
        throw new Error('injected sqlite commit failure');
      })(),
    };
  };
  try { return fn(); } finally { storage._getDb = realGetDb; }
}

/** 24 位 hex 测试 id（如 'a1'.repeat(12)） */
function hexId(prefix, n = 12) {
  return String(prefix).repeat(n);
}

/** 生成并写入一个带持有证明的游客会话 */
function seedGuest(guestId, { name = '游客甲', key = 'a'.repeat(64) } = {}) {
  const saved = auth.saveSession({
    id: guestId, name, createdAt: Date.now() - 60_000, lastSeen: Date.now(), secret: key,
  });
  assert.strictEqual(saved, true, '测试准备：写入游客会话失败');
  return key;
}

/** 通过公开 API 建一条游客评级记录（rating/games/points 可控） */
function seedRating(playerId, { rating = 1500, points = 0 } = {}) {
  const created = ratings.adminSetPlayer(playerId, { rating });
  assert.ok(created.ok, '测试准备：创建评级记录失败');
  if (points > 0) assert.ok(ratings.addPoints(playerId, points).ok);
  assert.strictEqual(ratings.flush(), true);
}

/** 直接写入一张游客棋谱 */
function seedRecord(recordId, guestId, otherId = hexId('c1')) {
  realPutRecord({
    id: recordId,
    playerIds: { b: guestId, w: otherId },
    names: ['游客甲', '对手乙'],
    result: 'b',
    resultDetail: '投了',
    winnerId: guestId,
    moves: ['7g7f', '3c3d'],
    createdAt: Date.now(),
    visibility: 'private',
    timeControl: '10:00',
    rated: true,
  });
}

function accountsDisk() { return storage.readJson('accounts.json', {}) || {}; }
function ratingsDisk() { return storage.readJson('ratings.json', {}) || {}; }

/** 断言某游客的资料仍完整留在游客身份上（未被迁移/删除） */
function assertGuestIntact(guestId, { rating, points, diskPoints = points, recordId } = {}) {
  const session = auth.getSessionRaw(guestId);
  assert.ok(session, '游客会话应保留');
  assert.strictEqual(auth.isTombstoned(guestId), false, '游客 id 不应被墓碑撤销');
  if (rating !== undefined || points !== undefined) {
    const p = ratings.profile(guestId);
    if (rating !== undefined) assert.strictEqual(p.rating, rating);
    if (points !== undefined) assert.strictEqual(p.points, points);
    const d = ratingsDisk()[guestId];
    assert.ok(d, '游客评级应仍在磁盘上');
    if (diskPoints !== undefined) assert.strictEqual(d.points, diskPoints);
  }
  if (recordId) {
    const rec = storage.getRecordById(recordId);
    assert.ok(rec, '游客棋谱应保留');
    assert.ok(rec.playerIds.b === guestId || rec.playerIds.w === guestId, '棋谱仍应指向游客');
  }
}

test('正常注册（无游客）：账号与账号会话落盘，返回成功，令牌可校验', () => {
  const r = accounts.register('normal_user', 'password123');
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.migrated, false);
  assert.strictEqual(r.migrationSkipped, null);
  const id = r.account.id;
  assert.ok(accounts.getAccount(id));
  assert.strictEqual(accountsDisk()[id].username, 'normal_user');
  const sess = auth.getSessionRaw(id);
  assert.ok(sess && sess.isAccount === true);
  assert.strictEqual(sess.name, 'normal_user');
  assert.strictEqual(sess.secret, undefined);
  assert.strictEqual(accounts.verifyToken(accounts.issueToken(id)), id);
  assert.strictEqual(accounts.verifyPassword('password123', accountsDisk()[id].salt, accountsDisk()[id].passHash, accountsDisk()[id].hashAlg), true);
});

test('正常游客升级：评级/棋谱/会话完整迁移到新账号，游客会话删除并写墓碑', () => {
  const guestId = hexId('b1');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1720, points: 4 });
  seedRecord('mig_rec_ok', guestId);

  const r = accounts.register('mig_ok_user', 'password123', guestId, key);
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.migrated, true);
  assert.strictEqual(r.migrationSkipped, null);
  const id = r.account.id;

  // 评级：内存与磁盘都从 guest 移到 account
  const p = ratings.profile(id);
  assert.strictEqual(p.rating, 1720);
  assert.strictEqual(p.points, 4);
  assert.strictEqual(ratings.getCache()[guestId], undefined, '内存缓存不应残留游客评级');
  const rd = ratingsDisk();
  assert.ok(rd[id] && rd[id].rating === 1720 && rd[id].points === 4);
  assert.strictEqual(rd[guestId], undefined);
  // 棋谱归属已改
  const rec = storage.getRecordById('mig_rec_ok');
  assert.strictEqual(rec.playerIds.b, id);
  assert.strictEqual(rec.winnerId, id);
  assert.strictEqual(storage.listSummaries({ playerId: id }).length, 1);
  // 会话：账号会话存在且无游客 secret；旧游客会话删除并写墓碑
  assert.ok(auth.isTombstoned(guestId));
  assert.strictEqual(auth.getSessionRaw(guestId), null);
  const accSess = auth.getSessionRaw(id);
  assert.ok(accSess && accSess.isAccount === true);
  assert.strictEqual(accSess.secret, undefined);
  assert.strictEqual(accSess.name, 'mig_ok_user');
  // 账号落盘
  assert.strictEqual(accountsDisk()[id].username, 'mig_ok_user');
});

test('账号表写失败：注册不报成功、不建账号/账号会话，游客资料原样保留，恢复后可重试', () => {
  const guestId = hexId('d1');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1688, points: 3 });
  seedRecord('mig_rec_accfail', guestId);

  const r = withWriteHook(
    (name) => (name === 'accounts.json' ? false : undefined),
    () => accounts.register('acct_fail_user', 'password123', guestId, key),
  );
  assert.strictEqual(r.ok, false, '账号表落盘失败必须返回失败');
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.strictEqual(r.token, undefined);
  assert.ok(!accounts.listAccounts().some((a) => a.username === 'acct_fail_user'));
  assert.ok(!Object.values(accountsDisk()).some((a) => a.username === 'acct_fail_user'));
  assert.ok(!auth.listSessions().some((s) => s.name === 'acct_fail_user'), '失败不应留下账号会话');
  // 游客数据与凭证完整，可重试
  assertGuestIntact(guestId, { rating: 1688, points: 3, recordId: 'mig_rec_accfail' });
  assert.ok(ratings.getCache()[guestId], '失败不应清空评级内存缓存');

  const retry = accounts.register('acct_fail_user', 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(retry.migrated, true);
  assert.strictEqual(ratings.profile(retry.account.id).rating, 1688);
  assert.strictEqual(ratings.profile(retry.account.id).points, 3);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
});

test('迁移前 flush 失败：注册失败、不误清评级缓存，游客会话/资料保留，恢复后重试完整迁移', () => {
  const guestId = hexId('e1');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1730, points: 4 });
  // 制造去抖窗口内的未落盘改动：内存 6 分、磁盘 5 分
  assert.ok(ratings.addPoints(guestId, 1).ok);
  assert.ok(ratings.addPoints(guestId, 1).ok);
  assert.strictEqual(ratings.profile(guestId).points, 6);
  assert.strictEqual(ratingsDisk()[guestId].points, 5);

  const r = withWriteHook(
    (name) => (name === 'ratings.json' ? new Error('injected ratings flush failure') : undefined),
    () => accounts.register('flush_fail_user', 'password123', guestId, key),
  );
  assert.strictEqual(r.ok, false, 'flush 失败时注册必须失败');
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === 'flush_fail_user'));
  assert.ok(!Object.values(accountsDisk()).some((a) => a.username === 'flush_fail_user'));
  // 不误清缓存：内存里 6 分仍在；不误删游客会话；不写墓碑；磁盘未被迁移改动
  assert.strictEqual(ratings.profile(guestId).points, 6, '失败不得用磁盘旧值刷新/清空内存缓存');
  assert.strictEqual(ratings.getCache()[guestId].points, 6);
  assertGuestIntact(guestId, { rating: 1730, points: 6, diskPoints: 5 });
  assert.ok(!auth.isTombstoned(guestId));

  // 恢复后重试：先 flush 未落盘积分，再迁移到新账号
  const retry = accounts.register('flush_fail_user', 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(retry.migrated, true);
  const id = retry.account.id;
  assert.strictEqual(ratings.profile(id).rating, 1730);
  assert.strictEqual(ratings.profile(id).points, 6, 'pending 积分应随重试一起迁移');
  assert.strictEqual(ratingsDisk()[id].points, 6);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
  assert.ok(auth.isTombstoned(guestId));
});

test('迁移中评级写失败：整批回滚，不建账号、不删游客、不产生半迁移', () => {
  const guestId = hexId('f1');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1690, points: 2 });
  seedRecord('mig_rec_ratefail', guestId);

  // 第 1 次 ratings.json 写 = 迁移前 flush（成功）；第 2 次 = 迁移写入（失败）
  let ratingsWrites = 0;
  const r = withWriteHook((name) => {
    if (name !== 'ratings.json') return undefined;
    ratingsWrites += 1;
    return ratingsWrites === 2 ? false : undefined;
  }, () => accounts.register('rate_fail_user', 'password123', guestId, key));

  assert.strictEqual(ratingsWrites, 2, '应先 flush 成功再尝试迁移写');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === 'rate_fail_user'));
  assert.ok(!auth.listSessions().some((s) => s.name === 'rate_fail_user'));
  // 事务回滚：评级仍在游客名下（内存/磁盘）；棋谱未改；游客会话未删
  assert.strictEqual(ratings.profile(guestId).rating, 1690);
  assert.strictEqual(ratings.profile(guestId).points, 2);
  assertGuestIntact(guestId, { rating: 1690, points: 2, recordId: 'mig_rec_ratefail' });
  assert.strictEqual(ratingsDisk()[guestId].rating, 1690);
  assert.ok(!auth.isTombstoned(guestId));

  // 恢复后重试成功
  const retry = accounts.register('rate_fail_user', 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(ratings.profile(retry.account.id).rating, 1690);
  assert.strictEqual(storage.getRecordById('mig_rec_ratefail').playerIds.b, retry.account.id);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
});

test('迁移中棋谱写失败：已改的评级与账号随事务回滚，游客会话/资料完整保留', () => {
  const guestId = hexId('91');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1711, points: 1 });
  seedRecord('mig_rec_recfail', guestId);

  const r = withPutRecordHook(
    () => new Error('injected record write failure'),
    () => accounts.register('rec_fail_user', 'password123', guestId, key),
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === 'rec_fail_user'));
  assert.ok(!Object.values(accountsDisk()).some((a) => a.username === 'rec_fail_user'));
  // 评级迁移写入发生在棋谱之前，但事务回滚后磁盘仍回游客名下
  assert.strictEqual(ratingsDisk()[guestId].rating, 1711, '事务回滚必须撤销已执行的评级迁移写');
  assert.strictEqual(ratingsDisk()[guestId].points, 1);
  assertGuestIntact(guestId, { rating: 1711, points: 1, recordId: 'mig_rec_recfail' });
  assert.ok(!auth.isTombstoned(guestId));
  assert.ok(!auth.listSessions().some((s) => s.name === 'rec_fail_user'));

  // 恢复后重试
  const retry = accounts.register('rec_fail_user', 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(ratings.profile(retry.account.id).points, 1);
  assert.strictEqual(storage.getRecordById('mig_rec_recfail').playerIds.b, retry.account.id);
});

test('迁移中账号会话写失败：不删游客会话、不留半迁移，重试可成功', () => {
  const guestId = hexId('a2');
  const key = seedGuest(guestId);
  seedRating(guestId, { rating: 1655, points: 0 });
  seedRecord('mig_rec_sessfail', guestId);
  const username = 'sess_fail_user';

  // 只让“账号会话”的写入失败（游客会话写入/删除仍放行）
  const r = withWriteHook((name, data) => {
    if (name.startsWith('sessions/') && data && data.id !== guestId) return false;
    return undefined;
  }, () => accounts.register(username, 'password123', guestId, key));

  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === username));
  assertGuestIntact(guestId, { rating: 1655, points: 0, recordId: 'mig_rec_sessfail' });
  assert.ok(!auth.isTombstoned(guestId), '失败时不得删除游客会话/写墓碑');
  assert.strictEqual(ratingsDisk()[guestId].rating, 1655);
  assert.ok(!Object.values(auth.listSessions()).some((s) => s.name === username));

  // 恢复后重试
  const retry = accounts.register(username, 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(ratings.profile(retry.account.id).rating, 1655);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
});

test('迁移成功但最终账号会话改名写失败：迁移+账号整体回滚，游客会话与数据恢复原样', () => {
  const guestId = hexId('b3');
  const key = seedGuest(guestId, { name: '游客原名' });
  seedRating(guestId, { rating: 1702, points: 5 });
  seedRecord('mig_rec_finalsess', guestId);
  const username = 'final_sess_user';

  // 迁移步骤抄游客会话（name=游客原名）放行；注册最后 markAccountSession(id, username) 写失败
  const r = withWriteHook((name, data) => {
    if (name.startsWith('sessions/') && data && data.id !== guestId && data.name === username) return false;
    return undefined;
  }, () => accounts.register(username, 'password123', guestId, key));

  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === username));
  assertGuestIntact(guestId, { rating: 1702, points: 5, recordId: 'mig_rec_finalsess' });
  assert.ok(!auth.isTombstoned(guestId), '整体回滚必须撤销游客会话删除/墓碑');
  assert.strictEqual(ratingsDisk()[guestId].rating, 1702);
  assert.ok(!Object.values(auth.listSessions()).some((s) => s.name === username));

  // 恢复后重试
  const retry = accounts.register(username, 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(retry.migrated, true);
  assert.strictEqual(ratings.profile(retry.account.id).points, 5);
  assert.strictEqual(storage.getRecordById('mig_rec_finalsess').playerIds.b, retry.account.id);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
});

test('正常跳过迁移：凭据不符或目标已是账号时仍成功注册，游客资料留在原身份', () => {
  // ① 迁移凭据不符（已绑定 secret 的游客会话 + 错误 key）
  const guestId = hexId('c4');
  const rightKey = seedGuest(guestId);
  seedRating(guestId, { rating: 1744, points: 2 });
  seedRecord('mig_rec_skipkey', guestId);
  const wrongKey = 'b'.repeat(64);
  assert.notStrictEqual(wrongKey, rightKey);

  const r1 = accounts.register('skip_key_user', 'password123', guestId, wrongKey);
  assert.strictEqual(r1.ok, true, '凭据不足应正常跳过迁移但仍注册成功');
  assert.strictEqual(r1.migrated, false);
  assert.strictEqual(r1.migrationSkipped, 'no_valid_key');
  assert.ok(accounts.getAccount(r1.account.id));
  assert.ok(auth.getSessionRaw(r1.account.id) && auth.getSessionRaw(r1.account.id).isAccount === true);
  // 游客数据/会话原样保留
  assertGuestIntact(guestId, { rating: 1744, points: 2, recordId: 'mig_rec_skipkey' });
  assert.ok(auth.getSessionRaw(guestId).secret, '游客 secret 不应被动过');
  assert.ok(!auth.isTombstoned(guestId));

  // ② 目标 guestId 已经是注册账号：拒绝迁移但注册仍成功
  const existing = r1.account.id;
  const r2 = accounts.register('skip_acct_user', 'password123', existing, 'c'.repeat(64));
  assert.strictEqual(r2.ok, true, '目标已是账号时应跳过迁移但仍注册成功');
  assert.strictEqual(r2.migrated, false);
  assert.strictEqual(r2.migrationSkipped, 'target_is_account');
  assert.ok(accounts.getAccount(r2.account.id));
  assert.ok(auth.getSessionRaw(r2.account.id) && auth.getSessionRaw(r2.account.id).isAccount === true);
  // 原账号会话/资料不受影响
  const existingSess = auth.getSessionRaw(existing);
  assert.ok(existingSess && existingSess.isAccount === true);
});

test('昵称扣分：成功后恰好扣 5 分且不可透支；失败不扣、管理员改名不扣分', () => {
  const reg = accounts.register('nick_user', 'password123');
  assert.strictEqual(reg.ok, true, reg.error);
  const id = reg.account.id;

  // 不足 5 分 → 拒绝且不扣
  assert.ok(ratings.addPoints(id, 4).ok);
  assert.strictEqual(ratings.flush(), true);
  // deductPoints 仅接受正整数：小数/字符串/0/负数一律拒绝且不扣分
  for (const bad of [5.5, 4.5, '4', 0, -5, NaN, Infinity]) {
    assert.strictEqual(ratings.deductPoints(id, bad).ok, false, `deductPoints(${String(bad)}) 应被拒绝`);
  }
  assert.strictEqual(ratings.profile(id).points, 4);
  let r = accounts.setNickname(id, '昵称甲');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /积分不足/);
  assert.strictEqual(accounts.getAccount(id).nickname, 'nick_user');
  assert.strictEqual(ratings.profile(id).points, 4);
  assert.strictEqual(auth.getSessionRaw(id).name, 'nick_user');
  assert.strictEqual(ratingsDisk()[id].points, 4);

  // 补到 5 分 → 成功改昵称并扣到 0（恰好 5 分，不允许透支）
  assert.ok(ratings.addPoints(id, 1).ok);
  assert.strictEqual(ratings.flush(), true);
  r = accounts.setNickname(id, '昵称乙');
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.nickname, '昵称乙');
  assert.strictEqual(r.points, 0);
  assert.strictEqual(accounts.getAccount(id).nickname, '昵称乙');
  assert.strictEqual(ratings.profile(id).points, 0);
  assert.strictEqual(ratingsDisk()[id].points, 0);
  assert.strictEqual(accountsDisk()[id].nickname, '昵称乙');
  assert.strictEqual(auth.getSessionRaw(id).name, '昵称乙');

  // 0 分再改名 → 拒绝，昵称与积分不动（不能无限免费改 / 不能透支）
  r = accounts.setNickname(id, '昵称丙');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /积分不足/);
  assert.strictEqual(accounts.getAccount(id).nickname, '昵称乙');
  assert.strictEqual(ratings.profile(id).points, 0);
  assert.strictEqual(auth.getSessionRaw(id).name, '昵称乙');

  // addPoints 保持加分语义：拒绝负值；deductPoints 拒绝非法值/余额不足且不扣
  assert.strictEqual(ratings.addPoints(id, -5).ok, false);
  assert.strictEqual(ratings.profile(id).points, 0);
  assert.strictEqual(ratings.deductPoints(id, 1).ok, false);
  assert.strictEqual(ratings.deductPoints(id, 0).ok, false);
  assert.strictEqual(ratings.deductPoints(id, -5).ok, false);
  assert.strictEqual(ratings.profile(id).points, 0);

  // 管理员改名不扣积分（哪怕 0 分也可改）
  assert.strictEqual(accounts.setNicknameAdmin(id, '管理名').ok, true);
  assert.strictEqual(accounts.getAccount(id).nickname, '管理名');
  assert.strictEqual(ratings.profile(id).points, 0);
});

test('昵称扣分持久化失败：账号/会话/积分任一写失败都整体失败，不扣分不改昵称，恢复可重试', () => {
  const reg = accounts.register('nickfail_user', 'password123');
  assert.strictEqual(reg.ok, true, reg.error);
  const id = reg.account.id;
  assert.ok(ratings.addPoints(id, 5).ok);
  assert.strictEqual(ratings.flush(), true);

  // ① 账号表写失败：不扣分、昵称不变
  let r = withWriteHook(
    (name) => (name === 'accounts.json' ? false : undefined),
    () => accounts.setNickname(id, '昵称一号'),
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.strictEqual(accounts.getAccount(id).nickname, 'nickfail_user');
  assert.strictEqual(ratings.profile(id).points, 5);
  assert.strictEqual(ratingsDisk()[id].points, 5);
  assert.strictEqual(accountsDisk()[id].nickname, 'nickfail_user');
  assert.strictEqual(auth.getSessionRaw(id).name, 'nickfail_user');

  // ② 会话写失败：账号昵称写随后回滚，积分不扣
  r = withWriteHook(
    (name) => (name === `sessions/${id}.json` ? false : undefined),
    () => accounts.setNickname(id, '昵称一号'),
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.strictEqual(accounts.getAccount(id).nickname, 'nickfail_user');
  assert.strictEqual(accountsDisk()[id].nickname, 'nickfail_user');
  assert.strictEqual(auth.getSessionRaw(id).name, 'nickfail_user');
  assert.strictEqual(ratings.profile(id).points, 5);
  assert.strictEqual(ratingsDisk()[id].points, 5);

  // ③ 积分扣减写失败：之前已写的账号昵称/会话随事务回滚，内存也恢复，不扣分
  r = withWriteHook(
    (name) => (name === 'ratings.json' ? false : undefined),
    () => accounts.setNickname(id, '昵称一号'),
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.strictEqual(accounts.getAccount(id).nickname, 'nickfail_user');
  assert.strictEqual(accountsDisk()[id].nickname, 'nickfail_user');
  assert.strictEqual(auth.getSessionRaw(id).name, 'nickfail_user');
  assert.strictEqual(ratings.profile(id).points, 5, '扣分写失败不得留在内存');
  assert.strictEqual(ratings.getCache()[id].points, 5);
  assert.strictEqual(ratingsDisk()[id].points, 5);

  // 写恢复后重试成功：只扣一次 5 分，昵称与会话一起生效
  r = accounts.setNickname(id, '昵称一号');
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.points, 0);
  assert.strictEqual(accounts.getAccount(id).nickname, '昵称一号');
  assert.strictEqual(accountsDisk()[id].nickname, '昵称一号');
  assert.strictEqual(auth.getSessionRaw(id).name, '昵称一号');
  assert.strictEqual(ratings.profile(id).points, 0);
  assert.strictEqual(ratingsDisk()[id].points, 0);
});

test('昵称扣分 COMMIT 失败：扣分已执行但提交失败时恢复内存积分与昵称，整体不生效，恢复后可重试', () => {
  const reg = accounts.register('commit_nick_user', 'password123');
  assert.strictEqual(reg.ok, true, reg.error);
  const id = reg.account.id;
  assert.ok(ratings.addPoints(id, 5).ok);
  assert.strictEqual(ratings.flush(), true);

  const r = withCommitFailure(() => accounts.setNickname(id, '提交失败昵称'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  // 内存：积分恢复为 5（不能“扣分已成功但提交失败”留下 0），昵称/会话恢复原值
  assert.strictEqual(ratings.profile(id).points, 5, 'COMMIT 失败必须恢复内存原积分');
  assert.strictEqual(ratings.getCache()[id].points, 5);
  assert.strictEqual(accounts.getAccount(id).nickname, 'commit_nick_user');
  assert.strictEqual(auth.getSessionRaw(id).name, 'commit_nick_user');
  // 磁盘：事务回滚，账号/评级/会话都保持旧值
  assert.strictEqual(ratingsDisk()[id].points, 5);
  assert.strictEqual(accountsDisk()[id].nickname, 'commit_nick_user');
  assert.strictEqual(auth.getSessionRaw(id).name, 'commit_nick_user');

  // 恢复后重试：只扣一次 5 分
  const retry = accounts.setNickname(id, '提交失败昵称');
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(retry.points, 0);
  assert.strictEqual(ratings.profile(id).points, 0);
  assert.strictEqual(accounts.getAccount(id).nickname, '提交失败昵称');
  assert.strictEqual(auth.getSessionRaw(id).name, '提交失败昵称');
});

test('注册 COMMIT 失败：迁移已执行但提交失败时整批回滚，新账号不保留、游客资料与会话原样可重试', () => {
  const guestId = hexId('e6');
  const key = seedGuest(guestId, { name: '提交失败游客' });
  seedRating(guestId, { rating: 1701, points: 3 });
  seedRecord('mig_rec_commitfail', guestId);

  const r = withCommitFailure(() => accounts.register('commit_reg_user', 'password123', guestId, key));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'PERSIST_FAILED');
  assert.ok(!accounts.listAccounts().some((a) => a.username === 'commit_reg_user'));
  assert.ok(!Object.values(accountsDisk()).some((a) => a.username === 'commit_reg_user'));
  // 事务回滚：评级/棋谱/游客会话均未被迁移或删除
  assertGuestIntact(guestId, { rating: 1701, points: 3, recordId: 'mig_rec_commitfail' });
  assert.strictEqual(ratingsDisk()[guestId].rating, 1701);
  assert.ok(!auth.isTombstoned(guestId));
  assert.ok(!Object.values(auth.listSessions()).some((s) => s.name === 'commit_reg_user'));

  // 恢复后重试成功迁移
  const retry = accounts.register('commit_reg_user', 'password123', guestId, key);
  assert.strictEqual(retry.ok, true, retry.error);
  assert.strictEqual(retry.migrated, true);
  const id = retry.account.id;
  assert.strictEqual(ratings.profile(id).rating, 1701);
  assert.strictEqual(ratings.profile(id).points, 3);
  assert.strictEqual(storage.getRecordById('mig_rec_commitfail').playerIds.b, id);
  assert.strictEqual(auth.getSessionRaw(guestId), null);
  assert.ok(auth.isTombstoned(guestId));
});
