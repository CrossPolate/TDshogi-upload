/**
 * rooms/clock.js — 对局棋钟（本时 / 读秒 / 超时判负）（PLAN §M1，从 `rooms.js` 拆出）
 *
 * 服务端的棋钟是**权威计时**：每秒 tick 推进当前手番一方的时间，
 * 本时耗尽进入读秒（给整手 byoyomi），读秒也耗尽则 `時間切れ` 判负。
 * 前端 `play-clock.js` 只是显示与本地倒计时的近似，以服务端推送的 `clock` 消息校准。
 *
 * 拆出来的理由：计时规则集中成一块（本时/读秒/包干三种形态），与房间状态机、
 * 匹配、绑定等无关，独立后改「读秒给多少」这类规则不必翻大文件。
 *
 * 注入方式：`applyClock(RoomManager)` 挂到 prototype 上，`this.*` 调用链不变。
 * 依赖：`rooms/config` 的 `TICK_MS`。
 *
 * ⚠️ 2026-12-20 权威计时修正（本次改动，均有 `tests/rooms-pro.test.js` 覆盖）：
 *  1. **走子时先结算再落子**：`makeMove()` 在 `applyMove()` 前调用 `_chargeClock()`。
 *     旧实现只在每秒 tick 里扣时，走子落在两次 tick 之间时这一手耗时被抹掉；
 *     更严重的是「时钟其实已经在上一拍耗尽、但 tick 还没来得及跑」时走子仍会被接受
 *     （下一拍才判负）→ 现在直接用 `時間切れ` 判负、走子无效。
 *  2. **按 `_clockRef`（已结算到的时刻）精确扣时**：tick 用真实经过时间 `now - _clockRef`，
 *     不再用 `_clockTurn` 做「手番切换首拍只记基准」的特判 —— 那会每次都白送最多一拍。
 *     走子/开局/重开/恢复都会重置 `_clockRef`，因此不会把上一局/停机前的时间算到新一手上。
 *  3. **本时→读秒跨段不丢时间**：`_chargeClock()` 把本时耗尽后的剩余 elapsed 继续扣进读秒，
 *     而不是把那一拍剩余时间白送掉。
 *  4. **终局必须真正停表**：`_checkGameOver()` 之前误传 `room`（对象）给 `_stopClock(roomId)`，
 *     定时器从未被清掉（FINISHED 房间每秒空转，长期泄漏）。现改为 `_stopClock(room.id)`。
 *  5. 定时器 `unref()`：与其他后台定时器一致，不阻止进程退出。
 */
'use strict';

const { TICK_MS } = require('./config');
const log = require('../logger');

