// @ts-check
/**
 * ratings.js — ELO 评级系统（参考 81Dojo 的 R300 评级形态）
 *
 * 人人对战计入积分：
 *  - 起始 1500，K=32
 *  - 胜 R' = R + K×(1-E)，负 R' = R + K×(0-E)，平各 0.5
 *  - E = 1/(1+10^((Rb-Ra)/400))
 *
 * 数据以 ratings.json 落盘，内存缓存避免频繁 I/O。
 */
'use strict';

const storage = require('./storage');
const auth = require('./auth');
const log = require('./logger');
const ranks = require('./ranks');

const START_RATING = 1500;
const K = 32;

/** 分时制评级：先分两档，避免人口不够时出现大量空榜。 */
const CATEGORIES = {
  standard: { label: '标准', timeControls: ['10:00', '10+30', '15+60'] },
  ultra: { label: '极速', timeControls: ['10sec'] },
};
function categoryForTimeControl(timeControl) {
  const tc = String(timeControl || '');
  for (const [cat, def] of Object.entries(CATEGORIES)) {
    if (def.timeControls.includes(tc)) return cat;
  }
  return 'standard';
}
function defaultCategory() {
  return { rating: START_RATING, games: 0, wins: 0, losses: 0, draws: 0, history: [] };
}

function defaultRating() {
  return {
    rating: START_RATING,
    games: 0,     // 总对局数
    wins: 0,
    losses: 0,
    draws: 0,
    points: 0,    // 积分（F1）：与 ELO 独立，每完成一局 +1
    exp: 0,       // 等级经验（PLAN §K7）
    level: 0,     // 等级（由 exp 推导，冗余存储便于查询/编辑）
    // 站内段位（ranks.js）：未满定级场次时保持空值，不参与 ELO/匹配
    rankKey: null,
    rankHighestKey: null,
    rankProtect: 0,
    rankHistory: [],   // 最近段位变化（最多 20 条，ranks.js 维护）
    // 分时制评级（惰性创建；老数据没有也不影响总评级）
    categories: {},
    // 历史采样点（供个人页 ELO 走势图）：[{t, rating}]
    history: [],
  };
}

/**
 * 加载全部评级表（内存缓存）。
 */
function loadRatings() {
  return storage.asTable(storage.readJson('ratings.json', {}));
}

/** history 采样点保留上限（§5.1：无界增长会让单文件体积与读写放大随时间恶化） */
const HISTORY_CAP = 200;

/**
 * F1 兼容回填：老库没有 `points` 字段（该字段晚于既有数据）。按历史局数近似回填
 * （每完成一局 +1），**幂等**——已存在的值不动。返回是否发生了改动。
 */
function backfillPoints(data) {
  let changed = false;
  for (const r of Object.values(data || {})) {
    if (r && typeof r === 'object' && r.points == null) { r.points = r.games || 0; changed = true; }
  }
  return changed;
}

/** 惰性裁剪 history（读/写时顺手做，避免老数据无界） */
function trimHistory(r) {
  if (r && Array.isArray(r.history) && r.history.length > HISTORY_CAP) {
    r.history = r.history.slice(-HISTORY_CAP);
    return true;
  }
  return false;
}

function getCache() {
  if (!cache) {
    cache = loadRatings();
    if (backfillPoints(cache)) persist();
  }
  return cache;
}

/* ---------------- 落盘策略：常规去抖合并写 + 终局一次性强制提交 ----------------
 * §5.1 的「前沿写 + 1s 收尾写」保留给非终局的高频小改动（每日登录 +2、赛季/积分、
 * 管理员编辑等），避免每次改动都整表写；`persist()` 返回前沿写是否成功，失败时调用方
 * 可以回滚自己那一次改动（收尾写的失败只能记日志，由下一次写/`flush()` 重试）。
 *
 * 终局结算（ELO/段位 + 双方经验/积分）不走去抖：`rooms/gameplay._finalize` 用 `batch()`
 * 把所有改动合并为**一次同步强制写盘**，写失败或中途异常整批回滚。这样：
 *   - 一局仍只写一次评级表（不放大写）；
 *   - 任一步失败都不会在内存/磁盘留下只结算了一半的玩家；
 *   - 常规路径的合并写与既有 API 语义保持不变。
 *
 * ⚠️ 本模块统一走 `storage.writeJson()`（不在加载时解构），便于测试/故障注入在隔离库上
 * 替换写入实现；`_writeNow()` 同时兜住返回 false 与抛异常两种失败形态。
 */
let cache = null;

/** 深拷贝单条评级记录（完整快照用：ELO/批次回滚、整条替换；覆盖 categories、history、rankHistory 等嵌套） */
function cloneRecord(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  return JSON.parse(JSON.stringify(rec));
}

const PERSIST_DEBOUNCE_MS = 1000;
let persistTimer = null;
let pendingWrite = false;

