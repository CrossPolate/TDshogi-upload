// @ts-check
/**
 * storage.js — SQLite 存储层（better-sqlite3）
 *
 * 将原先的 JSON 文件存储迁移到单一 SQLite 数据库（data/tdshogi.db），
 * 对外保持与旧版兼容的接口，各业务模块无需改动：
 *
 *  - readJson(name, fallback) / writeJson(name, data)
 *    通用键值存储（ratings/tournaments/accounts/announcements/admin）
 *  - records 表：棋谱（id 主键 + 数据 JSON + createdAt 索引）
 *  - sessions 表：游客/账号会话（id 主键 + 数据 JSON）
 *
 * 首次启动自动把旧 data/*.json 与 data/records/*.json 迁移进库。
 * 依赖：better-sqlite3（node_modules 预编译，无需构建工具）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const migrations = require('./migrations');
const log = require('./logger');

// 运行时数据根目录（可用环境变量 DATA_DIR 覆盖，便于部署到持久目录）
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'tdshogi.db');
const RECORDS_DIR = path.join(DATA_DIR, 'records'); // 保留（旧数据迁移源 + 兼容）
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---------------- 数据库初始化 ----------------
let db = null;

function getDb() {
  if (db) return db;
  ensureDir(DATA_DIR);
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');      // 读写并发友好
  db.pragma('synchronous = NORMAL');    // 性能与安全平衡
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- 「摘要列」方案（PLAN §Q7-2 性能）：
    -- data 里存的是整谱（含 100+ 手 moves），列表/检索若都走 data 就必须逐条 JSON.parse，
    -- 单进程 Node 下会**同步阻塞**主线程（连带卡住对局广播）。故把列表/检索要用的字段
    -- 冗余成标量列 + 索引，查询只读这些列、完全不碰 data。
    -- 老库缺列由 ensureRecordColumns() 用 ALTER TABLE 补齐，再由 backfillRecordSummaries() 回填。
    CREATE TABLE IF NOT EXISTS records (
      id           TEXT PRIMARY KEY,
      data         TEXT NOT NULL,
      createdAt    INTEGER,
      playerB      TEXT,    -- playerIds.b（先手 id）
      playerW      TEXT,    -- playerIds.w（后手 id）
      nameB        TEXT,
      nameW        TEXT,
      result       TEXT,    -- 'b' | 'w' | '-' | null
      resultDetail TEXT,
      moveCount    INTEGER,
      opening      TEXT,    -- 前 N 手 USI 逗号串（定式检索）
      pub          INTEGER, -- visibility='public' ? 1 : 0
      visibility   TEXT,
      source       TEXT,
      timeControl  TEXT,
      rated        INTEGER,
      winnerId     TEXT,
      durationSec  INTEGER,
      meta         TEXT     -- 广场展示信息（JSON 串）
    );
    CREATE INDEX IF NOT EXISTS idx_records_createdAt ON records(createdAt);
    -- ⚠️ 摘要列索引**不能**在这里建：老库中 CREATE TABLE IF NOT EXISTS 不会补列，
    -- 直接 CREATE INDEX ON records(playerB) 会报 "no such column"。
    -- 这三条索引统一由紧随其后的 ensureRecordColumns() 负责（先 ALTER 补列、再建索引）。
    CREATE TABLE IF NOT EXISTS sessions (
      id   TEXT PRIMARY KEY,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gamesnapshots (
      roomId TEXT PRIMARY KEY,
      data   TEXT NOT NULL,
      savedAt INTEGER
    );
  `);
  // 版本化结构迁移：1.6–1.9 的新表在这里统一创建；失败直接抛出，避免半迁移状态继续服务。
  try {
    const m = migrations.apply(db);
    if (m.applied.length) {
      log.info('storage', `schema 迁移完成：v${m.from} → v${m.to}`, { applied: m.applied });
    }
  } catch (err) {
    log.error('storage', 'schema 迁移失败，拒绝启动', { err });
    throw err;
  }
  migrateLegacyJson();
  // 老库补列（幂等）——必须早于任何写/读摘要列的语句
  ensureRecordColumns();
  // 存量棋谱摘要列回填（幂等，仅首次扫描）。放这里而非 server 启动处：
  // initDb 由 getDb() 惰性触发且只执行一次，能保证**任何入口**（含脚本/测试）都已回填。
  try {
    const filled = backfillRecordSummaries();
    if (filled) log.info('storage', `已为 ${filled} 条存量棋谱回填摘要列（列表/检索不再解析整谱）`);
  } catch (err) {
    log.error('storage', '棋谱摘要列回填失败', { err });
  }
  return db;
}

/** 摘要列清单：ALTER TABLE 逐列补齐（SQLite 无 ADD COLUMN IF NOT EXISTS，故查 PRAGMA） */
const RECORD_SUMMARY_COLUMNS = [
  ['playerB', 'TEXT'], ['playerW', 'TEXT'], ['nameB', 'TEXT'], ['nameW', 'TEXT'],
  ['result', 'TEXT'], ['resultDetail', 'TEXT'], ['moveCount', 'INTEGER'], ['opening', 'TEXT'],
  ['pub', 'INTEGER'], ['visibility', 'TEXT'], ['source', 'TEXT'], ['timeControl', 'TEXT'],
  ['rated', 'INTEGER'], ['winnerId', 'TEXT'], ['durationSec', 'INTEGER'], ['meta', 'TEXT'],
  // 赛事棋谱归属（T6，2026-09-13）：详情页据此聚合"本赛事全部棋谱"
  ['tournamentId', 'TEXT'],
];

