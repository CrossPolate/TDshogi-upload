/**
 * src/practice.js — 同屏双人练习棋盘（无对手 / 不登录 / 不记战绩 / 不计分 / 无 AI）
 *
 * 设计目标：
 *  - **与正式对局彻底隔离**：不 require rooms / records / ratings / storage / protocol，
 *    不读身份、不写库、不产生棋谱、不广播 WS、不调用引擎。唯一依赖是 `src/game.js`
 *    的规则引擎（与正式对局同一套走法/升变/终局判定）。
 *  - **无持久状态**：每个请求自带完整着法序列 `moves`，服务端从平手初始局面重演并
 *    校验后返回当前局面与合法落点；没有会话 ID / Cookie / 内存棋局，进程重启或换实例
 *    都不丢任何需要恢复的东西（页面刷新即重新开始练习）。
 *  - **成本受控**：着法序列上限 `MAX_PLIES`（512 手）、每手必须是合法 USI 且长度 ≤5；
 *    重演统一委托给 `src/game.js` 的官方轻量入口 `replayMoves`（内部用 `applyMoveFast`：
 *    与 `applyMove` 同一份走法校验，逐手增量追踪千日手并在成局时冻结，不逐手全量枚举
 *    合法着法，最后统一 `updateResult` 判将死/困毙）。实测 400 手约 25–30ms。规则全部在
 *    game.js 一处实现，练习不复制任何规则；练习路由另有独立 per-IP 限流，长记录按 128
 *    手一档加权扣点；全局 /api 限流与 64kb body 限额照常生效。
 *
 * 接口（由 `register(app)` 挂载）：
 *  - POST /api/practice/state  body `{ moves: string[] }`（缺省视为空数组）
 *        → 200 `{ ok:true, state }`；着法记录非法 → 400；过长 → 413。
 *  - POST /api/practice/move   body `{ moves: string[], usi: string }`
 *        → 200 `{ ok:true, state }`；非法/错误方/终局后走子 → 400；过长 → 413。
 *  错误统一 `{ ok:false, code, error }`；限流 429 `{ ok:false, code:'RATE_LIMITED', ... }`。
 *
 * 说明：练习接口**不做身份校验**是有意为之（不登录也能用、不产生任何个人数据）。
 * 客户端提交的 `moves` 不是可信输入，因此服务端始终从初始局面完整重演，绝不信任客户端
 * 传来的局面/结果；任意伪造序列最终只会得到「非法记录」或一个自洽的合法练习局面，
 * 不可能影响正式对局、棋谱或排行榜。
 */
'use strict';

const { STARTING_SFEN, replayMoves: replayGameMoves } = require('./game');
const rateLimit = require('./ratelimit');

/** 单局最多着法数（半回合数）。512 手足够覆盖超长练习局，同时给重演成本封顶。 */
const MAX_PLIES = 512;

/** USI 走法：普通移动 `7g7f` / 升变 `8h2b+`，打入 `P*5e`。 */
const USI_MOVE_RE = /^[1-9][a-i][1-9][a-i]\+?$/;
const USI_DROP_RE = /^[PLNSGBR]\*[1-9][a-i]$/;

// 练习专属限流：60 秒窗口 240 点 / IP。普通手每次 1 点（约 4 次/秒）；
// 长着法记录重演更贵，按 128 手一档加倍（512 手满盘 cost=5，约 48 次/分）。
// 仅挂在本模块的两条 POST 路由上，不用 app.use，不影响全局 /api 限流与停机排水顺序。
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 240;
const limiter = new rateLimit.RateLimiter({ name: 'practice', windowMs: RATE_WINDOW_MS, max: RATE_MAX });
const pruneTimer = setInterval(() => limiter.prune(), RATE_WINDOW_MS);
if (pruneTimer.unref) pruneTimer.unref(); // 不阻止进程/测试退出

/** 失败结果工厂（status 只取 400 / 413；限流 429 由中间件直接返回） */
function fail(status, code, error) {
  return { ok: false, status, code, error };
}

/** 是否合法的 USI 走法串（仅格式；是否为合法着法由规则引擎判定） */
function isUsi(value) {
  return typeof value === 'string'
    && value.length <= 5
    && (USI_MOVE_RE.test(value) || USI_DROP_RE.test(value));
}

/**
 * 规范化并校验 moves 字段。
 * @param {unknown} input
 * @returns {{ok:true, moves:string[]}|{ok:false, status:number, code:string, error:string}}
 */
