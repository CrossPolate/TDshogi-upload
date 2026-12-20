// @ts-check
/**
 * game.js — 基于 shogi.js 的规则引擎封装（服务端权威判定）
 *
 * shogi.js 是底层库：getMovesFrom / getDropsBy 只做"伪合法"检查
 * （移动规则、二歩、打步死），但**不检查王手自杀**。因此本模块负责：
 *
 *  1. 王手过滤：对每个候选走法，在临时副本上模拟，若导致己方王被将则剔除。
 *  2. 升变候选：为每个 from→to 判断是否存在"成 / 不成"两种走法。
 *  3. 结果判定：王手、将死、千日手、入玉（持将棋）。
 *  4. 局面快照：输出前端渲染所需的统一结构。
 *  5. 轻量重放：`applyMoveFast` / `replayMoves` 与 `applyMove` 共用同一套走法校验与落子，
 *     但把「逐手枚举全部合法着法」省掉、改为增量千日手检测；供练习/复盘/快照恢复使用。
 *
 * 对外只暴露 USI 走法字符串，前端不直接触碰 shogi.js。
 */
'use strict';

const { Shogi, Piece, Color, kindToString } = require('shogi.js');
const {
  usiSquareToXY, xyToUsiSquare, parseUsiMove, moveToUsi,
} = require('./coords');

const STARTING_SFEN = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1';

/**
 * 取 SFEN 末位的手数（下一手序号）；缺省/非法时按 1。
 * 标准 SFEN 第 4 段表示「下一手序号」，用于 `state().sfen` 与回放/分享时的局面编号。
 * 注意：千日手 key 比较时始终去掉末位手数，绝不受此影响。
 */
