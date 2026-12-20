/**
 * src/http/routes/health.js — 健康/就绪探针 + 管理员运行态诊断（task-5 运维加固）
 *
 * 三层接口，公开面**最小化**（旧版 /healthz 公开了 version/uptime/db/rooms/queue/mem，
 * 等于把版本、规模与内部状态暴露给任何人；现在这些只保留给管理员）：
 *
 *   GET /healthz                liveness：始终 200 `{ ok: true }`，无需鉴权
 *   GET /readyz                 readiness：就绪 200 `{ ok:true, ready:true, state:"ready" }`；
 *                               未就绪 503 `{ ok:false, ready:false, state:"starting"|"draining"|"degraded" }`
 *   GET /api/admin/ops/health   管理员诊断（`x-admin-token`，走既有 checkAdmin）：
 *                               详细运行态（db/rooms/queue/mem/http/ws/fatal/logs/shutdown/...）
 *
 * 语义约定：
 *  - `/healthz` 是**存活**探针：进程还能响应就 200（即使正在排水/DB 抖动也保持 200），
 *    避免编排器在优雅停机/短暂抖动时误杀进程。它永不 5xx、也永不返回内部细节。
 *  - `/readyz` 是**就绪**探针：只有 state=ready 且 DB 只读探针成功才 200；其余一律 503。
 *    - `starting`：启动初始化尚未完成（理论上监听后很快转 ready）；
 *    - `degraded`：进程 state 为 ready 但 DB 探针失败；
 *    - `draining`：已收到停机信号，正在排水/收尾，负载均衡应停止送流量。
 *  - 两个公开探针均带 `Cache-Control: no-store`；503 额外带 `Retry-After: 5`。
 *  - **探针自身绝不抛 5xx**：DB/房间/状态取值失败都降级为字段级提示，而不是把探针打挂
 *    （否则"进程还活着但某个子系统抖动"会被监控误判为"服务死了"）。
 *  - 管理诊断端点始终 200（未就绪时也 200，`ok/ready/state` 反映真实状态）便于排障；
 *    未授权一律 403 `{ error: '无管理员权限' }`，不泄露任何内部字段。
 *
 * 可测性：`registerHealth(app, options)` 支持注入 `getState` / `probeDb` / `getRooms` /
 * `getRuntime` / `version` / `checkAdmin` / `getMem`，单测无需拉起真实存储/协议；
 * 不传则惰性 require 真实实现（保持旧调用方式 `registerHealth(app)` 兼容）。
 */
'use strict';

const log = require('../../logger');

const NO_STORE = 'no-store';
const RETRY_AFTER = '5';

/**
 * 默认 DB 探针：按主键做一次只读 record 查询；抛错即视为不可用（不产生写入）。
 *
 * ⚠️ 不能用 `storage.readJson()` 做探针：该函数内部 catch 掉查询异常并返回 fallback，
 *    数据库已关闭/损坏时它仍"成功"返回 null → 探针会假阴性。`getRecordById()` 不吞错：
 *    `getDb().prepare(...).get()` 失败会直接抛出，正好被这里捕获为 db.ok=false。
 */
function defaultProbeDb() {
  try {
    require('../../storage').getRecordById('__health_probe__');
    return true;
  } catch (_) {
    return false;
  }
}

/** 默认房间/队列统计（惰性取共享 protocol 单例，避免模块加载时就构造定时器） */
function defaultRooms() {
  try {
    const s = require('../context').protocol.rooms.stats();
    return {
      playing: s.playing || 0,
      waiting: s.waiting || 0,
      reviewing: s.reviewing || 0,
      matching: s.matching || 0,
    };
  } catch (_) {
    return null;
  }
}