/** 立即写盘；成功返回 true，失败（返回 false 或抛异常）返回 false 并记日志。 */
function _writeNow() {
  // 之前去抖窗口里已有未落盘改动时，若本次写失败不能把重试标记清掉
  // （flush / 终局强制提交失败后，进程退出兜底与下一次写仍应重试这些改动）。
  const retryPending = pendingWrite;
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  pendingWrite = false;
  let ok = false;
  try {
    if (storage.writeJson('ratings.json', getCache())) {
      ok = true;
    } else {
      log.error('ratings', '评级表落盘失败', { file: 'ratings.json' });
    }
  } catch (err) {
    log.error('ratings', '评级表落盘异常', { file: 'ratings.json', err });
  }
  if (!ok && retryPending) pendingWrite = true;
  return ok;
}

function _armTrailing() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (pendingWrite) _writeNow();
  }, PERSIST_DEBOUNCE_MS);
  if (persistTimer && persistTimer.unref) persistTimer.unref();
}

/**
 * 常规去抖持久化（既有合并写语义）：
 *  - 窗口内第一次改动立即同步落盘，返回本次前沿写是否成功；
 *  - 窗口内后续改动记为 pending、合并到窗口末尾写一次，返回 true（已接受，尚未落盘）。
 * 终局结算不走这里，而是由 batch() 末尾强制同步写盘。
 */
function persist() {
  if (activeBatch) { activeBatch.dirty = true; return true; }
  if (persistTimer) { pendingWrite = true; return true; }
  const ok = _writeNow();
  if (ok) _armTrailing();
  return ok;
}

/** 立即落盘（关键点 / 进程退出前 / 数据迁移前）——返回 true 表示成功写入磁盘，false 表示失败。 */
function flush() { return _writeNow(); }

// 进程退出兜底：把等待中的去抖写落盘，避免"改了没写"（writeJson 为同步实现）。
process.on('exit', () => { try { if (persistTimer || pendingWrite) _writeNow(); } catch (_) {} });

/**
 * 以**磁盘为权威**重新加载内存缓存。
 *
 * ⚠️ 契约（§5.1，务必遵守）：本函数会**丢弃内存中尚未落盘的改动**。调用前必须确保内存改动
 * 已落盘（先 `flush()`），否则会静默丢数据。唯一生产调用点是 `accounts.register()` 的游客升级路径：
 * 先 `flush()`（失败即中止、不 refreshCache），SQLite 事务提交成功后再调用本函数把内存缓存
 * 切到迁移后的磁盘状态，符合该契约。
 */
function refreshCache() {
  cache = loadRatings();
  if (backfillPoints(cache)) persist();
}

function ensureCategory(playerRating, category) {
  if (!playerRating.categories || typeof playerRating.categories !== 'object') playerRating.categories = {};
  if (!playerRating.categories[category]) playerRating.categories[category] = defaultCategory();
  return playerRating.categories[category];
}

function expectedScore(rA, rB) {
  return 1 / (1 + Math.pow(10, (rB - rA) / 400));
}

/* ---------------- 终局事务：原地修改 + 每人一份快照回滚 ----------------
 * 非终局改动（addExp/addPoints 的常规路径、adminSetPlayer 等）仍原地改记录并走去抖写，
 * 不动既有调用方持有的记录引用；终局 `batch()` 内的改动同样原地生效，以便：
 *   - 同一局里 ELO/经验/积分对同一玩家连续改动互不打架；
 *   - 调用方在结算前后拿着的 `getCache()[id]` 引用始终指向同一条记录；
 *   - 提交失败时用快照**原地**恢复字段值（引用不失效）。
 *
 * 快照只有**一张 Map（每人每事务一份，先拍到的那份生效）**：
 *   - 完整快照（深拷贝）：ELO 结算、整条替换/删除；
 *   - 浅快照（只存 rating/exp/level/points）：纯标量改动，避免为加 1 分深拷贝 history/段位历史。
 * 同一玩家在批次内先有浅快照、之后又需要完整快照时（当前结算顺序不会发生），升级时以当前记录
 * 为底把标量字段回填为浅快照里的旧值即可，仍然不引入第二套 map/恢复顺序。
 */
/** @type {{ snapshots: Map<string, {mode:'full'|'scalar', existed:boolean, value?:any, fields?:object}>, dirty:boolean } | null} */
let activeBatch = null;

function createTx() {
  /** @type {{ snapshots: Map<string, {mode:'full'|'scalar', existed:boolean, value?:any, fields?:object}>, dirty:boolean }} */
  const tx = { snapshots: new Map(), dirty: false };
  return tx;
}

