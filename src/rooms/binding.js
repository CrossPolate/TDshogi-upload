/**
 * rooms/binding.js — 观战、客户端绑定与断线回位（PLAN §M1，从 `rooms.js` 拆出）
 *
 * 这一块回答一个问题：**「这条 WebSocket 连接属于谁、该绑到哪张棋桌」**。
 * 它是全项目 bug 最密集的区域之一，因为「连接」与「身份」是两回事：
 *  - 同一个 playerId 可以有多条连接（多标签页、刷新时的竞态）；
 *  - 刷新/跳转时**新连接可能先于旧连接 close 到达**，此时按 `connected === false` 找座位会落空；
 *  - 访客身份（guestId）在观战窗口里是公开的，若拿它当玩家身份回位，就会出现「观战窗口误绑座位」。
 *
 * 因此这里的每条路径都带着一段「为什么这么写」的注释——它们都是线上事故的修复记录：
 *  - `_bindClient()`：**必须同时更新 `room.players[seat].clientId`**，否则广播发到已断开的旧连接；
 *  - `spectate()`：私人房的**密码放行**与「本房选手直接放行」（否则复盘回不去）；
 *  - `reconnect()` / `bindToActiveGame()` / `_findDisconnectedSeat()`：`preferRoomId`（URL 指向的房间）
 *    优先，避免「重新匹配后，旧复盘的断线座位按 Map 插入顺序抢先绑定」（幽灵房）。
 *
 * 注入方式：`applyBinding(RoomManager)` 挂到 prototype 上，`this.*` 调用链不变。
 * 依赖：`room-password`（私人房观战校验，纯函数模块）。
 */
'use strict';

const roomPassword = require('../room-password');