function normalizeMoves(input) {
  if (input === undefined || input === null) return { ok: true, moves: [] };
  if (!Array.isArray(input)) {
    return fail(400, 'BAD_MOVES', 'moves 必须是数组');
  }
  if (input.length > MAX_PLIES) {
    return fail(413, 'MOVE_LIMIT', `着法记录过长（上限 ${MAX_PLIES} 手），请重新开始`);
  }
  const moves = [];
  for (let i = 0; i < input.length; i += 1) {
    const m = input[i];
    if (!isUsi(m)) {
      return fail(400, 'BAD_MOVES', '着法格式无效，请重新开始');
    }
    moves.push(m);
  }
  return { ok: true, moves };
}

/**
 * 从平手初始局面重演着法序列（服务端权威）。
 *
 * 委托 `src/game.js` 的 `replayMoves`（官方轻量重放入口）：
 *  - 每手用 `applyMoveFast`：走法校验/落子/历史与 `applyMove` 共用同一实现（升变权限、
 *    强制升变、王手自杀、打步诘、二步等全部由规则引擎负责），不逐手全量枚举合法着法；
 *  - `applyMoveFast` 逐手增量追踪千日手（普通 / 连续王手千日手）并冻结终局，终局后若
 *    还有后续着法，`replayMoves` 判记录无效（不会绕过中途千日手）；
 *  - 最后统一 `updateResult()` 判将死 / 困毙（千日手已由快路径判出并冻结）。
 * 练习模块**不复制任何规则**，也不覆盖 Game 的任何方法；game.js 规则变更后练习自动跟随。
 *
 * @param {string[]} moves 已通过 normalizeMoves 的着法数组
 * @returns {{ok:true, game:object}|{ok:false, status:number, code:string, error:string}}
 */
function replayMoves(moves) {
  let r;
  try {
    r = replayGameMoves(moves, STARTING_SFEN);
  } catch (_) {
    return fail(400, 'BAD_MOVES', '着法记录无效，请重新开始');
  }
  if (!r || !r.ok || !r.game) {
    return fail(400, 'BAD_MOVES', '着法记录无效，请重新开始');
  }
  return { ok: true, game: r.game };
}

/**
 * 当前手番方的合法落点映射（与正式对局 / FreeBoard 同口径）：
 *   { '7g': [{to:'7f', usi:'7g7f', promote:false, drop:false}, ...],
 *     'P':  [{to:'5e', usi:'P*5e', promote:false, drop:true}, ...] }
 * 盘上走法以起点格名为键；打入以打子符号（P/L/N/S/G/B/R）为键。
 * 仅包含当前手番方的着法；无合法目标的键不出现。
 */
function legalTargetsBySq(game) {
  const map = {};
  for (const usi of game.legalMovesUsi()) {
    let from;
    let to;
    let promote;
    let drop;
    if (usi[1] === '*') {
      from = usi[0];
      to = usi.slice(2, 4);
      promote = false;
      drop = true;
    } else {
      from = usi.slice(0, 2);
      to = usi.slice(2, 4);
      promote = usi.length === 5;
      drop = false;
    }
    if (!map[from]) map[from] = [];
    map[from].push({ to, usi, promote, drop });
  }
  return map;
}

/** 当前被王手一方的玉所在格（用于棋盘红格高亮）；不在王手时调用方传空数组。 */
function findKingSq(board, color) {
  for (let r = 0; r < 9; r += 1) {
    for (let c = 0; c < 9; c += 1) {
      const cell = board[r] && board[r][c];
      if (cell && cell.piece && cell.color === color && (cell.piece === '玉' || cell.piece === '王')) {
        return cell.sq || null;
      }
    }
  }
  return null;
}

/**
 * 组装下发给前端的局面快照（不包含结果文案——文案与翻译由前端/词典负责）。
 * @param {Game} game
 * @param {string[]} moves
 */
function makeState(game, moves) {
  const raw = game.state();
  const checkSquares = raw.check ? [findKingSq(raw.board, raw.turn)].filter(Boolean) : [];
  return {
    turn: raw.turn,
    board: raw.board,
    hands: raw.hands,
    moves: moves.slice(),
    moveCount: moves.length,
    lastMove: raw.lastMove || null,
    check: !!raw.check,
    checkSquares,
    legalTargetsBySq: legalTargetsBySq(game),
    result: raw.result || null,
    resultDetail: raw.resultDetail || null,
    ended: !!raw.result,
    canUndo: moves.length > 0,
    maxPlies: MAX_PLIES,
  };
}