const SCALAR_FIELDS = ['rating', 'exp', 'level', 'points'];
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** 单次纯标量改动的就地回滚信息（局部变量，不另建 map）。 */
function captureFields(rec, keys) {
  const saved = {};
  for (const k of keys) if (hasOwn(rec, k)) saved[k] = rec[k];
  return saved;
}

function restoreFields(rec, keys, saved) {
  for (const k of keys) {
    if (hasOwn(saved, k)) rec[k] = saved[k]; else delete rec[k];
  }
}

/** 回滚单次纯标量改动：原本不存在的记录删除，已有记录就地恢复改动过的字段。 */
function rollbackScalarOp(ratings, id, existed, rec, keys, saved) {
  if (!existed) { delete ratings[id]; return; }
  restoreFields(rec, keys, saved);
}

/** 浅快照：只记录纯标量改动涉及的字段；该玩家已有快照（不论深浅）时保留先拍到的那份。 */
function snapshotScalars(tx, id) {
  if (tx.snapshots.has(id)) return;
  const c = getCache();
  const existed = hasOwn(c, id);
  const snap = { mode: 'scalar', existed, fields: null };
  if (existed && c[id] && typeof c[id] === 'object') {
    snap.fields = {};
    for (const k of SCALAR_FIELDS) if (hasOwn(c[id], k)) snap.fields[k] = c[id][k];
  }
  tx.snapshots.set(id, snap);
}

/** 完整记录快照（ELO/整条替换/删除）；已有完整快照则保留，已有浅快照则就地升级为完整快照。 */
function snapshotRecord(tx, id) {
  const existing = tx.snapshots.get(id);
  if (existing && existing.mode === 'full') return;
  const c = getCache();
  if (existing && existing.mode === 'scalar') {
    if (!existing.existed) { tx.snapshots.set(id, { mode: 'full', existed: false, value: undefined }); return; }
    if (c[id] && typeof c[id] === 'object') {
      // 以当前记录深拷贝为底，把已改过的标量字段还原成浅快照里的旧值（其余字段未改）。
      const pre = cloneRecord(c[id]);
      const fields = existing.fields || {};
      for (const k of SCALAR_FIELDS) {
        if (hasOwn(fields, k)) pre[k] = fields[k]; else delete pre[k];
      }
      tx.snapshots.set(id, { mode: 'full', existed: true, value: pre });
      return;
    }
  }
  const existed = hasOwn(c, id);
  tx.snapshots.set(id, { mode: 'full', existed, value: existed ? cloneRecord(c[id]) : undefined });
}

function restoreOne(c, id, snap) {
  if (!snap.existed) { delete c[id]; return; }
  const target = c[id];
  if (snap.mode === 'scalar') {
    if (!target || typeof target !== 'object') return;
    const fields = snap.fields || {};
    for (const k of SCALAR_FIELDS) {
      if (hasOwn(fields, k)) target[k] = fields[k]; else delete target[k];
    }
    return;
  }
  if (!target || typeof target !== 'object') { c[id] = cloneRecord(snap.value); return; }
  // 原地恢复字段，保留可能被调用方持有的记录引用；写入快照值的拷贝，快照保持不可变。
  for (const k of Object.keys(target)) {
    if (!hasOwn(snap.value, k)) delete target[k];
  }
  for (const k of Object.keys(snap.value)) {
    const v = snap.value[k];
    target[k] = v && typeof v === 'object' ? cloneRecord(v) : v;
  }
}

function restoreSnapshots(tx) {
  const c = getCache();
  for (const [id, snap] of tx.snapshots) restoreOne(c, id, snap);
}

/** 只恢复指定玩家的快照（用在共享批次快照时只撤销本次 applyGameResult 触及的记录）。 */
function restoreIds(tx, ids) {
  const c = getCache();
  for (const id of ids) {
    const snap = tx.snapshots.get(id);
    if (snap) restoreOne(c, id, snap);
  }
}

/** 整条替换/删除类改动（resetPlayer/removePlayer）的事务上下文：完整记录快照。 */
function beginRecordOp(ids) {
  const opTx = createTx();
  for (const id of ids) {
    snapshotRecord(opTx, id);
    if (activeBatch) snapshotRecord(activeBatch, id);
  }
  return opTx;
}

/**
 * 常规改动落盘：批次内只标 dirty 等 batch 统一提交；批次外走去抖 persist。
 * 前沿写失败 → 回滚本次改动并返回 false；窗口内已合并（稍后写）→ 返回 true。
 */
function finishRecordOp(opTx) {
  if (activeBatch) { activeBatch.dirty = true; return true; }
  if (!persist()) { restoreSnapshots(opTx); return false; }
  return true;
}

/**
 * 终局结算事务：回调内的评级改动先原地生效并记快照，回调结束后**一次同步强制写盘**。
 * - 成功：返回 { ok:true, value }；
 * - 回调抛异常或写盘失败：用快照原地恢复事务开始前的记录，返回 { ok:false, error, code, value }。
 * 嵌套调用直接并入外层事务（不单独落盘，异常交给外层事务统一回滚）。
 * 回调应保持同步（对局结算链路本来全是同步写路径）。
 */