module.exports = function applyBinding(X) {
  Object.assign(X.prototype, {
    /**
     * 观战。
     * @param {string} roomIdOrCode 房间 id **或** 6 位房间码（大厅「观战」按钮只拿得到码）
     * @param {string} [password] 私人房间的观战密码（PLAN §T2）
     */
    spectate(clientId, roomIdOrCode, playerId, password) {
      let room = this._room(roomIdOrCode);
      if (!room) {
        // 也接受房间码：统一解析成 roomId，后面的所有键值一律用 room.id
        const id = this.byCode.get(String(roomIdOrCode || '').trim().toUpperCase());
        if (id) room = this._room(id);
      }
      if (!room) return { ok: false, error: '对局不存在或房间码错误' };
      const roomId = room.id;
      // 私人房间观战（PLAN §T2）：**凭密码放行**——房主把「房间码 + 密码」给谁，就等于邀请了谁。
      // 例外：本连接正是该房选手时直接放行（下面的「座位回位」路径要允许他们自己进来，含终局复盘）。
      const seatInfoNow = this.clientToPlayer.get(clientId);
      const seatedHere = !!(seatInfoNow && seatInfoNow.roomId === roomId);
      // ⚠️ 2026-12-20 修复：还要按**持久身份 playerId** 认人。
      // 选手掉线/刷新后新连接还没有 clientToPlayer 映射（断线时已清掉），但下面第 65 行起的
      // "掉线重进回位"正是要按 playerId 把他绑回座位 —— 然而旧的密码门禁只查了当前连接映射，
      // 私人房选手重进自己的对局会被要求输入房间密码（且此时他根本不知道该密码）。
      // 选手身份来自握手后的 playerId（与座位 playerId 比对），不依赖可伪造的连接态。
      const seatedByIdentity = !!playerId && ['b', 'w'].some((s) => room.players[s] && room.players[s].playerId === playerId);
      if (room.isPrivate && !seatedHere && !seatedByIdentity && !roomPassword.verify(room.passwordHash, password)) {
        return {
          ok: false,
          needPassword: true, // 结构化标志：前端据此提示输入密码
          error: password ? '房间密码错误' : '这是私人房间，需要密码才能观战',
        };
      }
      // 座位回位（PLAN §H）：本连接 playerId 命中本房间座位 → 回到座位（对局中/复盘中皆可），不进观战席
      const seatInfo = this.clientToPlayer.get(clientId);
      if (seatInfo && seatInfo.roomId === roomId) {
        const mySeat = seatInfo.seat;
        const p = room.players[mySeat];
        if (p) {
          p.clientId = clientId;
          p.connected = true;
          this._bindClient(clientId, roomId, mySeat);
          this._pushState(room);
          return { ok: true, roomId, seat: mySeat, rebind: true };
        }
      }
      // 掉线重进（进行中对局列表入口）：新连接的 clientId 映射已被 _unbindClient 清除，
      // 必须按持久 playerId 匹配座位才能回位（与 reconnect()/bindToActiveGame() 同口径）
      if (playerId && !(room.status === 'FINISHED' && !room.demo)) {
        for (const seat of ['b', 'w']) {
          const p = room.players[seat];
          if (p && p.playerId === playerId && !p.connected) {
            // 旧连接仍挂着时先解除其绑定（页面跳转竞态：新连接先于旧 close 到达）
            if (p.clientId && p.clientId !== clientId) {
              this.clientToRoom.delete(p.clientId);
              this.clientToPlayer.delete(p.clientId);
              this.playerToClient.delete(p.playerId);
            }
            p.clientId = clientId;
            p.connected = true;
            this._bindClient(clientId, roomId, seat);
            this._pushState(room);
            return { ok: true, roomId, seat, rebind: true };
          }
        }
      }
      // 正在对局的玩家禁止观战其他对局：
      // 原先静默返回 ok，前端会跳转到别人的对局页，导致玩家"丢失"自己的对局、
      // 重连混乱（表现为"掉线后回不到对局"）。这里直接拒绝并引导回对局。
      // ⚠️ 2026-10-02 体验修复（问题 3）：判定改为**按 playerId 跨连接**（与 create_room /
      // join_room / quick_match 同一口径）。此前只看本连接绑定的房间，同域第二个标签页
      // 观战会绕过这条限制；返回结构化 error（backRoomId / code）供前端复位。
      const seat = this.clientToPlayer.get(clientId);
      const seatRoom = seat ? this._room(seat.roomId) : null;
      let myPlaying = (seatRoom && seatRoom.status === 'PLAYING') ? seatRoom : null;
      if (!myPlaying && playerId) {
        // 本连接没有任何绑定（典型：第二个标签页刚打开就点观战）→ 只能按 playerId 找。
        // `r.id !== roomId`：观战**自己正在进行的这一局**是允许的（同一张桌子，无副作用）。
        myPlaying = [...this.rooms.values()].find((r) => r.status === 'PLAYING' && r.id !== roomId
          && ((r.players.b && r.players.b.playerId === playerId)
            || (r.players.w && r.players.w.playerId === playerId))) || null;
      }
      if (myPlaying) {
        return {
          ok: false,
          code: 'ALREADY_PLAYING',
          error: '你正在对局中，不能观战其他对局',
          backRoomId: myPlaying.id,
        };
      }
      // 观战 = 退出匹配（含同身份的其他窗口）。服务端 spectate 原先不动匹配队列，
      // 用户可能在观战页被匹配进一局看不见的对局。
      if (playerId) this._cancelAllMatchesFor(playerId);
      // 同一连接重复观战同一房间 → 幂等返回。
      // 典型来源：大厅「凭房间码观战」先发一次 spectate 校验密码，跳到 play 页后
      // 新页面在同一 SPA 连接上又发一次。不拦的话聊天区会重复播报“XX 进入观战”，
      // 观众列表也会被无意义地广播两次。
      const curSpecs = this.spectatorsByRoom.get(roomId);
      if (curSpecs && curSpecs.has(clientId)) {
        this.clientToRoom.set(clientId, roomId);
        return { ok: true, roomId };
      }
      // ⚠️ 2026-10-02 审查 P1-8：切换观战目标时，必须先把本连接从**旧**房间的观战集合移除，
      // 否则旧房残留「僵尸观众」：既会继续收到已离开房间的广播，又会让 _connectedMemberCount 恒 > 0
      // → 「0 成员房间」永不回收、观战人数虚高。
      const prevSpecRoomId = this.clientToRoom.get(clientId);
      if (prevSpecRoomId && prevSpecRoomId !== roomId && !this.clientToPlayer.has(clientId)) {
        const prevSpecs = this.spectatorsByRoom.get(prevSpecRoomId);
        if (prevSpecs) {
          prevSpecs.delete(clientId);
          if (prevSpecs.size === 0) this.spectatorsByRoom.delete(prevSpecRoomId);
          const prevRoom = this._room(prevSpecRoomId);
          if (prevRoom) this._broadcastSpectators(prevRoom);
        }
      }
      if (!this.spectatorsByRoom.has(roomId)) this.spectatorsByRoom.set(roomId, new Set());
      this.spectatorsByRoom.get(roomId).add(clientId);
      this._broadcastSpectators(room); // 观众列表实时更新（PLAN §G v7）
      this.clientToRoom.set(clientId, roomId);
      // §R3：先记名字再播报——断线路径那时已查不到 registry，只能靠这张表
      const specName = this._specName(clientId);
      this.spectatorNames.set(clientId, specName);
      this._sysChat(room, `${specName} 进入观战`, 'spectate-join');
      return { ok: true, roomId };
    },

    randomSpectate(clientId, playerId) {
      // 排除私人房间（PLAN §T2）：随机观战不该把私人局推给陌生人
      const playing = [...this.rooms.values()].filter((r) => r.status === 'PLAYING' && !r.isPrivate);
      if (!playing.length) return { ok: false, error: '当前没有可观战的对局' };
      const room = playing[Math.floor(Math.random() * playing.length)];
      const res = this.spectate(clientId, room.id, playerId);
      return res;
    },

    _bindClient(clientId, roomId, seat) {
      this.clientToRoom.set(clientId, roomId);
      this.clientToPlayer.set(clientId, { roomId, seat });
      const room = this._room(roomId);
      if (room && room.players[seat]) {
        // ⚠️ 2026-12-20：同一座位若还挂着**另一条**连接（刷新/多标签竞态：新连接先绑定、旧连接后 close），
        // 在这里就把旧连接的玩家绑定解除掉。否则旧连接稍后 close 走 `_unbindClient` 时仍以为
        // 自己占着座位，会把已重连成功的座位重新标成 connected=false、删掉 playerToClient，
        // 并起一个 60 秒判负计时（对手看到"已断线"，重连方反被判负）。
        // `_unbindClient` 里另有 p.clientId === clientId 的终检，两层一起保证旧 close 是 no-op。
        const prevClientId = room.players[seat].clientId;
        if (prevClientId && prevClientId !== clientId) {
          const prevSeat = this.clientToPlayer.get(prevClientId);
          if (prevSeat && prevSeat.roomId === roomId && prevSeat.seat === seat) {
            this.clientToPlayer.delete(prevClientId);
            this.clientToRoom.delete(prevClientId);
          }
        }
        this.playerToClient.set(room.players[seat].playerId, clientId);
        // 关键：必须更新座位记录的 clientId，否则 _pushState 广播会发到已断开的旧连接
        // 修复：原先 reconnect() 显式设置 p.clientId，bindToActiveGame() 也设置，
        //       但统一收敛到 _bindClient 后遗漏了 p.clientId，导致重连后收不到 state 推送
        room.players[seat].clientId = clientId;
        // 重连回来（此前是掉线态）才播报；首次绑定不给聊天区插消息，否则开局就多一条废话
        const wasDisconnected = room.players[seat].connected === false;
        room.players[seat].connected = true;
        if (wasDisconnected && room.status === 'PLAYING') {
          this._sysChat(room, `✅ ${room.players[seat].name || '对手'} 已回到对局`, 'player-return');
        }
        // 重连成功：清除断线宽限计时器 + WAITING 销毁定时器
        this._clearDisconnectTimer(roomId, seat);
        this._clearWaitingTimer(roomId);
      }
    },

    _unbindClient(clientId) {
      // 匹配队列清理：断线/退出的排队者必须移出，否则僵尸条目会毒化后续配对
      const qIdx = this.matchQueue.findIndex((e) => e.clientId === clientId);
      if (qIdx >= 0) this.matchQueue.splice(qIdx, 1);
      // 聊天节流表清理（2026-09-21 审查 P2-3）：`_lastChatTs` 按 clientId **只写不删**，
      // 每个连过的 clientId 都会留一条，长跑缓慢增长。这里是**唯一的断连汇聚点**，
      // 所有退出路径（关页面/掉线/退出对局/换房）最后都会走到这里。
      if (this._lastChatTs) delete this._lastChatTs[clientId];
      // 观战者断线：同样清理（否则残留收广播 + 泄漏）
      const specRoomId = this.clientToRoom.get(clientId);
      if (specRoomId && !this.clientToPlayer.has(clientId)) {
        const specName = this._specName(clientId); // 必须在 delete 之前取（registry 此刻已被删除）
        const specs = this.spectatorsByRoom.get(specRoomId);
        if (specs) {
          specs.delete(clientId);
          if (specs.size === 0) this.spectatorsByRoom.delete(specRoomId);
          const room = this._room(specRoomId);
          if (room) {
            this._broadcastSpectators(room); // 观众列表实时更新
            this._sysChat(room, `${specName} 离开观战`, 'spectate-leave'); // §R3
          }
        }
        this.spectatorNames.delete(clientId);
      }
      const seat = this.clientToPlayer.get(clientId);
      if (seat) {
        const room = this._room(seat.roomId);
        // ⚠️ 2026-12-20：**只有该座位当前仍由本连接占着**才做断线处理。
        // 若座位已被新连接接管（p.clientId 已是别人），这条迟到的 close 必须是无操作：
        // 否则会把 connected 改回 false / 删 playerToClient / 排 60s 判负计时 / 报"已离开页面"，
        // 直接破坏刚成功的重连（典型的"刷新后显示断线，然后被判负"竞态）。
        const ownedSeat = room && room.players[seat.seat];
        if (ownedSeat && ownedSeat.clientId === clientId) {
          this.playerToClient.delete(room.players[seat.seat].playerId);
          room.players[seat.seat].connected = false;
          // 对局中玩家断线：启动宽限期计时，超时未重连则判负
          if (room.status === 'PLAYING' && !room.game.isGameOver()) {
            this._scheduleDisconnectLoss(room.id, seat.seat);
            // 聊天区留痕（2026-09-20 用户要求）：玩家栏上的「⚠️ 断线」是**瞬时**提示，
            // 低头看棋盘的对手会错过；聊天区能回看，也顺带让观战者知道发生了什么。
            // ⚠️ 名字只能从 `room.players[seat].name` 取：走到这里 registry 已经删了
            //（§R3 的观众播报就踩过这个，所以那段注释专门写了"必须在这张表里先记下名字"）。
            this._sysChat(
              room,
              `⚠️ ${room.players[seat.seat].name || '对手'} 已离开页面（掉线），等待重连…`,
              'player-leave'
            );
            // 立即推送状态（players.connected=false），让对手实时看到「对手断线」
            this._pushState(room);
          }
          // 等待中房间的玩家断线：20s 宽限后销毁（避免幽灵房间）
          // 修复：原先断线只置 connected=false，房间永远残留，其他人用 code 加入会开局但对手是空壳
          if (room.status === 'WAITING') {
            this._scheduleWaitingDissolve(room.id, 20000);
          }
          // 感想战中演示者断线：演示权置空并广播（任何玩家可认领，PLAN §G）
          if (room.status === 'FINISHED' && room.demo && room.demo.demonstratorSeat === seat.seat) {
            room.demo.demonstratorSeat = null;
            room.demo.updatedAt = Date.now();
            this._broadcastDemo(room);
          }
        }
      }
      this.clientToPlayer.delete(clientId);
      this.clientToRoom.delete(clientId);
    },

    /**
     * 探测玩家是否有未结束的对局（不绑定，仅报告；绑定由 request_state 完成，
     * 避免同 guestId 的观战窗口连接时误绑玩家座位）。
     * @returns {{roomId:string, seat:string}|null}
     */
    findPendingGame(playerId) {
      for (const room of this.rooms.values()) {
        if (room.status !== 'PLAYING') continue;
        for (const seat of ['b', 'w']) {
          const p = room.players[seat];
          if (p && p.playerId === playerId) {
            return { roomId: room.id, seat };
          }
        }
      }
      return null;
    },

    reconnect(clientId, playerId, preferRoomId = null) {
      // 根据 playerId 查座位表回位（含「复盘中」房间——掉线/刷新/重进都回到自己座位，PLAN §G v7）
      // preferRoomId：客户端 URL 指向的房间优先。
      // ⚠️ §3.2（收窄）：**若该房存在，就只在房内回位**，不回落到其它房间——
      //    否则「重新匹配进入新对局」时，旧局的断线座位仍可能按 Map 插入顺序被跨房误绑（幽灵房残留面）。
      if (preferRoomId && this._room(preferRoomId)) {
        const hit = this._findDisconnectedSeat(preferRoomId, playerId);
        if (hit) {
          this._bindClient(clientId, hit.room.id, hit.seat);
          return { ok: true, roomId: hit.room.id, seat: hit.seat, reconnect: true };
        }
        return { ok: false }; // 房存在但自己不在其中 → 不跨房兜底
      }
      for (const room of this.rooms.values()) {
        if (room.status === 'FINISHED' && !room.demo) continue;
        for (const seat of ['b', 'w']) {
          const p = room.players[seat];
          if (p && p.playerId === playerId && !p.connected) {
            // 找到断线的对局，重连
            this._bindClient(clientId, room.id, seat);
            return { ok: true, roomId: room.id, seat, reconnect: true };
          }
        }
      }
      return { ok: false };
    },

    /** 在指定房间内找 playerId 的断线座位（复盘中房间也算，回位口径与 reconnect 一致） */
    _findDisconnectedSeat(roomId, playerId) {
      const room = this._room(roomId);
      if (!room) return null;
      if (room.status === 'FINISHED' && !room.demo) return null;
      for (const seat of ['b', 'w']) {
        const p = room.players[seat];
        if (p && p.playerId === playerId && !p.connected) return { room, seat };
      }
      return null;
    },

    /**
     * 兜底绑定：玩家页面跳转时，新连接可能先于旧连接 close 到达，
     * 此时 reconnect() 找不到 connected=false 的座位。这里按 playerId
     * 强制把新连接绑回其进行中的对局（顶替旧连接，不依赖 close 时序）。
     * preferRoomId：URL 指向的房间优先（幽灵房修复，同 reconnect）；且带
     * preferRoomId 时不再兜底绑定到旧的「复盘中」房间。
     * @returns {{roomId:string, seat:string}|null}
     */
    bindToActiveGame(clientId, playerId, preferRoomId = null) {
      // ⚠️ §3.2（收窄）：若 URL 指向的房间存在，就**只在其中**尝试兜底绑定（同 reconnect），
      //    不再跨房绑定到其它房间（尤其是旧的「复盘中」房间）。
      if (preferRoomId && this._room(preferRoomId)) {
        const room = this._room(preferRoomId);
        if (!(room.status === 'FINISHED' && !room.demo)) {
          for (const seat of ['b', 'w']) {
            const p = room.players[seat];
            if (p && p.playerId === playerId) {
              if (p.clientId && p.clientId !== clientId) {
                this.clientToRoom.delete(p.clientId);
                this.clientToPlayer.delete(p.clientId);
                this.playerToClient.delete(p.playerId);
              }
              p.clientId = clientId;
              p.connected = true;
              this._bindClient(clientId, room.id, seat);
              return { ok: true, roomId: room.id, seat };
            }
          }
        }
        return null;
      }
      for (const room of this.rooms.values()) {
        if (room.status === 'FINISHED' && !room.demo) continue;
        for (const seat of ['b', 'w']) {
          const p = room.players[seat];
          if (p && p.playerId === playerId) {
            // 若旧连接仍在（竞态），先解除旧 clientId 的绑定关系
            if (p.clientId && p.clientId !== clientId) {
              this.clientToRoom.delete(p.clientId);
              this.clientToPlayer.delete(p.clientId);
              this.playerToClient.delete(p.playerId);
            }
            p.clientId = clientId;
            p.connected = true;
            this._bindClient(clientId, room.id, seat);
            return { ok: true, roomId: room.id, seat };
          }
        }
      }
      return null;
    },
  });
};