/** 默认版本号（来自共享上下文，避免本模块在单测注入场景下提前加载 Protocol） */
function defaultVersion() {
  try {
    return require('../context').VERSION || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

/** 默认管理员校验：复用 http/context 的唯一判定入口 checkAdmin */
function defaultCheckAdmin(req) {
  try {
    return !!require('../context').checkAdmin(req);
  } catch (_) {
    return false;
  }
}

/** 默认内存采样 */
function defaultMem() {
  try {
    const m = process.memoryUsage();
    return {
      rssMB: Math.round(m.rss / 1048576),
      heapUsedMB: Math.round(m.heapUsed / 1048576),
    };
  } catch (_) {
    return {};
  }
}

function safeCall(fn, fallback) {
  try {
    return fn();
  } catch (_) {
    return fallback;
  }
}

/**
 * 计算就绪状态（纯读、永不抛）。
 * @param {object} opts 已解析的依赖
 * @returns {{state:string, ready:boolean, dbOk:boolean}}
 */
function computeReadiness(opts) {
  let state = safeCall(() => opts.getState(), 'unknown');
  if (typeof state !== 'string' || !state) state = 'unknown';
  let dbOk = false;
  try {
    dbOk = !!opts.probeDb();
  } catch (_) {
    dbOk = false;
  }
  if (state === 'ready' && !dbOk) state = 'degraded';
  // 只有 state 恰为 ready 且 DB 探针成功才算就绪；draining/degraded/starting/unknown 都不就绪。
  const ready = state === 'ready' && dbOk;
  return { state, ready, dbOk };
}

/**
 * 构建探针处理函数（可单测）。
 * @param {object} [options]
 */
function createHealthHandlers(options = {}) {
  const opts = options || {};
  const getState = typeof opts.getState === 'function' ? opts.getState : () => 'ready';
  const probeDb = typeof opts.probeDb === 'function' ? opts.probeDb : defaultProbeDb;
  const getRooms = typeof opts.getRooms === 'function' ? opts.getRooms : defaultRooms;
  const getMem = typeof opts.getMem === 'function' ? opts.getMem : defaultMem;
  const getRuntime = typeof opts.getRuntime === 'function' ? opts.getRuntime : () => ({});
  const getVersion = typeof opts.version === 'function' ? opts.version : defaultVersion;
  const checkAdmin = typeof opts.checkAdmin === 'function' ? opts.checkAdmin : defaultCheckAdmin;

  /** liveness：公开面只给 {ok:true}；始终 200 */
  function liveness(_req, res) {
    try { res.setHeader('Cache-Control', NO_STORE); } catch (_) { /* 响应头失败不影响探针 */ }
    try {
      res.status(200).json({ ok: true });
    } catch (_) {
      try { res.json({ ok: true }); } catch (__) { /* 连接已断：忽略 */ }
    }
  }

  /** readiness：公开面只给 {ok, ready, state}；DB 故障/排水/启动中 → 503 */
  function readiness(_req, res) {
    let r;
    try {
      r = computeReadiness({ getState, probeDb });
    } catch (_) {
      r = { state: 'unknown', ready: false, dbOk: false };
    }
    try { res.setHeader('Cache-Control', NO_STORE); } catch (_) { /* 忽略 */ }
    if (!r.ready) {
      try { res.setHeader('Retry-After', RETRY_AFTER); } catch (_) { /* 忽略 */ }
    }
    try {
      res.status(r.ready ? 200 : 503).json({ ok: r.ready, ready: r.ready, state: r.state });
    } catch (_) {
      try { res.json({ ok: r.ready, ready: r.ready, state: r.state }); } catch (__) { /* 连接已断 */ }
    }
  }

  /** 管理员诊断：未授权 403；授权后返回详细运行态（始终 200，便于排障） */
  function adminDetail(req, res) {
    let allowed = false;
    try { allowed = !!checkAdmin(req); } catch (_) { allowed = false; }
    try { res.setHeader('Cache-Control', NO_STORE); } catch (_) { /* 忽略 */ }
    if (!allowed) {
      res.status(403).json({ error: '无管理员权限' });
      return;
    }
    const r = safeCall(() => computeReadiness({ getState, probeDb }), { state: 'unknown', ready: false, dbOk: false });
    const out = {
      ok: r.ready,
      ready: r.ready,
      state: r.state,
      ts: Date.now(),
      version: safeCall(() => getVersion(), 'unknown'),
      pid: process.pid,
      node: process.version,
      uptime: Math.round(process.uptime()),
      db: { ok: r.dbOk },
      rooms: { playing: 0, waiting: 0, reviewing: 0 },
      queue: { matching: 0 },
      mem: {},
      logs: { level: log.getLevel(), format: log.getFormat() },
    };
    try {
      const rooms = getRooms();
      if (rooms) {
        out.rooms = {
          playing: rooms.playing || 0,
          waiting: rooms.waiting || 0,
          reviewing: rooms.reviewing || 0,
        };
        out.queue = { matching: rooms.matching || 0 };
      }
    } catch (_) { /* 房间子系统异常：保留零值，不掩盖也不炸 */ }
    try {
      const mem = getMem();
      if (mem && typeof mem === 'object') out.mem = mem;
    } catch (_) { /* 取不到内存：保留空对象 */ }
    try {
      const rt = getRuntime();
      if (rt && typeof rt === 'object') {
        // 只接收白名单运行态字段，避免外部注入覆盖 ok/ready/state/db 等权威字段
        for (const key of ['startedAt', 'http', 'ws', 'fatal', 'shutdown', 'config']) {
          if (rt[key] !== undefined) out[key] = rt[key];
        }
      }
    } catch (_) { /* 运行态采样失败：保留基础诊断 */ }
    res.status(200).json(out);
  }

  return { liveness, readiness, adminDetail };
}

/**
 * 注册探针路由。保持旧调用签名 `registerHealth(app)` 兼容。
 * @param {import('express').Express} app
 * @param {object} [options] 见文件头注释（测试注入用；生产不传）
 */
module.exports = function registerHealth(app, options = {}) {
  const h = createHealthHandlers(options);
  app.get('/healthz', h.liveness);
  app.get('/readyz', h.readiness);
  app.get('/api/admin/ops/health', h.adminDetail);
};

module.exports.createHealthHandlers = createHealthHandlers;
module.exports.computeReadiness = computeReadiness;
module.exports.defaultProbeDb = defaultProbeDb;