function batch(fn) {
  if (typeof fn !== 'function') return { ok: false, error: '参数无效', code: 'INVALID_ARGUMENT' };
  if (activeBatch) return { ok: true, value: fn() };
  const tx = createTx();
  activeBatch = tx;
  let value;
  try {
    value = fn();
  } catch (err) {
    activeBatch = null;
    restoreSnapshots(tx);
    log.error('ratings', '评级结算批次异常，已整批回滚', { err });
    return { ok: false, value: undefined, error: err, code: 'BATCH_FAILED' };
  }
  activeBatch = null;
  if (!tx.dirty) return { ok: true, value };
  if (_writeNow()) return { ok: true, value };
  restoreSnapshots(tx);
  return { ok: false, value, error: '评级表落盘失败', code: 'PERSIST_FAILED' };
}

/**
 * 记录一局结果并更新双方评级。
 * @param {string} playerA 先手 id
 * @param {string} playerB 后手 id
 * @param {'b'|'w'|'-'} winner 胜者；b=先手 w=后手 -=平
 * @returns {object} 成功：原结算结果（deltaA/deltaB/category/deltaCategoryA/deltaCategoryB/ranks）；
 *   落盘失败：{ ok:false, error, code:'PERSIST_FAILED' }，且双方记录在内存/磁盘都不留下任何改动。
 *   计算过程抛异常（如 ranks.settle 抛错）时内存同样保持原样，异常照旧向上抛出由调用方兜错。
 */
function applyGameResult(playerA, playerB, winner, opts = {}) {
  // 同一身份不能与自己结算：直接拒绝，不写任何记录（也避免同一条记录被双改）。
  if (playerA === playerB) {
    return { ok: false, error: '不能与自己结算', code: 'INVALID_PLAYER' };
  }
  const ratings = getCache();
  const ids = [playerA, playerB];
  // 先拍下双方完整记录快照（原地修改，保留引用）：任何一步抛错或写盘失败都据此原地恢复。
  // 在 batch 内直接并入批次快照（每人每批一份）；批次外单独拍本次操作快照。
  const opTx = activeBatch || createTx();
  for (const id of ids) snapshotRecord(opTx, id);
  let a = ratings[playerA];
  if (!a) { a = defaultRating(); ratings[playerA] = a; }
  let b = ratings[playerB];
  if (!b) { b = defaultRating(); ratings[playerB] = b; }

  try {
    const rA = a.rating;
    const rB = b.rating;
    // 段位结算需要知道本局前的局数（完成第 10 场即定级）；先记下，别被下面的 games++ 吃掉
    const gamesBeforeA = a.games;
    const gamesBeforeB = b.games;
    const scoreA = winner === 'b' ? 1 : winner === '-' ? 0.5 : 0;

    const eA = expectedScore(rA, rB);

    a.rating = Math.round(rA + K * (scoreA - eA));
    // 零和：B 的增量取 A 实际增量的相反数。两次独立 Math.round 会让 rA+rB 产生 ±1 漂移
    // （同一局双方分数和随之变动），这里以 A 的结果为准反推 B，保证总和恒为 rA+rB。
    b.rating = rB - (a.rating - rA);
    a.games++; b.games++;
    if (winner === 'b') { a.wins++; b.losses++; }
    else if (winner === 'w') { a.losses++; b.wins++; }
    else { a.draws++; b.draws++; }

    const now = Date.now();
    a.history.push({ t: now, rating: a.rating });
    b.history.push({ t: now, rating: b.rating });
    trimHistory(a); trimHistory(b); // §5.1：history 有上界

    // 分时制评级：与总评级并行结算，独立历史；让 10 秒将棋和 10 分钟将棋各自有意义。
    const category = opts.category || categoryForTimeControl(opts.timeControl);
    const ca = ensureCategory(a, category);
    const cb = ensureCategory(b, category);
    const crA = ca.rating;
    const crB = cb.rating;
    ca.rating = Math.round(crA + K * (scoreA - expectedScore(crA, crB)));
    cb.rating = crB - (ca.rating - crA);
    ca.games++; cb.games++;
    if (winner === 'b') { ca.wins++; cb.losses++; }
    else if (winner === 'w') { ca.losses++; cb.wins++; }
    else { ca.draws++; cb.draws++; }
    ca.history.push({ t: now, rating: ca.rating });
    cb.history.push({ t: now, rating: cb.rating });
    trimHistory(ca); trimHistory(cb);

    // 站内段位：只依赖总 ELO 与有效对局数，结果写回 a/b 并随结算返回给房间推送
    const rankA = ranks.settle(a, { oldRating: rA, elo: a.rating, gamesBefore: gamesBeforeA, now });
    const rankB = ranks.settle(b, { oldRating: rB, elo: b.rating, gamesBefore: gamesBeforeB, now });

    // 成功结算结果对象只构造一次，批次内外共用（成功返回形状与既有 API 一致）。
    const result = {
      deltaA: a.rating - rA,
      deltaB: b.rating - rB,
      category,
      deltaCategoryA: ca.rating - crA,
      deltaCategoryB: cb.rating - crB,
      ranks: { b: rankA, w: rankB },
    };
    // 批次内：等 batch() 末尾统一强制写盘（失败由 batch 整批回滚）。
    if (activeBatch) { activeBatch.dirty = true; return result; }
    // 批次外（直接调用 applyGameResult）：终局必须立刻同步落盘，失败原地回滚。
    if (!_writeNow()) {
      restoreSnapshots(opTx);
      return { ok: false, error: '评级表落盘失败', code: 'PERSIST_FAILED' };
    }
    return result;
  } catch (err) {
    // 计算/段位结算半途抛错：恢复本次触及的记录（含新建的删除），不留下半结算。
    if (activeBatch) restoreIds(activeBatch, ids); else restoreSnapshots(opTx);
    throw err;
  }
}