/** 给已存在的老库补摘要列与索引（幂等，可重复调用） */
function ensureRecordColumns() {
  const d = getDb();
  const cols = new Set(d.prepare('PRAGMA table_info(records)').all().map((c) => c.name));
  for (const [name, type] of RECORD_SUMMARY_COLUMNS) {
    if (!cols.has(name)) d.exec(`ALTER TABLE records ADD COLUMN ${name} ${type}`);
  }
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_records_playerB ON records(playerB);
    CREATE INDEX IF NOT EXISTS idx_records_playerW ON records(playerW);
    CREATE INDEX IF NOT EXISTS idx_records_pub ON records(pub, createdAt);
    CREATE INDEX IF NOT EXISTS idx_records_tournamentId ON records(tournamentId, createdAt);
  `);
}

// ---------------- 旧 JSON 数据一次性迁移 ----------------
function migrateLegacyJson() {
  // 通用 kv 文件（ratings/tournaments/accounts/announcements/admin）
  for (const name of ['ratings.json', 'tournaments.json', 'accounts.json', 'announcements.json', 'admin.json']) {
    const file = path.join(DATA_DIR, name);
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && typeof data === 'object') {
        const stmt = db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)');
        stmt.run(name, JSON.stringify(data));
        // 迁移后改名备份，避免重复迁移
        fs.renameSync(file, `${file}.bak`);
      }
    } catch (_) { /* 忽略损坏文件 */ }
  }
  // records/*.json
  if (fs.existsSync(RECORDS_DIR)) {
    const insert = db.prepare('INSERT OR REPLACE INTO records (id, data, createdAt) VALUES (?, ?, ?)');
    const files = fs.readdirSync(RECORDS_DIR).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(RECORDS_DIR, f), 'utf8'));
        if (rec && rec.id) insert.run(rec.id, JSON.stringify(rec), rec.createdAt || Date.now());
      } catch (_) {}
    }
    // 迁移后目录改名（保留备份）
    if (files.length) fs.renameSync(RECORDS_DIR, `${RECORDS_DIR}.bak`);
  }
  // sessions/*.json
  if (fs.existsSync(SESSIONS_DIR)) {
    const insert = db.prepare('INSERT OR REPLACE INTO sessions (id, data) VALUES (?, ?)');
    const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
        if (s && s.id) insert.run(s.id, JSON.stringify(s));
      } catch (_) {}
    }
    if (files.length) fs.renameSync(SESSIONS_DIR, `${SESSIONS_DIR}.bak`);
  }
}

// ---------------- 兼容接口：通用 kv ----------------
/**
 * 读取 JSON（key 形式：'ratings.json' 等）。兼容旧接口。
 */
function readJson(name, fallback = null) {
  const d = getDb();
  try {
    const row = d.prepare('SELECT value FROM kv WHERE key = ?').get(String(name));
    if (!row) return fallback;
    return JSON.parse(row.value);
  } catch (err) {
    log.error('storage', `读取 ${name} 失败`, { err, name });
    return fallback;
  }
}

/**
 * 写入 JSON（key 形式）。兼容旧接口。
 */
// ⚠️ 2026-10-04 架构优化：写失败可感知 —— 成功返回 true、失败**记日志并返回 false**（仍不抛，
// 保持既有容错语义）。忽略返回值的旧调用方行为不变；道具等"落盘成功才算数"的模块可据此回滚。
function writeJson(name, data) {
  const d = getDb();
  try {
    d.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)')
      .run(String(name), JSON.stringify(data));
    return true;
  } catch (err) {
    log.error('storage', `写入 ${name} 失败`, { err, name });
    return false;
  }
}

/**
 * 按前缀枚举 kv 中的 JSON（如 'sessions/'）。
 * 会话实际写在此处（identify/upsertSession 走 writeJson），
 * 读取侧（auth.listSessions → ratings.allUsers → admin 用户列表）必须走同一来源。
 */
function listJsonByPrefix(prefix) {
  const d = getDb();
  try {
    const rows = d.prepare('SELECT key, value FROM kv WHERE key LIKE ? ESCAPE ?')
      .all(`${String(prefix).replace(/[\\%_]/g, (c) => `\\${c}`)}%`, '\\');
    return rows.map((r) => JSON.parse(r.value));
  } catch (err) {
    log.error('storage', `枚举 ${prefix}* 失败`, { err, prefix });
    return [];
  }
}

/**
 * 删除 kv 项（审计/事件日志裁剪用，PLAN §M3）。
 * 幂等：键不存在时无副作用。
 */
function deleteJson(name) {
  getDb().prepare('DELETE FROM kv WHERE key = ?').run(String(name));
  return true;
}

// ---------------- records / sessions 表接口 ----------------
function recordExists(id) {
  return !!getDb().prepare('SELECT 1 FROM records WHERE id = ?').get(id);
}

function getRecordById(id) {
  const row = getDb().prepare('SELECT data FROM records WHERE id = ?').get(id);
  return row ? JSON.parse(row.data) : null;
}

/** 定式指纹取多少手（检索用前 N 手匹配；超出部分回退 JSON 比对，见 searchRecords） */
const OPENING_N = 10;

/** 取整谱前 N 手 USI 逗号串（无棋谱返回 null） */
function openingOf(moves) {
  if (!Array.isArray(moves) || !moves.length) return null;
  return moves.slice(0, OPENING_N).join(',');
}

/** 从棋谱对象抽出摘要列的值（写入与回填共用，保证两条路径口径一致） */
function summaryValues(rec) {
  const p = rec.playerIds || {};
  const names = rec.names || [];
  return {
    playerB: p.b || null,
    playerW: p.w || null,
    nameB: names[0] || null,
    nameW: names[1] || null,
    result: rec.result || null,
    resultDetail: rec.resultDetail || null,
    moveCount: Array.isArray(rec.moves) ? rec.moves.length : 0,
    opening: openingOf(rec.moves),
    pub: rec.visibility === 'public' ? 1 : 0,
    visibility: rec.visibility === 'public' ? 'public' : 'private',
    source: rec.source || null,
    timeControl: rec.timeControl || null,
    rated: rec.rated === false ? 0 : 1,
    winnerId: rec.winnerId || null,
    durationSec: rec.durationSec || null,
    meta: rec.meta ? JSON.stringify(rec.meta) : null,
    tournamentId: rec.tournamentId || null,
  };
}

/** 摘要行 → 对外的轻量棋谱对象（字段与旧完整记录兼容，仅不含 moves） */
function rowToSummary(r) {
  let meta = null;
  if (r.meta) { try { meta = JSON.parse(r.meta); } catch (_) { meta = null; } }
  return {
    id: r.id,
    names: [r.nameB || '先手', r.nameW || '後手'],
    playerIds: { b: r.playerB || null, w: r.playerW || null },
    result: r.result,
    resultDetail: r.resultDetail,
    moveCount: r.moveCount || 0,
    // 展示仍用前 4 手（opening 列存前 OPENING_N 手，供检索前缀匹配）
    opening: r.opening ? r.opening.split(',').slice(0, 4).join(',') : '',
    createdAt: r.createdAt,
    rated: !!r.rated,
    visibility: r.visibility || 'private',
    isPublic: r.visibility === 'public',
    source: r.source,
    timeControl: r.timeControl,
    winnerId: r.winnerId,
    durationSec: r.durationSec,
    meta,
    tournamentId: r.tournamentId || null,
  };
}

const SUMMARY_SELECT = `SELECT id, playerB, playerW, nameB, nameW, result, resultDetail,
  moveCount, opening, createdAt, rated, visibility, source, timeControl, winnerId,
  durationSec, meta, tournamentId FROM records`;

function putRecord(rec) {
  const v = summaryValues(rec);
  getDb().prepare(`INSERT OR REPLACE INTO records
    (id, data, createdAt, playerB, playerW, nameB, nameW, result, resultDetail,
     moveCount, opening, pub, visibility, source, timeControl, rated, winnerId, durationSec, meta, tournamentId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      rec.id, JSON.stringify(rec), rec.createdAt || Date.now(),
      v.playerB, v.playerW, v.nameB, v.nameW, v.result, v.resultDetail,
      v.moveCount, v.opening, v.pub, v.visibility, v.source, v.timeControl,
      v.rated, v.winnerId, v.durationSec, v.meta, v.tournamentId
    );
}