function parseSfenMoveNumber(sfen) {
  const m = /(?:^|\s)(\d+)\s*$/.exec(String(sfen == null ? '' : sfen).trim());
  const n = m ? parseInt(m[1], 10) : 1;
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

// shogi.js Kind 与中文/英文名称、CSA 符号映射
const KIND_NAME = {
  FU: '歩', KY: '香', KE: '桂', GI: '銀', KI: '金',
  KA: '角', HI: '飛', OU: '玉',
  TO: 'と', NY: '成香', NK: '成桂', NG: '成銀', UM: '馬', RY: '龍',
};
// 原始（未成）棋子 → 可用于打子的 CSA 符号
const RAW_TO_DROP = { FU: 'P', KY: 'L', KE: 'N', GI: 'S', KI: 'G', KA: 'B', HI: 'R' };
const DROP_TO_KIND = { P: 'FU', L: 'KY', N: 'KE', S: 'GI', G: 'KI', B: 'KA', R: 'HI' };

function cloneBoard(shi) {
  const s = new Shogi();
  s.initializeFromSFENString(shi.toSFENString());
  return s;
}

function findKing(shi, color) {
  for (let y = 1; y <= 9; y++) {
    for (let x = 1; x <= 9; x++) {
      const p = shi.get(x, y);
      if (p && p.kind === 'OU' && p.color === color) {
        return { x, y };
      }
    }
  }
  return null;
}

/**
 * 判断在给定 Shogi 局面上，color 方走一步后是否合法（即己方王不被将）。
 * @param {Shogi} shi 局面
 * @param {{type:string, from?:string, to:string, promote?:boolean, piece?:string}} mv 待验证走法
 */
function isMoveLegal(shi, mv, noUchifuzume = false) {
  if (!shi || !mv || typeof mv !== 'object') return false;
  if (mv.type !== 'move' && mv.type !== 'drop') return false;
  // 服务端权威（Bug1）：shogi.js 的 `move(..., promote=true)` 会**无条件升变**、不做任何
  // 合法性校验。因此「无权升变却请求升变」必须在执行前拦下——否则手工构造的 USI
  // 能让金/王/已成子升变，甚至让阵外→阵外的移动凭空升变。
  if (!promotionAllowed(shi, mv)) return false;
  // 行き所のない駒（歩/香到底线、桂到最下两段）必须升变：shogi.js 的 move(..., false)
  // 对此类着法会**静默自动升变**，不报错。若不在 isMoveLegal 里拦下，就会与
  // legalMovesUsi / applyMove 的口径不一致（isMoveLegal 说合法，applyMove 却拒绝）。
  // 规则只有一处实现：lacksRequiredPromotion，applyMove 用的也是它（保留专属报错文案）。
  if (lacksRequiredPromotion(shi, mv)) return false;
  const clone = cloneBoard(shi);
  try {
    if (mv.type === 'drop') {
      const to = usiSquareToXY(mv.to);
      clone.drop(to.x, to.y, DROP_TO_KIND[mv.piece]);
      // ⚠️ 打歩詰め（打ち歩詰め）禁止（P1-1，2026-10-10）：**用打入的歩将死对方**是反则。
      // shogi.js 的 getDropsBy 只查二歩与死格、**不查打歩詰**（本文件头注释原写"打步死"有误），
      // 故在此补上。规则定义：打的这枚歩若直接造成对手詰み（被将且无任何合法应对），该打歩非法。
      // ⚠️ noUchifuzume 用于断掉递归：isCheckmate 枚举对手应对时会再进 isMoveLegal，
      //    若那层又查打歩詰会无限嵌套——打歩詰只需判一层，故枚举时置 true。
      // ⚠️ 打ち歩詰め的定义是「**打出的歩**将军且造成无法解消的詰み」。必须确认是这枚
      //    歩本身在将军：若原局面里对方早已被别的棋子将军（只可能来自非法 SFEN），
      //    打一枚不将军的歩凑成「无步可走」并不属于打歩詰め，不应禁止。
      if (!noUchifuzume && DROP_TO_KIND[mv.piece] === 'FU'
        && pawnDropGivesCheck(clone, to, oppositeColor(clone.turn))
        && isCheckmate(clone)) {
        return false;
      }
    } else {
      const from = usiSquareToXY(mv.from);
      const to = usiSquareToXY(mv.to);
      clone.move(from.x, from.y, to.x, to.y, mv.promote);
    }
  } catch (err) {
    return false;
  }
  // 走子/打子后 clone.turn 均已切换到对手 → 走子方自己的王 = oppositeColor(clone.turn)。
  // 修复：原打子分支误查 clone.turn（对手的王），导致「打入对方王周围构成打将」的
  // 合法着法（如金打王侧）被误判非法。打将是否成立由对方应对，不在此过滤。
  return !clone.isCheck(oppositeColor(clone.turn));
}

/**
 * 判断 `shi.turn` 一方是否**被将死**（詰み）：被将，且无任何合法着法。
 * 供打歩詰检测（P1-1）使用。
 *
 * ⚠️ 枚举对手应对时以 `noUchifuzume=true` 调 isMoveLegal —— 打歩詰只需判一层，
 * 断掉「打歩詰检测→枚举应对→又触发打歩詰检测」的递归链。
 */
function isCheckmate(shi) {
  const color = shi.turn;
  if (!shi.isCheck(color)) return false; // 未被将 → 不是詰み
  // 盘上己方任一子存在合法着法即非詰み
  for (let y = 1; y <= 9; y++) {
    for (let x = 1; x <= 9; x++) {
      const p = shi.get(x, y);
      if (p && p.color === color && candidateMovesFrom(shi, x, y, p, true, true).length > 0) {
        return false;
      }
    }
  }
  // 打子
  for (const m of shi.getDropsBy(color)) {
    const mv = { type: 'drop', piece: RAW_TO_DROP[Piece.unpromote(m.kind)], to: xyToUsiSquare(m.to.x, m.to.y) };
    if (isMoveLegal(shi, mv, true)) return false;
  }
  return true; // 被将且无合法着法 = 詰み
}

/**
 * 升变请求是否合法（服务端权威，Bug1）。
 *
 * 规则：**移动起点或终点任一在敌阵内**，且棋子为可升变的未成子
 * （歩/香/桂/銀/角/飛），才有权升变；玉/金/已成子无权升变。
 * shogi.js 的 `move(..., promote=true)` 会无条件升变，故必须在此拦截。
 *
 * @param {Shogi} shi 局面
 * @param {{type:string, from?:string, to:string, promote?:boolean, piece?:string}} mv 待验证走法
 * @returns {boolean} 未请求升变（或为打子）时恒为 true
 */
function promotionAllowed(shi, mv) {
  if (!mv || mv.type !== 'move' || !mv.promote) return true;
  let from; let to;
  try {
    from = usiSquareToXY(mv.from);
    to = usiSquareToXY(mv.to);
  } catch (_) {
    return false;
  }
  const piece = shi.get(from.x, from.y);
  if (!piece || piece.color !== shi.turn) return false;
  const rawKind = Piece.unpromote(piece.kind);
  if (rawKind === 'OU' || rawKind === 'KI' || Piece.isPromoted(piece.kind)) return false;
  return inPromotionZone(from.y, piece.color) || inPromotionZone(to.y, piece.color);
}

function oppositeColor(color) {
  return color === Color.Black ? Color.White : Color.Black;
}

/**
 * 从某格出发的候选走法（含升变两种情况）。
 * 返回 USI 数组。
 */
function candidateMovesFrom(shi, x, y, piece, legalOnly = true, noUchifuzume = false) {
  const out = [];
  const color = piece.color;
  const rawKind = Piece.unpromote(piece.kind);

  // 盘上移动
  for (const m of shi.getMovesFrom(x, y)) {
    const toSq = xyToUsiSquare(m.to.x, m.to.y);
    // 是否可能升变：棋子非玉、非金、且未成，且**起点或终点任一**在己方升变区域内。
    // ⚠️ 旧实现只查终点（m.to.y），漏了出发格：棋子「从敌阵内走到敌阵外」（出阵）时
    // 本有权升变，却因终点在阵外而不提供升变选项 —— 前端弹层由服务端候选驱动，故也不弹（Bug1）。
    const canPromote = rawKind !== 'OU' && rawKind !== 'KI' && !Piece.isPromoted(piece.kind)
      && (inPromotionZone(y, color) || inPromotionZone(m.to.y, color));
    if (canPromote) {
      const promoteMv = { type: 'move', from: xyToUsiSquare(x, y), to: toSq, promote: true };
      if (!legalOnly || isMoveLegal(shi, promoteMv, noUchifuzume)) out.push(moveToUsi(promoteMv));
      // 「不成」仅在非强制升变时提供（R-b）：歩/香到底线、桂到最下两段必须升变，
      // 否则会出现「选了不成、实际仍自动升变」的名不副实选项。
      if (!mustPromote(rawKind, m.to.y, color)) {
        const nonPromoteMv = { type: 'move', from: xyToUsiSquare(x, y), to: toSq, promote: false };
        if (!legalOnly || isMoveLegal(shi, nonPromoteMv, noUchifuzume)) out.push(moveToUsi(nonPromoteMv));
      }
    } else {
      const mv = { type: 'move', from: xyToUsiSquare(x, y), to: toSq, promote: false };
      if (!legalOnly || isMoveLegal(shi, mv, noUchifuzume)) out.push(moveToUsi(mv));
    }
  }
  return out;
}

function inPromotionZone(y, color) {
  // 先手（Black）推进方向是 y 减小（朝 9 段），升变区为 y<=3（1、2、3 行/段）
  // 后手（White）推进方向是 y 增大，升变区为 y>=7
  return color === Color.Black ? y <= 3 : y >= 7;
}

/**
 * 走到该位置后是否**必须升变**（不提供「不成」选项）。
 *
 * 依据（PLAN §P1-待确认 R-b，2026-09-10 用户确认）：
 * 歩 / 香 到达最底线、桂 到达最下两段时，未升变则该棋子再无任何合法移动，
 * 正式规则要求强制升变。shogi.js 的 `move(..., false)` 对这种情况会**静默自动升变**，
 * 因此若在此处仍提供「不成」，前端会显示一个名不副实的选项（选了实际还是升变）。
 *
 * @param {string} rawKind 升变前的棋种（FU/KY/KE/…）
 * @param {number} toY 目标格段号（1=最上段）
 * @param {Color} color 走子方
 */
function mustPromote(rawKind, toY, color) {
  const last = color === Color.Black ? 1 : 9; // 先手底线 y=1，后手底线 y=9
  if (rawKind === 'FU' || rawKind === 'KY') return toY === last;
  if (rawKind === 'KE') return color === Color.Black ? toY <= 2 : toY >= 8;
  return false;
}

/**
 * 待验证着法是否属于「行き所のない駒」的不成请求：未成の歩/香/桂 走到（或打到）
 * 己方底线/最下两段时必须升变。`isMoveLegal` 与 `applyMove` 共用，保证口径唯一。
 * 已成子（と金/成香/成桂）不受此限（它们走到底线是合法着法，见 R-b 回归）。
 *
 * @param {Shogi} shi 局面
 * @param {{type:string, from?:string, to:string, promote?:boolean}} mv
 * @returns {boolean} true = 这是必须升变却请求不升变的着法
 */
function lacksRequiredPromotion(shi, mv) {
  if (!mv || mv.type !== 'move' || mv.promote) return false;
  let from; let to;
  try {
    from = usiSquareToXY(mv.from);
    to = usiSquareToXY(mv.to);
  } catch (_) {
    return false; // 非法坐标交给后续解析/执行分支拒绝
  }
  const piece = shi.get(from.x, from.y);
  if (!piece || piece.color !== shi.turn) return false;
  if (Piece.isPromoted(piece.kind)) return false;
  return mustPromote(Piece.unpromote(piece.kind), to.y, piece.color);
}

/**
 * 刚打下的歩（位于 `to`，打入方为 `moverColor`）是否正在直接将军。
 * 仅用于打ち歩詰め判定：歩的攻击是正前方一格（先手 y-1 / 后手 y+1）。
 *
 * @param {Shogi} shi 打入后的局面
 * @param {{x:number, y:number}} to 歩的落点
 * @param {Color} moverColor 打入方颜色
 */
function pawnDropGivesCheck(shi, to, moverColor) {
  const king = findKing(shi, oppositeColor(moverColor));
  if (!king) return false;
  const dy = moverColor === Color.Black ? -1 : 1;
  return king.x === to.x && king.y === to.y + dy;
}

/** 千日手判定用的局面 key：盘面 + 手番 + 双方持驹（SFEN 去掉末位手数）。 */
function repetitionKeyOf(shi) {
  return shi.toSFENString().replace(/\s+\d+\s*$/, '');
}

/**
 * 增量千日手追踪器（`detectRepetition` 与 `applyMoveFast` / `replayMoves` 共用同一份判定）。
 *
 * 记录从 startSfen 起（含初始局面）每个局面出现于第几手之后，以及每一手是否将军。
 * 规则（日本将棋连盟对局规则第 10 条第 10 项、CSA 第 27 条）：
 *   - 同一局面（盘面 + 双方持驹 + 手番）第 4 次出现 → 千日手成立；
 *   - 若历史上多个局面都满 4 次，取「第 4 次出现最早」的那个作为成立局面；
 *   - 看「该局面第 1 次与第 4 次出现之间」的全部着法：若恰有一方每一步都将军，
 *     该方连续王手负；否则（含双方都每步将军的罕见情形）为普通千日手（和棋）。
 */
class RepetitionTracker {
  /**
   * @param {string} startSfen
   * @param {string[]} [moves] 已经走过的着法（完整重放以建立计数；非法历史会抛错）
   */
  constructor(startSfen, moves = []) {
    this.startSfen = startSfen;
    this.size = 0;
    this.positions = new Map(); // key -> number[]（出现于第几手之后；0 = 初始局面）
    this.steps = [];            // 第 i 手：{ mover:'b'|'w', gaveCheck:boolean }
    const replay = new Shogi();
    replay.initializeFromSFENString(startSfen);
    this.positions.set(repetitionKeyOf(replay), [0]);
    for (let i = 0; i < moves.length; i++) {
      const mover = replay.turn === Color.Black ? 'b' : 'w';
      const mv = parseUsiMove(moves[i]);
      if (mv.type === 'drop') {
        const to = usiSquareToXY(mv.to);
        replay.drop(to.x, to.y, DROP_TO_KIND[mv.piece]);
      } else {
        const from = usiSquareToXY(mv.from);
        const to = usiSquareToXY(mv.to);
        replay.move(from.x, from.y, to.x, to.y, mv.promote);
      }
      // 走完后手番交给对方 → 对方若被将，说明这一步是将军
      this.record(mover, replay.isCheck(replay.turn), repetitionKeyOf(replay));
    }
  }

  /**
   * 追加一手（已落子后的局面信息）。
   * @param {'b'|'w'} mover 刚走子的一方
   * @param {boolean} gaveCheck 该手是否将军（走完后对方被将）
   * @param {string} key 走完后的局面 key
   */
  record(mover, gaveCheck, key) {
    this.size += 1;
    this.steps.push({ mover, gaveCheck });
    let list = this.positions.get(key);
    if (!list) { list = []; this.positions.set(key, list); }
    list.push(this.size);
  }

  /**
   * @returns {{repeated:boolean, perpCheckBy:('b'|'w'|null)}} perpCheckBy = 连续王手的那一方
   */
  result() {
    // 正常逐手判定时，只有「刚走到」的局面才可能刚满 4 次；但若调用方在终局后仍追加了
    // 走法再事后调用，可能有多个局面都出现 ≥4 次。此时取**第 4 次出现最早**的 key ——
    // 那才是实际最先成立的千日手，与逐手 updateResult 的结论一致。
    let first = -1;
    let fourth = Infinity;
    for (const list of this.positions.values()) {
      if (list.length < 4) continue;
      const f = list[0]; // 该 key 首次出现
      const t = list[3]; // 该 key 第 4 次出现
      if (t < fourth || (t === fourth && f < first)) { first = f; fourth = t; }
    }
    if (first < 0) return { repeated: false, perpCheckBy: null };

    const movesBy = { b: 0, w: 0 };
    const checksBy = { b: 0, w: 0 };
    for (let i = first; i < fourth; i++) {
      const s = this.steps[i];
      if (!s) continue;
      movesBy[s.mover] += 1;
      if (s.gaveCheck) checksBy[s.mover] += 1;
    }
    const perpB = movesBy.b > 0 && checksBy.b === movesBy.b;
    const perpW = movesBy.w > 0 && checksBy.w === movesBy.w;
    // 仅当「一方每步都将军、另一方不是」才认定为连续王手；双方都满足（罕见）按普通千日手处理
    /** @type {null|'b'|'w'} */
    let perpCheckBy = null;
    if (perpB && !perpW) perpCheckBy = 'b';
    else if (perpW && !perpB) perpCheckBy = 'w';
    return { repeated: true, perpCheckBy };
  }
}

class Game {
  constructor(startSfen = STARTING_SFEN, names = ['先手', '後手']) {
    this.startSfen = startSfen;
    this.names = names;
    this.shogi = new Shogi();
    try {
      this.shogi.initializeFromSFENString(startSfen);
    } catch (err) {
      this.shogi = new Shogi(); // 兜底回平手
      // 回退时把起点 SFEN 一并归一到 STARTING_SFEN：否则 startSfen 是坏串而盘面是平手，
      // 之后按 startSfen+moves 重放（快照/复盘）会对不上，千日手重放也会直接失效。
      this.startSfen = STARTING_SFEN;
    }
    this.startMoveNumber = parseSfenMoveNumber(this.startSfen);
    this.moves = [];            // USI 走法历史
    this.result = null;         // 'b' | 'w' | '-' | null
    // ⚠️ 2026-10-02 体验修复（零散笔误）：原注释只列到 '入玉'，而实现写的是 '入玉宣言'
    //（且漏了 '困毙' / '接続切断' / '時間切れ' / '連続王手の千日手'）——照注释查代码会对不上。
    this.resultDetail = null;   // '詰み' | '困毙' | '投了' | '接続切断' | '時間切れ' | '千日手' | '連続王手の千日手' | '入玉宣言' | null
    this.lastMove = null;       // 最近一手 USI
  }

  get turn() {
    return this.shogi.turn === Color.Black ? 'b' : 'w';
  }

  /**
   * 当前局面所有合法走法（USI 数组），已过滤王手自杀。
   */
  legalMovesUsi() {
    const out = [];
    const color = this.shogi.turn;
    for (let y = 1; y <= 9; y++) {
      for (let x = 1; x <= 9; x++) {
        const p = this.shogi.get(x, y);
        if (p && p.color === color) {
          out.push(...candidateMovesFrom(this.shogi, x, y, p));
        }
      }
    }
    // 打子
    for (const m of this.shogi.getDropsBy(color)) {
      const mv = { type: 'drop', piece: RAW_TO_DROP[Piece.unpromote(m.kind)], to: xyToUsiSquare(m.to.x, m.to.y) };
      if (isMoveLegal(this.shogi, mv)) out.push(moveToUsi(mv));
    }
    return out;
  }

  /**
   * 从某个起点（盘上格名 or 打子符号）出发的合法走法，用于前端高亮。
   * @param {string} from '7g' 或 'P'/'L'/...（打子符号）
   * @returns {{to:string, usi:string, promote:boolean, drop:boolean}[]}
   */
  legalTargets(from) {
    const color = this.shogi.turn;
    const out = [];
    // 打子：from 为打子符号（'P'/'L'/'N'/'S'/'G'/'B'/'R'），用 DROP_TO_KIND（符号→kind）判断
    if (from && from.length === 1 && from in DROP_TO_KIND) {
      const kind = DROP_TO_KIND[from];
      const dropMoves = this.shogi.getDropsBy(color).filter((m) => m.kind === kind);
      for (const m of dropMoves) {
        const mv = { type: 'drop', piece: from, to: xyToUsiSquare(m.to.x, m.to.y) };
        if (isMoveLegal(this.shogi, mv)) {
          out.push({ to: mv.to, usi: moveToUsi(mv), promote: false, drop: true });
        }
      }
      return out;
    }
    // 盘上移动
    let xy;
    try { xy = usiSquareToXY(from); } catch (_) { return out; }
    const piece = this.shogi.get(xy.x, xy.y);
    if (!piece || piece.color !== color) return out;
    for (const usi of candidateMovesFrom(this.shogi, xy.x, xy.y, piece)) {
      const parsed = parseUsiMove(usi);
      out.push({ to: parsed.to, usi, promote: parsed.promote, drop: false });
    }
    return out;
  }

  /**
   * 同一 from→to 是否同时存在"成/不成"两种走法。
   * @returns {string[]|null} [不成usi, 成usi] 或 null
   */
  promotionChoice(from, to) {
    const cands = this.legalTargets(from).filter((t) => t.to === to);
    const plain = cands.filter((c) => !c.promote).map((c) => c.usi);
    const promoted = cands.filter((c) => c.promote).map((c) => c.usi);
    // 返回顺序按文档约定：[不成usi, 成usi]。此前按 candidateMovesFrom 的生成顺序
    // 直接返回，实际是 [成, 不成]，与 JSDoc 相反（调用方若按 [0]/[1] 取会用反）。
    if (plain.length && promoted.length) return [...plain, ...promoted];
    if (cands.length >= 2) return cands.map((c) => c.usi);
    return null;
  }

  /**
   * 走法校验 + 落子 + 历史记录（不判定结果）。
   *
   * `applyMove` 与 `applyMoveFast` 共用这一份实现，保证两个入口的合法性口径完全一致：
   * 强制升变 / 升变权限 / 王手自杀 / 打步诘 / 二步 / 行き所のない駒。
   * 失败时保证局面、手番、moves、lastMove、result 均不被改动。
   *
   * @param {string} usi
   * @returns {{ok:boolean, error?:string}}
   */
  _applyValidatedMove(usi) {
    let mv;
    try { mv = parseUsiMove(usi); } catch (_) { return { ok: false, error: '无法解析走法' }; }
    // 强制升变校验（R-b）：歩/香 到底线、桂 到最下两段时必须带 '+'。
    // 防御性校验——正常前端只会发候选走法（已过滤过），此处拦的是手工构造的 USI。
    // ⚠️ **已成子要排除**（2026-09-20 修）：と金/成香/成桂 走底线是合法着法，不适用强制升变。
    // 规则统一由 `lacksRequiredPromotion` 判断（`isMoveLegal` 也调用它，避免口径漂移）；
    // 这里先拦一道是为了保留专属报错文案。
    if (lacksRequiredPromotion(this.shogi, mv)) {
      return { ok: false, error: '该棋子走到此位置必须升变' };
    }
    // 合法性校验（含王手过滤）
    if (!isMoveLegal(this.shogi, mv)) {
      return { ok: false, error: '非法走法' };
    }
    try {
      if (mv.type === 'drop') {
        const to = usiSquareToXY(mv.to);
        this.shogi.drop(to.x, to.y, DROP_TO_KIND[mv.piece]);
      } else {
        const from = usiSquareToXY(mv.from);
        const to = usiSquareToXY(mv.to);
        this.shogi.move(from.x, from.y, to.x, to.y, mv.promote);
      }
    } catch (err) {
      return { ok: false, error: `走子失败: ${err.message}` };
    }
    this.moves.push(usi);
    this.lastMove = usi;
    return { ok: true };
  }

  /**
   * 执行一步走子并判定结果（正式对局入口）。
   * @param {string} usi
   * @returns {{ok:boolean, error?:string}}
   */
  applyMove(usi) {
    const r = this._applyValidatedMove(usi);
    if (!r.ok) return r;
    this.updateResult();
    return { ok: true };
  }

  /**
   * 轻量走子（练习 / 复盘 / 快照等「从 startSfen + moves 重放」的高频场景）：
   *  - 走法校验、落子、历史记录与 `applyMove` 完全同一实现（`_applyValidatedMove`）；
   *  - **不**做将死/困毙的全量合法着法枚举（那是 `updateResult` 的职责，重放结束调用一次即可）；
   *  - 但每手以增量方式维护千日手计数，一旦成立千日手 / 连续王手千日手就立即定终局
   *    （与 `updateResult` 的 `detectRepetition` 共用 `RepetitionTracker`，口径唯一）；
   *  - 已终局（含前一手刚成的千日手）后再走 → 拒绝；因此可识别「终局后还有后续着法」的非法历史；
   *  - 若历史与 `applyMove` 混用，会在下一次调用时自动从 startSfen+moves 重建计数。
   *
   * ⚠️ 本方法不判定「将死 / 困毙」：若当前局面已无合法着法，下一手会因走法校验失败被拒；
   *    需要最终结果时请调用 `updateResult()`（`replayMoves` 已代为调用一次）。
   *
   * @param {string} usi
   * @returns {{ok:boolean, error?:string}}
   */
  applyMoveFast(usi) {
    if (this.result) return { ok: false, error: '对局已结束' };
    const r = this._applyValidatedMove(usi);
    if (!r.ok) return r;

    let tracker = this._repTracker;
    if (!tracker || tracker.startSfen !== this.startSfen || tracker.size !== this.moves.length - 1) {
      // 首次调用 / 之前混用过普通 applyMove / startSfen 被改写 → 从完整历史重建一次
      try {
        tracker = new RepetitionTracker(this.startSfen, this.moves);
      } catch (_) {
        this._repTracker = null;
        return { ok: true }; // 历史无法重放（不应发生）：不做千日手判定，不影响本手
      }
    } else {
      // 增量：走完后手番交给对方；对方被将 ⇔ 刚走的一方将军
      tracker.record(
        this.shogi.turn === Color.Black ? 'w' : 'b',
        this.shogi.isCheck(this.shogi.turn),
        repetitionKeyOf(this.shogi),
      );
    }
    this._repTracker = tracker;
    const ev = tracker.result();
    if (ev.repeated) {
      if (ev.perpCheckBy) {
        this.result = ev.perpCheckBy === 'b' ? 'w' : 'b';
        this.resultDetail = '連続王手の千日手';
      } else {
        this.result = '-';
        this.resultDetail = '千日手';
      }
    }
    return { ok: true };
  }

  /**
   * 判定并更新结果。
   */
  updateResult() {
    // 对局一旦结束（詰み / 困毙 / 千日手 / 投了 / 入玉宣言），结果即固定：
    // 低层 applyMove 为兼容回放仍允许在终局后继续落子，但绝不能把既有 result 清空或改判。
    if (this.result) return;
    const color = this.shogi.turn; // 当前轮到的一方
    const opp = oppositeColor(color);

    // 对方王被吃（不可能在合法棋中出现，纯兜底）
    if (!findKing(this.shogi, opp)) {
      this.result = color === Color.Black ? 'b' : 'w';
      this.resultDetail = '詰み';
      return;
    }
    // 己方王被吃（同上，纯兜底）
    if (!findKing(this.shogi, color)) {
      this.result = opp === Color.Black ? 'b' : 'w';
      this.resultDetail = '詰み';
      return;
    }

    // 无任何合法着法 → **当前方判负**（对手胜）：
    //  - 被将 = 詰み（将死）
    //  - 未被将却无步可走 = 困毙，同样判负（国际象棋才是和棋）
    // ⚠️ 困毙此前误判为和棋并记 '入玉'（PLAN §P1-待确认 R-a，2026-09-10 用户确认修正）
    if (this.legalMovesUsi().length === 0) {
      this.result = opp === Color.Black ? 'b' : 'w';
      this.resultDetail = this.shogi.isCheck(color) ? '詰み' : '困毙';
      return;
    }

    // 千日手（R-c）：普通千日手判和；**连续王手千日手判王手方负**
    const rep = this.detectRepetition();
    if (rep.repeated) {
      if (rep.perpCheckBy) {
        this.result = rep.perpCheckBy === 'b' ? 'w' : 'b';
        this.resultDetail = '連続王手の千日手';
      } else {
        this.result = '-';
        this.resultDetail = '千日手';
      }
      return;
    }

    this.result = null;
    this.resultDetail = null;
  }

  /**
   * 千日手判定（PLAN §P1-待确认 R-c，2026-09-10 用户确认按正式规则）。
   *
   * 局面 key 含手番与持驹（SFEN 去掉手数字段），同一 key 出现 4 次即千日手成立。
   * 在此基础上区分：
   *  - 这 4 次之间的走子里，**同一方每一步都在将军**（另一方不满足）→ 连续王手千日手
   *  - 否则为普通千日手
   * 若有多个局面都出现 ≥4 次（只可能来自终局后追加的走法），取「第 4 次出现最早」者；
   * 实现集中在 RepetitionTracker，与 applyMoveFast / replayMoves 共用同一份判定。
   *
   * @returns {{repeated:boolean, perpCheckBy:('b'|'w'|null)}} perpCheckBy = 连续王手的那一方
   */
  detectRepetition() {
    try {
      return new RepetitionTracker(this.startSfen, this.moves).result();
    } catch (_) {
      return { repeated: false, perpCheckBy: null };
    }
  }

  /**
   * 认输（当前手番方认输）。
   */
  resign() {
    // 已终局的对局不得被再次认输覆盖结果（例如千日手和棋后误点认输不应改判胜负）。
    if (this.result) return;
    const color = this.shogi.turn;
    this.result = color === Color.Black ? 'w' : 'b';
    this.resultDetail = '投了';
  }

  isGameOver() {
    return !!this.result;
  }

  /**
   * 输出统一局面快照，供前端渲染。
   * board: display[0]=一段(最上段/后手侧) 左起9筋→1筋，元素 {piece, color, promoted, sq} 或 null
   * （2026-10-02 修正：原文误写「display[0]=9段」，与标准将棋记谱相反。）
   */
  state() {
    const shi = this.shogi;
    const rows = [];
    for (let y = 1; y <= 9; y++) {       // y=1 = 一段（最上段）
      const row = [];
      for (let x = 1; x <= 9; x++) {     // x=1 1筋 ... x=9 9筋（需转成显示 9筋→1筋）
        const p = shi.get(x, y);
        const sq = xyToUsiSquare(x, y);
        if (p) {
          row.push({
            piece: KIND_NAME[p.kind],
            color: p.color === Color.Black ? 'b' : 'w',
            promoted: Piece.isPromoted(p.kind),
            sq,
          });
        } else {
          row.push({ piece: null, color: null, promoted: false, sq });
        }
      }
      rows.push(row);
    }
    return {
      // 标准 SFEN 末位是「下一手序号」：初始 = startSfen 手数，每落一手 +1。
      // 旧实现恒传默认值 1，导致第 N 手后的快照/分享 SFEN 手数永远为 1（复盘/分享错位）。
      // 千日手 key 始终忽略手数，不受影响。
      sfen: shi.toSFENString(this.startMoveNumber + this.moves.length),
      turn: this.turn,
      board: rows,
      hands: this.hands(),
      moves: [...this.moves],
      check: shi.isCheck(shi.turn),
      result: this.result,
      resultDetail: this.resultDetail,
      lastMove: this.lastMove,
      names: this.names,
    };
  }

  /**
   * 持驹。
   * @returns {{b: {piece, count}[], w: {piece, count}[]}}
   */
  hands() {
    const out = { b: [], w: [] };
    for (const color of [Color.Black, Color.White]) {
      const key = color === Color.Black ? 'b' : 'w';
      const summary = this.shogi.getHandsSummary(color);
      // 展示顺序：飛角金銀桂香歩（对应 RAW_TO_DROP 顺序 R B G S N L P）
      for (const kind of ['HI', 'KA', 'KI', 'GI', 'KE', 'KY', 'FU']) {
        const count = summary[kind] || 0;
        if (count > 0) {
          out[key].push({ piece: KIND_NAME[kind], count });
        }
      }
    }
    return out;
  }

  /**
   * 某一方当前是否王手。
   */
  isCheck() {
    return this.shogi.isCheck(this.shogi.turn);
  }

  /**
   * 入玉宣言（PLAN §P1 R-d；用户 2026-09-10 拍板 **AJSA / 27 点法**，对齐 81Dojo）。
   *
   * 条件（缺一不可）：
   *  1. 宣言方的玉在**敌阵**（先手 y≤3 上方三段，后手 y≥7 下方三段）
   *  2. 宣言方在**敌阵内**、除玉外的棋子 **≥10 枚**（持驹不算入这 10 枚）
   *  3. 点数 ≥ **先手 28 / 后手 27**（27 点法：先后手差 1 点以抵消先手优势）
   *  4. 必须轮到宣言方（自己手番）
   *  5. 宣言方**未被王手**
   *
   * ⚠️ 点数的**统计范围**是最容易搞错的一点——AJSA 只计这两部分：
   *   - ✅ 宣言方**在敌阵内**的棋子（不含玉）
   *   - ✅ 宣言方**持驹**
   *   - ❌ 敌阵**以外**的盘上棋子（自己半场 / 中央的棋子）**不计**
   *   大駒（飛角，含龍馬）5 点 / 其余 1 点；玉 0 点。
   *
   * 为什么必须是「敌阵内 + 持驹」：己方非玉棋子满员也只有 **27 点**，
   * 若只算盘上，先手的 28 点门槛**永远不可能达到**。而 28/27 的设计前提是
   * 「盘面总点数恒为 54、双方各 27」，超出 27 的部分只能来自吃掉的对方棋子（持驹）。
   *
   * @param {'b'|'w'} color 宣言方
   * @returns {{ok:boolean, reason?:string, points?:number, count?:number}}
   */
  canDeclareNyugyoku(color) {
    if (color !== 'b' && color !== 'w') return { ok: false, reason: '无效的宣言方' };
    const shi = this.shogi;
    const col = color === 'b' ? Color.Black : Color.White;
    if (this.result) return { ok: false, reason: '对局已结束' };
    if (shi.turn !== col) return { ok: false, reason: '只能在自己的手番宣言' };
    if (shi.isCheck(col)) return { ok: false, reason: '被王手时不能宣言' };

    const king = findKing(shi, col);
    if (!king) return { ok: false, reason: '找不到玉' };
    // 敌阵：先手看 y≤3（上方三段），后手看 y≥7（下方三段）
    const inEnemyCamp = (y) => (col === Color.Black ? y <= 3 : y >= 7);
    if (!inEnemyCamp(king.y)) return { ok: false, reason: '玉还不在敌阵' };

    const score = (rawKind) => ((rawKind === 'HI' || rawKind === 'KA') ? 5 : 1);

    let inCamp = 0;  // 敌阵内、除玉外的己方棋子数（不含持驹）
    let points = 0;  // 点数 = 敌阵内己方棋子 + 持驹（**不含**敌阵以外的盘上棋子）
    for (let y = 1; y <= 9; y++) {
      for (let x = 1; x <= 9; x++) {
        const p = shi.get(x, y);
        if (!p || p.color !== col) continue;
        const raw = Piece.unpromote(p.kind); // 龍→HI、馬→KA、と→FU ……
        if (raw === 'OU') continue;          // 玉 0 点，也不计入枚数
        if (!inEnemyCamp(y)) continue;       // 敌阵以外的盘上棋子：既不计枚数也不计分
        inCamp++;
        points += score(/** @type {any} */ (raw));
      }
    }
    // 持驹：只计分，**不计入**「10 枚」（持驹不在敌阵内）
    const hand = shi.getHandsSummary(col) || {};
    for (const kind of Object.keys(hand)) {
      points += (hand[kind] || 0) * score(/** @type {any} */ (Piece.unpromote(/** @type {any} */ (kind))));
    }

    if (inCamp < 10) {
      return { ok: false, reason: `敌阵内棋子需 10 枚以上（当前 ${inCamp}）`, points, count: inCamp };
    }
    const need = col === Color.Black ? 28 : 27;
    if (points < need) {
      return { ok: false, reason: `点数不足：先手需 28 / 后手需 27（当前 ${points}）`, points, count: inCamp };
    }
    return { ok: true, points, count: inCamp };
  }

  /**
   * 执行入玉宣言：满足条件则**宣言方获胜**（`resultDetail` 记「入玉宣言」）。
   * @param {'b'|'w'} color
   */
  declareNyugyoku(color) {
    const chk = this.canDeclareNyugyoku(color);
    if (!chk.ok) return { ok: false, error: chk.reason };
    this.result = color === 'b' ? 'b' : 'w';
    this.resultDetail = '入玉宣言';
    return { ok: true, result: this.result, detail: this.resultDetail, points: chk.points, count: chk.count };
  }
}

function newGame(startSfen = STARTING_SFEN, names = ['先手', '後手']) {
  return new Game(startSfen, names);
}

/**
 * 官方轻量重放入口：从 `startSfen` 逐手校验并落子，返回重放后的 Game。
 *
 * 用途：练习棋盘、快照恢复、复盘回放等「已有完整 moves、需要重建局面」的场景。
 * - 走法校验/落子与 `applyMove` 完全同一实现（`_applyValidatedMove`）：强制升变、升变权限、
 *   王手自杀、打步诘、二步、行き所のない駒全部一致；
 * - 中途每手只做增量千日手检测（不枚举全部合法着法）；千日手 / 连续王手千日手一旦成立，
 *   若历史里还有后续着法则判定为非法（ok:false）——不会让「终局后还继续走」的历史混过去；
 * - 将死/困毙不需要中途枚举：终局后的下一手必然无合法着法，会在那一手被拒绝；
 * - 最后统一调用一次 `updateResult()` 做完整判定（詰み / 困毙 / 千日手）。
 *
 * 与「`newGame` 后逐手 `applyMove`」的最终 result/resultDetail 完全一致，但快得多。
 *
 * @param {string[]} moves USI 着法数组（不会被修改）
 * @param {string} [startSfen=STARTING_SFEN]
 * @param {string[]} [names=['先手', '後手']]
 * @returns {{ok:true, game:Game}|{ok:false, error:string, index:number, game:Game|null}}
 *   index = 出错着法的 0-based 下标；-1 表示参数或起始局面错误。
 */
function replayMoves(moves, startSfen = STARTING_SFEN, names = ['先手', '後手']) {
  if (!Array.isArray(moves)) {
    return { ok: false, error: '着法记录必须是数组', index: -1, game: null };
  }
  const game = new Game(startSfen, names);
  // Game 对无法解析的 SFEN 会兜底回平手并把 startSfen 归一为 STARTING_SFEN；
  // 重放入口不能把坏起点静默当成平手（那会重放出另一盘棋）。
  if (game.startSfen !== startSfen) {
    return { ok: false, error: '起始局面 SFEN 无效', index: -1, game: null };
  }
  for (let i = 0; i < moves.length; i++) {
    if (game.isGameOver()) {
      return {
        ok: false,
        error: `对局已在第 ${game.moves.length} 手结束，之后仍有走法`,
        index: i,
        game,
      };
    }
    const r = game.applyMoveFast(moves[i]);
    if (!r.ok) {
      return {
        ok: false,
        error: `第 ${i + 1} 手（${String(moves[i])}）非法：${r.error || '非法走法'}`,
        index: i,
        game,
      };
    }
  }
  game.updateResult(); // 最终一次完整判定：詰み / 困毙（千日手已由 applyMoveFast 判出并冻结）
  return { ok: true, game };
}

module.exports = {
  Game,
  newGame,
  replayMoves,
  STARTING_SFEN,
  KIND_NAME,
  kindToString,
  // 供单测直接验证「服务端升变合法性」这条不变量（Bug1）
  isMoveLegal,
  // 供规则测试直接构造/核对千日手窗口与优先级（正常调用请用 detectRepetition / replayMoves）
  RepetitionTracker,
};