/**
 * 排行榜（按 ELO 降序），limit 控制条数。
 * 附带该玩家自身信息（含排名），用于首页"自己高亮"。
 */
/* ---------------- 会话名缓存（§5.2：排行榜/用户列表不再逐条落盘读） ---------------- */
const SESSION_CACHE_TTL_MS = 5000;
let _sessionCache = null;
let _sessionCacheAt = 0;

/** 批量取"id → 名字"（进程内缓存 5s）。写点应调用 invalidateSessionCache() 以求强一致。 */
function sessionNameMap() {
  const now = Date.now();
  if (_sessionCache && (now - _sessionCacheAt) < SESSION_CACHE_TTL_MS) return _sessionCache;
  const m = new Map();
  try { for (const s of auth.listSessions()) m.set(s.id, s.name); } catch (_) {}
  _sessionCache = m; _sessionCacheAt = now;
  return m;
}

/** 使会话名缓存失效（改名/迁移/封禁等写点调用） */
function invalidateSessionCache() { _sessionCache = null; }

function leaderboard(playerId, limit = 10, category = 'overall') {
  const ratings = getCache();
  const names = sessionNameMap();
  const withName = (e) => {
    e.name = names.has(e.id) ? names.get(e.id) : e.id;
    return e;
  };
  const pick = (r) => (category === 'overall' ? r : (r.categories && r.categories[category]) || null);
  const entries = Object.entries(ratings)
    .map(([id, r]) => ({ id, r, c: pick(r) }))
    .filter(({ c }) => c && c.games > 0)
    .map(({ id, r, c }) => ({
      id,
      rating: c.rating,
      games: c.games,
      wins: c.wins,
      losses: c.losses,
      draws: c.draws,
      // 段位按总 ELO 定义；分时制榜单的顺序由分时 ELO 决定，不混放总段位以免误导
      // ⚠️ 不用 `rank`：leaderboard 的 self 用 `rank` 表示名次，沿用旧字段避免冲突
      rankInfo: category === 'overall' ? ranks.view(r) : null,
    }))
    // 确定性 tiebreak：rating↓ → games↓ → wins↓ → id↑（否则同分名次随对象键序漂移、不稳定）
    .sort((x, y) => y.rating - x.rating || y.games - x.games || y.wins - x.wins
      || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .map(withName);

  const top = entries.slice(0, limit);
  let self = null;
  if (playerId) {
    const idx = entries.findIndex((e) => e.id === playerId);
    if (idx >= 0) {
      self = { ...withName({ ...entries[idx] }), rank: idx + 1 };
    }
  }
  return { list: top, self };
}

// ---------------- 等级系统（PLAN §K7：EXP / Level）----------------
// 规则（用户暂定 2026-09-05）：
//   - 每日登录 +2、完成一局 +1
//   - 从 L 级升到 L+1 级需要 2^(L+1) 经验（0→1:2、1→2:4、2→3:8 …）
//     即升到 L 级的累计经验 = 2^(L+1) - 2
//   - 最高 64 级（名义上限）
//
// 溢出分析（用户问「会不会溢出？」）：
//   - exp 是累计获得量，正常玩家远小于 2^53（Number.MAX_SAFE_INTEGER ≈ 9e15），
//     本身不会溢出；
//   - 升级需求 2^(L+1) 在 L ≥ 51 时超出安全整数精度，但 Number 仍可**表示**
//     到 ~1.8e308，比较 `exp >= 2^(L+1)` 的结果依然正确（exp 恒小于它）；
//   - 真正的问题是设计上的：升满 64 级累计需 2^65-2 ≈ 3.7e19 经验——
//     按每日 +2 要 5e16 天，等于永远满不了级。64 级因此是名义封顶，
//     若想要「摸得着」的满级，改用低增长曲线（如 1.1 倍）或降低 MAX_LEVEL 即可。
const MAX_LEVEL = 64;

/** 由累计经验推导等级：L = floor(log2(exp+2)) - 1，clamp 到 [0, 64] */
function levelFromExp(exp) {
  const e = Math.max(0, Math.floor(Number(exp) || 0));
  const l = Math.floor(Math.log2(e + 2)) - 1;
  return Math.min(MAX_LEVEL, Math.max(0, l));
}

/** 升到 level+1 级需要的累计经验 = 2^(level+2) - 2 */
function nextLevelExp(level) {
  return Math.pow(2, Math.min(level + 1, MAX_LEVEL) + 1) - 2;
}

/**
 * 等级特权表（2026-09-20 用户要求：「等级 5 才能举办赛事」）。
 *
 * ⚠️ 这是**全项目唯一的特权门槛表**：要加新特权就往这里加一行，
 * **不要**在业务模块里散写 `level >= 5`——门槛一旦散落多处，
 * 改门槛时必然漏掉一处（`canManage`/`ACTION_ROLES` 已经立过这个规矩）。
 *
 * 数值含义：所需**等级**（0 = 无门槛）。等级由经验推导，见 `levelFromExp`。
 */
const LEVEL_PRIVILEGES = {
  create_tournament: 5,   // 举办赛事
};

/** 只读等级（不构造完整 profile，避免为了拿个数字连带算 history） */
function levelOf(playerId) {
  const r = playerId ? getCache()[playerId] : null;
  return levelFromExp((r && r.exp) || 0);
}

/**
 * 某玩家是否拥有该特权。
 * 未在 `LEVEL_PRIVILEGES` 里定义的门槛 = **不限制**（新特权默认放开，避免悄悄拦住老功能）。
 *
 * @returns {boolean}
 */
function hasPrivilege(playerId, privilege) {
  const need = LEVEL_PRIVILEGES[privilege];
  if (need == null) return true;
  return levelOf(playerId) >= need;
}

/**
 * 某玩家的全部特权状态（下发给前端展示用）。
 *
 * ⚠️ 从 `LEVEL_PRIVILEGES` 表**推导**，不是另抄一份门槛数值——
 * 前端要显示"需要 Lv.5"时，抄一份就等于把门槛写死在两个地方，
 * 改门槛时必然出现"服务端放行了但按钮还是灰的"。
 *
 * @returns {Record<string, {need:number, ok:boolean}>}
 */
function privilegesOf(playerId) {
  const lv = levelOf(playerId);
  /** @type {Record<string, {need:number, ok:boolean}>} */
  const out = {};
  for (const [key, need] of Object.entries(LEVEL_PRIVILEGES)) {
    out[key] = { need, ok: lv >= need };
  }
  return out;
}

/**
 * 增加经验并结算等级。
 * @param {string} playerId
 * @param {number} amount 正整数
 * @param {string} reason 'daily-login' | 'game' | ...
 */
function addExp(playerId, amount, reason = '') {
  if (!playerId || !Number.isFinite(amount) || amount <= 0) return { ok: false, error: '经验参数无效' };
  const ratings = getCache();
  const existed = hasOwn(ratings, playerId);
  const r = existed ? ratings[playerId] : defaultRating();
  // 纯标量字段（exp/level）改动：只记旧字段值用于回滚，不深拷贝整条记录；
  // 批次内若该玩家还没有任何快照，再补一份浅快照供整批回滚（每人每批一份）。
  const keys = ['exp', 'level'];
  const saved = existed ? captureFields(r, keys) : null;
  if (activeBatch) snapshotScalars(activeBatch, playerId);
  try {
    const before = levelFromExp(r.exp || 0);
    const nextExp = (r.exp || 0) + Math.floor(amount);
    const nextLevel = levelFromExp(nextExp);
    if (!existed) ratings[playerId] = r;
    r.exp = nextExp;
    r.level = nextLevel;
    if (activeBatch) activeBatch.dirty = true;
    else if (!persist()) {
      rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
      return { ok: false, error: '经验落盘失败', code: 'PERSIST_FAILED' };
    }
    return { ok: true, exp: r.exp, level: r.level, leveledUp: r.level > before, reason };
  } catch (err) {
    rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
    throw err;
  }
}

/**
 * 增加积分（F1）：与 ELO **独立**的累计值，每完成一局 +1。
 *
 * 口径（与经验 `addExp` 一致）：胜/负/和、让子局、判负/弃权均计；「再来一局」每局各计 1。
 * ⚠️ 只在**服务端**累计（终局落谱链路 `rooms/gameplay._finalize`），前端只负责显示。
 *
 * @param {string} playerId
 * @param {number} [amount=1] 正整数
 * @returns {{ok:boolean, points?:number, error?:string, code?:string}}
 */
function addPoints(playerId, amount = 1) {
  if (!playerId || !Number.isFinite(amount) || amount <= 0) return { ok: false, error: '积分参数无效' };
  const ratings = getCache();
  const existed = hasOwn(ratings, playerId);
  const r = existed ? ratings[playerId] : defaultRating();
  const keys = ['points'];
  const saved = existed ? captureFields(r, keys) : null;
  if (activeBatch) snapshotScalars(activeBatch, playerId);
  try {
    const nextPoints = (r.points || 0) + Math.floor(amount);
    if (!existed) ratings[playerId] = r;
    r.points = nextPoints;
    if (activeBatch) activeBatch.dirty = true;
    else if (!persist()) {
      rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
      return { ok: false, error: '积分落盘失败', code: 'PERSIST_FAILED' };
    }
    return { ok: true, points: r.points };
  } catch (err) {
    rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
    throw err;
  }
}

/**
 * 扣减积分（专用；`addPoints` 只负责加分，保持既有正整数语义不变）。
 * 仅余额足够时扣减，不允许透支；余额不足或落盘失败都返回 `{ok:false}` 且内存/磁盘都不变。
 * 强制同步写盘（与终局结算同款失败保护），供改昵称等“扣分 + 其他改动”放进同一 SQLite 事务。
 *
 * @param {string} playerId
 * @param {number} amount 正整数
 * @returns {{ok:boolean, points?:number, error?:string, code?:string}}
 */
function deductPoints(playerId, amount) {
  // 只接受正整数（拒绝 0、负数、小数、字符串/NaN/Infinity，不隐式取整或透支）
  if (!playerId || !Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: '积分参数无效' };
  const cost = amount;
  const ratings = getCache();
  const existing = ratings[playerId];
  const current = existing ? (existing.points || 0) : 0;
  if (!existing || current < cost) {
    return { ok: false, error: '积分不足', code: 'INSUFFICIENT_POINTS', points: current };
  }
  const keys = ['points'];
  const saved = captureFields(existing, keys);
  if (activeBatch) snapshotScalars(activeBatch, playerId);
  try {
    existing.points = current - cost;
    if (activeBatch) activeBatch.dirty = true;
    else if (!_writeNow()) {
      rollbackScalarOp(ratings, playerId, true, existing, keys, saved);
      return { ok: false, error: '积分扣减落盘失败', code: 'PERSIST_FAILED' };
    }
    return { ok: true, points: existing.points };
  } catch (err) {
    rollbackScalarOp(ratings, playerId, true, existing, keys, saved);
    throw err;
  }
}

/** 管理员直接编辑 ELO / 经验（等级随经验自动推导） */
function adminSetPlayer(playerId, /** @type {{rating?:number, exp?:number}} */ { rating, exp } = {}) {
  const ratings = getCache();
  // 先完成全部校验，再原地应用：参数部分非法时不留下“ELO 已改、经验校验失败”的半改状态。
  let nextRating;
  let nextExp;
  if (rating !== undefined) {
    const v = Math.floor(Number(rating));
    if (!Number.isFinite(v) || v < 100 || v > 5000) return { ok: false, error: 'ELO 需在 100-5000 之间' };
    nextRating = v;
  }
  if (exp !== undefined) {
    const v = Math.floor(Number(exp));
    if (!Number.isFinite(v) || v < 0) return { ok: false, error: '经验需为非负整数' };
    nextExp = v;
  }
  const existed = hasOwn(ratings, playerId);
  const r = existed ? ratings[playerId] : defaultRating();
  const keys = ['rating', 'exp', 'level'];
  const saved = existed ? captureFields(r, keys) : null;
  if (activeBatch) snapshotScalars(activeBatch, playerId);
  try {
    if (!existed) ratings[playerId] = r;
    if (nextRating !== undefined) r.rating = nextRating;
    if (nextExp !== undefined) { r.exp = nextExp; r.level = levelFromExp(nextExp); }
    if (activeBatch) activeBatch.dirty = true;
    else if (!persist()) {
      rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
      return { ok: false, error: '评级表落盘失败', code: 'PERSIST_FAILED' };
    }
    return { ok: true, level: r.level };
  } catch (err) {
    rollbackScalarOp(ratings, playerId, existed, r, keys, saved);
    throw err;
  }
}

/**
 * 个人评级与战绩统计。
 */
function profile(playerId) {
  const ratings = getCache();
  const r = ratings[playerId] || defaultRating();
  if (trimHistory(r)) persist(); // §5.1：读取时惰性裁剪老数据（有界化）
  const games = r.games;
  const winRate = games ? Math.round((r.wins / games) * 100) : 0;
  return {
    rating: r.rating,
    games,
    wins: r.wins,
    losses: r.losses,
    draws: r.draws,
    points: r.points || 0,
    winRate,
    exp: r.exp || 0,
    level: levelFromExp(r.exp || 0),
    rank: ranks.view(r),
    history: r.history.slice(-50),
    categories: Object.fromEntries(Object.entries(CATEGORIES).map(([key, def]) => {
      const c = (r.categories && r.categories[key]) || defaultCategory();
      return [key, {
        label: def.label,
        rating: c.rating,
        games: c.games,
        wins: c.wins,
        losses: c.losses,
        draws: c.draws,
        winRate: c.games ? Math.round((c.wins / c.games) * 100) : 0,
        unrated: c.games === 0,
        history: (c.history || []).slice(-50),
      }];
    })),
  };
}

/**
 * 全部用户列表（管理员用）：合并评级 + 会话名。
 * 包含所有有评级记录或会话存在的用户（游客与账号都在，isAccount 区分）。
 * §K：附带最近 IP 与封禁标记（数据来自会话，仅经 adminUsersData 出口返回）。
 * §K7：附带等级 exp/level。
 */
function allUsers() {
  const ratings = getCache();
  const sessions = auth.listSessions();
  // 延迟 require 避免顶部循环依赖（accounts 内部对 ratings 也是延迟引用）
  let isAccountFn = null;
  try { const accounts = require('./accounts'); isAccountFn = (id) => !!accounts.getAccount(id); } catch (_) {}
  const map = new Map();
  for (const s of /** @type {any[]} */ (sessions)) {
    // 没下过棋的纯会话用户也要有完整字段（否则前端显示 ELO undefined）
    map.set(s.id, {
      id: s.id, name: s.name, title: s.title || '', lastSeen: s.lastSeen, createdAt: s.createdAt,
      isAccount: isAccountFn ? isAccountFn(s.id) : false,
      lastIp: (s.net && s.net.lastIp) || null,
      banned: !!s.banned,
      rating: defaultRating().rating, games: 0, wins: 0, losses: 0, draws: 0, winRate: 0,
      points: 0, exp: 0, level: 0,
    });
  }
  for (const [id, r] of Object.entries(ratings)) {
    const cur = map.get(id) || { id, name: id, title: '', lastSeen: null, createdAt: null, lastIp: null, banned: false, isAccount: isAccountFn ? isAccountFn(id) : false };
    cur.rating = r.rating;
    cur.games = r.games;
    cur.wins = r.wins;
    cur.losses = r.losses;
    cur.draws = r.draws;
    cur.winRate = r.games ? Math.round((r.wins / r.games) * 100) : 0;
    cur.points = r.points || 0;
    cur.exp = r.exp || 0;
    cur.level = levelFromExp(r.exp || 0);
    map.set(id, cur);
  }
  return [...map.values()].sort((a, b) => (b.games || 0) - (a.games || 0) || (b.lastSeen || 0) - (a.lastSeen || 0));
}

/** 重置某玩家 ELO 与战绩（管理员，PLAN §K3） */
function resetPlayer(playerId) {
  const ratings = getCache();
  if (!ratings[playerId]) return { ok: false, error: '该用户没有评级记录' };
  const opTx = beginRecordOp([playerId]);
  try {
    ratings[playerId] = defaultRating();
    if (!finishRecordOp(opTx)) return { ok: false, error: '评级表落盘失败', code: 'PERSIST_FAILED' };
    return { ok: true };
  } catch (err) {
    restoreSnapshots(opTx);
    throw err;
  }
}

/** 删除某玩家的评级记录（删账号时用；无记录也视为成功） */
function removePlayer(playerId) {
  if (getCache()[playerId]) {
    const opTx = beginRecordOp([playerId]);
    try {
      delete getCache()[playerId];
      if (!finishRecordOp(opTx)) return { ok: false, error: '评级表落盘失败', code: 'PERSIST_FAILED' };
    } catch (err) {
      restoreSnapshots(opTx);
      throw err;
    }
  }
  return { ok: true };
}

module.exports = {
  START_RATING,
  K,
  CATEGORIES,
  categoryForTimeControl,
  MAX_LEVEL,
  levelFromExp,
  nextLevelExp,
  // ---- 等级特权（2026-09-20）：门槛表与判定只有这一处 ----
  LEVEL_PRIVILEGES,
  levelOf,
  hasPrivilege,
  privilegesOf,
  addExp,
  addPoints,
  deductPoints,
  adminSetPlayer,
  applyGameResult,
  batch,
  leaderboard,
  profile,
  allUsers,
  resetPlayer,
  removePlayer,
  getCache,
  persist,
  flush,
  refreshCache,
  sessionNameMap,
  invalidateSessionCache,
};