module.exports = function applyClock(X) {
  Object.assign(X.prototype, {
    /**
     * 启动棋钟。
     * @param {object} room
     * @param {number} [now] 仅测试/恢复用：本拍的基准时刻（默认 Date.now()）
     */
    _startClock(room, now = Date.now()) {
      this._stopClock(room.id);
      // 新一手的计时基准：旧实现只换了 interval，`_clockTickTs` 还停留在上一局/恢复前，
      // 重开后第一拍会把这段空档算到新先手头上（最多白扣 10 秒）。
      room._clockRef = now;
      // 定时器回调里若抛异常（例如终局推送/落盘时某个依赖抛错）会成为未捕获异常直接带崩进程；
      // 包一层兜错并记日志（下一拍仍会继续尝试；`_checkGameOver`/`_finalize` 均幂等）。
      const timer = setInterval(() => {
        try { this._tick(room.id); } catch (err) { log.error('rooms', '棋钟 tick 异常', { err, roomId: room.id }); }
      }, TICK_MS);
      if (timer.unref) timer.unref();
      this._clockTimers.set(room.id, timer);
    },

    _stopClock(roomId) {
      const timer = this._clockTimers.get(roomId);
      if (timer) clearInterval(timer);
      this._clockTimers.delete(roomId);
    },

    /**
     * 把 `elapsed` 毫秒真实耗时记到**当前手番**头上（本时 → 读秒，跨段连续扣）。
     * 纯状态推进，不判终局、不广播；调用方（`_tick` / `makeMove` / 恢复）负责后续处理。
     *
     * @param {object} room
     * @param {number} elapsed 经过的毫秒数（≥0）
     * @returns {{expired:boolean, changed:boolean}} expired=该方时间已耗尽（应判時間切れ）
     */
    _chargeClock(room, elapsed) {
      const turn = room.game.turn;
      const byoyomi = room.byoyomi || 0;
      let remaining = Math.max(0, elapsed);
      let changed = false;
      if (!room.clock) room.clock = { b: 0, w: 0 };
      if (!room.inByoyomi) room.inByoyomi = { b: false, w: false };
      if (!room.curByoyomi) room.curByoyomi = { b: 0, w: 0 };

      // ① 本时
      if (room.clock[turn] > 0) {
        const used = Math.min(room.clock[turn], remaining);
        room.clock[turn] -= used;
        remaining -= used;
        changed = changed || used > 0;
        if (room.clock[turn] <= 0) {
          room.clock[turn] = 0;
          if (byoyomi > 0 && !room.inByoyomi[turn]) {
            // 本时刚好耗尽（possibly 本拍内）→ 进入读秒，给当前手完整 byoyomi；
            // remaining 里剩下的那部分时间继续在下面扣（跨段不白送）。
            room.inByoyomi[turn] = true;
            room.curByoyomi[turn] = byoyomi;
            changed = true;
          }
        }
      }

      // ② 读秒（本时已为 0 且 byoyomi>0；含 0+10 快棋开局即读秒）
      if (room.clock[turn] <= 0 && byoyomi > 0) {
        if (!room.inByoyomi[turn]) {
          // 新一手/旧快照（上一手走子后 inByoyomi 尚未置位）：从满读秒开始
          room.inByoyomi[turn] = true;
          room.curByoyomi[turn] = byoyomi;
          changed = true;
        }
        if (remaining > 0) {
          const before = room.curByoyomi[turn] || 0;
          room.curByoyomi[turn] = Math.max(0, before - remaining);
          changed = changed || room.curByoyomi[turn] !== before;
        }
      }

      const expired = room.clock[turn] <= 0
        && (byoyomi <= 0 || (room.inByoyomi[turn] && (room.curByoyomi[turn] || 0) <= 0));
      return { expired, changed };
    },

    /**
     * 以「時間切れ」结束当前手番方：判其负并走统一终局出口（幂等）。
     * 若局面已有结果（理论上不会走到这里）则不覆盖既有 result。
     */
    _adjudicateTimeout(room) {
      const game = room.game;
      if (!game.isGameOver()) {
        const turn = game.turn;
        game.result = turn === 'b' ? 'w' : 'b';
        game.resultDetail = '時間切れ';
      }
      this._checkGameOver(room);
    },

    /**
     * 每秒 tick。`now` 可注入仅用于测试（默认 Date.now()）。
     */
    _tick(roomId, now = Date.now()) {
      const room = this._room(roomId);
      if (!room || room.status !== 'PLAYING' || room.game.isGameOver()) return;
      const ref = room._clockRef || now;
      room._clockRef = now;
      const elapsed = Math.max(0, now - ref);
      if (elapsed <= 0) return;

      const { expired } = this._chargeClock(room, elapsed);
      if (expired) {
        // 到点即判负；_checkGameOver 会停表、推终局 state、落盘并广播 game_over
        this._adjudicateTimeout(room);
        return;
      }
      this._broadcast(roomId, { type: 'clock', data: this._clockData(room) });
    },

    _clockData(room) {
      return {
        clock: { ...room.clock },
        byoyomi: room.byoyomi || 0,
        curByoyomi: room.curByoyomi ? { ...room.curByoyomi } : null,
        inByoyomi: room.inByoyomi ? { ...room.inByoyomi } : null,
        turn: room.game.turn,
        // ⚠️ 2026-10-12（读秒语音包）：报时口径随时间制下发（包干=主时钟报数含剩1分；
        //    读秒局=进读秒才报数）。客户端照此播报，不再自己猜规则。
        //    行内 require：避免在文件顶部再加一条依赖（同 admin.js 的做法）。
        announce: require('./config').announceFor(room.timeControl),
      };
    },
  });
};
