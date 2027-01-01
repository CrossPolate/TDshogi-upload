/**
 * analysis.js — 浏览器本地引擎复盘（1.6，零服务端 CPU）。
 *
 * 引擎是 Fairy-Stockfish WASM（GPL-3.0），资源由 `npm run sync-engine` 同步到
 * `public/engine/`；分析在 Web Worker 中完成，结果缓存在本机 localStorage。
 * 服务端只提供棋谱数据与功能开关，不再启动任何引擎进程。
 *
 * UMD：浏览器挂 `window.AnalysisEngine`；Node 测试可直接 require（纯函数可测）。
 */
/* global module */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AnalysisEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MATE_CP = 30000;
  const DEFAULT_DEPTH = 12;
  const DEFAULT_MOVETIME = 250;
  const MAX_PLIES = 300;
  // v1 的缓存是用错协议算出来的（引擎忽略了全部着法），升版本号让它失效
  const CACHE_PREFIX = 'tdshogi_analysis_v2_';
  const STALE_CACHE_PREFIX = 'tdshogi_analysis_v1_';
  const DEFAULT_SFEN = 'lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1';

  function parseInfo(line) {
    const s = String(line || '').trim();
    if (!s.startsWith('info ')) return null;
    const tokens = s.split(/\s+/);
    const out = {};
    for (let i = 1; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (t === 'depth') out.depth = Number(tokens[++i]);
      else if (t === 'seldepth') out.seldepth = Number(tokens[++i]);
      else if (t === 'score') {
        const kind = tokens[++i];
        const value = Number(tokens[++i]);
        if (kind === 'cp' || kind === 'mate') out.score = { type: kind, value };
      } else if (t === 'pv') {
        out.pv = tokens.slice(i + 1);
        break;
      }
    }
    return out.score ? out : null;
  }

  function toBlackCp(score, sideToMove) {
    if (!score || !Number.isFinite(Number(score.value))) return null;
    const sign = sideToMove === 'b' ? 1 : -1;
    if (score.type === 'mate') {
      const v = Number(score.value);
      return (v > 0 ? 1 : -1) * sign * MATE_CP;
    }
    return Math.round(Number(score.value) * sign);
  }

  function winRate(cp) {
    if (!Number.isFinite(cp)) return null;
    if (cp >= MATE_CP) return 1;
    if (cp <= -MATE_CP) return 0;
    return 1 / (1 + Math.pow(10, -cp / 400));
  }

  function moverCp(blackCp, ply) {
    if (!Number.isFinite(blackCp)) return null;
    return ply % 2 === 1 ? blackCp : -blackCp;
  }

  function classifyLoss(lossCp) {
    if (!Number.isFinite(lossCp)) return null;
    if (lossCp >= 300) return 'blunder';
    if (lossCp >= 150) return 'mistake';
    if (lossCp >= 50) return 'inaccuracy';
    return null;
  }

  function summarize(positions) {
    const list = Array.isArray(positions) ? positions : [];
    const moves = [];
    let blunders = 0;
    let mistakes = 0;
    let inaccuracies = 0;
    for (let ply = 1; ply < list.length; ply += 1) {
      const before = list[ply - 1];
      const after = list[ply];
      const a = moverCp(before && before.cp, ply);
      const b = moverCp(after && after.cp, ply);
      const loss = Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, a - b) : null;
      const tag = classifyLoss(loss);
      if (tag === 'blunder') blunders += 1;
      else if (tag === 'mistake') mistakes += 1;
      else if (tag === 'inaccuracy') inaccuracies += 1;
      moves.push({
        ply,
        cp: after ? after.cp : null,
        winRate: after ? winRate(after.cp) : null,
        loss,
        tag,
        bestmove: after ? after.bestmove : null,
      });
    }
    return { blunders, mistakes, inaccuracies, moves };
  }

  /** 规范化引擎评分：非有限值/空值返回 null，其余夹到 ±MATE_CP，防止旧缓存或异常数据把损失放大成天文数字 */
  function validCp(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(-MATE_CP, Math.min(MATE_CP, n));
  }

  /** 清洗 USI 着法字符串；空值、"none"/"(none)"/resign 等引擎占位符视为缺失 */
  function cleanUsi(v) {
    if (typeof v !== 'string') return '';
    const s = v.trim();
    if (!s || s === 'none' || s === 'resign' || s === '0000' || s.startsWith('(')) return '';
    return s;
  }

  /** 走错前局面的推荐着法：优先 bestmove，缺失时退回 pv 的首个有效着法 */
  function recommendedMove(pos) {
    if (!pos || typeof pos !== 'object') return '';
    const best = cleanUsi(pos.bestmove);
    if (best) return best;
    if (Array.isArray(pos.pv)) {
      for (let i = 0; i < pos.pv.length; i += 1) {
        const m = cleanUsi(pos.pv[i]);
        if (m) return m;
      }
    }
    return '';
  }

  /**
   * 从既有分析结果派生逐手「问题手」（纯函数：不重算引擎、不修改 record/data、不改缓存结构）。
   *
   * positions 约定与 summarize/analyze 一致：positions[k] 是第 k 手走完后的局面，positions[0] 为初始局面；
   * 第 ply 手（1-based）的损失 = 行棋方视角下「走前评分 - 走后评分」。推荐着法取走错前局面
   * （positions[ply - 1]）的 bestmove / pv 首选，绝不取走后局面的 bestmove（那是对手的应手）。
   * 将死评价在 analyze 里已折叠为 ±MATE_CP；这里再夹住输入与损失，避免 +MATE → -MATE 时溢出或夸大。
   * 旧缓存缺少 bestmove/pv 时仍按损失列出，best 为空字符串由 UI 降级为「未记录」。
   * 数据缺失（无 positions、空局面、cp 无效）时安全跳过/返回空数组，不抛错。
   *
   * @param {{ moves?: string[] }|null} record 棋谱（只读取 moves 取实战着法；缺失时 played 为空字符串）
   * @param {{ positions?: Array<object> }|null} data analyze 输出或旧缓存
   * @returns {Array<{ply:number,mover:'b'|'w',played:string,best:string,loss:number,tag:'inaccuracy'|'mistake'|'blunder'}>}
   */
  function deriveMistakes(record, data) {
    const positions = data && Array.isArray(data.positions) ? data.positions : null;
    if (!positions || positions.length < 2) return [];
    const moves = Array.isArray(record && record.moves) ? record.moves : [];
    const out = [];
    for (let ply = 1; ply < positions.length; ply += 1) {
      const before = positions[ply - 1];
      const after = positions[ply];
      if (!before || !after || typeof before !== 'object' || typeof after !== 'object') continue;
      const a = moverCp(validCp(before.cp), ply);
      const b = moverCp(validCp(after.cp), ply);
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const loss = Math.max(0, Math.min(MATE_CP, a - b));
      const tag = classifyLoss(loss);
      if (!tag) continue;
      out.push({
        ply,
        mover: ply % 2 === 1 ? 'b' : 'w',
        played: cleanUsi(moves[ply - 1]),
        best: recommendedMove(before),
        loss,
        tag,
      });
    }
    return out;
  }

  function isSupported() {
    return typeof Worker !== 'undefined'
      && typeof SharedArrayBuffer !== 'undefined'
      && typeof WebAssembly !== 'undefined';
  }

  function cacheKey(recordId) {
    return `${CACHE_PREFIX}${recordId}`;
  }

  function loadCached(recordId) {
    try {
      const raw = localStorage.getItem(cacheKey(recordId));
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && Array.isArray(data.positions) ? data : null;
    } catch (_) { return null; }
  }

  function saveCached(recordId, data) {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && (k.startsWith(CACHE_PREFIX) || k.startsWith(STALE_CACHE_PREFIX))) keys.push(k);
      }
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        if (keys[i].startsWith(STALE_CACHE_PREFIX)) localStorage.removeItem(keys.splice(i, 1)[0]);
      }
      // 只保留最近 20 局分析，避免 localStorage 被历史分析撑满
      while (keys.length >= 20) localStorage.removeItem(keys.shift());
      localStorage.setItem(cacheKey(recordId), JSON.stringify(data));
      return true;
    } catch (_) { return false; }
  }

  // ---- 复盘成长 A2：本机跨局复盘摘要（只读 localStorage 缓存，不新增服务端数据） ----
  const GROWTH_RECENT_LIMIT = 20;
  const GROWTH_TREND_GROUP = 5;
  const GROWTH_TREND_MIN_GAMES = 3;
  const GROWTH_TREND_TOLERANCE = 0.1;
  const GROWTH_PHASES = Object.freeze(['opening', 'middle', 'endgame']);

  /** 实际落子序号 → 阶段：开局 1–30、中盘 31–80、残局 81+（按手数，不按局面数组下标） */
  function phaseForPly(ply) {
    const n = Math.floor(Number(ply) || 0);
    if (n <= 0) return null;
    if (n <= 30) return 'opening';
    if (n <= 80) return 'middle';
    return 'endgame';
  }

  function per100(count, moves) {
    if (!Number.isFinite(count) || !Number.isFinite(moves) || moves <= 0) return null;
    return Math.round((count / moves) * 1000) / 10;
  }

  /**
   * 读取本机已分析缓存（tdshogi_analysis_v2_*），按缓存写入时间 createdAt 降序。
   * 只做读取与结构校验；坏数据/旧版本/不可访问存储一律跳过，不修改缓存。
   * 注意：createdAt 是分析结果保存时间，不是对局时间。
   */
  function recentAnalyses(limit = GROWTH_RECENT_LIMIT) {
    const out = [];
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return out;
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(CACHE_PREFIX)) continue;
        let data;
        try { data = JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { continue; }
        if (!data || typeof data !== 'object' || !Array.isArray(data.positions) || data.positions.length < 2) continue;
        out.push({
          ...data,
          recordId: data.recordId || k.slice(CACHE_PREFIX.length),
          createdAt: Number.isFinite(Number(data.createdAt)) ? Number(data.createdAt) : 0,
        });
      }
    } catch (_) { return []; }
    out.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    const cap = Math.max(1, Math.min(GROWTH_RECENT_LIMIT, Number(limit) || GROWTH_RECENT_LIMIT));
    return out.slice(0, cap);
  }

  function aggregateGrowth(entries) {
    const phases = {
      opening: { moves: 0, key: 0 },
      middle: { moves: 0, key: 0 },
      endgame: { moves: 0, key: 0 },
    };
    let moves = 0;
    let key = 0;
    let blunders = 0;
    let mistakes = 0;
    let inaccuracies = 0;
    for (const entry of entries) {
      const positions = entry.positions;
      const findings = deriveMistakes({ moves: [] }, entry);
      const byPly = new Map(findings.map((m) => [m.ply, m]));
      for (let ply = 1; ply < positions.length; ply += 1) {
        const before = moverCp(validCp(positions[ply - 1] && positions[ply - 1].cp), ply);
        const after = moverCp(validCp(positions[ply] && positions[ply].cp), ply);
        // 只有相邻两个局面都有可比较评价的手数才进入分母
        if (!Number.isFinite(before) || !Number.isFinite(after)) continue;
        moves += 1;
        const ph = phaseForPly(ply);
        if (ph) phases[ph].moves += 1;
        const f = byPly.get(ply);
        if (!f) continue;
        if (f.tag === 'blunder') blunders += 1;
        else if (f.tag === 'mistake') mistakes += 1;
        else if (f.tag === 'inaccuracy') inaccuracies += 1;
        if (f.tag === 'blunder' || f.tag === 'mistake') {
          key += 1;
          if (ph) phases[ph].key += 1;
        }
      }
    }
    return {
      games: entries.length,
      moves,
      key,
      blunders,
      mistakes,
      inaccuracies,
      per100: {
        key: per100(key, moves),
        blunder: per100(blunders, moves),
        mistake: per100(mistakes, moves),
      },
      phases: Object.fromEntries(GROWTH_PHASES.map((ph) => [ph, {
        moves: phases[ph].moves,
        key: phases[ph].key,
        per100: per100(phases[ph].key, phases[ph].moves),
      }])),
    };
  }

  /**
   * 跨局复盘摘要（纯函数；不读取 DOM/存储）。输入为本机缓存条目数组。
   * - 去重：同 recordId 只保留 createdAt 最新一条；无效条目忽略并按时间降序。
   * - 分母：所有「相邻局面评分都可比较」的有效手数；每百手关键手 = 失误+恶手 ÷ 有效手数 × 100。
   * - 趋势：最近最多 5 局对比此前最多 5 局，两组各至少 3 局且引擎/深度配置一致；
   *   相对变化在 ±10% 内视为基本持平，否则标为样本变化参考（不是个人棋力或真实胜率）。
   * - 阶段按实际手数 1–30 / 31–80 / 81+ 划分。
   */
  function buildGrowthReport(input) {
    const raw = Array.isArray(input) ? input : [];
    const normalized = raw.filter((e) => e && typeof e === 'object' && Array.isArray(e.positions) && e.positions.length >= 2)
      .map((e, i) => ({
        ...e,
        recordId: e.recordId || `__anon_${i}`,
        createdAt: Number.isFinite(Number(e.createdAt)) ? Number(e.createdAt) : 0,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
    const seen = new Set();
    const entries = [];
    for (const e of normalized) {
      if (seen.has(e.recordId)) continue;
      seen.add(e.recordId);
      entries.push(e);
    }
    const agg = aggregateGrowth(entries);
    if (!entries.length) {
      return { ...agg, trend: { direction: null, reason: 'empty' }, comparable: null, latestAt: null };
    }
    const configs = new Set(entries.map((e) => `${String(e.engine || 'unknown')}|${e.depth == null ? 'unknown' : String(e.depth)}`));
    const comparable = configs.size === 1 ? { engine: entries[0].engine || null, depth: entries[0].depth == null ? null : entries[0].depth } : null;
    const trend = {
      direction: null,
      reason: 'insufficient',
      recentGames: 0,
      earlierGames: 0,
      recentPer100: null,
      earlierPer100: null,
      changePct: null,
    };
    if (entries.length < GROWTH_TREND_MIN_GAMES * 2) {
      // 保留样本不足的状态
    } else if (!comparable) {
      trend.reason = 'mixed_config';
    } else {
      const recentCount = Math.min(GROWTH_TREND_GROUP, entries.length - GROWTH_TREND_MIN_GAMES);
      const recentEntries = entries.slice(0, recentCount);
      const earlierEntries = entries.slice(recentCount, recentCount + GROWTH_TREND_GROUP);
      const recentAgg = aggregateGrowth(recentEntries);
      const earlierAgg = aggregateGrowth(earlierEntries);
      trend.recentGames = recentAgg.games;
      trend.earlierGames = earlierAgg.games;
      trend.recentPer100 = recentAgg.per100.key;
      trend.earlierPer100 = earlierAgg.per100.key;
      if (recentAgg.games < GROWTH_TREND_MIN_GAMES || earlierAgg.games < GROWTH_TREND_MIN_GAMES
        || trend.recentPer100 == null || trend.earlierPer100 == null) {
        trend.reason = 'insufficient';
      } else {
        let change;
        if (trend.earlierPer100 === 0) {
          change = trend.recentPer100 === 0 ? 0 : 1;
        } else {
          change = (trend.recentPer100 - trend.earlierPer100) / trend.earlierPer100;
        }
        trend.changePct = Math.round(change * 1000) / 10;
        if (change <= -GROWTH_TREND_TOLERANCE) trend.direction = 'better';
        else if (change >= GROWTH_TREND_TOLERANCE) trend.direction = 'worse';
        else trend.direction = 'flat';
        trend.reason = null;
      }
    }
    return {
      ...agg,
      trend,
      comparable,
      latestAt: entries[0].createdAt || null,
    };
  }

  function workerUrl() {
    const base = (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' ? location.href : '');
    return new URL('analysis-worker.js', base).href;
  }

  function cancelledError(message) {
    return Object.assign(new Error(message || '本地引擎已取消'), { code: 'ENGINE_CANCELLED' });
  }

  class EngineSession {
    constructor() {
      this.worker = null;
      this.lines = [];
      this.waiters = [];
      this.current = null;
      this._ready = null;
      this.dead = false;
    }

    /** 只释放一次 worker；终止后迟到的 message/error 一律忽略 */
    _releaseWorker() {
      const w = this.worker;
      this.worker = null;
      if (!w) return;
      try { w.postMessage({ cmd: 'quit' }); } catch (_) { /* 已失效 */ }
      try { w.terminate(); } catch (_) { /* 已失效 */ }
    }

    /** 清掉所有未决等待（启动/协议行/分析）及其定时器，供销毁与失败共用 */
    _rejectPending(err) {
      const ready = this._ready;
      this._ready = null;
      if (ready) {
        clearTimeout(ready.timer);
        ready.reject(err);
      }
      const cur = this.current;
      this.current = null;
      if (cur) {
        clearTimeout(cur.timer);
        cur.reject(err);
      }
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(err);
      }
      this.lines = [];
    }

    start(timeoutMs = 30000) {
      if (this.dead) return Promise.reject(cancelledError());
      if (!isSupported()) {
        return Promise.reject(Object.assign(new Error('当前浏览器不支持本地 WASM 引擎'), { code: 'ENGINE_UNSUPPORTED' }));
      }
      try {
        this.worker = new Worker(workerUrl());
      } catch (e) {
        return Promise.reject(Object.assign(new Error('无法启动分析 Worker'), { code: 'ENGINE_UNAVAILABLE' }));
      }
      this.worker.onmessage = (e) => this._onMessage(e.data || {});
      this.worker.onerror = (e) => this._fail(Object.assign(
        new Error(`本机引擎加载失败${e && e.message ? `：${e.message}` : ''}`),
        { code: 'ENGINE_UNAVAILABLE' }
      ));
      return new Promise((resolve, reject) => {
        const ready = { resolve, reject, timer: null };
        ready.timer = setTimeout(() => {
          if (this._ready !== ready) return;
          this._fail(Object.assign(new Error('本机引擎初始化超时'), { code: 'ENGINE_TIMEOUT' }));
        }, timeoutMs);
        this._ready = ready;
      });
    }

    _onMessage(d) {
      if (this.dead) return;
      if (d.t === 'ready') {
        if (this._ready) {
          const r = this._ready;
          this._ready = null;
          clearTimeout(r.timer);
          r.resolve(this);
        }
        return;
      }
      if (d.t === 'error') {
        this._fail(Object.assign(new Error(d.error || '本机引擎加载失败'), { code: 'ENGINE_UNAVAILABLE' }));
        return;
      }
      if (d.t !== 'line') return;
      const line = String(d.line || '');
      if (this.current) {
        if (line.startsWith('info ')) {
          const info = parseInfo(line);
          if (info) this.current.info = info;
        } else if (line.startsWith('bestmove')) {
          const cur = this.current;
          this.current = null;
          clearTimeout(cur.timer);
          const bestmove = line.split(/\s+/)[1] || null;
          cur.resolve({ bestmove, info: cur.info || null });
          return;
        }
      }
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i];
        if (w.predicate(line)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(line);
          return;
        }
      }
      // 保留少量未知行，便于调试；不无限增长
      this.lines.push(line);
      if (this.lines.length > 200) this.lines.shift();
    }

    _fail(err) {
      if (this.dead) return;
      this.dead = true;
      this._releaseWorker();
      this._rejectPending(err);
    }

    send(line) {
      if (this.worker && !this.dead) this.worker.postMessage({ cmd: 'cmd', line });
    }

    waitLine(predicate, timeoutMs = 8000) {
      if (this.dead) return Promise.reject(cancelledError());
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(Object.assign(new Error('引擎响应超时'), { code: 'ENGINE_TIMEOUT' }));
        }, timeoutMs);
        this.waiters.push(waiter);
      });
    }

    analyzePosition(startSfen, moves, opts = {}) {
      if (this.dead) return Promise.reject(cancelledError());
      const depth = Math.max(1, Math.min(30, Number(opts.depth) || DEFAULT_DEPTH));
      const movetime = Math.max(50, Math.min(5000, Number(opts.movetime) || DEFAULT_MOVETIME));
      const position = moves && moves.length
        ? `position sfen ${startSfen} moves ${moves.join(' ')}`
        : `position sfen ${startSfen}`;
      this.send(position);
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null, info: null };
        entry.timer = setTimeout(() => {
          if (this.current !== entry) return;
          // 超时后旧引擎可能迟到吐出本次 bestmove；废弃会话，避免污染下一次分析
          this._fail(Object.assign(new Error('引擎分析超时'), { code: 'ENGINE_TIMEOUT' }));
        }, Math.max(2000, movetime * 5 + 2000));
        this.current = entry;
        this.send(`go depth ${depth} movetime ${movetime}`);
      });
    }

    destroy() {
      this.dead = true;
      this._releaseWorker();
      this._rejectPending(cancelledError());
    }
  }

  async function analyze(record, opts = {}) {
    const recordId = record && record.id;
    const moves = Array.isArray(record && record.moves) ? record.moves : [];
    if (!recordId) throw Object.assign(new Error('棋谱 id 缺失'), { code: 'BAD_RECORD' });
    if (moves.length > MAX_PLIES) {
      throw Object.assign(new Error(`棋谱超过 ${MAX_PLIES} 手，暂不分析`), { code: 'RECORD_TOO_LONG' });
    }
    const signal = opts && opts.signal;
    const aborted = () => !!(signal && signal.aborted);
    if (aborted()) throw cancelledError('分析已取消');
    const cached = loadCached(recordId);
    if (cached && !opts.force) return cached;
    const session = new EngineSession();
    const onAbort = () => { session.destroy(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      await session.start();
      if (aborted()) throw cancelledError('分析已取消');
      // 必须用 usi：走法和局面都是将棋记法，uci 模式下引擎会**静默忽略**它们，只分析开局
      const usiok = session.waitLine((l) => l === 'usiok', 8000);
      session.send('usi');
      await usiok;
      if (aborted()) throw cancelledError('分析已取消');
      session.send('setoption name UCI_Variant value shogi');
      const readyok = session.waitLine((l) => l === 'readyok', 8000);
      session.send('isready');
      await readyok;
      if (aborted()) throw cancelledError('分析已取消');

      const startSfen = record.startSfen || DEFAULT_SFEN;
      const positions = [];
      for (let ply = 0; ply <= moves.length; ply += 1) {
        if (aborted()) throw cancelledError('分析已取消');
        const r = await session.analyzePosition(startSfen, moves.slice(0, ply), {
          depth: opts.depth || DEFAULT_DEPTH,
          movetime: opts.movetime || DEFAULT_MOVETIME,
        });
        if (aborted()) throw cancelledError('分析已取消');
        const side = ply % 2 === 0 ? 'b' : 'w';
        const score = r.info && r.info.score ? r.info.score : null;
        positions.push({
          ply,
          cp: toBlackCp(score, side),
          score,
          bestmove: r.bestmove,
          pv: (r.info && r.info.pv) || [],
          depth: (r.info && r.info.depth) || null,
        });
        if (typeof opts.onProgress === 'function') opts.onProgress(ply + 1, moves.length + 1);
      }
      if (aborted()) throw cancelledError('分析已取消');
      const data = {
        recordId,
        engine: 'Fairy-Stockfish WASM',
        depth: opts.depth || DEFAULT_DEPTH,
        movetime: opts.movetime || DEFAULT_MOVETIME,
        positions,
        summary: summarize(positions),
        createdAt: Date.now(),
      };
      saveCached(recordId, data);
      return data;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      session.destroy();
    }
  }

  return {
    MATE_CP,
    DEFAULT_DEPTH,
    DEFAULT_MOVETIME,
    MAX_PLIES,
    DEFAULT_SFEN,
    EngineSession,
    parseInfo,
    toBlackCp,
    winRate,
    moverCp,
    classifyLoss,
    summarize,
    deriveMistakes,
    GROWTH_RECENT_LIMIT,
    GROWTH_PHASES,
    phaseForPly,
    recentAnalyses,
    buildGrowthReport,
    isSupported,
    loadCached,
    saveCached,
    analyze,
  };
});
