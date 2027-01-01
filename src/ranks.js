'use strict';

/**
 * ranks.js — 站内竞技段位（与 ELO 并行，不改变 ELO/匹配/等级）
 *
 * 设计（2027-01）：
 *  - 完成 PROVISIONAL_GAMES 场计入 ELO 的对局后按总 ELO 定级；
 *  - 段位是对外竞技身份，ELO 仍是唯一的计算/排序依据；
 *  - 达到更高段位门槛立即晋升；跌出当前段位保护线（最低分 - 30）连续 3 场才降一级；
 *  - 旧数据没有段位字段时，按历史对局数 + 当前 ELO 惰性推导，不按经验等级推断。
 *
 * 本文件只做纯规则与单个玩家评级记录（ratings.json 里的一行）的读写，不碰 I/O。
 * ratings.js 负责在 applyGameResult 里调用 settle() 并把结果随结算返回。
 */

const PROVISIONAL_GAMES = 10;
const DEMOTION_BUFFER = 30;
const DEMOTION_STREAK = 3;
const RANK_HISTORY_CAP = 20;
const RANK_HISTORY_VIEW = 5;

/** 从低到高；min 为进入该段位的总 ELO 下限，上界由下一项 min-1 推导。 */
const RANKS = Object.freeze([
  { key: 'kyu5', label: '五级', tier: 'kyu', min: 0 },
  { key: 'kyu4', label: '四级', tier: 'kyu', min: 1200 },
  { key: 'kyu3', label: '三级', tier: 'kyu', min: 1300 },
  { key: 'kyu2', label: '二级', tier: 'kyu', min: 1400 },
  { key: 'kyu1', label: '一级', tier: 'kyu', min: 1500 },
  { key: 'dan1', label: '初段', tier: 'dan', min: 1600 },
  { key: 'dan2', label: '二段', tier: 'dan', min: 1700 },
  { key: 'dan3', label: '三段', tier: 'dan', min: 1800 },
  { key: 'dan4', label: '四段', tier: 'dan', min: 1900 },
  { key: 'dan5', label: '五段', tier: 'dan', min: 2000 },
  { key: 'dan6', label: '六段', tier: 'dan', min: 2100 },
]);

function getRank(key) {
  if (!key) return null;
  return RANKS.find((r) => r.key === key) || null;
}

function rankIndex(key) {
  return RANKS.findIndex((r) => r.key === key);
}

function rankForElo(elo) {
  const v = Number(elo);
  if (!Number.isFinite(v)) return RANKS[0];
  for (let i = RANKS.length - 1; i >= 0; i -= 1) {
    if (v >= RANKS[i].min) return RANKS[i];
  }
  return RANKS[0];
}

function intOr(value, fallback = 0) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function pair(r) {
  return r ? { key: r.key, label: r.label } : null;
}

/**
 * 对外只读视图。不会修改/补齐玩家记录（供 profile / leaderboard / 推送用）。
 * 旧玩家（games ≥ 10 且没有 rankKey）按当前 ELO 显示，下次结算时把字段落盘。
 */
function view(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const games = Math.max(0, intOr(e.games, 0));
  const storedRank = getRank(e.rankKey);
  const rating = Number(e.rating);
  const ratingOut = Number.isFinite(rating) ? rating : null;
  const history = (Array.isArray(e.rankHistory) ? e.rankHistory : [])
    .filter((h) => h && typeof h === 'object' && h.direction)
    .slice(-RANK_HISTORY_VIEW);
  if (!storedRank && games < PROVISIONAL_GAMES) {
    return {
      key: null,
      label: '定级中',
      tier: 'provisional',
      provisional: true,
      gamesPlayed: games,
      gamesNeeded: PROVISIONAL_GAMES,
      highest: null,
      next: null,
      protection: null,
      stored: false,
      rating: ratingOut,
      history,
    };
  }
  const current = storedRank || rankForElo(e.rating);
  const idx = RANKS.indexOf(current);
  const next = RANKS[idx + 1] || null;
  const storedHighest = getRank(e.rankHighestKey);
  const highest = storedHighest && rankIndex(storedHighest.key) >= idx ? storedHighest : current;
  const hasProtection = idx > 0;
  const losses = Math.max(0, Math.min(DEMOTION_STREAK, intOr(e.rankProtect, 0)));
  return {
    key: current.key,
    label: current.label,
    tier: current.tier,
    provisional: false,
    gamesPlayed: games,
    gamesNeeded: PROVISIONAL_GAMES,
    highest: pair(highest),
    next: next ? {
      key: next.key,
      label: next.label,
      min: next.min,
      need: Number.isFinite(rating) ? Math.max(0, next.min - rating) : null,
    } : null,
    protection: hasProtection ? {
      buffer: DEMOTION_BUFFER,
      threshold: current.min - DEMOTION_BUFFER,
      losses,
      remaining: Math.max(0, DEMOTION_STREAK - losses),
      // 由服务端按真实规则派生：当前总 ELO 是否已低于降段线 + 已累计的保护场次
      atRisk: Number.isFinite(rating) ? rating < (current.min - DEMOTION_BUFFER) : false,
    } : null,
    stored: !!storedRank,
    rating: ratingOut,
    history,
  };
}

