/**
 * rooms/gameplay.js — 对局内动作与结算（PLAN §M1，从 `rooms.js` 拆出）
 *
 * 「一局棋从开局到落盘」的写路径都在这里：走子 → 认输 / 入玉宣言 → 判终局 → 结算落谱 → 再来一局 / 离开。
 *
 * 拆出来的理由：这是**规则与数据落盘的交汇处**——每手都要算耗时、判终局、推状态，
 * 终局还要结算 ELO/经验、写棋谱、通知赛事、广播 `game_over`。单独成文件后,
 * 「结算逻辑改了什么」一目了然，不必在两千里外的状态机里找。
 *
 * 注入方式：`applyGameplay(RoomManager)` 挂到 prototype 上，`this.*` 调用链不变。
 *
 * ⚠️ 改动这一块要格外小心：`_finalize()` 是**唯一的落盘出口**（ELO / 经验 / 棋谱 /
 * 赛事回调全在这），出错会污染战绩数据。`_checkGameOver()` 有**幂等保护**
 * （`room.status === 'FINISHED'` 直接 return），避免重复结算。
 *
 * 依赖：`ratings`（ELO/经验）、`records.saveRecord`（棋谱）、`game.newGame`（再来一局）、
 *       `rooms/config`（时制与钟状态）、`tournaments.onMatchFinished`（按需 require）。
 */
'use strict';

const ratings = require('../ratings');
const { newGame } = require('../game');
const { saveRecord } = require('../records');
const { TIME_CONTROLS, DEFAULT_TIME_CONTROL, initClockState } = require('./config');
const log = require('../logger'); // 结算落盘的独立兜错需要日志（2026-10-02 审查 P2-6）

