/**
 * practice-ai.js — 本地 AI 陪练的难度档位、悔棋定位与浏览器 WASM 引擎宿主（2027-01）
 *
 * 定位：只在浏览器 Web Worker 里运行 Fairy-Stockfish WASM（复用 analysis.js 的
 * EngineSession）。走法仍由服务端 `/api/practice/*` 用正式规则引擎校验；
 * 不写库、不登录、不计 ELO/等级/棋谱/战绩，不改变正式对局匹配与公平性。
 * 纯规则函数支持 Node 直接 require 做单测；浏览器挂 `window.PracticeAI`。
 */
/* global module */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PracticeAI = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 难度只靠搜索深度/思考时间控制；入门/初级故意克制，所有档位都走本地引擎。 */
  const LEVELS = Object.freeze({
    novice: { key: 'novice', label: '入门', depth: 1, movetime: 80 },
    easy: { key: 'easy', label: '初级', depth: 4, movetime: 200 },
    normal: { key: 'normal', label: '中级', depth: 8, movetime: 450 },
    hard: { key: 'hard', label: '高级', depth: 12, movetime: 900 },
  });

  const USI_RE = /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\*[1-9][a-i])$/;

  function levelFor(key) {
    return LEVELS[key] || LEVELS.novice;
  }

  function other(side) {
    return side === 'w' ? 'b' : 'w';
  }

  /**
   * AI 模式下「悔棋」应退回到哪一手之后（返回移动后的目标手数，null=不可悔）。
   * 人只控制自己的回合：退到自己上一次落子之前，而不是替 AI 悔掉一手。
   * - 正常轮到你：退 2 手（AI 的上一手 + 你的上一手）
   * - 刚走完、AI 还没走：退 1 手（撤回你的上一手）
   * - 终局：退回到最后一步人类落子之前（人类落子结束则退 1，AI 落子结束则退 2）
   */
  function undoPointer(state, humanSide, mode) {
    if (!state || mode !== 'ai') return null;
    const count = Math.max(0, Number(state.moveCount) || 0);
    if (count === 0) return null;
    const aiSide = other(humanSide);
    let target;
    if (state.result) {
      const lastMover = count % 2 === 1 ? 'b' : 'w';
      target = count - (lastMover === humanSide ? 1 : 2);
    } else if (state.turn === aiSide) {
      target = count - 1;
    } else {
      target = count - 2;
    }
    if (!Number.isFinite(target) || target < 0 || target >= count) return null;
    return target;
  }

  /** 清洗引擎 bestmove：仅接受格式正确的 USI 走法；none/resign/空串一律视为无着法 */
  function cleanBestmove(raw) {
    if (typeof raw !== 'string') return '';
    const s = raw.trim();
    if (!s || s === 'none' || s === 'resign' || s === '(none)' || s.startsWith('(')) return '';
    return USI_RE.test(s) ? s : '';
  }

  function error(code, message) {
    return Object.assign(new Error(message), { code });
  }

  /**
   * 创建按需启动的本地引擎宿主。同一实例顺序调用 bestMove（practice.js 用 busy 互斥，
   * 不会同时发起两个分析）。首次调用才下载/启动 worker，失败会清空会话可重试。
   *
   * cancel()：作废当前 bestMove（立即以 ENGINE_CANCELLED 拒绝）并销毁引擎会话；
   * 宿主可继续复用（下一次 bestMove 重建会话）。destroy() 同 cancel()，用于页面卸载。
   * 旧会话/旧调用迟到失败只清理自身，不能清掉或复用新会话。
   */
  function createEngine(globalObj) {
    const g = globalObj || (typeof window !== 'undefined' ? window : {});
    const AE = g && g.AnalysisEngine;
    if (!AE || typeof AE.EngineSession !== 'function' || typeof AE.DEFAULT_SFEN !== 'string') {
      throw error('ENGINE_UNSUPPORTED', '当前浏览器不支持本地 AI 引擎');
    }
    let session = null;   // 已完成握手、可复用的会话
    let booting = null;   // 正在启动握手的会话（尚未就绪）
    let active = null;    // 在途 bestMove：{ id, abort }
    let seq = 0;

    function cancelled() {
      return error('ENGINE_CANCELLED', '本地 AI 已取消');
    }

    function dispose(s) {
      if (!s) return;
      try { s.destroy(); } catch (_) { /* 已销毁 */ }
      if (session === s) session = null;
      if (booting === s) booting = null;
    }

    async function ensure(aborted) {
      if (session && !session.dead) return session;
      if (session) session = null;
      const s = new AE.EngineSession();
      booting = s;
      try {
        await s.start();
        if (aborted()) throw cancelled();
        const usiok = s.waitLine((l) => l === 'usiok', 8000);
        s.send('usi');
        await usiok;
        if (aborted()) throw cancelled();
        s.send('setoption name UCI_Variant value shogi');
        const readyok = s.waitLine((l) => l === 'readyok', 8000);
        s.send('isready');
        await readyok;
        if (aborted()) throw cancelled();
      } catch (e) {
        dispose(s);
        throw e;
      }
      if (booting === s) booting = null;
      if (s.dead) throw error('ENGINE_UNAVAILABLE', '本地 AI 引擎不可用');
      session = s;
      return session;
    }

    function bestMove(moves, levelKey) {
      const lvl = levelFor(levelKey);
      const list = Array.isArray(moves) ? moves.slice() : [];
      if (active) {
        // 同一 EngineSession 只能有一个分析；调用方应先 cancel() 或等待上一次结束
        return Promise.reject(error('ENGINE_BUSY', '本地 AI 正在思考，请稍候'));
      }
      const id = ++seq;
      let rejectGuard;
      const guard = new Promise((_, reject) => { rejectGuard = reject; });
      const aborted = () => id !== seq;
      active = { id, abort() { rejectGuard(cancelled()); } };

      const work = (async () => {
        const s = await ensure(aborted);
        if (aborted()) throw cancelled();
        let r;
        try {
          r = await s.analyzePosition(AE.DEFAULT_SFEN, list, { depth: lvl.depth, movetime: lvl.movetime });
        } catch (e) {
          // 只清理仍是当前会话的死会话；旧调用迟到失败不能清掉新会话
          if (s && s.dead && session === s) session = null;
          throw e;
        }
        if (aborted()) throw cancelled();
        const m = cleanBestmove(r && r.bestmove);
        if (!m) throw error('ENGINE_NO_MOVE', '本地引擎没有返回合法着法');
        return m;
      })();
      // cancel 后底层等待可能迟到才拒绝；这里吞掉自身 promise，避免出现未处理拒绝
      work.catch(() => {});
      return Promise.race([work, guard]).finally(() => {
        if (active && active.id === id) active = null;
      });
    }

    function cancel() {
      seq += 1;
      if (active) {
        const current = active;
        active = null;
        try { current.abort(); } catch (_) { /* 已结束 */ }
      }
      dispose(session);
      dispose(booting);
    }

    function destroy() {
      cancel();
    }

    return { bestMove, cancel, destroy };
  }

  return { LEVELS, levelFor, other, undoPointer, cleanBestmove, createEngine };
});
