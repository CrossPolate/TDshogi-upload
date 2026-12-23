/**
 * api.js — WS / REST 封装
 *
 * 提供：
 *  - WS 连接管理（指数退避自动重连、握手超时、online/offline 快速重试、静默假死强制重连）
 *  - 消息发送（send 离线入队 / trySend 仅在线发送——动作类消息必须用后者）
 *  - 连接生命周期事件：open / reconnecting / close（页面据此做断线提示与状态对账）
 *  - 事件订阅（on(type, handler)）
 *  - REST 请求工具（get/post）
 *
 * WS 路径：ws(s)://host/ws（身份由连接后的首条 `auth` 消息提供）
 */
(function (global) {
  // 离线消息队列上限：避免长时间断线时消息无限增长（旧实现无上限）。
  const MAX_QUEUE = 50;
  // 重连退避：首跳 500ms（比旧 1.5s 更快恢复），之后指数增长、封顶 10s。
  const RECONNECT_BASE_MS = 500;
  const RECONNECT_MAX_MS = 10000;
  // 握手超时：CONNECTING 卡死（半开网络/代理）时 onclose 可能永不到达。
  const CONNECT_TIMEOUT_MS = 10000;

  class Client {
    constructor() {
      this.ws = null;
      this.handlers = {};   // type -> [fn]
      this.reconnectTimer = null;
      this.connected = false;
      this.messageQueue = [];
      this.reconnectAttempts = 0;
      this.lastMessageAt = 0;       // 最近一次收到服务端消息的本地时间（对局页假死检测用）
      this._connectTimer = null;    // 握手超时
      this._manualClose = false;    // disconnect() 后不再自动重连
      this._everOpened = false;     // 是否成功打开过（区分首次连接 / 重连）
      this._networkBound = false;
    }

    /**
     * 浏览器网络恢复/断开：尽快重试或尽早暴露断线（不等 TCP 超时）。
     * ⚠️ 对局中服务端每秒广播 clock；这里的 online 只负责“立即重试”，
     *    半开连接（online 仍为 true 但收不到消息）由对局页的静默看门狗兜底。
     */
    _bindNetwork() {
      if (this._networkBound || typeof global.addEventListener !== 'function') return;
      this._networkBound = true;
      global.addEventListener('online', () => {
        if (this._manualClose || !this.guestId || this.isConnected()) return;
        // 若正卡在一个 CONNECTING 的旧握手上，网络恢复时应直接换新连接，不等 10s 超时
        if (this.ws && this.ws.readyState === 0) {
          this.reconnectNow('online');
          return;
        }
        this.retryNow();
      });
      global.addEventListener('offline', () => {
        if (!this.ws || this._manualClose) return;
        // navigator.onLine=false 时现有 socket 往往已不可用；主动丢弃，立即进入重连态
        this._dropSocket(this.ws, 'browser_offline');
      });
    }

    _clearReconnectTimer() {
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    }

    _clearConnectTimer() {
      if (this._connectTimer !== null) {
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
      }
    }

    /**
     * 丢弃当前 socket（客户端主动判定断开 / 收到 onclose）。
     * - 只处理“仍是当前 socket”的句柄：旧 socket 迟到的 close 不得把新连接误标为断开；
     * - 先 emit('close') 再排重连，页面可据此立即锁定操作并展示“正在重连…”。
     */
    _dropSocket(ws, reason, ev) {
      if (!ws || this.ws !== ws) return;
      this._clearConnectTimer();
      this.ws = null;
      const wasConnected = this.connected;
      this.connected = false;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      } catch (_) { /* ignore */ }
      this.emit('close', {
        reason: reason || 'close',
        wasConnected,
        code: ev && ev.code != null ? ev.code : null,
        willReconnect: !this._manualClose,
      });
      if (this._manualClose) return;
      this.scheduleReconnect(this.guestId);
    }

    /** 身份放在消息里而不是网址或请求头，避免写进代理访问日志 */
    _sendAuth(ws) {
      let key = null;
      // B1：游客持有证明（非口令，仅作会话归属校验）。账号身份时服务端会忽略它。
      try {
        const g = global.NAV && global.NAV.getGuest && global.NAV.getGuest();
        key = (g && g.key) || null;
      } catch (_) { /* 取不到就不带（老数据首次也会由 getGuest 惰性补发） */ }
      try {
        ws.send(JSON.stringify({ type: 'auth', data: { guestId: this.guestId || null, key } }));
      } catch (_) { /* 发送失败时服务端会因认证超时关闭，走正常重连 */ }
    }

    _flushQueue() {
      if (!this.isConnected() || !this.messageQueue.length) return;
      const q = this.messageQueue;
      this.messageQueue = [];
      for (let i = 0; i < q.length; i += 1) {
        try {
          this.ws.send(JSON.stringify(q[i]));
        } catch (_) {
          // 失败点及其后的消息放回队首（已发出的不重发），等下一次 open 再补发
          this.messageQueue = q.slice(i).concat(this.messageQueue);
          this.reconnectNow('send_failed');
          break;
        }
      }
    }

    connect(guestId) {
      // 单例连接：已在连接中 / 已连上则不重复开（SPA 下 connect 由 boot 调一次，
      // 各页面只 `on`/`send`；这里做幂等保护，迁移期误调也无害）。
      if (this.ws && (this.ws.readyState === 1 || this.ws.readyState === 0)) {
        if (guestId !== undefined) this.guestId = guestId;
        return;
      }
      if (guestId !== undefined) this.guestId = guestId;
      this._manualClose = false;
      this._bindNetwork();
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${location.host}/ws`;
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (_) {
        // 旧实现在这里静默 return → 永不重试、页面无任何反馈。改为走统一断线/重连流程。
        this.connected = false;
        this.emit('close', { reason: 'construct_failed', willReconnect: true, wasConnected: false });
        this.scheduleReconnect(this.guestId);
        return;
      }
      this._clearReconnectTimer();
      this._clearConnectTimer();
      this.ws = ws;
      // 握手超时：到点仍没 OPEN 就丢弃重来，避免永远停在“连接中…”
      this._connectTimer = setTimeout(() => {
        if (this.ws !== ws || ws.readyState === 1) return;
        this._connectTimer = null;
        this._dropSocket(ws, 'connect_timeout');
      }, CONNECT_TIMEOUT_MS);
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this._clearConnectTimer();
        // 必须是本连接的第一条消息，早于 emit('open') 与离线队列
        this._sendAuth(ws);
        this.connected = true;
        this.lastMessageAt = Date.now();
        const reconnected = this._everOpened || this.reconnectAttempts > 0;
        this._everOpened = true;
        this.reconnectAttempts = 0;
        // ⚠️ 先 emit('open') 让页面立即重新 request_state，再补发离线队列。
        // 旧实现先清空队列再 emit open：断线期间排队的走子/认输会先于最新 state 到达服务端，
        // 造成“重连后先报‘还没轮到你’”“按旧局面认输”等错位。
        this.emit('open', { reconnected });
        this._flushQueue();
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        this.lastMessageAt = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        // hello 携带服务端 identify() 的权威身份/名字 → 记下 playerId（大厅判断
        // 「进行中对局」里哪些是自己对局用，服务端 guestId 对账号用户≠playerId），
        // 并把权威名字写回 localStorage/导航，解决客户端与服务端名字不一致的混乱
        if (msg.type === 'hello' && msg.data) {
          if (msg.data.playerId) this.playerId = msg.data.playerId;
          // 等级与特权（2026-09-20）：服务端在 hello 里下发，各页面直接用，
          // 避免每个页面各自再查一次 profile
          if (msg.data.level != null) this.level = msg.data.level;
          if (msg.data.privileges) this.privileges = msg.data.privileges;
          // 手合割（駒落ち让子）：缓存下来供页面随时取用 —— `hello` 可能在本页注册
          // `on('hello')` 之前就已到达，只靠监听器会拿到空列表（下拉框是空的）
          if (msg.data.handicaps) this.handicaps = msg.data.handicaps;
          // 举报类别同理：SPA 首屏 hello 早于各页面 mount，只靠 on('hello') 会拿到空下拉框
          if (msg.data.reportCategories) this.reportCategories = msg.data.reportCategories;
          // 头像与可选白名单（2026-09-20）：白名单由服务端下发，前端不另抄一份。
          // ⚠️ 2026-10-21：`avatar` 可能是 null（卸下头像/默认无头像），也要同步清理本地缓存。
          if ('avatar' in msg.data && global.NAV && global.NAV.updateAvatar) {
            try { global.NAV.updateAvatar(msg.data.avatar); } catch (_) {}
          }
          if (msg.data.avatars) this.avatars = msg.data.avatars;
          if (msg.data.name && global.NAV && global.NAV.updateUserName) {
            try { global.NAV.updateUserName(msg.data.name); } catch (_) {}
          }
        }
        this.emit(msg.type, msg.data, msg);
      };
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this._dropSocket(ws, 'close', ev);
      };
      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.emit('error');
      };
    }

    scheduleReconnect(guestId) {
      if (this._manualClose) return;
      this._clearReconnectTimer();
      this.reconnectAttempts++;
      // 指数退避，上限 10 秒
      const delay = Math.min(
        RECONNECT_BASE_MS * Math.pow(1.6, this.reconnectAttempts - 1),
        RECONNECT_MAX_MS
      );
      this.emit('reconnecting', { attempt: this.reconnectAttempts, delay });
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (this._manualClose) return;
        if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
        this.connect(guestId);
      }, delay);
    }

    /**
     * 立刻重试（网络恢复 online / 页面重新可见时）：清掉退避计时，不重复建连。
     */
    retryNow() {
      if (this._manualClose || !this.guestId || this.isConnected()) return;
      if (this.ws && this.ws.readyState === 0) return; // 正在握手，由超时/onclose 接管
      this._clearReconnectTimer();
      this.reconnectAttempts = 0;
      this.connect(this.guestId);
    }

    /**
     * 强制重连：用于对局页静默看门狗（连接显示 OPEN 但已收不到任何消息）。
     * 主动丢弃旧 socket → 立即发起新连接（不等退避）。
     */
    reconnectNow(reason) {
      if (this._manualClose || !this.guestId) return;
      this._clearReconnectTimer();
      this._clearConnectTimer();
      const old = this.ws;
      this.ws = null;
      const was = this.connected;
      this.connected = false;
      if (old) {
        try {
          old.onopen = null;
          old.onmessage = null;
          old.onclose = null;
          old.onerror = null;
          old.close();
        } catch (_) { /* ignore */ }
      }
      this.reconnectAttempts = 0;
      if (old || was) {
        this.emit('close', {
          reason: reason || 'manual',
          wasConnected: was,
          willReconnect: true,
          forced: true,
        });
      }
      this.connect(this.guestId);
    }

    /**
     * SPA 身份变更：关旧连接 → 用新身份重连（不整页刷新，BGM 不断）。
     * 处理器（`on` 注册的）全部保留，重连后页面无需重新订阅。
     */
    reconnectAs(guestId) {
      this._clearReconnectTimer();
      this._clearConnectTimer();
      this.reconnectAttempts = 0;
      const old = this.ws;
      this.ws = null;
      this.connected = false;
      if (old) {
        try {
          old.onopen = null;
          old.onclose = null; // 手动重连，避免旧句柄再触发自动重连
          old.onmessage = null;
          old.onerror = null;
          old.close();
        } catch (_) { /* ignore */ }
      }
      // 旧身份离线期间排队的消息不得随新身份发出
      this.messageQueue = [];
      this._manualClose = false;
      this.connect(guestId);
    }

    /** 显式断开（退出 / 测试用） */
    disconnect() {
      this._manualClose = true;
      this._clearReconnectTimer();
      this._clearConnectTimer();
      const old = this.ws;
      this.ws = null;
      this.connected = false;
      if (old) {
        try {
          old.onopen = null;
          old.onmessage = null;
          old.onclose = null;
          old.onerror = null;
          old.close();
        } catch (_) { /* ignore */ }
      }
      this.messageQueue = [];
      this.reconnectAttempts = 0;
    }

    isConnected() {
      return !!(this.connected && this.ws && this.ws.readyState === 1);
    }

    /**
     * 发送消息（离线时进入有界队列，等待下一次 open 补发）。
     * @returns {boolean} true = 已直接写入 socket；false = 未连接、已入队（或发送失败）。
     * ⚠️ **对局/大厅动作**（走子、认输、宣言、再来一局、匹配、建房、加入、观战…）不要靠
     *    这个队列：离线时排队的操作会在重连后补发，可能与最新 state 错位（例如重连后先补发
     *    一手旧走子）。这些调用点应使用 trySend()，由页面明确提示「未连接，操作未发送」。
     *    队列只用于状态恢复类消息（request_state / spectate 等）与兼容旧调用点。
     */
    send(msg) {
      if (this.isConnected()) {
        try {
          this.ws.send(JSON.stringify(msg));
          return true;
        } catch (_) {
          // 发送异常按未连接处理：入队等重连；同时主动换一条连接，避免半开连接一直“假在线”
          this.reconnectNow('send_failed');
        }
      }
      if (this.messageQueue.length >= MAX_QUEUE) this.messageQueue.shift();
      this.messageQueue.push(msg);
      return false;
    }

    /**
     * 只在连接确实打开时发送；**永不排队**。
     * @returns {boolean} 是否已交给 socket。false 时调用方必须给用户明确反馈。
     */
    trySend(msg) {
      if (!this.isConnected()) return false;
      try {
        this.ws.send(JSON.stringify(msg));
        return true;
      } catch (_) {
        // 写失败通常意味着 socket 已半开/关闭：主动重连，让页面立刻进入“断线→重连”流程
        this.reconnectNow('send_failed');
        return false;
      }
    }

    on(type, fn) {
      if (!this.handlers[type]) this.handlers[type] = [];
      this.handlers[type].push(fn);
      return () => this.off(type, fn);
    }

    off(type, fn) {
      const arr = this.handlers[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }

    emit(type, data, raw) {
      (this.handlers[type] || []).slice().forEach((fn) => {
        try { fn(data, raw); } catch (e) { console.error('[api] handler error', type, e); }
      });
    }
  }

  // REST 工具
  /**
   * GET 请求。
   *
   * ⚠️ 2026-10-10 修复（主办人「批准报名」入口消失）：`get` 必须能带身份。
   * 服务端 `/api/tournaments/:id` 会按请求身份下发 `caps`（我能做什么），
   * 早先这里裸 `fetch`，服务端 `actorOf()` 解析不到任何人 → `caps` 全 false →
   * 前端 `renderManageArea()` 整块不渲染，主办人的「批准/拒绝报名、开始比赛」、
   * 管理员的「设冠军」全部消失——看起来就像"找不到批准入口"。
   * 身份头与 `postAuthed` 同口径（账号令牌 + 管理员令牌），保持一套来源。
   *
   * @param {string} path
   * @param {{accountToken?: string, adminToken?: string}} [opts] 不传则保持匿名 GET
   */
  async function get(path, opts) {
    const o = opts || {};
    const h = {};
    if (o.accountToken) h['x-account-token'] = o.accountToken;
    try {
      const at = o.adminToken || localStorage.getItem(window.NAV && window.NAV.ADMIN_KEY);
      if (at) h['x-admin-token'] = at;
    } catch (_) { /* 隐私模式读不到存储：当作没有管理员身份 */ }
    const res = await fetch(path, { headers: h });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function post(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* 非 JSON 响应（如 502 网关页） */ }
    // ⚠️ 失败时必须把服务端 `{error}` 带出来：原先只抛 `HTTP 400`，
    // 注册接口的「密码至少 8 位 / 用户名已被占用」等文案全被吞掉，前端只能显示「请重试」。
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }

  /**
   * 带身份的 POST（2026-09-13）——用于**管理类**写操作（赛事审批等）。
   *
   * ⚠️ 身份走 **token 头**，不是 `?player=<id>` 查询参数：
   * 后者是公开查询用的宽松通道，任何人都能填别人的 id，拿它做鉴权等于没有鉴权。
   * ⚠️ 这里**不做权限判断**。客户端"隐藏按钮"只是体验，可被绕过——
   * 真正的拦截在服务端（赛事是 `tournaments.canManage()`），未授权一律 403。
   *
   * @param {string} path
   * @param {object} [body]
   * @param {string} [accountToken] 账号会话令牌（通常是 `guest.id`）
   */
  async function postAuthed(path, body, accountToken) {
    const h = { 'Content-Type': 'application/json' };
    if (accountToken) h['x-account-token'] = accountToken;
    try {
      const at = localStorage.getItem(window.NAV && window.NAV.ADMIN_KEY);
      if (at) h['x-admin-token'] = at;
    } catch (_) { /* 隐私模式读不到存储：当作没有管理员身份 */ }

    const res = await fetch(path, { method: 'POST', headers: h, body: JSON.stringify(body || {}) });
    let data = {};
    try { data = await res.json(); } catch (_) { /* 非 JSON 响应（如 502 网关页） */ }
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }

  // 全局单例
  global.API = new Client();
  global.ApiUtils = { get, post, postAuthed };
})(window);