module.exports = function applyGameplay(X) {
  Object.assign(X.prototype, {
    /**
     * 走子。返回 {ok, error?}。
     */
    makeMove(clientId, usi) {
      const seat = this.clientToPlayer.get(clientId);
      if (!seat) return { ok: false, error: '你不在对局中' };
      const room = this._room(seat.roomId);
      if (!room || room.status !== 'PLAYING') return { ok: false, error: '对局未在进行' };
      const game = room.game;
      if (seat.seat !== game.turn) return { ok: false, error: '还没轮到你' };
      if (!game.isGameOver()) {
        const now = Date.now();
        // ⚠️ 2026-12-20 权威棋钟：**先结算当前手番已消耗的时间，再校验/落子**。
        // 旧实现只在每秒 tick 里扣时：
        //  · 走子落在两次 tick 之间时，这一手实际花掉的时间被抹掉（每手最多白送约 1 秒）；
        //  · 更严重的是「钟其实已经在上一拍耗尽、只是 tick 还没跑」时走子仍被接受，
        //    下一拍才判负 —— 等于超时后还能走一手。
        // 现在：走子到达即按真实时间入账；若已耗尽 → 走子无效，直接 時間切れ 判负（走子前先判钟）。
        const elapsed = Math.max(0, now - (room._clockRef || now));
        room._clockRef = now;
        const { expired } = this._chargeClock(room, elapsed);
        if (expired) {
          this._adjudicateTimeout(room);
          // 终局 state / game_over 已由 _checkGameOver → _finalize 推送；此处不再报"走子失败"，
          // handler 对 timedOut 的返回不做错误 toast（用户会直接看到超时终局）。
          return { ok: false, error: '时间已用完', timedOut: true };
        }
        // 每手耗时（秒）：自该方上一手（或开局）起算——KIF 消費時間/累計時間用
        const spent = Math.max(0, Math.round((now - (room.lastMoveTs || room.createdAt)) / 1000));
        const r = game.applyMove(usi);
        if (!r.ok) return { ok: false, error: r.error || '非法走法' };
        room.moveTimes = room.moveTimes || [];
        room.moveTimes.push(spent);
        room.lastMoveTs = now;
        room.lastActiveAt = now;
        // 走子后重置下一手玩家的读秒（进入新回合计时）：
        //  · 每手读秒独立 → curByoyomi 回满；
        //  · 若下一手本时已为 0（本时耗尽后的读秒局 / 0+10 快棋）→ 直接置 inByoyomi=true，
        //    避免旧实现"钟已 0 却仍显示本时 0:00"直到下一拍才切读秒的一拍空窗。
        const nextTurn = game.turn;
        room.inByoyomi = room.inByoyomi || { b: false, w: false };
        room.curByoyomi = room.curByoyomi || { b: 0, w: 0 };
        room.inByoyomi[nextTurn] = (room.clock[nextTurn] || 0) <= 0 && (room.byoyomi || 0) > 0;
        room.curByoyomi[nextTurn] = room.byoyomi || 0;
        // 下一手的计时基准 = 落子这一刻（`_tick` 不会再把这一手之前的时间算到对手头上）
        room._clockRef = now;
        this._checkGameOver(room);
        this._pushState(room);
        return { ok: true };
      }
      return { ok: false, error: '对局已结束' };
    },

    resign(clientId) {
      const seat = this.clientToPlayer.get(clientId);
      if (!seat) return { ok: false, error: '你不在对局中' };
      const room = this._room(seat.roomId);
      if (!room || room.status !== 'PLAYING') return { ok: false, error: '对局未在进行' };
      if (room.game.isGameOver()) return { ok: false, error: '对局已结束' };
      // 认输：判「认输座位」负，而不是当前手番方（避免非手番方认输误判对手）
      room.game.result = seat.seat === 'b' ? 'w' : 'b';
      room.game.resultDetail = '投了';
      this._checkGameOver(room);
      this._pushState(room);
      return { ok: true };
    },

    /**
     * 入玉宣言（PLAN §P1 R-d；用户 2026-09-10 拍板 **AJSA 全套**）。
     *
     * 由**玩家主动申请**，服务端做权威判定——前端只传一个"我要宣言"的意图，
     * 成不成立全部由 `game.declareNyugyoku()` 判定（条件见 game.js 的注释）。
     * 这样规则只有一处实现，前端不需要（也不应该）自己算点数。
     */
    declareNyugyoku(clientId) {
      const seat = this.clientToPlayer.get(clientId);
      if (!seat) return { ok: false, error: '你不是本局玩家，不能宣言' };
      const room = this._room(seat.roomId);
      if (!room || room.status !== 'PLAYING') return { ok: false, error: '对局未在进行' };
      if (room.game.isGameOver()) return { ok: false, error: '对局已结束' };
      // ⚠️ 2026-12-20：入玉宣言前先按真实时间结算当前手番棋钟（AJSA 条件⑤：宣言方必须还有时间）。
      // 旧实现直接 `game.declareNyugyoku(seat)` —— 若该方钟其实已耗尽、只是 tick 还没跑到，
      // 会先判「入玉宣言胜」而不是「時間切れ负」（超时后还能靠宣言翻盘）。与 makeMove 同口径：
      // 先扣时；已耗尽 → 直接時間切れ判负并返回 timedOut；否则才交给规则引擎判定。
      if (seat.seat === room.game.turn) {
        const now = Date.now();
        const elapsed = Math.max(0, now - (room._clockRef || now));
        room._clockRef = now;
        const { expired } = this._chargeClock(room, elapsed);
        if (expired) {
          this._adjudicateTimeout(room);
          return { ok: false, error: '时间已用完', timedOut: true };
        }
      }
      const r = room.game.declareNyugyoku(seat.seat);
      if (!r.ok) return { ok: false, error: r.error };
      this._checkGameOver(room);
      this._pushState(room);
      return { ok: true, detail: r.detail, points: r.points, count: r.count };
    },

    /**
     * 房间聊天：玩家或观战者发言，广播给房间内所有人（含观战者）。
     * 防刷屏：单客户端 2 秒内最多 1 条。
     */
    chat(clientId, text) {
      const msg = String(text || '').trim().slice(0, 200);
      if (!msg) return { ok: false, error: '消息为空' };
      const roomId = this.clientToRoom.get(clientId);
      if (!roomId) return { ok: false, error: '你不在任何房间中' };
      const room = this._room(roomId);
      if (!room) return { ok: false, error: '房间不存在' };
      // 节流
      const now = Date.now();
      if (this._lastChatTs && this._lastChatTs[clientId] && now - this._lastChatTs[clientId] < 2000) {
        return { ok: false, error: '发言太频繁，请稍候' };
      }
      this._lastChatTs = this._lastChatTs || {};
      this._lastChatTs[clientId] = now;
      // 发言者身份：玩家用座位名；观战者用其会话真名（旧实现一律显示"观众"，互动体验差）
      const seat = this.clientToPlayer.get(clientId);
      let name = '观众';
      let role = 'spectator';
      let speakerId = null;
      if (seat && room.players[seat.seat]) {
        name = room.players[seat.seat].name;
        speakerId = room.players[seat.seat].playerId || null;
        role = seat.seat === 'b' ? 'player-b' : 'player-w';
      } else {
        const info = this.playerRegistry ? this.playerRegistry(clientId) : null;
        if (info && info.name) name = info.name;
        if (info) speakerId = info.playerId || null;
      }
      this._broadcast(roomId, {
        type: 'chat',
        // 头像（2026-09-20）：聊天行上显示发言者头像，靠 playerId 查（不是靠名字）
        data: { name, text: msg, ts: now, role, avatar: this._playerAvatar(speakerId) },
      });
      return { ok: true };
    },

    /**
     * 判终局（**幂等**：已 FINISHED 直接 return，避免重复结算）。
     * 终局后自动进入感想战（`_initDemo`），并清理断线计时器与快照（对局已落盘，无需恢复）。
     */
    _checkGameOver(room) {
      const game = room.game;
      if (!game.isGameOver()) return;
      if (room.status === 'FINISHED') return;
      room.status = 'FINISHED';
      room.result = game.result;
      room.resultDetail = game.resultDetail;
      // ⚠️ 2026-12-20 修复：原先误传 `room`（对象）给 `_stopClock(roomId)` → 定时器从未清掉：
      // FINISHED 房间的 interval 每秒空转（长期泄漏），"再来一局"后还会多出一个野定时器。
      this._stopClock(room.id);
      // 对局结束：先清理断线宽限计时器 + 快照（不依赖下面的推送/演示是否成功）
      const timers = this._disconnectTimers.get(room.id);
      if (timers) {
        for (const t of timers.values()) clearTimeout(t);
        this._disconnectTimers.delete(room.id);
      }
      this._clearSnapshot(room.id);
      // ⚠️ 2026-12-20：终局后的"非关键步骤"（感想战初始化 / state 推送）与**结算落盘**解耦。
      // 旧顺序里 `_initDemo` 或 `_pushState` 任一抛错都会在这里中断 → `_finalize` 永远不执行，
      // 而 status 已是 FINISHED，后续 `_checkGameOver` 都被幂等守卫弹回 → 棋谱/ELO/赛事回调永久丢失。
      // 现在各自兜错记日志，`_finalize` 必达（它内部各副作用也已独立兜错）。
      try { this._initDemo(room); } catch (err) {
        log.error('rooms', '终局感想战初始化失败', { err, roomId: room.id });
      }
      // 向全场推送终局 state（含 demo）——双方与观战者据此统一自动进入感想战；
      // 否则只有触发终局的那个连接能进入（其余成员停在旧画面）
      try { this._pushState(room); } catch (err) {
        log.error('rooms', '终局 state 推送失败', { err, roomId: room.id });
      }
      this._finalize(room);
    },

    /** 结算落盘（ELO / 经验 / 棋谱 / 赛事回调 / `game_over` 广播）——**唯一出口** */
    _finalize(room) {
      // ⚠️ 2026-12-20 结算一次性守卫（防重复落盘）：
      // `_checkGameOver` 已有 status==='FINISHED' 守卫，但 `_finalize` 自身的副作用
      // （ELO/经验/积分/棋谱/赛事回调）**都不是幂等的**（`ratings.applyGameResult` 每调一次都会
      // 再改一次分）。任何未来/异常的重入（重复调用、恢复重放、回调再触发终局）都应在这里被挡住。
      // 在函数最前面置位：副作用只会执行一次；`rematch()` / `_startGame()` 开新一局时重置。
      if (room._finalized) return;
      room._finalized = true;
      const game = room.game;
      const b = room.players.b;
      const w = room.players.w;
      // 胜者 id（与 rated 无关：赛事对局虽不计 ELO，但必须推进对阵表）
      let winnerId = null;
      if (game.result === 'b') winnerId = b ? b.playerId : null;
      else if (game.result === 'w') winnerId = w ? w.playerId : null;
      // 2026-10-02 审查 P2-6：结算各副作用独立兜错——任一失败不得连累其余步骤。
      // （旧实现在任一处抛出即中断 _finalize，而房间此时已置 FINISHED、幂等守卫又使其无法重入
      //  → 棋谱 / ELO / 赛事回调永久丢失。）
      const safe = (fn, label) => {
        try { return fn(); } catch (err) {
          log.error('rooms', `${label}失败（对局已结束，无法重试）`, { roomId: room.id, err });
          return null;
        }
      };
      // ---- 评分结算：ELO/段位 + 双方经验/积分 ----
      // 三类改动放进一个 ratings 事务：
      //  · 批次末尾**一次同步强制写盘**：写失败整批回滚，内存/磁盘都不留半结算，也不下发假的升段结果；
      //  · 批次内每个副作用独立兜错：ELO 失败不阻断经验/积分；一方经验的异常不连累另一方；
      //  · 常规非终局改动（每日登录经验、赛季积分等）仍走去抖合并写，不因结算而整表频繁写。
      // ELO 结算仅 rated 房间；经验（PLAN §K7）与积分（F1）对完成一局双方各 +1，含赛事/让子/私人/判负。
      const rated = !!(room.rated && b && w && game.result);
      const rewardTargets = [];
      if (b && b.playerId) rewardTargets.push({ seat: 'b', playerId: b.playerId });
      if (w && w.playerId) rewardTargets.push({ seat: 'w', playerId: w.playerId });
      let eloResult = null;
      // 再兜一层：即使事务入口本身抛异常，也只能判本次评级失败，绝不阻断后面的棋谱保存/广播。
      const ratingOutcome = safe(() => ratings.batch(() => {
        if (rated) {
          const res = safe(
            () => ratings.applyGameResult(b.playerId, w.playerId, game.result, { timeControl: room.timeControl }),
            'ELO 结算',
          );
          if (res && res.ok === false) {
            log.error('rooms', 'ELO 结算未生效（对局已结束，无法重试）', { roomId: room.id, error: res.error, code: res.code });
          } else if (res && res.ranks) {
            eloResult = res;
          }
        }
        for (const target of rewardTargets) {
          const expRes = safe(() => ratings.addExp(target.playerId, 1, 'game'), `经验结算(${target.seat})`);
          if (expRes && expRes.ok === false) {
            log.error('rooms', `经验结算未生效(${target.seat})`, { roomId: room.id, playerId: target.playerId, error: expRes.error, code: expRes.code });
          }
          const ptsRes = safe(() => ratings.addPoints(target.playerId, 1), `积分结算(${target.seat})`);
          if (ptsRes && ptsRes.ok === false) {
            log.error('rooms', `积分结算未生效(${target.seat})`, { roomId: room.id, playerId: target.playerId, error: ptsRes.error, code: ptsRes.code });
          }
        }
      }), '评级结算批次');
      if (ratingOutcome && ratingOutcome.ok) {
        // 段位结果挂在房间上，随终局 state 下发给客户端（升段动画只认服务端权威结果）
        room.rankChanges = (eloResult && eloResult.ranks) ? eloResult.ranks : null;
      } else {
        room.rankChanges = null;
        log.error('rooms', '评级结算落盘失败，本局 ELO/经验/积分已整批回滚（对局已结束，无法重试）', {
          roomId: room.id, err: ratingOutcome && ratingOutcome.error, code: ratingOutcome && ratingOutcome.code,
        });
      }
      // 保存棋谱
      // ⚠️ 赛事棋谱**强制公开**（T6/需求 12）——判定放在这里、而不是靠调用方传参：
      // 只要这局属于某个赛事，就必须能被所有人查看（赛事详情页要展示全部对局）。
      // 写在落盘路径上，将来新增的建房入口也不会漏掉这条规则。
      const tournamentId = room.tournamentId || null;
      const arenaId = room.arenaId || null;
      const record = safe(() => saveRecord({
        // 让子局：初始局面已包含"上手少掉的棋子"，棋谱据此才能正确重放与导出
        startSfen: game.startSfen,
        handicap: room.handicap || null,
        handicapLabel: room.handicapLabel || null,
        moves: game.moves,
        moveTimes: room.moveTimes || [],
        timeControl: room.timeControl,
        names: [b ? b.name : '先手', w ? w.name : '後手'],
        result: game.result,
        resultDetail: game.resultDetail,
        playerIds: { b: b ? b.playerId : null, w: w ? w.playerId : null },
        winnerId,
        // P3：用**本局起点**（「再来一局」会重置）算时长，避免第 2 局起把 durationSec 算成整个房龄
        durationSec: Math.round((Date.now() - (room.gameStartedAt || room.createdAt)) / 1000),
        // 棋谱上的「是否计入评分」要与房间实际一致：私人房、让子局都不计 ELO。
        // ⚠️ 此前没传，`saveRecord` 里 `data.rated !== false` 于是恒为 true ——
        // 棋谱列表会把这些对局标成"计入评分"，与事实不符。
        rated: room.rated !== false,
        tournamentId,
        visibility: (tournamentId || arenaId) ? 'public' : undefined,
      }), '棋谱保存');
      room.recordId = record ? record.id : null;
      // 赛事回调。⚠️ 2026-10-02 审查 P1-5：**和棋（'-'）也要通知赛事**，
      // 否则千日手/持将棋的对局永远不推进赛程 → 赛事永久卡死；P2-6：独立兜错。
      if (room.tournamentId && (winnerId || game.result === '-')) {
        try {
          const { onMatchFinished } = require('../tournaments');
          onMatchFinished(room.tournamentId, room.id, winnerId || '-');
        } catch (err) {
          log.error('rooms', '赛事回调失败', { roomId: room.id, err });
        }
      }
      if (room.arenaId && (winnerId || game.result === '-')) {
        try {
          require('../arenas').onMatchFinished(room.arenaId, room.id, winnerId || '-');
        } catch (err) {
          log.error('rooms', 'Arena 回调失败', { roomId: room.id, err });
        }
      }
      // 广播对局结束（record 可能为 null：棋谱保存失败时仍必须广播终局）
      // 独立兜错：推送/broadcaster 抛错不得让 `_checkGameOver`（以及 tick 定时器）抛异常。
      safe(() => this._broadcast(room.id, {
        type: 'game_over',
        data: {
          roomId: room.id,
          result: game.result,
          resultDetail: game.resultDetail,
          winnerId,
          recordId: record ? record.id : null,
          names: [b ? b.name : '先手', w ? w.name : '後手'],
          rankChanges: room.rankChanges || null,
        },
      }), 'game_over 广播');
      safe(() => this._pushState(room), '终局 state 推送');
    },

    rematch(clientId) {
      const seat = this.clientToPlayer.get(clientId);
      if (!seat) return { ok: false, error: '你不在对局中' };
      const room = this._room(seat.roomId);
      if (!room || room.status !== 'FINISHED') return { ok: false, error: '对局尚未结束' };
      // ⚠️ 2026-10-02 体验修复：赛事对局不能"再来一局"——重开会污染赛事对阵/finished 结果。
      // 此前只靠前端隐藏按钮，而感想战工具条的按钮按「是不是选手」显示 → 赛事终局仍可点到。
      if (room.tournamentId || room.arenaId || room.type === 'tournament' || room.type === 'arena') {
        return { ok: false, error: '赛事 / 竞技场对局不能再来一局' };
      }
      room.rematchVotes = room.rematchVotes || {};
      const already = !!room.rematchVotes[seat.seat];
      room.rematchVotes[seat.seat] = true;
      if (room.rematchVotes.b && room.rematchVotes.w) {
        // 双方同意，重置对局。
        // ⚠️ 必须用**本房间的初始局面**重建，不能 `newGame()` 了事：让子局一旦被重置成平手局，
        //    "再来一局"就会悄悄变成另一盘棋（上手突然多了 2~10 枚棋子，而双方都没察觉）。
        room.game = newGame(room.game.startSfen);
        room.status = 'PLAYING';
        room.result = null;
        room.resultDetail = null;
        // 新一局：结算守卫复位（上一局的 _finalized=true 不能挡住这一局的落盘）；
        // 恢复局标记也清零（这已经是玩家们主动续开的新局，不再是"重启恢复的旧局"）。
        room._finalized = false;
        room.restored = false;
        // 先后手互换（F2）：上局先手变后手、后手变先手。
        // ⚠️ 让子局：手合（少掉的棋子）固定在 `b` 座 → 换座即「上下手一并互换」，
        //    新的先手就是新上手；前端据 `state.handicapLabel` 继续标注「上手先手 · 不计 ELO」。
        this._swapSeats(room);
        const tc = TIME_CONTROLS[room.timeControl] || TIME_CONTROLS[DEFAULT_TIME_CONTROL];
        Object.assign(room, initClockState(tc));
        room.lastMoveTs = Date.now();
        room.lastActiveAt = Date.now();
        room.gameStartedAt = Date.now(); // P3：本局起点（durationSec 用，避免算成整个房龄）
        room.emptySince = null;
        room.recordId = null;
        room.rankChanges = null;
        room.moveTimes = [];
        room.demo = null; // 再来一局：退出感想战，清空推演
        room.rematchVotes = {};
        this._startClock(room);
        // 上一局结束时 `_checkGameOver` 清掉了断线计时器；若此刻有座位仍处于断线态
        // （典型：该玩家投了 rematch 票后连接断开），新局必须重新排宽限判负计时，
        // 否则服务端一直以为他"在线"（不再排计时），对手要空等到棋钟走完。
        for (const s of ['b', 'w']) {
          const p = room.players[s];
          if (p && p.connected === false) this._scheduleDisconnectLoss(room.id, s);
        }
        this._broadcast(room.id, { type: 'game_start', data: { roomId: room.id, code: room.code } });
        this._pushState(room);
      } else if (!already) {
        // 仅一方请求：通知对手「对手请求再来一局」
        const requester = room.players[seat.seat];
        const oppSeat = seat.seat === 'b' ? 'w' : 'b';
        const opp = room.players[oppSeat];
        const payload = {
          type: 'rematch_requested',
          data: {
            requesterName: requester ? requester.name : '对手',
            seat: seat.seat,
          },
        };
        if (opp && opp.clientId) this._send(opp.clientId, payload);
      }
      return { ok: true };
    },

    /**
     * 交换房间两位玩家的座位（b↔w）——F2「再来一局：先后手互换」。
     *
     * ⚠️ 必须**同步更新 clientToPlayer 的座位映射**：`state.seat` 是按连接算出来的
     * （见 state.js `getRoomStateForClient`），不同步的话前端 `mySeat` 不变 →
     * 棋盘朝向 / 「先手·后手」标识 / 可动判断都不会跟着换。
     * 让子局不特殊处理：手合固定在 `b` 座，换座即"上下手一并互换"。
     */
    _swapSeats(room) {
      const pb = room.players.b;
      const pw = room.players.w;
      room.players.b = pw;
      room.players.w = pb;
      // 用 _bindClient 重绑：顺带修正 clientToPlayer、room.players[seat].clientId、playerToClient。
      // ⚠️ 2026-12-20 修复：只重绑**确实在线**的连接。掉线座位的 clientId 仍保留旧连接 id
      //（`_unbindClient` 不会清它），旧实现无条件 `_bindClient(pw.clientId,…)` 会把死连接
      // 重新标成 connected=true → 对手看到"在线"、服务端不排断线计时、该玩家真重连时
      // `reconnect()` 又因 connected=true 找不到座位（只能靠 request_state 兜底）。
      if (pw && pw.clientId && pw.connected !== false) this._bindClient(pw.clientId, room.id, 'b');
      if (pb && pb.clientId && pb.connected !== false) this._bindClient(pb.clientId, room.id, 'w');
    },

    leave(clientId) {
      this.cancelMatch(clientId);
      // 观战者：从观战列表移除并解绑（否则残留导致继续收广播 + 内存泄漏）
      const specRoomId = this.clientToRoom.get(clientId);
      if (specRoomId && !this.clientToPlayer.has(clientId)) {
        const specRoom = this._room(specRoomId);
        const specName = this._specName(clientId); // 必须在清理之前取
        const specs = this.spectatorsByRoom.get(specRoomId);
        if (specs) {
          specs.delete(clientId);
          if (specs.size === 0) this.spectatorsByRoom.delete(specRoomId);
        }
        this.spectatorNames.delete(clientId);
        this.clientToRoom.delete(clientId);
        // §R3：播报「XX 离开观战」
        if (specRoom) this._sysChat(specRoom, `${specName} 离开观战`, 'spectate-leave');
        return { ok: true };
      }
      const seat = this.clientToPlayer.get(clientId);
      if (!seat) return { ok: true };
      const room = this._room(seat.roomId);
      if (!room) return { ok: true };
      // 等待中房间：房主/玩家主动离开 → 立即销毁整个房间（关键修复）
      // 否则房间永远残留成为「幽灵房间」，其他人用 code 加入会开局但对手是空壳
      if (room.status === 'WAITING') {
        // 通知仍在房间里的观战者（若有）
        this._broadcast(room.id, { type: 'room_closed', data: { roomId: room.id, reason: 'host_left' } });
        this._dissolveRoom(room.id, 'host_left');
        this.clientToPlayer.delete(clientId);
        this.clientToRoom.delete(clientId);
        return { ok: true };
      }
      // ⚠️ 2026-10-11（问题1）：**赛事对局主动退出不判负**。
      // 赛事是"双方在规定时间段内完赛"，选手可以先离开、稍后回大厅点「开始赛事」或从赛事页
      // 重新进入继续；若像普通对局那样一退出就判负，就永远回不到自己的比赛了。
      // 普通对局**维持原行为**（退出=认输），否则快速匹配会被挂机党滥用。
      if (room.status === 'PLAYING' && !room.game.isGameOver() && !room.tournamentId) {
        // 聊天区留痕（2026-09-20）：与「掉线等待重连」区分——主动退出是**立即判负**，
        // 对手看到的消息必须说清是哪一种，否则会以为还有 60 秒宽限。
        this._sysChat(room, `🚪 ${(room.players[seat.seat] || {}).name || '对手'} 退出了对局（判负）`, 'player-exit');
        room.game.result = seat.seat === 'b' ? 'w' : 'b';
        room.game.resultDetail = '接続切断';
        this._checkGameOver(room);
      } else if (room.tournamentId && room.status === 'PLAYING' && !room.game.isGameOver()) {
        this._sysChat(room, `🚪 ${(room.players[seat.seat] || {}).name || '对手'} 暂时离开（赛事对局不判负，可随时回来继续）`, 'player-exit');
      }
      this._unbindClient(clientId);
      return { ok: true };
    },
  });
};