/**
 * 处理 POST /api/practice/state。
 * @param {unknown} body
 */
function handleState(body) {
  try {
    if (body !== undefined && body !== null
      && (typeof body !== 'object' || Array.isArray(body))) {
      return fail(400, 'BAD_BODY', '请求格式无效');
    }
    const obj = body || {};
    const norm = normalizeMoves(obj.moves);
    if (!norm.ok) return norm;
    const rep = replayMoves(norm.moves);
    if (!rep.ok) return rep;
    return { ok: true, state: makeState(rep.game, norm.moves) };
  } catch (_) {
    // 规则引擎对任意输入都不应抛异常；即便抛了也按无效请求收口，不让 5xx 冒到统一错误处理。
    return fail(400, 'BAD_REQUEST', '请求无法处理，请重试');
  }
}

/**
 * 处理 POST /api/practice/move。
 * @param {unknown} body
 */
function handleMove(body) {
  try {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail(400, 'BAD_BODY', '请求格式无效');
    }
    const norm = normalizeMoves(body.moves);
    if (!norm.ok) return norm;
    if (norm.moves.length >= MAX_PLIES) {
      return fail(413, 'MOVE_LIMIT', `着法数量已达上限（${MAX_PLIES} 手），请重新开始`);
    }
    const usi = body.usi;
    if (!isUsi(usi)) {
      return fail(400, 'BAD_USI', '走法格式无效');
    }
    const rep = replayMoves(norm.moves);
    if (!rep.ok) return rep;
    if (rep.game.result) {
      return fail(400, 'GAME_OVER', '对局已结束，请悔棋或重新开始');
    }
    const r = rep.game.applyMove(usi);
    if (!r.ok) {
      // 不回传引擎内部细节（例如具体是哪条规则），前端只提示重新选择。
      return fail(400, 'ILLEGAL_MOVE', '该着不合法，请重新选择');
    }
    const moves = norm.moves.concat(usi);
    return { ok: true, state: makeState(rep.game, moves) };
  } catch (_) {
    return fail(400, 'BAD_REQUEST', '请求无法处理，请重试');
  }
}

/** 练习路由专属限流：按 IP + 着法长度加权；只用于本模块两条 POST，不做 app.use。 */
function practiceRateLimit(req, res, next) {
  const body = req && req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const rawLen = Array.isArray(body.moves) ? body.moves.length : 0;
  const cost = 1 + Math.floor(Math.min(rawLen, MAX_PLIES) / 128);
  const r = limiter.hit(rateLimit.ipOf(req), cost);
  if (r.allowed) return next();
  const retryAfter = Math.max(1, Math.ceil(r.retryAfterMs / 1000));
  res.setHeader('Retry-After', String(retryAfter));
  return res.status(429).json({
    ok: false,
    code: 'RATE_LIMITED',
    error: '练习请求过于频繁，请稍后再试',
    retryAfter,
  });
}

/** 统一写出响应（状态码只用 200 / 400 / 413；429 由限流中间件给出）。 */
function send(res, result) {
  res.setHeader('Cache-Control', 'no-store');
  if (result.ok) return res.json({ ok: true, state: result.state });
  return res.status(result.status || 400).json({
    ok: false,
    code: result.code,
    error: result.error,
  });
}

// 同一 app 重复 register 不重复挂路由（server.js / public.js 任一处调用都安全）
const registeredApps = new WeakSet();

/**
 * 挂载练习路由（幂等）。
 * @param {import('express').Express} app
 */
function register(app) {
  if (!app || typeof app.post !== 'function' || registeredApps.has(app)) return;
  registeredApps.add(app);
  app.post('/api/practice/state', practiceRateLimit, (req, res) => send(res, handleState(req.body)));
  app.post('/api/practice/move', practiceRateLimit, (req, res) => send(res, handleMove(req.body)));
}

module.exports = {
  register,
  handleState,
  handleMove,
  makeState,
  replayMoves,
  normalizeMoves,
  legalTargetsBySq,
  isUsi,
  MAX_PLIES,
  RATE_MAX,
  RATE_WINDOW_MS,
  /** 仅测试/运维排查用：清空练习限流桶 */
  resetRateLimit() { limiter.clear(); },
};