/**
 * 完整棋谱列表（含 moves）——**仅在确实需要整谱时使用**。
 * 列表 / 检索类场景请改用 listSummaries()，否则会逐条解析整谱（PLAN §Q7-2）。
 */
function listRecords(limit = 500) {
  const rows = getDb()
    .prepare('SELECT data FROM records ORDER BY createdAt DESC, id DESC LIMIT ?')
    .all(limit);
  return rows.map((r) => JSON.parse(r.data));
}

/**
 * 摘要列表（PLAN §Q7-2）：只读标量列，完全不触碰 data 里的整谱。
 * @param {{playerId?:string|null, pub?:boolean|null, tournamentId?:string|null, limit?:number, offset?:number}} opts
 */
function listSummaries({ playerId = null, pub = null, tournamentId = null, limit = 100, offset = 0 } = {}) {
  const conds = [];
  const params = [];
  if (playerId) {
    conds.push('(playerB = ? OR playerW = ?)');
    params.push(playerId, playerId);
  }
  if (pub !== null && pub !== undefined) {
    conds.push('pub = ?');
    params.push(pub ? 1 : 0);
  }
  if (tournamentId) {
    conds.push('tournamentId = ?');
    params.push(tournamentId);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = getDb()
    .prepare(`${SUMMARY_SELECT} ${where} ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, limit), Math.max(0, offset));
  return rows.map(rowToSummary);
}

/** 摘要总数（分页用；比拉全量再取 length 便宜得多） */
function countSummaries({ playerId = null, pub = null } = {}) {
  const conds = [];
  const params = [];
  if (playerId) {
    conds.push('(playerB = ? OR playerW = ?)');
    params.push(playerId, playerId);
  }
  if (pub !== null && pub !== undefined) {
    conds.push('pub = ?');
    params.push(pub ? 1 : 0);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return getDb().prepare(`SELECT COUNT(*) AS n FROM records ${where}`).get(...params).n;
}

/**
 * 为存量棋谱回填摘要列（幂等）：以 moveCount IS NULL 判定"尚未回填"。
 * 老库首次启动会扫描全部棋谱一次（一次性成本），之后不再执行。
 * @returns {number} 本次回填条数
 */
function backfillRecordSummaries() {
  const d = getDb();
  const rows = d.prepare('SELECT id, data FROM records WHERE moveCount IS NULL').all();
  if (!rows.length) return 0;
  const upd = d.prepare(`UPDATE records SET
    playerB=@playerB, playerW=@playerW, nameB=@nameB, nameW=@nameW, result=@result,
    resultDetail=@resultDetail, moveCount=@moveCount, opening=@opening, pub=@pub,
    visibility=@visibility, source=@source, timeControl=@timeControl, rated=@rated,
    winnerId=@winnerId, durationSec=@durationSec, meta=@meta,
    tournamentId=@tournamentId WHERE id=@id`);
  const tx = d.transaction((list) => {
    for (const r of list) {
      let rec;
      try { rec = JSON.parse(r.data); } catch (_) { rec = null; }
      // 数据损坏也写入占位值——否则每次启动都会重复扫描同一条
      upd.run(rec
        ? { ...summaryValues(rec), id: r.id }
        : {
          playerB: null, playerW: null, nameB: null, nameW: null, result: null, resultDetail: null,
          moveCount: 0, opening: null, pub: 0, visibility: 'private', source: null, timeControl: null,
          rated: 1, winnerId: null, durationSec: null, meta: null, tournamentId: null, id: r.id,
        });
    }
  });
  tx(rows);
  return rows.length;
}

/**
 * 检索棋谱（条件可组合，全部可选）：
 * @param {object} q
 *  - playerId: 按玩家过滤（先手或后手）
 *  - movesMin / movesMax: 手数范围
 *  - result: 'b' | 'w' | '-' | null
 *  - opening: 开局特征（前 N 手 USI 序列，如 '7g7f,3c3d'）
 *  - query: 关键词（选手名 / 走法片段）
 *  - limit
 */
function searchRecords(q = {}) {
  const conds = [];
  const params = [];
  if (q.playerId) {
    conds.push('(playerB = ? OR playerW = ?)');
    params.push(q.playerId, q.playerId);
  }
  if (q.pub !== null && q.pub !== undefined) {
    conds.push('pub = ?');
    params.push(q.pub ? 1 : 0);
  }
  if (Number.isFinite(q.movesMin)) {
    conds.push('moveCount >= ?');
    params.push(q.movesMin);
  }
  if (Number.isFinite(q.movesMax)) {
    conds.push('moveCount <= ?');
    params.push(q.movesMax);
  }
  if (q.result) {
    conds.push('result = ?');
    params.push(q.result);
  }
  if (q.opening) {
    // 开局特征：前 N 手完全匹配（USI 序列）
    const seq = String(q.opening).split(',').map((s) => s.trim()).filter(Boolean);
    if (seq.length) {
      const pat = seq.join(',');
      if (seq.length <= OPENING_N) {
        // opening 列已存前 OPENING_N 手 → 前缀匹配即可（快路径，不解析 JSON）
        conds.push('(opening = ? OR opening LIKE ?)');
        params.push(pat, `${pat},%`);
      } else {
        // 超出入库长度：回退逐手比对（慢路径，极少触发）
        const checks = seq.map((_, i) => `json_extract(data, '$.moves[' || ${i} || ']') = ?`).join(' AND ');
        conds.push(`json_array_length(json_extract(data, '$.moves')) >= ? AND (${checks})`);
        params.push(seq.length, ...seq);
      }
    }
  }
  if (q.query) {
    // 关键词：优先匹配双方名（标量列）；走法片段搜索仍需扫 data，故放在最后
    const kw = `%${String(q.query)}%`;
    conds.push('(nameB LIKE ? OR nameW LIKE ? OR data LIKE ?)');
    params.push(kw, kw, kw);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(Number(q.limit) || 100, 500)); // P2-5：补下界（旧实现 limit=-1 → SQLite LIMIT -1 = 无限制）
  const rows = getDb()
    .prepare(`${SUMMARY_SELECT} ${where} ORDER BY createdAt DESC, id DESC LIMIT ${limit}`)
    .all(...params);
  return rows.map(rowToSummary);
}

/**
 * 手动 WAL checkpoint（把 `-wal` 里已提交的内容并回主库，并截断该文件）。
 *
 * ## 为什么需要
 * WAL 模式下写入先进 `-wal`，SQLite 只在自动 checkpoint（默认 1000 页）或**最后一个连接关闭**时
 * 才并回主库。本服务是**长期运行的单连接**，"最后一个连接关闭"几乎不会发生，
 * 于是一次大事务（如批量导入棋谱）留下的 `-wal` 会一直挂在磁盘上——
 * 实测出现过 `-wal`(4MB) 比主库(128KB) 还大 30 倍。
 *
 * ## ⚠️ 它不是"备份的一部分"（这点容易搞反）
 * **备份不需要它**：`src/backup.js` 用的是 `VACUUM INTO`，走一次读事务拿**一致性快照**，
 * 本身就把 WAL 里未合并的内容算进去了。所以"不 checkpoint 会丢备份"是**错的**。
 * 这里做它只是为了让 `-wal` 不白占空间、崩溃后回放更快。
 *
 * @returns {boolean} 成功与否（失败只记日志，不影响服务）
 */
function checkpointWal() {
  try {
    getDb().pragma('wal_checkpoint(TRUNCATE)');
    return true;
  } catch (err) {
    log.error('storage', 'WAL checkpoint 失败', { err });
    return false;
  }
}

/**
 * ⚠️ **已废弃（PLAN §M4，2026-09-15）**：会话的**唯一来源是 kv**（`sessions/<id>.json`，
 * 由 `auth.identify` / `auth.upsertSession` 写入）。
 *
 * 这里的 `sessions` **表**是历史遗留的第二条路，此前只有 `accounts.migrateGuestData` 在用
 * （而且因为与 kv 不互通，迁移实际是无效的）。该调用已改为 `auth.getSessionRaw` / `auth.saveSession`。
 *
 * **不要在新代码里用它**：读它拿不到真正在用的会话；
 * 真正需要读会话请用 `auth.listSessions()` / `auth.getSessionRaw()`。
 * 保留函数体只是为了不破坏可能的外部引用与老数据，后续清理时可整表删除。
 */
function sessionExists(id) {
  return !!getDb().prepare('SELECT 1 FROM sessions WHERE id = ?').get(id);
}

/** 棋谱总数（首页统计胶囊用） */
function countRecords() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM records').get().n;
}

function getSessionById(id) {
  const row = getDb().prepare('SELECT data FROM sessions WHERE id = ?').get(id);
  return row ? JSON.parse(row.data) : null;
}

function putSession(session) {
  getDb().prepare('INSERT OR REPLACE INTO sessions (id, data) VALUES (?, ?)')
    .run(session.id, JSON.stringify(session));
}

function listSessions() {
  const rows = getDb().prepare('SELECT data FROM sessions').all();
  return rows.map((r) => JSON.parse(r.data));
}

/**
 * 删除会话（PLAN §U5 游客清理用）。
 * @returns {number} 实际删除行数（0 = 不存在）
 */
function deleteSession(id) {
  return getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id).changes;
}

/**
 * 删除棋谱（PLAN §U5 游客清理用）。
 *
 * ⚠️ 只删 `records` 表里的行。棋谱的**导出文件**（RECORDS_DIR 下的 .kif/.csa，若有）
 * 属于历史遗留产物，不在本函数的职责内——清理逻辑若要一并清，需自行处理。
 * @returns {number} 实际删除行数（0 = 不存在）
 */
function deleteRecord(id) {
  return getDb().prepare('DELETE FROM records WHERE id = ?').run(id).changes;
}

// ---------------- gamesnapshots：进行中对局快照（重启恢复） ----------------
function putGameSnapshot(roomId, data) {
  getDb().prepare('INSERT OR REPLACE INTO gamesnapshots (roomId, data, savedAt) VALUES (?, ?, ?)')
    .run(roomId, JSON.stringify(data), Date.now());
}

function getGameSnapshot(roomId) {
  const row = getDb().prepare('SELECT data FROM gamesnapshots WHERE roomId = ?').get(roomId);
  return row ? JSON.parse(row.data) : null;
}

function listGameSnapshots() {
  const rows = getDb().prepare('SELECT roomId, data FROM gamesnapshots').all();
  return rows.map((r) => ({ roomId: r.roomId, data: JSON.parse(r.data) }));
}

function deleteGameSnapshot(roomId) {
  getDb().prepare('DELETE FROM gamesnapshots WHERE roomId = ?').run(roomId);
}

// ---------------- puzzles：题库 / 每日题（1.6） ----------------
function mapPuzzle(row) {
  if (!row) return null;
  let solution;
  try { solution = JSON.parse(row.solution); } catch (_) { solution = []; }
  let tags;
  try { tags = row.tags ? JSON.parse(row.tags) : []; } catch (_) { tags = []; }
  return {
    id: row.id,
    type: row.type,
    sfen: row.sfen,
    solution: Array.isArray(solution) ? solution : [],
    difficulty: row.difficulty,
    tags: Array.isArray(tags) ? tags : [],
    source: row.source,
    license: row.license,
    status: row.status,
    createdAt: row.createdAt,
  };
}

function listPuzzles(limit = 200) {
  return getDb().prepare('SELECT * FROM puzzles ORDER BY createdAt ASC, id ASC LIMIT ?').all(Math.max(1, Math.min(1000, limit))).map(mapPuzzle);
}

function listActivePuzzleIds() {
  return getDb().prepare("SELECT id FROM puzzles WHERE status = 'active' ORDER BY id ASC").all().map((r) => r.id);
}

function getPuzzleById(id) {
  return mapPuzzle(getDb().prepare('SELECT * FROM puzzles WHERE id = ?').get(id));
}

function putPuzzle(p) {
  getDb().prepare(`INSERT OR REPLACE INTO puzzles
    (id, type, sfen, solution, difficulty, tags, source, license, status, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    p.id, p.type, p.sfen, JSON.stringify(p.solution || []),
    Number(p.difficulty) || 1, JSON.stringify(p.tags || []),
    p.source || null, p.license || null, p.status || 'active',
    p.createdAt || Date.now()
  );
}

function setPuzzleStatus(id, status) {
  return getDb().prepare('UPDATE puzzles SET status = ? WHERE id = ?')
    .run(status === 'active' ? 'active' : 'disabled', id).changes;
}

function getPuzzleAttempt(playerId, puzzleId, day) {
  return getDb().prepare('SELECT * FROM puzzle_attempts WHERE playerId = ? AND puzzleId = ? AND day = ?')
    .get(playerId, puzzleId, day) || null;
}

function putPuzzleAttempt(playerId, puzzleId, day, { ok = false, attempts = 0 } = {}) {
  const prev = getPuzzleAttempt(playerId, puzzleId, day);
  const now = Date.now();
  const firstAt = prev && prev.firstAt ? prev.firstAt : now;
  const wasSolved = !!(prev && prev.ok);
  const solvedAt = (prev && prev.solvedAt) || ((ok || wasSolved) ? now : null);
  getDb().prepare(`INSERT OR REPLACE INTO puzzle_attempts
    (playerId, puzzleId, day, ok, attempts, firstAt, solvedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    playerId, puzzleId, day, (ok || wasSolved) ? 1 : 0, Number(attempts) || 0, firstAt, solvedAt
  );
}

function listPuzzleSolvedDays(playerId, sinceDay) {
  return getDb().prepare(`SELECT DISTINCT day FROM puzzle_attempts
    WHERE playerId = ? AND ok = 1 AND day >= ? ORDER BY day DESC`)
    .all(playerId, sinceDay).map((r) => r.day);
}

// ---------------- studies：研究收藏 → 共享研究板（1.9 / schema v7） ----------------
function mapStudy(row) {
  if (!row) return null;
  return {
    id: row.id, ownerId: row.ownerId, title: row.title,
    description: row.description || '',
    inviteCode: row.inviteCode || null,
    visibility: row.visibility, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}
function listStudies({ ownerId = null, includePublic = false } = {}) {
  let rows;
  if (ownerId && includePublic) {
    rows = getDb().prepare("SELECT * FROM studies WHERE ownerId = ? OR visibility = 'public' ORDER BY updatedAt DESC").all(ownerId);
  } else if (ownerId) {
    rows = getDb().prepare('SELECT * FROM studies WHERE ownerId = ? ORDER BY updatedAt DESC').all(ownerId);
  } else if (includePublic) {
    rows = getDb().prepare("SELECT * FROM studies WHERE visibility = 'public' ORDER BY updatedAt DESC").all();
  } else {
    rows = [];
  }
  return rows.map(mapStudy);
}
function getStudy(id) { return mapStudy(getDb().prepare('SELECT * FROM studies WHERE id = ?').get(id)); }
function putStudy(st) {
  // ⚠️ 必须是全列 REPLACE：缺列会让旧更新把 description / inviteCode 静默清空。
  getDb().prepare(`INSERT OR REPLACE INTO studies
    (id, ownerId, title, description, inviteCode, visibility, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    st.id, st.ownerId, st.title, st.description || null, st.inviteCode || null,
    st.visibility || 'private', st.createdAt || Date.now(), st.updatedAt || Date.now()
  );
}
function deleteStudy(id) {
  const db = getDb();
  const run = db.transaction(() => {
    const r = db.prepare('DELETE FROM studies WHERE id = ?').run(id).changes;
    db.prepare('DELETE FROM study_items WHERE studyId = ?').run(id);
    db.prepare('DELETE FROM study_comments WHERE studyId = ?').run(id);
    // 删研究级联清理变着记录，避免留下孤儿行。
    db.prepare('DELETE FROM study_variations WHERE studyId = ?').run(id);
    return r;
  });
  return run();
}
function findStudyByInvite(inviteCode) {
  if (!inviteCode) return null;
  return mapStudy(getDb().prepare('SELECT * FROM studies WHERE inviteCode = ?').get(String(inviteCode)));
}
function mapStudyItem(row) {
  if (!row) return null;
  return {
    studyId: row.studyId, recordId: row.recordId, ply: row.ply,
    note: row.note || '', sort: row.sort || 0, addedBy: row.addedBy || null,
  };
}
function listStudyItems(studyId) {
  return getDb().prepare('SELECT * FROM study_items WHERE studyId = ? ORDER BY sort ASC, recordId ASC').all(studyId).map(mapStudyItem);
}
function getStudyItem(studyId, recordId, ply = 0) {
  return mapStudyItem(getDb().prepare('SELECT * FROM study_items WHERE studyId = ? AND recordId = ? AND ply = ?')
    .get(studyId, recordId, Number(ply) || 0));
}
function putStudyItem(item) {
  getDb().prepare(`INSERT OR REPLACE INTO study_items (studyId, recordId, ply, note, sort, addedBy)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    item.studyId, item.recordId, Number(item.ply) || 0, item.note || null,
    Number(item.sort) || 0, item.addedBy || null
  );
}
function deleteStudyItem(studyId, recordId, ply = 0) {
  const db = getDb();
  const p = Number(ply) || 0;
  const run = db.transaction(() => {
    const n = db.prepare('DELETE FROM study_items WHERE studyId = ? AND recordId = ? AND ply = ?')
      .run(studyId, recordId, p).changes;
    // 删条目时级联删除其下变着：之后即使重新加回同 (recordId, ply) 条目，旧变着也不会复活。
    db.prepare('DELETE FROM study_variations WHERE studyId = ? AND recordId = ? AND basePly = ?')
      .run(studyId, recordId, p);
    return n;
  });
  return run();
}

// 研究评论（schema v7）：recordId 可空（整篇研究评论）；ply 默认 0。
function mapStudyComment(row) {
  if (!row) return null;
  return {
    id: row.id, studyId: row.studyId, recordId: row.recordId || null,
    ply: Number(row.ply) || 0, authorId: row.authorId, body: row.body, createdAt: row.createdAt,
  };
}
function listStudyComments(studyId) {
  return getDb().prepare('SELECT * FROM study_comments WHERE studyId = ? ORDER BY createdAt ASC, id ASC')
    .all(studyId).map(mapStudyComment);
}
function getStudyComment(id) {
  return mapStudyComment(getDb().prepare('SELECT * FROM study_comments WHERE id = ?').get(id));
}
function putStudyComment(c) {
  getDb().prepare(`INSERT OR REPLACE INTO study_comments
    (id, studyId, recordId, ply, authorId, body, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    c.id, c.studyId, c.recordId || null, Number(c.ply) || 0, c.authorId, c.body, Number(c.createdAt) || Date.now()
  );
}
function deleteStudyComment(id) {
  return getDb().prepare('DELETE FROM study_comments WHERE id = ?').run(id).changes;
}

// 研究变着记录（schema v8）：依附于 (studyId, recordId, basePly) 条目；moves 以 JSON 数组存储。
function mapStudyVariation(row) {
  if (!row) return null;
  let moves = [];
  try {
    const parsed = JSON.parse(row.moves);
    if (Array.isArray(parsed)) moves = parsed.filter((m) => typeof m === 'string');
  } catch (_) { moves = []; }
  return {
    id: row.id,
    studyId: row.studyId,
    recordId: row.recordId,
    basePly: Number(row.basePly) || 0,
    moves,
    note: row.note || '',
    authorId: row.authorId,
    createdAt: row.createdAt,
  };
}
function listStudyVariations(studyId) {
  return getDb().prepare(`SELECT * FROM study_variations WHERE studyId = ?
    ORDER BY createdAt ASC, rowid ASC`).all(studyId).map(mapStudyVariation);
}
function getStudyVariation(id) {
  return mapStudyVariation(getDb().prepare('SELECT * FROM study_variations WHERE id = ?').get(id));
}
function putStudyVariation(v) {
  const moves = Array.isArray(v.moves) ? v.moves : [];
  getDb().prepare(`INSERT OR REPLACE INTO study_variations
    (id, studyId, recordId, basePly, moves, note, authorId, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    v.id, v.studyId, v.recordId, Number(v.basePly) || 0, JSON.stringify(moves),
    v.note || null, v.authorId, Number(v.createdAt) || Date.now()
  );
}
function deleteStudyVariation(id) {
  return getDb().prepare('DELETE FROM study_variations WHERE id = ?').run(id).changes;
}
function countStudyVariations(studyId) {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM study_variations WHERE studyId = ?').get(studyId);
  return row ? Number(row.n) || 0 : 0;
}
function deleteStudyVariationsForItem(studyId, recordId, basePly = 0) {
  return getDb().prepare('DELETE FROM study_variations WHERE studyId = ? AND recordId = ? AND basePly = ?')
    .run(studyId, recordId, Number(basePly) || 0).changes;
}

// ---------------- seasons：赛季快照（1.8） ----------------
function mapSeason(row) {
  if (!row) return null;
  let data;
  try { data = row.data ? JSON.parse(row.data) : null; } catch (_) { data = null; }
  return {
    id: row.id, name: row.name, startsAt: row.startsAt || null, endsAt: row.endsAt || null,
    status: row.status || 'open', data, createdAt: row.createdAt, closedAt: row.closedAt || null,
  };
}
function putSeason(s) {
  getDb().prepare(`INSERT OR REPLACE INTO seasons (id, name, startsAt, endsAt, status, data, createdAt, closedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    s.id, s.name, s.startsAt || null, s.endsAt || null, s.status || 'open',
    s.data ? JSON.stringify(s.data) : null, s.createdAt || Date.now(), s.closedAt || null
  );
}
function getSeason(id) {
  return mapSeason(getDb().prepare('SELECT * FROM seasons WHERE id = ?').get(id));
}
function listSeasons(limit = 50) {
  return getDb().prepare('SELECT * FROM seasons ORDER BY createdAt DESC LIMIT ?')
    .all(Math.max(1, Math.min(100, Number(limit) || 50))).map(mapSeason);
}

// ---------------- notifications：站内通知中心（1.7） ----------------
function mapNotification(row) {
  if (!row) return null;
  let data;
  try { data = row.data ? JSON.parse(row.data) : null; } catch (_) { data = null; }
  return {
    id: row.id,
    playerId: row.playerId,
    type: row.type,
    title: row.title,
    body: row.body || '',
    data,
    read: !!row.readAt,
    readAt: row.readAt || null,
    createdAt: row.createdAt,
  };
}
function putNotification(n) {
  const r = getDb().prepare(`INSERT OR IGNORE INTO notifications
    (id, playerId, type, title, body, data, dedupeKey, readAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    n.id, n.playerId, n.type, n.title, n.body || null,
    n.data ? JSON.stringify(n.data) : null, n.dedupeKey || null, n.readAt || null, n.createdAt || Date.now()
  );
  if (r.changes) pruneNotifications(n.playerId);
  return r.changes > 0;
}
function listNotifications(playerId, { limit = 30, offset = 0 } = {}) {
  return getDb().prepare(`SELECT * FROM notifications WHERE playerId = ?
    ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`)
    .all(playerId, Math.max(1, Math.min(100, Number(limit) || 30)), Math.max(0, Number(offset) || 0))
    .map(mapNotification);
}
function unreadNotificationCount(playerId) {
  return getDb().prepare('SELECT COUNT(*) AS n FROM notifications WHERE playerId = ? AND readAt IS NULL')
    .get(playerId).n;
}
function markNotificationRead(playerId, id) {
  return getDb().prepare('UPDATE notifications SET readAt = ? WHERE playerId = ? AND id = ? AND readAt IS NULL')
    .run(Date.now(), playerId, id).changes;
}
function markAllNotificationsRead(playerId) {
  return getDb().prepare('UPDATE notifications SET readAt = ? WHERE playerId = ? AND readAt IS NULL')
    .run(Date.now(), playerId).changes;
}
function pruneNotifications(playerId, keep = 200) {
  return getDb().prepare(`DELETE FROM notifications WHERE playerId = ? AND id NOT IN (
    SELECT id FROM notifications WHERE playerId = ? ORDER BY createdAt DESC, id DESC LIMIT ?
  )`).run(playerId, playerId, Math.max(10, Number(keep) || 200)).changes;
}

// ---------------- 开局统计（1.9）：只读公开棋谱的 meta.opening 标签 ----------------
function openingTagStats(limit = 500) {
  return getDb().prepare(`SELECT TRIM(json_extract(meta, '$.opening')) AS openingTag,
      COUNT(*) AS n,
      SUM(CASE WHEN result = 'b' THEN 1 ELSE 0 END) AS blackWins,
      SUM(CASE WHEN result = 'w' THEN 1 ELSE 0 END) AS whiteWins,
      SUM(CASE WHEN result = '-' THEN 1 ELSE 0 END) AS draws
    FROM records
    WHERE pub = 1 AND meta IS NOT NULL
      AND TRIM(json_extract(meta, '$.opening')) <> ''
    GROUP BY openingTag
    ORDER BY n DESC
    LIMIT ?`).all(Math.max(1, Math.min(2000, limit)));
}
function countPublicRecords() {
  return getDb().prepare('SELECT COUNT(*) AS n FROM records WHERE pub = 1').get().n;
}

// ---------------- corr_games：异步长局（1.8） ----------------
function mapCorrGame(row) {
  if (!row) return null;
  let moves;
  try { moves = JSON.parse(row.moves || '[]'); } catch (_) { moves = []; }
  return {
    id: row.id,
    startSfen: row.startSfen,
    moves: Array.isArray(moves) ? moves : [],
    playerB: row.playerB,
    playerW: row.playerW,
    timePerMoveMs: row.timePerMoveMs,
    deadlineB: row.deadlineB || null,
    deadlineW: row.deadlineW || null,
    status: row.status,
    result: row.result || null,
    resultDetail: row.resultDetail || null,
    drawOfferBy: row.drawOfferBy || null,
    drawOfferedAt: row.drawOfferedAt || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
function putCorrGame(g) {
  getDb().prepare(`INSERT OR REPLACE INTO corr_games
    (id, startSfen, moves, playerB, playerW, timePerMoveMs, deadlineB, deadlineW, status, result, resultDetail, drawOfferBy, drawOfferedAt, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    g.id, g.startSfen, JSON.stringify(g.moves || []), g.playerB, g.playerW,
    g.timePerMoveMs, g.deadlineB || null, g.deadlineW || null,
    g.status || 'playing', g.result || null, g.resultDetail || null,
    g.drawOfferBy || null, g.drawOfferedAt || null, g.createdAt || Date.now(), g.updatedAt || Date.now()
  );
}
function getCorrGame(id) {
  return mapCorrGame(getDb().prepare('SELECT * FROM corr_games WHERE id = ?').get(id));
}
function listCorrGames(playerId) {
  return getDb().prepare('SELECT * FROM corr_games WHERE playerB = ? OR playerW = ? ORDER BY updatedAt DESC LIMIT 100')
    .all(playerId, playerId).map(mapCorrGame);
}
function updateCorrGame(g) {
  getDb().prepare(`UPDATE corr_games SET moves = ?, deadlineB = ?, deadlineW = ?, status = ?, result = ?, resultDetail = ?,
    drawOfferBy = ?, drawOfferedAt = ?, updatedAt = ? WHERE id = ?`).run(
    JSON.stringify(g.moves || []), g.deadlineB || null, g.deadlineW || null,
    g.status, g.result || null, g.resultDetail || null,
    g.drawOfferBy || null, g.drawOfferedAt || null, g.updatedAt || Date.now(), g.id
  );
}
function listCorrDue(now = Date.now()) {
  return getDb().prepare(`SELECT * FROM corr_games WHERE status = 'playing'
    AND ((deadlineB IS NOT NULL AND deadlineB <= ?) OR (deadlineW IS NOT NULL AND deadlineW <= ?))`)
    .all(now, now).map(mapCorrGame);
}

// ---------------- account_tokens：邮箱验证 / 找回令牌（1.7） ----------------
function putAccountToken(t) {
  getDb().prepare(`INSERT INTO account_tokens
    (id, accountId, purpose, tokenHash, expiresAt, usedAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    t.id, t.accountId, t.purpose, t.tokenHash, t.expiresAt, null, t.createdAt || Date.now()
  );
}
function getAccountToken(tokenHash) {
  return getDb().prepare('SELECT * FROM account_tokens WHERE tokenHash = ?').get(tokenHash) || null;
}
function useAccountToken(id) {
  return getDb().prepare('UPDATE account_tokens SET usedAt = ? WHERE id = ? AND usedAt IS NULL')
    .run(Date.now(), id).changes;
}
function deleteAccountTokens(accountId, purposePrefix = null) {
  if (purposePrefix) {
    return getDb().prepare('DELETE FROM account_tokens WHERE accountId = ? AND purpose LIKE ?')
      .run(accountId, `${purposePrefix}%`).changes;
  }
  return getDb().prepare('DELETE FROM account_tokens WHERE accountId = ?').run(accountId).changes;
}

// ---------------- social：好友 / 关注 / 拉黑 / 约战（1.7） ----------------
function getFriendship(a, b) {
  return getDb().prepare('SELECT * FROM friendships WHERE a = ? AND b = ?').get(a, b) || null;
}
function listFriendships(playerId) {
  return getDb().prepare('SELECT * FROM friendships WHERE a = ? OR b = ? ORDER BY updatedAt DESC')
    .all(playerId, playerId);
}
function putFriendship(a, b, status) {
  const now = Date.now();
  getDb().prepare(`INSERT INTO friendships (a, b, status, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(a, b) DO UPDATE SET status = excluded.status, updatedAt = excluded.updatedAt`)
    .run(a, b, status, now, now);
}
function deleteFriendship(a, b) {
  return getDb().prepare('DELETE FROM friendships WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)')
    .run(a, b, b, a).changes;
}
function putFollow(followerId, followeeId) {
  getDb().prepare('INSERT OR IGNORE INTO follows (followerId, followeeId, createdAt) VALUES (?, ?, ?)')
    .run(followerId, followeeId, Date.now());
}
function deleteFollow(followerId, followeeId) {
  return getDb().prepare('DELETE FROM follows WHERE followerId = ? AND followeeId = ?')
    .run(followerId, followeeId).changes;
}
function listFollowing(playerId) {
  return getDb().prepare('SELECT followeeId AS id FROM follows WHERE followerId = ? ORDER BY createdAt DESC')
    .all(playerId).map((r) => r.id);
}
function listFollowers(playerId) {
  return getDb().prepare('SELECT followerId AS id FROM follows WHERE followeeId = ? ORDER BY createdAt DESC')
    .all(playerId).map((r) => r.id);
}
function getBlock(a, b) {
  return getDb().prepare('SELECT * FROM blocks WHERE a = ? AND b = ?').get(a, b) || null;
}
function putBlock(a, b) {
  getDb().prepare('INSERT OR IGNORE INTO blocks (a, b, createdAt) VALUES (?, ?, ?)').run(a, b, Date.now());
}
function deleteBlock(a, b) {
  return getDb().prepare('DELETE FROM blocks WHERE a = ? AND b = ?').run(a, b).changes;
}
function listBlocks(playerId) {
  return getDb().prepare('SELECT b AS id FROM blocks WHERE a = ? ORDER BY createdAt DESC')
    .all(playerId).map((r) => r.id);
}
function getChallenge(id) {
  return getDb().prepare('SELECT * FROM challenges WHERE id = ?').get(id) || null;
}
function putChallenge(c) {
  getDb().prepare(`INSERT OR REPLACE INTO challenges
    (id, fromId, toId, timeControl, handicap, rated, createdAt, expiresAt, status, roomId, code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    c.id, c.fromId, c.toId, c.timeControl || null, c.handicap || null,
    c.rated ? 1 : 0, c.createdAt || Date.now(), c.expiresAt || 0, c.status || 'pending',
    c.roomId || null, c.code || null
  );
}
function listChallenges(playerId, now = Date.now()) {
  return getDb().prepare(`SELECT * FROM challenges
    WHERE (fromId = ? OR toId = ?) AND status IN ('pending', 'accepted')
    ORDER BY createdAt DESC LIMIT 50`).all(playerId, playerId)
    .filter((c) => c.status !== 'pending' || c.expiresAt > now);
}
function deleteChallenge(id) {
  return getDb().prepare('DELETE FROM challenges WHERE id = ?').run(id).changes;
}

function markChallengeAccepted(id, roomId, code) {
  return getDb().prepare("UPDATE challenges SET status = 'accepted', roomId = ?, code = ? WHERE id = ?")
    .run(roomId, code, id).changes;
}

// ---------------- 兼容旧导出（供仍引用 RECORDS_DIR 的代码） ----------------
function ensureDataDirs() {
  ensureDir(DATA_DIR);
  getDb(); // 初始化库（含迁移）
}

function listRecordFiles(exts = ['.json']) {
  // 旧接口返回文件路径数组；SQLite 下返回空（业务已改用表接口）
  return [];
}

/**
 * 以外部传入的 id 为键的表用无原型对象承载：否则 `__proto__` / `constructor` 会查到内建对象，
 * 被当成一条存在的记录，写入时还会污染全局原型。
 */
function asTable(data) {
  return Object.assign(Object.create(null), data && typeof data === 'object' && !Array.isArray(data) ? data : {});
}

module.exports = {
  asTable,
  DATA_DIR,
  DB_PATH, // src/backup.js 需要（避免在别处重复推导路径）
  RECORDS_DIR,
  SESSIONS_DIR,
  ensureDataDirs,
  readJson,
  writeJson,
  deleteJson,
  listJsonByPrefix,
  listRecordFiles,
  // 表级接口
  recordExists,
  getRecordById,
  putRecord,
  listRecords,
  listSummaries,
  countSummaries,
  backfillRecordSummaries,
  searchRecords,
  countRecords,
  checkpointWal, // WAL 截断（备份后顺手做，避免 -wal 白占空间）
  deleteRecord, // §U5 游客清理
  sessionExists,
  getSessionById,
  putSession,
  listSessions,
  deleteSession, // §U5 游客清理
  // gamesnapshots
  putGameSnapshot,
  getGameSnapshot,
  listGameSnapshots,
  deleteGameSnapshot,
  // studies（1.9）
  listStudies,
  getStudy,
  putStudy,
  deleteStudy,
  findStudyByInvite,
  listStudyItems,
  getStudyItem,
  putStudyItem,
  deleteStudyItem,
  listStudyComments,
  getStudyComment,
  putStudyComment,
  deleteStudyComment,
  listStudyVariations,
  getStudyVariation,
  putStudyVariation,
  deleteStudyVariation,
  countStudyVariations,
  deleteStudyVariationsForItem,
  // seasons（1.8）
  putSeason,
  getSeason,
  listSeasons,
  // notifications（1.7）
  putNotification,
  listNotifications,
  unreadNotificationCount,
  markNotificationRead,
  markAllNotificationsRead,
  pruneNotifications,
  // 开局统计（1.9）
  openingTagStats,
  countPublicRecords,
  // corr_games（1.8）
  putCorrGame,
  getCorrGame,
  listCorrGames,
  updateCorrGame,
  listCorrDue,
  // account_tokens（1.7）
  putAccountToken,
  getAccountToken,
  useAccountToken,
  deleteAccountTokens,
  // social（1.7）
  getFriendship,
  listFriendships,
  putFriendship,
  deleteFriendship,
  putFollow,
  deleteFollow,
  listFollowing,
  listFollowers,
  getBlock,
  putBlock,
  deleteBlock,
  listBlocks,
  getChallenge,
  putChallenge,
  listChallenges,
  deleteChallenge,
  markChallengeAccepted,
  // puzzles（1.6）
  listPuzzles,
  listActivePuzzleIds,
  getPuzzleById,
  putPuzzle,
  setPuzzleStatus,
  getPuzzleAttempt,
  putPuzzleAttempt,
  listPuzzleSolvedDays,
  // 仅供测试/工具
  _getDb: getDb,
};