/** 记录一次真正发生的段位变化（定级/升段/降段）；同段位结算和保护计数变化不写入。 */
function recordHistory(entry, event) {
  if (!Array.isArray(entry.rankHistory)) entry.rankHistory = [];
  entry.rankHistory.push(event);
  if (entry.rankHistory.length > RANK_HISTORY_CAP) {
    entry.rankHistory = entry.rankHistory.slice(-RANK_HISTORY_CAP);
  }
}

function unchanged(entry, now, oldRating, elo) {
  return {
    direction: 'none',
    changed: false,
    promoted: false,
    demoted: false,
    placed: false,
    prev: null,
    current: null,
    elo: Number(elo),
    delta: Number(elo) - Number(oldRating),
    at: now,
    rank: view(entry),
  };
}

/**
 * 一次计入 ELO 的结算后更新段位。
 *
 * 调用约定：在 `entry.rating` 与 `entry.games` **已更新后**调用；`oldRating` 是结算前
 * 总 ELO，`gamesBefore` 是结算前总对局数（applyGameResult 必须传，避免把本局算两遍）。
 *
 * @param {object} entry ratings.json 中的单玩家记录
 * @param {{ oldRating?: number, elo?: number, gamesBefore?: number, now?: number }} [opts]
 * @returns {object} 可用于推送/动画的结算结果；同时把 rankKey/rankHighestKey/rankProtect 写回 entry
 */
function settle(entry, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const elo = Number.isFinite(Number(opts.elo)) ? Number(opts.elo) : Number(entry.rating);
  const oldRating = Number.isFinite(Number(opts.oldRating)) ? Number(opts.oldRating) : elo;
  const gamesBefore = Number.isFinite(Number(opts.gamesBefore))
    ? Math.max(0, intOr(opts.gamesBefore, 0))
    : Math.max(0, intOr(entry.games, 0) - 1);
  const postGames = Math.max(gamesBefore + 1, intOr(entry.games, 0));

  // 尚未完成定级所需的有效对局：保持「定级中」，不写入段位字段
  if (gamesBefore < PROVISIONAL_GAMES && postGames < PROVISIONAL_GAMES) {
    return unchanged(entry, now, oldRating, elo);
  }

  // 第 10 场：完成定级
  if (gamesBefore < PROVISIONAL_GAMES) {
    const placed = rankForElo(elo);
    entry.rankKey = placed.key;
    entry.rankHighestKey = placed.key;
    entry.rankProtect = 0;
    entry.rankUpdatedAt = now;
    recordHistory(entry, {
      at: now, direction: 'placed', from: null, fromKey: null,
      to: placed.label, toKey: placed.key, elo,
    });
    return {
      direction: 'placed',
      changed: true,
      promoted: false,
      demoted: false,
      placed: true,
      prev: null,
      current: pair(placed),
      elo,
      delta: elo - oldRating,
      at: now,
      rank: view(entry),
    };
  }

  // 已过定级线：旧玩家没有 rankKey 时，以「本局前的 ELO」作为基准段位再比较
  const stored = getRank(entry.rankKey);
  const current = stored || rankForElo(oldRating);
  const curIdx = RANKS.indexOf(current);
  const target = rankForElo(elo);
  const targetIdx = RANKS.indexOf(target);
  const prev = pair(current);
  let nextRank = current;
  let protect = Math.max(0, Math.min(DEMOTION_STREAK, intOr(entry.rankProtect, 0)));
  let direction = 'same';
  let promoted = false;
  let demoted = false;

  if (targetIdx > curIdx) {
    // 达到更高段位门槛：立即晋升（可连跨，但一次 ELO 变动通常最多一档）
    nextRank = target;
    protect = 0;
    direction = 'up';
    promoted = true;
  } else if (targetIdx < curIdx) {
    const threshold = current.min - DEMOTION_BUFFER;
    if (elo < threshold && curIdx > 0) {
      protect += 1;
      if (protect >= DEMOTION_STREAK) {
        nextRank = RANKS[curIdx - 1];
        protect = 0;
        direction = 'down';
        demoted = true;
      }
    } else if (elo >= threshold) {
      // 回到保护线以上（或处于保护线以内）：保持当前段位并清零连败计数
      protect = 0;
    }
  } else {
    protect = 0;
  }

  const oldHighest = getRank(entry.rankHighestKey);
  const highest = oldHighest && rankIndex(oldHighest.key) > rankIndex(nextRank.key) ? oldHighest : nextRank;
  entry.rankKey = nextRank.key;
  entry.rankHighestKey = highest.key;
  entry.rankProtect = protect;
  if (direction !== 'same') entry.rankUpdatedAt = now;
  if (direction === 'up' || direction === 'down') {
    recordHistory(entry, {
      at: now, direction,
      from: prev ? prev.label : null, fromKey: prev ? prev.key : null,
      to: nextRank.label, toKey: nextRank.key, elo,
    });
  }

  return {
    direction,
    changed: promoted || demoted,
    promoted,
    demoted,
    placed: false,
    prev,
    current: pair(nextRank),
    elo,
    delta: elo - oldRating,
    at: now,
    rank: view(entry),
  };
}

module.exports = {
  PROVISIONAL_GAMES,
  DEMOTION_BUFFER,
  DEMOTION_STREAK,
  RANKS,
  getRank,
  rankForElo,
  view,
  settle,
};
