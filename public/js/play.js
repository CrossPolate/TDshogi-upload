/**
 * play.js — 对局页 View：状态同步 / 走子交互 / 升变 / 棋钟 / 认输 / 再来一局 / 观战 / 感想战
 *
 * SPA 迁移（2026-10-09）：从「IIFE 加载即自启」改为**有生命周期的 View**——
 *   render(params)          → 返回原 play.html 的主体（<main> + 升变弹层 + 胜负横幅，逐字保留）
 *   mount(container, params)→ 组装棋盘/子模块、订阅 WS、绑事件，句柄记进 this._teardown
 *   confirmLeave()          → ★离开守卫：对局进行中弹确认，取消则阻断导航（router 契约）
 *   unmount()               → 统一清理（含 4 个子模块与 FreeBoard），切页零泄漏
 *
 * 范式（照 home.js / lobby.js）：
 *   - 不再调用 `NAV.renderNav`（外壳已渲染一次，router 更新 active）→ 改 `NAV.getGuest()`。
 *   - 不再调用 `api.connect`（外壳持有唯一 WS）；`api.on('open', enterRoom)` 只管断线重连
 *     后重进房间，mount 时**主动** enterRoom() 一次（WS 可能早已建立，open 不会再触发）。
 *   - `location.href = 'xxx.html?…'` → `Router.navigate('…')`。
 *   - 所有 setInterval / setTimeout / api.on / Settings 订阅 / document|window 监听 /
 *     棋盘观察器（FreeBoard.destroy），统一在 unmount 清理。
 *
 * 子模块（play-clock / play-chat / play-demo / play-views）：**绝不自启**，由本 View 的
 * mount/unmount 驱动 init/mount ↔ destroy；棋盘栈（board/pieces/piece-kinds/freeboard/
 * freeboard-dnd）是 play 与 review 共用的纯库，一字未改。
 */
(function (global) {
  'use strict';

  const UI = global.UI;

  // 时间控制预设（与服务端 TIME_CONTROLS 对应）
  const TIME_CONTROLS = {
    '15+60': { name: '15分钟 + 60秒' },
    '10+30': { name: '10分钟 + 30秒' },
    '10:00': { name: '10分钟包干' },
    '10sec': { name: '10秒快棋' },
  };

  // 联机可靠性参数（2026-12-20）：
  //  - 真实对局的服务端每秒广播 clock，因此“对局中长时间无任何消息”可以判定为半开连接；
  //  - 走子/认输等动作在途期间锁定操作，收到 state / 报错 / 超时对账后再解锁；
  //  - 进入或重连后若等不到 state，主动重发 request_state，而不是让页面停在旧局面。
  const RELIABILITY = {
    SYNC_TIMEOUT_MS: 6000,      // 请求/重连后等待首个 state 的时限
    SYNC_MAX_RETRIES: 3,        // 自动重发进入/状态请求的次数
    MOVE_SLOW_MS: 500,          // 走子发出后多久仍无回执才提示“确认中…”（避免快网闪烁）
    MOVE_ACK_TIMEOUT_MS: 8000,  // 走子/动作超过此时限仍无回执 → 主动 request_state 对账
    SILENCE_MS: 8000,           // 对局进行中超过此时长无任何服务端消息 → 判定假死并强制重连
    WATCHDOG_MS: 2000,          // 假死检测轮询间隔
  };

  const View = {
    title: '对局 · TDShogi',

    render() {
      // —— 原 play.html 的主体（<header class="nav"> 之后到 </footer> 之前）：逐字保留 ——
      // <main class="container"> + 升变弹层 + 胜负横幅；导航/页脚/toast 由外壳承载。
      return `
  <main class="container play-page">
    <div id="roomTop" class="room-top">
      <div class="room-meta" style="font-size:14px;color:var(--text-dim);">
        <span id="roomCodeLabel"></span>
        <span id="spectatorTag" style="display:none;background:var(--bg-3);padding:3px 10px;border-radius:6px;color:var(--gold-light);font-size:12px;">👁 观战中</span>
      </div>
      <div class="room-actions">
        <button class="btn btn-ghost btn-sm" id="btnViewpoint" style="display:none;" title="切换观战视角（先手 / 后手）">🔄 视角·先手</button>
        <button class="btn btn-ghost btn-sm" id="btnSound" title="音效开关">🔊 音效</button>
        <!-- 举报（2026-09-20）：移到顶部交互栏（原先埋在右侧「操作」卡里，要滚动才看得到）。
             只在对局中、对面确实有人时出现；类别清单由服务端在 hello 里下发（src/reports.js）。 -->
        <button class="btn btn-ghost btn-sm" id="btnReport" style="display:none;"
          title="举报对手：作弊 / 辱骂 / 恶意挂机等">🚩 举报</button>
        <!-- ⚠️ 2026-10-02 体验修复：补 tooltip（此前退出对局按钮无任何说明，易与「认输」混淆） -->
        <button class="btn btn-ghost btn-sm" id="btnLeave" title="退出对局或观战并返回大厅">退出对局</button>
      </div>
    </div>

    <div class="play-layout">
      <div class="play-main">
        <!-- 感想战工具条（终局自动进入，PLAN §G v6） -->
        <div id="demoBar" style="display:none;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;margin-bottom:10px;background:var(--bg-2);border:1px solid rgba(201,162,39,0.35);border-radius:10px;">
          <span id="demoStatus" style="font-size:13px;font-weight:700;color:var(--gold-light);">🎤 感想战中</span>
          <span id="turnHint" style="font-size:12px;color:var(--text-dim);"></span>
          <!-- ⚠️ 2026-10-02 体验修复：演示工具条若干按钮补 tooltip（此前只有「撤销」有说明） -->
          <button class="btn btn-primary btn-sm" id="btnDemoClaim" style="display:none;" title="取得演示权：由你按规则走棋演示（不入正式棋谱）">🙋 我来演示</button>
          <button class="btn btn-ghost btn-sm" id="btnDemoTransfer" style="display:none;" title="把演示权交给对方">🤝 交给对方</button>
          <button class="btn btn-ghost btn-sm" id="btnDemoUndo" style="display:none;" title="撤销一手（推演谱为空时回退原谱一手）">↩️ 撤销</button>
          <button class="btn btn-ghost btn-sm" id="btnDemoClear" style="display:none;" title="清空当前推演，回到原谱">🗑 清空推演</button>
          <button class="btn btn-ghost btn-sm" id="btnDemoLatest" style="display:none;" title="跳到推演谱最新一手">⏭ 回到最新</button>
          <button class="btn btn-ghost btn-sm" id="btnDemoRematch" style="display:none;" title="向对手发起再来一局">🔁 再来一局</button>
          <button class="btn btn-ghost btn-sm" id="btnFreeMode" style="display:none;" title="自由摆棋：不校验规则、不入谱，可随意摆放棋子">✋ 自由摆棋</button>
          <span style="font-size:11px;color:var(--text-dim);margin-left:auto;">按规则行棋 · 不计入棋谱</span>
        </div>

        <!-- 上方玩家栏（对面）—— 由 play.js 按视角动态渲染 -->
        <div class="player-bar" id="topPlayerBar">
          <!-- 头像（2026-09-20）：由 play.js 从 state.players[].avatar 填充 -->
          <span class="player-avatar" id="topAvatar"></span>
          <div>
            <div class="name" id="topName">—</div>
            <div class="rating" id="topRating"></div>
          </div>
          <div class="player-clock" id="topClock">10:00</div>
        </div>

        <!-- 立绘舞台：立绘与棋盘区同排 flex 实占列（结构上不遮挡驹台/棋盘）；
             宽度不够时由 renderSprites 协商缩格或隐藏立绘（Portrait.fitColumns） -->
        <div id="spriteStage" style="width:100%;display:flex;justify-content:center;align-items:center;gap:12px;">
        <div id="spriteB" class="anime-battle-sprite" style="flex:0 0 auto;width:176px;display:none;align-items:center;justify-content:center;pointer-events:none;"></div>
        <!-- 棋盘区：左=对手持驹，中=棋盘，右=自己持驹（由 play.js 按视角摆放） -->
        <div class="board-area">
          <div class="hand-row" id="oppHand">
            <span class="hand-label">持驹</span>
            <div class="hand-pieces" id="oppHandPieces"></div>
          </div>
          <div class="board-wrap" id="boardContainer"></div>
          <div class="hand-row" id="myHand">
            <span class="hand-label">持驹</span>
            <div class="hand-pieces" id="myHandPieces"></div>
          </div>
        </div>
        <div id="spriteW" class="anime-battle-sprite" style="flex:0 0 auto;width:176px;display:none;align-items:center;justify-content:center;pointer-events:none;"></div>
        </div>

        <!-- 下方玩家栏（自己） -->
        <div class="player-bar" id="bottomPlayerBar">
          <span class="player-avatar" id="bottomAvatar"></span>
          <div>
            <div class="name" id="bottomName">—</div>
            <div class="rating" id="bottomRating"></div>
          </div>
          <div class="player-clock" id="bottomClock">10:00</div>
        </div>
      </div>

      <!-- 右侧面板（手机端由下方 tabs 分段显示，避免三块纵向霸屏） -->
      <div class="play-side">
        <div class="mobile-side-tabs" id="mobileSideTabs">
          <button class="active" type="button" data-side-tab="moves">棋谱</button>
          <button type="button" data-side-tab="chat">聊天</button>
          <button type="button" data-side-tab="spectators">观众</button>
          <button type="button" data-side-tab="actions">操作</button>
        </div>
        <div class="panel panel-moves mobile-active">
          <h3>走子记录</h3>
          <div class="move-list" id="moveList"></div>
        </div>
        <div class="panel panel-spectators">
          <h3>观众（<span id="spectatorCount">0</span>）</h3>
          <div id="spectatorList" style="font-size:13px;min-height:20px;color:var(--text);"><div style="color:var(--text-dim);font-size:12px;">暂无观众</div></div>
        </div>
        <div class="panel panel-actions">
          <h3>操作</h3>
          <div style="display:flex;flex-direction:column;gap:10px;">
            <!-- ⚠️ 2026-10-02 体验修复：认输 / 再来一局补 tooltip（此前无说明） -->
            <button class="btn btn-danger" id="btnResign" title="认输：本局立即判负并结束">认输</button>
            <button class="btn btn-ghost" id="btnDeclare" style="display:none;"
              title="入玉宣言：玉在敌阵 + 敌阵内 10 枚以上 + 点数先手 28 / 后手 27 以上，且自己手番、未被王手 → 宣言方胜（AJSA 规则）">🏯 入玉宣言</button>
            <button class="btn btn-primary" id="btnRematch" style="display:none;" title="向对手发起再来一局">再来一局</button>
          </div>
          <div id="reportPanel" style="display:none;margin-top:10px;">
            <select class="input" id="reportCategory" style="font-size:12px;padding:5px 8px;"></select>
            <input class="input" id="reportDetail" maxlength="200" placeholder="补充说明（可选）"
              style="margin-top:6px;font-size:12px;padding:5px 8px;">
            <div style="display:flex;gap:6px;margin-top:6px;">
              <button class="btn btn-primary btn-sm" id="btnReportSubmit" title="把举报提交给管理员审核">提交举报</button>
              <button class="btn btn-ghost btn-sm" id="btnReportCancel" title="取消并收起举报表单">取消</button>
            </div>
          </div>
        </div>
        <!-- 聊天：§R2 kibitz 分区（全部 / 对局 / 观战），并按发言者身份配色区分 -->
        <div class="panel panel-chat">
          <h3>聊天</h3>
          <div class="chat-tabs" id="chatTabs">
            <button class="chat-tab active" data-tab="all">全部</button>
            <button class="chat-tab" data-tab="players">对局</button>
            <button class="chat-tab" data-tab="spectators">观战</button>
          </div>
          <div class="chat-box" id="chatBox"></div>
          <!-- 快捷语（2026-09-20）：高频寒暄点一下直接发，省去对局中打字。
               内容与渲染见 js/play-chat.js 的 QUICK_PHRASES -->
          <div class="chat-quick" id="chatQuick"></div>
          <div style="display:flex;gap:6px;margin-top:8px;">
            <input class="input" id="chatInput" placeholder="说点什么…" style="padding:6px 10px;font-size:13px;">
            <button class="btn btn-primary btn-sm" id="btnChatSend" style="flex-shrink:0;">发送</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 手机端底部操作条：镜像右侧「操作」卡的关键按钮，避免必须滚到棋盘下方 -->
    <div class="mobile-play-bar" id="mobilePlayBar">
      <button class="btn btn-danger btn-sm" type="button" data-mobile-mirror="btnResign">认输</button>
      <button class="btn btn-ghost btn-sm" type="button" data-mobile-mirror="btnDeclare" hidden>宣言</button>
      <button class="btn btn-primary btn-sm" type="button" data-mobile-mirror="btnRematch" hidden>再来</button>
      <button class="btn btn-ghost btn-sm" type="button" data-mobile-mirror="btnLeave">退出</button>
    </div>
  </main>

  <!-- 升变弹层 -->
  <div class="promote-overlay" id="promoteOverlay" role="dialog" aria-modal="true" aria-label="选择是否升变">
    <div class="promote-box">
      <h3>是否升变？</h3>
      <div class="promote-actions">
        <!-- ⚠️ 2026-10-02 体验修复：「成」放前（成为默认焦点/主按钮），并加「取消」——
             此前「不成」在前导致回车默认选「不成」，且弹层无法取消、误触即强制落子。 -->
        <button class="btn btn-primary btn-lg" id="btnPromote">成</button>
        <button class="btn btn-ghost btn-lg" id="btnNoPromote">不成</button>
      </div>
      <div style="margin-top:12px;">
        <button class="btn btn-ghost btn-sm" id="btnPromoteCancel">取消</button>
      </div>
    </div>
  </div>

  <!-- 胜负横幅 -->
  <div class="banner" id="banner">
    <div id="bannerText" style="font-size:28px;font-weight:900;margin-bottom:16px;font-family:var(--font-serif);"></div>
    <div style="display:flex;gap:12px;justify-content:center;">
      <button class="btn btn-primary" id="bannerRematch" title="向对手发起再来一局">再来一局</button>
      <button class="btn btn-ghost" data-act="banner-close">关闭</button>
    </div>
  </div>`;
    },

    mount(container, params) {
      this._teardown = [];
      const teardown = this._teardown;
      const self = this;
      self._forceLeave = false;   // 「退出对局」等已确认离开 → confirmLeave 直接放行
      self._handlers = null;

      const guest = global.NAV.getGuest();   // 铁律1：替代原 NAV.renderNav('play')（导航由外壳渲染）
      const api = global.API;                // 铁律2：不再 api.connect（外壳持有唯一 WS）
      const $ = (id) => UI.$(id);
      const toast = (m) => UI.toast(m);
      // 动态拼接文案（带数字/变量）无法靠 i18n 的 DOM 整段匹配翻译，必须在调用点走 t()
      const tr = (s, vars) => ((global.I18N && global.I18N.t) ? global.I18N.t(s, vars) : s);

      // 元素事件统一登记（unmount 一并解绑，双保险）
      const on = (el, ev, fn) => {
        if (!el) return;
        el.addEventListener(ev, fn);
        teardown.push(() => el.removeEventListener(ev, fn));
      };

      // 手机端：棋谱 / 聊天 / 观众 / 操作 分段显示（桌面端这些 panel 全部照旧纵向排列）
      const sideTabs = $('mobileSideTabs');
      if (sideTabs) {
        const setSide = (key) => {
          sideTabs.querySelectorAll('[data-side-tab]').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-side-tab') === key);
          });
          document.querySelectorAll('.play-side .panel').forEach((p) => {
            p.classList.toggle('mobile-active', p.classList.contains('panel-' + key));
          });
        };
        on(sideTabs, 'click', (ev) => {
          const b = ev.target.closest && ev.target.closest('[data-side-tab]');
          if (b) setSide(b.getAttribute('data-side-tab'));
        });
      }

      // 底部操作条镜像右侧操作卡：不复制业务逻辑，点击转发到原按钮
      const mirrors = [...document.querySelectorAll('[data-mobile-mirror]')];
      if (mirrors.length) {
        const syncMirrors = () => {
          mirrors.forEach((m) => {
            const src = $(m.getAttribute('data-mobile-mirror'));
            if (!src) { m.hidden = true; return; }
            m.hidden = src.style.display === 'none';
            m.disabled = !!src.disabled;
          });
        };
        mirrors.forEach((m) => {
          const src = $(m.getAttribute('data-mobile-mirror'));
          if (src) {
            on(m, 'click', () => src.click());
            const mo = new MutationObserver(syncMirrors);
            mo.observe(src, { attributes: true, attributeFilter: ['style', 'disabled'] });
            teardown.push(() => mo.disconnect());
          }
        });
        syncMirrors();
      }

      // ==================================================================
      // 页面级状态（原 IIFE 闭包变量）
      // ==================================================================
      let state = null;       // 最新对局状态
      let mySeat = null;      // 'b' | 'w' | null（观战）
      let isPlayer = false;
      let selected = null;    // 当前选中的起点（格名或打子符号）
      let targets = [];       // 当前选中起点的合法目标
      let pendingPromote = null; // { usi, nonPromoteUsi, promoteUsi }
      // 棋钟状态与逻辑已抽到 play-clock.js（PLAN §M5）：本时剩余 / 读秒 / tick 都在那边
      // 统一棋盘组件（PLAN §G v6）：play 模式行棋 / 终局切感想战（demo-rules）/ 自由摆棋
      let fb = null;                  // FreeBoard 控制器（棋盘交互与拖拽）
      let spectatorViewpoint = 'b';   // 观战视角（PLAN §R1）：仅观战者生效，可切 'b' / 'w'
      let lastMoveCount = 0;          // 上次已知手数（用于音效触发）
      let lastPieceCount = null;      // 上次棋盘棋子总数（吃子判定）；null = 尚未收到首帧

      // ---- 联机可靠性状态（断线/重连/在途操作）----
      // connState: init（首次进入，等待连接）→ online ⇄ offline → syncing → online
      //            syncFailed（自动重试耗尽，等用户点“重试”或下一次 open）
      let connState = 'init';
      let connAttempt = 0;            // 当前重连第几次尝试（来自 api 的 reconnecting）
      let offlineSince = 0;           // 本次断线开始时间（用于展示已断开秒数）
      let connEl = null;              // #playConnState（JS 注入到 #roomTop 的 .room-meta）
      let connText = '';              // 当前连接提示文案（调试句柄/测试可读）
      let offlineTimer = null;
      let syncTimer = null;           // 同步等待计时器
      let syncAttempt = 0;            // 本轮同步已自动重试次数
      let movePending = null;         // 在途走子：{ usi, baseMoves, errorSeen, resyncRequested, sentAt }
      let moveSlow = false;           // 在途走子是否已慢到需要提示
      let moveSlowTimer = null;
      let moveAckTimer = null;
      let actionPending = null;       // 在途动作：{ type: 'resign'|'declare_nyugyoku', timer }
      let watchdogTimer = null;
      let lastStateAt = 0;
      let replacedByOther = false;    // 已被同身份其他窗口顶替 → 停止一切自动操作
      let disposed = false;           // unmount 后的异步回调保护

      // confirmLeave / unmount 在闭包外也要读到这几个关键状态 → 镜像到实例属性
      self._state = null;
      self._isPlayer = false;
      self._fb = null;

      // 感想战的状态（推演谱 / 光标 / 原谱缓存 / 自由摆棋 / 升变待选）已整体搬进
      // **play-demo.js**（PLAN §M5）——包括此前漏写声明、被 eslint 抓出的隐式全局
      // `window.freeMode`：现在它位于模块内部，跨脚本污染的隐患从根上消失。

      /**
       * 重要提示（PLAN §U3）：**弹窗 + 聊天区留痕**。
       *
       * 背景：弹窗 2.5 秒就消失，玩家低头看棋盘就错过了；聊天区能回看。
       * 所以**信息类**提示（对局开始 / 结束、对手请求再来一局、服务端报错）走这里；
       * **断线类**（"此身份已在其他窗口登录"）刻意仍用 `toast` ——
       * 页面都断了，往聊天区写一条没人会看的消息只会误导。
       */
      function notify(msg) {
        toast(msg);
        if (global.PlayChat) global.PlayChat.system(msg);
      }

      // ==================================================================
      // §M5（2026-09-28）：渲染/弹层视图层已拆到 play-views.js
      // ==================================================================
      // ⚠️ 该文件必须在本文件**之前**加载（bundle 顺序，见 scripts/pack.js）。
      // 缺了就当场抛错——否则症状会是"界面不刷新"这种静默故障。
      if (!global.PlayViews) {
        throw new Error('play-views.js 必须在 play.js 之前加载（脚本顺序错了）');
      }
      const board = new global.ShogiBoard($('boardContainer'), {});
      teardown.push(() => { try { board.destroy(); } catch (_) {} });

      /** 「退出对局」按钮：确认 → 发 leave → 路由回大厅/赛事页（原 btnLeave 内联逻辑搬入）。 */
      function leaveGame() {
        const inGame = isPlayer && state && state.status === 'PLAYING';
        const isTournament = !!(state && state.roomType === 'tournament');
        // 普通对局：退出 = 立即判负；赛事对局：按产品约定**不判负**、可稍后回来（棋钟继续走）。
        // 两套语义必须用两套文案，此前赛事选手也会看到“判负”，与服务器行为直接冲突。
        if (inGame) {
          const msg = isTournament
            ? '赛事对局离开不会判负，但棋钟会继续走；可稍后从赛事页回来继续。确定离开吗？'
            : '退出将对局判负（相当于认输），确定退出吗？';
          if (!global.confirm(msg)) return;
        }
        self._forceLeave = true; // 已确认过 → 放行 confirmLeave / onLeave，避免二次确认或重复 leave
        api.send({ type: 'leave' });
        // 赛事对局退出回赛事页，其余回大厅（铁律3：整页跳转改路由）
        global.Router.navigate(isTournament ? 'tournaments.html' : 'lobby.html');
      }

      const views = global.PlayViews.make({
        $, toast, api, guest, TIME_CONTROLS, ensureBoard, onSelectPiece, leaveGame,
        // ⚠️ 必须是 **getter**：这些是会在对局中被重新赋值的 `let`，
        // 按值捕获会让视图层永远停在初始值（症状：切了视角棋盘不翻、换座位后按钮不变）。
        ctx: {
          get state() { return state; },
          get mySeat() { return mySeat; },
          get isPlayer() { return isPlayer; },
          get fb() { return fb; },
          // 联机状态只读视图：棋盘可交互 / 按钮可点的统一口径（视图层默认缺省为“在线”）
          get online() { return connState === 'online' && api.isConnected() && !replacedByOther; },
          get movePending() { return !!movePending; },
          get actionPending() { return actionPending ? actionPending.type : null; },
          get promotePending() { return !!pendingPromote; },
          get spectatorViewpoint() { return spectatorViewpoint; },
          // ⚠️ 写回也必须走 ctx：视图层里的 `ctx.spectatorViewpoint = ...`（切观战视角）
          // 若没有 setter，在 'use strict' 下会直接抛 TypeError —— 那是一个"点了没反应"的静默故障。
          set spectatorViewpoint(v) { spectatorViewpoint = v; },
        },
      });
      self._views = views;

      // 调试句柄：收敛到 `window.PlayParts` 命名空间（mount 挂、unmount 删）。
      // 原 `window.__playViews` 跨页全局不再创建，避免单文档下互相覆盖。
      global.PlayParts = {
        clock: global.PlayClock,
        chat: global.PlayChat,
        demo: global.PlayDemo,
        views,
        reliability: RELIABILITY,
        // 只读调试句柄（联机状态 / 在途操作），便于排查与自动化测试断言
        conn: {
          get state() { return connState; },
          get text() { return connText; },
          get el() { return connEl; },
          get attempt() { return connAttempt; },
          get pendingMove() { return movePending ? movePending.usi : null; },
          get actionPending() { return actionPending ? actionPending.type : null; },
          get pendingPromote() { return pendingPromote ? pendingPromote.promoteUsi : null; },
          get syncAttempt() { return syncAttempt; },
        },
      };

      // 棋钟已抽到 play-clock.js（PLAN §M5）：此处只做一次依赖注入。
      // 注入的是模块内读不到的两个"外部状态"——在 play.js 里它们是闭包变量：
      //   state → 最新对局状态（判断是否 PLAYING、谁的回合）
      //   视角  → 与棋盘**共用 `views.currentViewpoint()`**，保证两者永远同一口径
      //          （对局者固定自己视角；观战者跟随可切换的 spectatorViewpoint）
      global.PlayClock.init({
        getState: function () { return state; },
        getViewpoint: function () { return views.currentViewpoint(); },
        // §U2：每次棋钟刷新时同步「危险外框」。
        // ⚠️ 需求明确「观战者不显示」，而 PlayClock.isDanger() 只报告**时间事实**
        // （当前手番方是否读秒 ≤10 秒）——"必须是本人且轮到本人"这条判断必须在这里做：
        // 观战者 mySeat 为 null，天然被排除；若把判断挪进棋钟，观战者会跟着变红。
        onTick: function (st) {
          if (!fb) return;
          fb.setDanger(
            mySeat !== null && !!st && st.status === 'PLAYING'
            && st.turn === mySeat && global.PlayClock.isDanger()
          );
        },
      });

      // ==================================================================
      // 联机可靠性：连接状态提示 / 重连后同步 / 在途操作锁 / 假死看门狗
      //
      // 背景（真实对局里踩过/可复现的痛点）：
      //  1. 断线时棋盘仍可点：走子被 api.send 悄悄塞进离线队列，重连后先于 request_state
      //     补发 → 服务端按旧绑定报“你不在对局中”或直接按旧局面走子，用户以为已经走成；
      //  2. 走子发出到 state 回来之间棋盘仍可交互 → 连点/连拖会发第二手，回来一条
      //     “还没轮到你”的错误，且没有任何“上一手在途”的视觉反馈；
      //  3. 重连/进房后若 request_state 没回执，页面会永远停在旧局面；断线时也没有
      //     “正在重连/已断开多久”的持续提示（旧版只在对手断线时提示）；
      //  4. 断开后 socket 可能半开（navigator.onLine 仍为 true、收不到任何消息），
      //     只靠 onclose 可能要等很久。对局中服务端每秒广播 clock，可用“静默”判定假死。
      // 处理原则：**服务端 state 是唯一权威**——在途操作不乐观改盘面，只锁定输入；
      // 任何不明确的结果（报错/超时/断线）都通过 request_state 对账后再解锁。
      // ==================================================================
      function ensureConnUi() {
        if (connEl) return connEl;
        const roomTop = $('roomTop');
        const meta = roomTop && roomTop.querySelector ? roomTop.querySelector('.room-meta') : null;
        const parent = meta || roomTop;
        if (!parent || !document.createElement || !parent.appendChild) return null;
        const el = document.createElement('span');
        el.id = 'playConnState';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.style.cssText = 'font-size:12px;line-height:1.5;padding:2px 8px;border-radius:6px;'
          + 'background:var(--bg-3);color:var(--gold-light);display:none;';
        try { parent.appendChild(el); } catch (_) { return null; }
        connEl = el;
        return el;
      }

      function connLabel() {
        switch (connState) {
          case 'connecting': return '正在连接服务器…';
          case 'offline': {
            const sec = offlineSince ? Math.max(1, Math.round((Date.now() - offlineSince) / 1000)) : 0;
            if (sec > 0 && connAttempt > 0) {
              return tr('⚠️ 连接已断开，正在重连…（已断开 {sec} 秒 · 第 {attempt} 次尝试）', { sec, attempt: connAttempt });
            }
            if (connAttempt > 0) {
              return tr('⚠️ 连接已断开，正在重连…（第 {attempt} 次尝试）', { attempt: connAttempt });
            }
            return '⚠️ 连接已断开，正在重连…';
          }
          case 'syncing':
            return syncAttempt > 0
              ? tr('正在重新获取对局状态（第 {n} 次重试）…', { n: syncAttempt })
              : '已连接，正在同步对局…';
          case 'syncFailed': return '⚠️ 对局状态同步失败';
          case 'replaced': return '此身份已在其他窗口登录，本页已断开';
          case 'ending': return '即将返回大厅…';
          default: return '';
        }
      }

      function renderConnUi() {
        let text = connLabel();
        let color = 'var(--gold-light)';
        if (!text && connState === 'online' && movePending && moveSlow) {
          text = tr('走子已发送（{usi}），等待服务器确认…', { usi: movePending.usi });
          color = 'var(--text-dim)';
        }
        if (connState === 'offline' || connState === 'syncFailed' || connState === 'replaced') {
          color = 'var(--red-light)';
        }
        connText = text;
        const el = ensureConnUi();
        if (!el) return;
        el.style.display = text ? 'inline-flex' : 'none';
        el.style.alignItems = 'center';
        el.style.gap = '6px';
        el.style.color = color;
        // 用 textContent 清空旧子节点（含上一轮的“重试”按钮），再按需追加
        el.textContent = text;
        if (connState === 'syncFailed') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.id = 'btnPlayResync';
          btn.className = 'btn btn-ghost btn-sm';
          btn.textContent = '重试';
          btn.addEventListener('click', () => { retrySync(); });
          el.appendChild(btn);
        }
      }

      function startOfflineTicker() {
        if (offlineTimer !== null) return;
        offlineTimer = setInterval(() => {
          if (connState === 'offline') renderConnUi();
        }, 1000);
      }

      function stopOfflineTicker() {
        if (offlineTimer !== null) {
          clearInterval(offlineTimer);
          offlineTimer = null;
        }
      }

      function refreshGuards() {
        if (views && typeof views.refreshActionGuards === 'function') {
          try { views.refreshActionGuards(); } catch (_) { /* 守卫失败不应影响连接状态展示 */ }
        }
      }

      /** 棋盘可交互的统一口径：在线 + 轮到自己 + 没有在途走子/动作/升变选择 */
      function syncBoardInteractive() {
        if (!fb) return;
        // 终局进入感想战/自由摆棋后，棋盘交互由 PlayDemo 管理（演示者在历史手也可走子）；
        // 重连/状态同步等再次走到这里时不能按对局口径把棋盘禁用。
        if (global.PlayDemo && global.PlayDemo.isActive()) {
          try { global.PlayDemo.updateUI(); } catch (_) {}
          return;
        }
        const canMove = !!(state && isPlayer && state.status === 'PLAYING'
          && mySeat === state.turn
          && connState === 'online' && api.isConnected() && !replacedByOther
          && !movePending && !actionPending && !pendingPromote);
        fb.setInteractive(canMove);
      }

      function setConnState(next) {
        if (disposed) return;
        if (connState === next) {
          renderConnUi();
          return;
        }
        connState = next;
        if (next === 'offline') {
          if (!offlineSince) offlineSince = Date.now();
          startOfflineTicker();
        } else {
          stopOfflineTicker();
          if (next !== 'syncing') offlineSince = 0;
          connAttempt = 0;
        }
        renderConnUi();
        syncBoardInteractive();
        refreshGuards();
      }

      function clearSyncTimer() {
        if (syncTimer !== null) {
          clearTimeout(syncTimer);
          syncTimer = null;
        }
      }

      function armSyncTimer() {
        clearSyncTimer();
        syncTimer = setTimeout(onSyncTimeout, RELIABILITY.SYNC_TIMEOUT_MS);
      }

      /**
       * 同步失败的“重试”：自动重试 3 次仍无任何回执，多半是连接半开（isConnected 仍为 true
       * 但收不到数据）→ 直接换一条新连接，由 open 事件统一重新 sync；若本就不在线则等重连。
       */
      function retrySync() {
        if (typeof api.reconnectNow === 'function') {
          // 无论当前 socket 是否还自称在线，都换一条新连接重新同步（半开连接自愈）
          api.reconnectNow('sync_retry');
        } else {
          enterRoom();
        }
      }

      /** 向服务端重发“取当前状态”（仅玩家路径；观战者的重连走 enterRoom → spectate） */
      function sendResyncRequest() {
        if (!api.isConnected()) return false;
        const rid = (state && state.roomId) || roomParam || '';
        return api.trySend({ type: 'request_state', data: rid ? { roomId: rid } : {} });
      }

      /** 状态/进入请求发送失败：若 API 还自称在线（半开连接）就主动换连接，否则切到离线提示 */
      function recoverFromSendFailure() {
        if (api.isConnected()) api.reconnectNow('send_failed');
        else setConnState('offline');
      }

      function onSyncTimeout() {
        syncTimer = null;
        if (disposed || replacedByOther) return;
        if (!api.isConnected()) { setConnState('offline'); return; }
        syncAttempt += 1;
        if (syncAttempt > RELIABILITY.SYNC_MAX_RETRIES) {
          // 自动重试耗尽：不静默卡死，展示“同步失败”并给“重试”按钮（既有 .btn 控件）
          setConnState('syncFailed');
          toast('对局状态同步失败，请检查网络后重试');
          return;
        }
        const ok = sendEnterRequest();
        if (!ok) { recoverFromSendFailure(); return; }
        renderConnUi(); // 保持 syncing，更新“第 N 次重试”
        armSyncTimer();
      }

      function clearActionPending() {
        if (!actionPending) return;
        if (actionPending.timer !== null) clearTimeout(actionPending.timer);
        actionPending = null;
      }

      function clearMovePending() {
        if (moveSlowTimer !== null) { clearTimeout(moveSlowTimer); moveSlowTimer = null; }
        if (moveAckTimer !== null) { clearTimeout(moveAckTimer); moveAckTimer = null; }
        movePending = null;
        moveSlow = false;
      }

      function onMoveAckTimeout() {
        moveAckTimer = null;
        if (disposed || !movePending || movePending.resyncRequested) return;
        if (!api.isConnected()) return; // 断线由 close 流程接管，重连后 state 会给出权威结果
        movePending.resyncRequested = true;
        moveSlow = false;
        if (!sendResyncRequest()) { recoverFromSendFailure(); return; }
        clearSyncTimer();
        syncAttempt = 0;
        setConnState('syncing');
        armSyncTimer();
        renderConnUi();
        toast('走子确认超时，正在重新同步对局状态…');
      }

      function onActionTimeout() {
        if (!actionPending) return;
        actionPending.timer = null;
        if (disposed || !api.isConnected()) return;
        actionPending.resyncRequested = true;
        if (!sendResyncRequest()) { recoverFromSendFailure(); return; }
        clearSyncTimer();
        syncAttempt = 0;
        setConnState('syncing');
        armSyncTimer();
        toast('操作确认超时，正在重新同步对局状态…');
      }

      /**
       * 在途走子：发送前先落锁，收到权威 state / 明确报错 / 超时对账后才解锁。
       * ⚠️ 不要用 api.send（离线会排队）；未连接时直接拒绝并提示，绝不发旧手。
       */
      function submitMove(usi) {
        if (disposed || replacedByOther) return false;
        if (!state || !isPlayer || state.status !== 'PLAYING') return false;
        if (state.turn !== mySeat) return false;
        if (movePending || actionPending || pendingPromote) return false; // 在途/升变选择中不重复发
        if (connState !== 'online' || !api.isConnected()) {
          toast('当前未连接服务器，走子未发送，请稍后重试');
          return false;
        }
        const sent = api.trySend({ type: 'move', data: { usi } });
        if (!sent) {
          toast('网络刚刚中断，走子未发送，请稍后重试');
          return false;
        }
        selected = null;
        targets = [];
        clearHighlights();
        movePending = {
          usi,
          baseMoves: (state.moves || []).length,
          errorSeen: false,
          resyncRequested: false,
          sentAt: Date.now(),
        };
        moveSlow = false;
        renderConnUi();
        syncBoardInteractive(); // 立即锁棋盘，防止在 state 回来前发出第二手
        refreshGuards();
        moveSlowTimer = setTimeout(() => {
          moveSlowTimer = null;
          if (movePending && connState === 'online') {
            moveSlow = true;
            renderConnUi();
          }
        }, RELIABILITY.MOVE_SLOW_MS);
        moveAckTimer = setTimeout(onMoveAckTimeout, RELIABILITY.MOVE_ACK_TIMEOUT_MS);
        return true;
      }

      /**
       * 在途动作（认输 / 入玉宣言）：与走子同一套锁与对账规则，防连点重复提交。
       */
      function submitAction(type) {
        if (disposed || replacedByOther) return false;
        if (actionPending || movePending) {
          toast('上一项操作仍在确认中，请稍候…');
          return false;
        }
        if (connState !== 'online' || !api.isConnected()) {
          toast('当前未连接服务器，操作未发送，请稍后重试');
          return false;
        }
        const sent = api.trySend({ type });
        if (!sent) {
          toast('网络刚刚中断，操作未发送，请稍后重试');
          return false;
        }
        actionPending = { type, timer: null, errorSeen: false, resyncRequested: false };
        actionPending.timer = setTimeout(onActionTimeout, RELIABILITY.MOVE_ACK_TIMEOUT_MS);
        syncBoardInteractive(); // 动作在途也锁住棋盘，避免认输/宣言尚未确认时又落子
        refreshGuards();
        return true;
      }

      function checkSilentConnection() {
        if (disposed || replacedByOther || !api.isConnected()) return;
        // syncing 也要查：走子确认超时会先切到 syncing，若连接其实已假死，在旧连接上重试多少次都没用
        if (connState !== 'online' && connState !== 'syncing') return;
        if (!state || state.status !== 'PLAYING') return;
        const last = api.lastMessageAt || lastStateAt || 0;
        if (!last) return;
        if (Date.now() - last > RELIABILITY.SILENCE_MS) {
          // 对局进行中服务端每秒广播 clock（玩家与观战者都收）；长时间无消息 = 半开连接
          api.reconnectNow('silence');
        }
      }

      function startWatchdog() {
        if (watchdogTimer !== null) return;
        watchdogTimer = setInterval(checkSilentConnection, RELIABILITY.WATCHDOG_MS);
      }

      function stopAllReliabilityTimers() {
        clearSyncTimer();
        stopOfflineTicker();
        clearMovePending();
        clearActionPending();
        if (watchdogTimer !== null) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      }

      // 页面可见性恢复时立即检查一次（后台标签页定时器会被浏览器节流）
      const onVisibilityChange = () => {
        if (document.visibilityState === 'visible') checkSilentConnection();
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      teardown.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
      teardown.push(() => {
        disposed = true;
        stopAllReliabilityTimers();
      });

      // ==================================================================
      // 走子交互
      // ==================================================================
      function onSelectPiece(pieceName, color) {
        if (connState !== 'online' || movePending || pendingPromote) return;
        if (color !== mySeat) return;      // 只能操作自己持驹
        if (state.turn !== mySeat) return; // 未轮到自己
        const sym = global.DROP_SYMBOLS && Object.keys(global.DROP_SYMBOLS).find((k) => global.DROP_SYMBOLS[k] === pieceName);
        if (!sym) return;
        setSelection(sym);
      }

      function setSelection(from) {
        selected = from;
        const legalBySq = (state && state.legalTargetsBySq) || {};
        targets = legalBySq[from] || [];
        // 重绘高亮
        reapplySelection();
      }

      function reapplySelection() {
        const st = state;
        const checkSqs = st.check ? [views.findKingSq(st, st.turn)] : [];
        const viewpoint = mySeat === 'w' ? 'w' : 'b';
        board.render(st, {
          lastMove: st.lastMove,
          check: checkSqs,
        }, viewpoint);
        // 叠加选中与目标
        if (selected) board.highlightSq(selected, 'sel');
        targets.forEach((t) => {
          const cell = board._findCell(t.to);
          if (cell) {
            // 先清旧类再添加：避免残留 has-piece（方块）污染空格目标（应为绿点）
            cell.classList.remove('target', 'has-piece');
            cell.classList.add('target');
            // 有棋子的目标格 → 绿色方块；空位 → 绿点
            if (cell.innerHTML) cell.classList.add('has-piece');
          }
        });
      }

      // ⚠️ 审查 P3：原 `bindBoardClicks` / `handleTarget` 旧走子交互簇**经全仓 grep 确认无任何调用点**
      // （棋盘交互已统一由 FreeBoard 承担，见 play-demo.js / freeboard.js），属死代码，已删除。
      // 其中 `setSelection` / `reapplySelection` 仍被 `onSelectPiece`（持驹点选，被 play-views.js 引用）调用，保留。
      // 走子发送统一走 submitMove()（联机可靠性块）：立即锁棋盘 + 在途跟踪 + 超时对账；
      // 旧 `sendMove` 直接 api.send（离线会排队、可重复发送）已移除。

      /** 清除棋盘上的选中/目标/方块高亮类 */
      function clearHighlights() {
        if (!board || !board.boardEl) return;
        board.boardEl.querySelectorAll('.cell.sel, .cell.target, .cell.has-piece').forEach((c) => {
          c.classList.remove('sel', 'target', 'has-piece');
        });
      }

      /** §6.3：升变弹层的显示/隐藏统一走这里——顺带把焦点管理交给 `A11y`。
       *  ⚠️ 2026-10-02 体验修复：注册 Esc/取消（此前 Esc 被刻意禁用、又没有取消按钮 →
       *  点到会升变的目标格就只能二选一、无法退出）。「成」已在 HTML 中置前并带 autofocus。 */
      function cancelPromote() {
        if (global.PlayDemo && global.PlayDemo.takePendingPromo) global.PlayDemo.takePendingPromo(); // 清掉感想战暂存
        pendingPromote = null;
        if (selected) { selected = null; targets = []; clearHighlights(); }
        hidePromoteOverlay();
        syncBoardInteractive(); // 取消升变后恢复可交互（若仍在线且轮到自己）
      }
      function showPromoteOverlay() {
        const el = $('promoteOverlay');
        if (!el) return;
        el.classList.add('show');
        if (global.A11y) global.A11y.onDialogOpen(el, { onClose: cancelPromote });
      }
      function hidePromoteOverlay() {
        const el = $('promoteOverlay');
        if (!el) return;
        el.classList.remove('show');
        if (global.A11y) global.A11y.onDialogClose(el);
      }

      // 升变按钮（对局走子 / 感想战演示共用弹层）
      // 感想战分支必须走 demo_move 通道（带光标 index）；对局走子统一走 submitMove()。
      on($('btnPromote'), 'click', () => {
        // §M5：感想战的升变选择存放在 play-demo.js，用 takePendingPromo() 取出并清空
        const demoPromo = global.PlayDemo.takePendingPromo();
        const choice = pendingPromote;
        pendingPromote = null;
        hidePromoteOverlay();
        if (demoPromo) { global.PlayDemo.sendMove(demoPromo.usiPromote); return; }
        if (choice) submitMove(choice.promoteUsi);
        syncBoardInteractive();
      });
      on($('btnNoPromote'), 'click', () => {
        const demoPromo = global.PlayDemo.takePendingPromo();
        const choice = pendingPromote;
        pendingPromote = null;
        hidePromoteOverlay();
        if (demoPromo) { global.PlayDemo.sendMove(demoPromo.usiMove); return; }
        if (choice) submitMove(choice.nonPromoteUsi);
        syncBoardInteractive();
      });
      on($('btnPromoteCancel'), 'click', cancelPromote);

      // 认输 / 再来一局 / 退出
      // 结算横幅的「关闭」：原先写在 play.html 的 inline onclick 里，
      // 改为 data-act + 整页委托（2026-09-23，审查项 13f）。
      // SPA：`UI.onAction` 是**全局单槽**委托（模块级只注册一次，见文件末尾），
      // 处理器经 `Views.play._handlers` 中转——mount 挂、unmount 置空，旧句柄不被误调用。
      self._handlers = {
        bannerClose() {
          const b = $('banner');
          if (b) b.classList.remove('show');
        },
      };

      on($('btnResign'), 'click', () => {
        if (confirm('确定认输吗？')) submitAction('resign');
      });
      // 入玉宣言（§P1 R-d）：条件一律由服务端判定，成功即宣言方胜；失败会收到具体原因
      on($('btnDeclare'), 'click', () => {
        submitAction('declare_nyugyoku');
      });

      // ==================================================================
      // 举报（2026-09-20 用户要求）
      //
      // ⚠️ 类别清单来自服务端（`hello.reportCategories`，源头是 `src/reports.js` 的 `CATEGORIES`），
      // 前端**不另抄一份**——抄了就会出现"前端能选、服务端不认"或反之。
      // ⚠️ 被举报人取**对面座位**的 id，而不是"当前视角那个人"写死成先手/后手；
      // 视角可翻转，取错就会举报到自己。
      // ⚠️ 服务端还会做去重与配额（同一目标 30 分钟内只收一条），这里只负责发起。
      // → 表单交互与提交已整体在 play-views.js（make 装配，destroy 全清）。
      // ==================================================================

      // ==================================================================
      // WS 事件
      // ==================================================================
      function countPieces(st) {
        let n = 0;
        const b = st.board;
        for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) {
          if (b[r][c] && b[r][c].piece) n++;
        }
        return n;
      }
      // 首次交互解锁音频（浏览器自动播放策略）
      const unlockAudio = () => { if (global.Sound) global.Sound.ensureCtx(); };
      document.addEventListener('pointerdown', unlockAudio, { once: true });
      teardown.push(() => document.removeEventListener('pointerdown', unlockAudio));

      // 音效开关
      const btnSound = $('btnSound');
      function refreshSoundBtn() {
        if (!btnSound) return;
        btnSound.textContent = (global.Sound && global.Sound.isEnabled()) ? '🔊 音效' : '🔇 静音';
      }
      on(btnSound, 'click', () => {
        if (!global.Sound) return;
        global.Sound.setEnabled(!global.Sound.isEnabled());
        refreshSoundBtn();
        if (global.Sound.isEnabled()) global.Sound.playMove();  // 反馈音
      });
      refreshSoundBtn();

      teardown.push(api.on('state', (data) => {
        const prevStatus = state && state.status;
        const prevMoves = lastMoveCount;
        lastMoveCount = (data.moves || []).length;
        // 走子音效：手数增加（自己或对手走子）。
        // ⚠️ 审查 P3：**首帧不发**。进入 / 重连时的第一条 state 可能一次性带着几十手历史，
        //   会被当成"刚走的一手"；且旧代码 lastPieceCount 初值 81 恒大于实际子数 → 必误播吃子音。
        //   这里以 lastPieceCount===null 标记"尚未收到首帧"：首帧只做基线初始化，之后才参与吃子判定。
        if (global.Sound && data.moves && data.moves.length > prevMoves && lastPieceCount !== null) {
          const pieces = countPieces(data);
          if (pieces < lastPieceCount) global.Sound.playCapture();  // 吃子
          else global.Sound.playMove();                             // 普通落子
        }
        lastPieceCount = countPieces(data);
        state = data;
        mySeat = data.seat || null;
        isPlayer = data.isPlayer === true;
        // confirmLeave / unmount 在闭包外读取 → 同步镜像
        self._state = data;
        self._isPlayer = isPlayer;
        // ---- 联机可靠性：收到权威 state → 结束同步等待、解除在途操作锁 ----
        lastStateAt = Date.now();
        // 升变选择期间若对局已结束/手番已不在自己（例如己方超时判负），必须收起弹层，
        // 否则弹层会盖在终局横幅/感想战之上，点「成/不成」也只会走一步已失效的旧走子。
        if (pendingPromote && (data.status !== 'PLAYING' || data.turn !== mySeat)) {
          cancelPromote();
        }
        syncAttempt = 0;
        clearSyncTimer();
        // 在途动作（认输/入玉宣言）成功的标志是终局；若只是对手断线等无关 state 推送，
        // 不能把仍在确认中的动作当成已完成（否则按钮恢复可点，可重复提交）。
        if (actionPending && (data.status !== 'PLAYING' || actionPending.errorSeen
            || actionPending.resyncRequested)) {
          clearActionPending();
        }
        if (movePending) {
          // 只有“局面/手番发生位移，或此前已报错/已发对账请求”才解除锁定；
          // 对手断线、改名等无关推送（手数/手番不变）不能把在途走子误判为已确认。
          const movesNow = (data.moves || []).length;
          const resolved = movesNow !== movePending.baseMoves
            || data.turn !== mySeat || data.status !== 'PLAYING'
            || movePending.errorSeen || movePending.resyncRequested;
          if (resolved) clearMovePending();
        }
        if (connState !== 'online') setConnState(api.isConnected() ? 'online' : 'syncing');
        else renderConnUi();
        // 再来一局已生效（新对局 PLAYING）：复位「已请求」禁用态（重连漏掉 game_start 也能恢复）
        if (data.status === 'PLAYING' && typeof views.resetRematch === 'function') views.resetRematch();
        global.PlayClock.resetTick(); // 以"此刻"为倒计时基准（原 `lastTickTs = Date.now()`）
        views.scrollBoardIntoViewOnce(); // §S2：手机端首屏直接落到棋盘
        // §U4 对局 BGM：进行中开、终局停（刷新/中途进房也走这里）
        // ⚠️ 2026-10-08：把对手开局曲交给 Sound（设置里「播放对手 BGM」时交替循环）
        if (global.Sound) {
          if (global.Sound.setOpponentTrack) {
            const oppSeat = mySeat === 'b' ? 'w' : 'b';
            const opp = state.players && state.players[oppSeat];
            global.Sound.setOpponentTrack(opp && opp.bgm ? opp.bgm : null);
          }
          if (state.status === 'PLAYING') global.Sound.bgmStart();
          else if (state.status === 'FINISHED') global.Sound.bgmStop();
        }
        // 感想战路由（PLAN §G v6）：终局自动进入；新对局自动退出（§M5：实现在 play-demo.js）
        if (state.status === 'FINISHED' && state.result) {
          // 终局庆祝：胜负已分时棋盘中央抛洒一次花瓣（emit 内部按档位过滤；
          // 只在 PLAYING→FINISHED 沿触发，重连直接进终局/感想战反复推状态不重放）
          if (prevStatus && prevStatus !== 'FINISHED' && (state.result === 'b' || state.result === 'w')
              && global.FX && board.boardEl) {
            const r = board.boardEl.getBoundingClientRect();
            global.FX.emit(board.boardEl, 'burst', r.width / 2, r.height * 0.42, { size: Math.max(24, r.width / 9) });
          }
          global.PlayDemo.enter(state);
          // ⚠️ 2026-10-02 体验修复：终局也必须渲染一次——胜负横幅在 render() 内，
          // 此前直接 return 导致「进入感想战」吞掉了正式结果呈现（只剩一闪而过的 toast）。
          views.render(state);
          return;
        }
        if (global.PlayDemo.isActive()) global.PlayDemo.exit();
        // 收到新状态时清空选中（如果对方走子则清）
        if (selected && mySeat !== state.turn) {
          selected = null;
          targets = [];
        }
        views.render(state);
      }));

      // 棋钟校准（PLAN §M5：处理逻辑已抽到 play-clock.js）
      teardown.push(api.on('clock', (data) => global.PlayClock.syncFromServer(data)));
      // 观众列表（PLAN §R）：渲染实现与 `spectator_update` 订阅均已抽到 play-chat.js（§M5），
      // 此处不再保留副本——避免"两份实现、改一处漏一处"。

      // ==================================================================
      // 感想战（PLAN §G v6 单页）：终局自动进入，同一棋盘组件切 demo-rules
      // ==================================================================
      // 整块（推演谱 / 光标浏览 / 演示权 / 自由摆棋 / 历史手合法走法）已抽到 **play-demo.js**（§M5）。
      // 下面的 `ensureBoard` 属于通用棋盘，**留在 core**——对战与感想战共用同一个 FreeBoard 实例；
      // 模块的依赖注入见本段末尾的 `PlayDemo.init(...)`。

      function ensureBoard(viewpoint) {
        if (fb) return;
        fb = new global.FreeBoard({
          board,
          viewpoint,
          interactive: false,
          mode: 'play',
          hands: {
            my: $('myHandPieces'), myColor: viewpoint,
            opp: $('oppHandPieces'), oppColor: viewpoint === 'b' ? 'w' : 'b',
          },
          onMove: (usi) => {
            // §M5：感想战走子（带光标 index）由 play-demo.js 负责
            if (global.PlayDemo.isActive()) global.PlayDemo.sendMove(usi);
            else submitMove(usi); // 对局走子：上锁 + 在途跟踪 + 超时对账（绝不离线排队）
          },
          onPromoteChoice: ({ usiMove, usiPromote }) => {
            if (global.PlayDemo.isActive()) global.PlayDemo.setPendingPromo({ usiMove, usiPromote });
            else {
              pendingPromote = { promoteUsi: usiPromote, nonPromoteUsi: usiMove };
              syncBoardInteractive(); // 升变弹层期间锁住棋盘，避免弹层背后的第二次落子
            }
            showPromoteOverlay();
          },
        });
        fb.attach();
        fb.bindHands($('myHandPieces'), viewpoint, $('oppHandPieces'), viewpoint === 'b' ? 'w' : 'b');
        self._fb = fb;   // unmount 要 fb.destroy()（解除 resize/orientationchange/拖拽监听）
      }

      // `ensureOriginalPositions()`（原谱逐手局面缓存）与 `applyDemoMode()`（联合谱渲染 + §J4 权威覆盖）
      // 已搬到 **play-demo.js**（§M5）。其中 §J4 的「最新一手用服务端局面覆盖本地重放」逻辑原样保留。

      // `renderDemoMoveList()`（推演谱列表）与 `updateDemoUI()`（演示栏状态）已搬到 play-demo.js（§M5）。
      // core 里的 `escHtml` 也随之移除——原本只有这两处用它，两个模块各自持有一份转发。

      // 历史手合法走法（demo_legal）、demo 按钮交互、demo_state 订阅均已搬到 play-demo.js（§M5）。

      // ---- 依赖注入（与 play-clock.js 同一模式）----
      // 注入的是模块内读不到的 core 闭包状态与三个既有函数：
      //   getState / getFb / getSeat / getViewpoint   → 状态读取
      //   ensureBoard / renderPlayerBars / clearSelection → core 既有函数
      // 之后 core 只在「进入 / 退出 / 重绘」三个时机反向调用它（见 views.render() 与 api.on('state')）。
      // SPA：init 里注册的订阅/监听由 PlayDemo.destroy() 清（unmount 调）。
      global.PlayDemo.init({
        getState: function () { return state; },
        getFb: function () { return fb; },
        getSeat: function () { return { mySeat: mySeat, isPlayer: isPlayer }; },
        getViewpoint: function () { return views.currentViewpoint(); },
        ensureBoard: ensureBoard,
        renderPlayerBars: views.renderPlayerBars,
        clearSelection: function () { selected = null; targets = []; },
      });

      // ==================================================================
      // 对局事件
      // ==================================================================
      teardown.push(api.on('game_over', (data) => {
        notify('对局结束：' + (data.resultDetail || ''));
        if (global.Sound) { global.Sound.bgmStop(); } // §U4 终局停 BGM —— 终局音效统一由演示栏进入时播放（此前两处都播 → 双响）
        // 终局不跳页——state 推送（含 demo）会触发自动进入感想战模式
      }));
      teardown.push(api.on('game_start', (data) => {
        notify('对局开始！');
        if (global.Sound) { global.Sound.playStart(); global.Sound.bgmStart(); } // §U4 开局起 BGM
      }));
      // 对手请求再来一局：提示并高亮「再来一局」按钮
      teardown.push(api.on('rematch_requested', (data) => {
        const name = (data && data.requesterName) || '对手';
        notify(`${name} 请求再来一局，点击「再来一局」应战`);
        const btn = $('btnRematch');
        const bannerBtn = $('bannerRematch');
        btn.style.display = 'inline';
        btn.classList.add('pulse');
        if (bannerBtn) {
          bannerBtn.style.display = 'inline';
          bannerBtn.classList.add('pulse');
        }
        const t = setTimeout(() => {
          btn.classList.remove('pulse');
          if (bannerBtn) bannerBtn.classList.remove('pulse');
        }, 4000);
        teardown.push(() => clearTimeout(t));
      }));
      teardown.push(api.on('error', (data) => {
        // ws.onerror 触发的 error 事件没有 data.message；真正的服务端错误（走子被拒/需要在别处处理）
        // 一定带 message。无文案的底层错误交给紧随其后的 close/重连流程，别误当成走子被拒去对账。
        if (!data || !data.message) return;
        notify(data.message);
        // 在处理中的动作/走子遇到任何服务端报错：标记错误并主动 request_state 对账。
        // 走子被拒时服务端只回 error、不推 state（见 protocol/handlers/game.js），
        // 所以必须对账，否则本地停在旧局面、用户还以为自己还在等待；
        // 对账期间仍保持锁定（按钮/棋盘），收到权威 state（或无法对账时）才解除。
        const hadAction = !!actionPending;
        if (actionPending) actionPending.errorSeen = true;
        if (movePending) {
          movePending.errorSeen = true;
          moveSlow = false;
        }
        let reconciling = false;
        if ((movePending || hadAction) && api.isConnected()
            && !(movePending && movePending.resyncRequested)) {
          if (movePending) movePending.resyncRequested = true;
          if (actionPending) actionPending.resyncRequested = true;
          if (sendResyncRequest()) {
            reconciling = true;
            clearSyncTimer();
            syncAttempt = 0;
            setConnState('syncing');
            armSyncTimer();
          }
        }
        // 无法对账（例如连接刚断/发送失败）：直接释放在途锁，交给断线重连流程处理
        if (hadAction && !reconciling) {
          clearActionPending();
          refreshGuards();
        }
        renderConnUi();
        // 私人房观战需要密码（PLAN §T2）：本页没有密码输入框 → 提示后回大厅的
        // 「👁 观战」入口补填密码（那里有房间码与密码框）。否则用户只会停在一片空白对局页。
        if (data.needPassword) {
          clearSyncTimer();
          self._forceLeave = true; // 服务端权威指示离开 → 不再弹离开确认
          setConnState('ending');
          const t = setTimeout(() => { global.Router.navigate('lobby.html'); }, 1200);
          teardown.push(() => clearTimeout(t));
        }
      }));

      // 服务端明确回执「没有可进入的房间」（历史 bug 修复，2026-09-13）：
      // 从大厅点一张"自己是选手"的卡片时走的是 request_state（不带 spectate），
      // 若那局已结束 / 房间已销毁，服务端原先**静默不响应** → 页面一片白且没有任何提示。
      // 现在改为明确告知 + 送返大厅（与上面 needPassword 的处理风格一致）。
      teardown.push(api.on('no_room', () => {
        notify('该对局已结束或不存在，即将返回大厅');
        clearSyncTimer();
        syncAttempt = 0;
        clearMovePending();
        clearActionPending();
        setConnState('ending');
        self._forceLeave = true; // 房间已没了 → 自动跳转不弹离开确认
        const t = setTimeout(() => { global.Router.navigate('lobby.html'); }, 1600);
        teardown.push(() => clearTimeout(t));
      }));
      // 同身份在别处登录：本页被顶替，提示并停止操作
      teardown.push(api.on('replaced', () => {
        toast('此身份已在其他窗口登录，本页已断开');
        replacedByOther = true;
        clearSyncTimer();
        clearMovePending();
        clearActionPending();
        stopOfflineTicker();
        setConnState('replaced');
        self._forceLeave = true; // 旧会话不再向服务端发 leave，避免误伤新窗口的对局
        board.setInteractive(false);
      }));

      // ==================================================================
      // 聊天（§R2 分区 / §R3 观众进出提示）
      // ==================================================================
      // 整块已抽到 **play-chat.js**（PLAN §M5）：聊天记录、分区 tab、观众名单及其 WS 事件
      // 都在那边，由 `PlayChat.mount()` 统一注册（destroy 在 unmount 一并清）。
      global.PlayChat.mount();

      // 仅当显式带 spectate=1 参数时才进入观战（来自观战列表/随机观战入口）
      // 玩家（建房/加入/匹配/重连）跳转不带 spectate，走 request_state，由服务端按连接身份返回对应状态
      // URL 参数：优先 router 传入的 params，回退 location.search（两者同源、必然一致）
      const qs = new URLSearchParams(location.search);
      const pick = (k) => (params && params[k] != null && params[k] !== '') ? String(params[k]) : qs.get(k);
      const isSpectate = !!pick('spectate');
      const isTournamentJoin = !!pick('join');
      const roomParam = pick('room');
      // 私人房间观战密码（PLAN §T2）：只在本页挂载期间留在内存里供重连/重试复用；
      // sessionStorage 取完即删（不把密码留在会话里被下一次观战误用）。
      // 旧实现每次 enterRoom 都重新读 sessionStorage → 断线重连时密码已空，密码房观战必被踢回大厅。
      let spectatePw = '';
      if (isSpectate) {
        try {
          spectatePw = window.sessionStorage.getItem('tdshogi_spectate_pw') || '';
          if (spectatePw) window.sessionStorage.removeItem('tdshogi_spectate_pw');
        } catch (_) { /* 隐私模式下 sessionStorage 可能不可用，忽略即可 */ }
      }

      /** 发送进入/恢复房间的请求。必须用 trySend：离线时由连接状态机接管，不能排队补发。 */
      function sendEnterRequest() {
        if (!api.isConnected()) return false;
        if (isSpectate) {
          return api.trySend({ type: 'spectate', data: { roomId: roomParam, password: spectatePw } });
        }
        if (isTournamentJoin) {
          // 赛事对局：玩家主动进入（建局时可能不在线）
          return api.trySend({ type: 'join_tournament_match', data: { roomId: roomParam } });
        }
        // 请求当前状态（可能是重连，也可能是玩家跳转进来）；
        // 带 URL 里的 roomId：服务端回位优先绑定该房间（重新匹配后不被旧对局的
        // 复盘中座位按插入顺序劫持——幽灵房修复）
        return api.trySend({ type: 'request_state', data: roomParam ? { roomId: roomParam } : {} });
      }

      /**
       * 进入房间 / 重连后重新同步。
       * - 已连接：发请求 + 启动 state 等待计时（超时自动重发、耗尽后给“重试”按钮）；
       * - 未连接：显示连接状态并等待 open 事件，绝不把请求塞进离线队列。
       */
      function enterRoom() {
        if (disposed || replacedByOther) return false;
        clearSyncTimer();
        syncAttempt = 0;
        if (!api.isConnected()) {
          if (connState !== 'offline') {
            setConnState(api.reconnectAttempts > 0 ? 'offline' : 'connecting');
          }
          return false;
        }
        if (!sendEnterRequest()) {
          recoverFromSendFailure();
          return false;
        }
        setConnState('syncing');
        armSyncTimer();
        return true;
      }

      // 断线：立即锁棋盘/按钮、关闭升变弹层、清选中，展示“正在重连…”（带已断开秒数）。
      // 在途走子/动作标记为“需对账”，但先不当作成功：重连后的 state 才是权威结果。
      teardown.push(api.on('close', () => {
        if (disposed || replacedByOther) return;
        clearSyncTimer();
        if (movePending) {
          movePending.resyncRequested = true;
          moveSlow = false;
        }
        if (actionPending) actionPending.resyncRequested = true;
        if (pendingPromote) cancelPromote();
        else if (selected || (targets && targets.length)) {
          selected = null;
          targets = [];
          clearHighlights();
        }
        if (connState !== 'offline') {
          offlineSince = Date.now();
          connAttempt = 0;
          setConnState('offline');
        } else {
          renderConnUi();
        }
        syncBoardInteractive();
        refreshGuards();
      }));
      // 重连排程更新：展示第 N 次尝试（初始连接失败也从“连接中…”切到“已断开”）
      teardown.push(api.on('reconnecting', (ev) => {
        if (disposed || replacedByOther) return;
        connAttempt = (ev && ev.attempt) || 0;
        if (connState === 'connecting') {
          offlineSince = Date.now();
          setConnState('offline');
        } else if (connState === 'offline') {
          renderConnUi();
        }
      }));
      // WS 首次连接与断线重连统一在此进入房间；
      // 观战者重连后服务端不会主动重推 state，必须重新发起 spectate/request_state。
      // ⚠️ SPA：外壳持有唯一 WS，本页挂载时连接**早已建立**（open 不会再触发）→
      // mount 主动 enterRoom() 一次；`api.on('open')` 专管断线重连后的重新进房（重拉状态）。
      teardown.push(api.on('open', () => {
        if (disposed || replacedByOther) return;
        connAttempt = 0;
        enterRoom();
      }));
      startWatchdog();
      enterRoom();
      // 设置变更 → 重渲染棋盘（坐标 §S4 / 图集 §S5 / 上一步高亮，PLAN §S1）
      if (global.Settings) {
        teardown.push(global.Settings.subscribe((all, key) => {
          if (['showCoords', 'highlightLastMove'].indexOf(key) >= 0) {
            if (state) views.render(state);
            else if (fb) fb.render();
          }
        }));
      }
      // ⚠️ 2026-10-08：棋子图集迁入装扮 —— 装备变化后按新图集重画
      const onAppearance = () => {
        if (state) views.render(state);
        else if (fb) fb.render();
      };
      document.addEventListener('tdshogi-appearance', onAppearance);
      teardown.push(() => document.removeEventListener('tdshogi-appearance', onAppearance));

      // ==================================================================
      // ⚠️ 2026-10-03 新功能：道具系统骨架 —— 对局立绘渲染
      //
      // 独立处理器：**不改动既有的 state 渲染主逻辑**（play-views.js），只在本页额外
      // 挂一个 state 监听，把 `state.players[b|w].sprite` 画到棋盘两侧（见 DESIGN §9）。
      //   kind==='glyph' → 大号字形；kind==='image' → <img src=value>；空 → 容器留空（不占视觉）。
      // 视角无关：B 恒在左、W 恒在右（固定座位侧，不随观战视角翻转）。
      // 移动端（<900px，与 CSS 断点对齐）不展示，直接隐藏。
      //
      // ⚠️ 遮挡修复（2026-11-17）：旧版立绘 absolute 钉在舞台左右缘（150px 宽），
      // 而桌面驹台正是棋盘左右两列（64px）——立绘把驹台整个盖住。现改为 flex 实占列
      // （结构上不可能重叠），宽度不够时按 Portrait.fitColumns 协商：棋盘缩格让位，
      // 缩到 40px 格仍放不下则隐藏立绘。棋盘级 --cell-size 覆盖只作用于本局棋盘。
      // ==================================================================
      const SPRITE_COL_W = 176;  // 与模板内联宽度一致（加大立绘存在感）
      const SPRITE_GAP = 12;     // 与模板 spriteStage gap 一致
      const MIN_SPRITE_CELL = 40;
      let lastSpriteState = null;
      let spriteCellOverride = null; // 当前生效的棋盘级覆盖（null = 无覆盖，用全局默认）
      let spriteResizeTimer = null;

      function renderSprites(st) {
        lastSpriteState = st;
        const boxes = { b: $('spriteB'), w: $('spriteW') };
        const stage = $('spriteStage');
        if (!boxes.b || !boxes.w || !stage) return; // HTML 里没插立绘容器就直接跳过
        const narrow = window.innerWidth < 900;
        // 终局表情：胜者 win / 败者 lose（和棋/无结果保持 idle）
        const ended = st && st.status === 'FINISHED';
        const winSeat = ended && (st.result === 'b' || st.result === 'w') ? st.result : null;
        const specs = {};
        for (const seat of ['b', 'w']) {
          const sp = st && st.players && st.players[seat] ? st.players[seat].sprite : null;
          const fallback = (!narrow && !(sp && sp.value) && global.Anime && global.Anime.isEnabled())
            ? global.Anime.defaultSpriteFor(seat, myColor)
            : null;
          specs[seat] = (!narrow && sp && sp.value) ? sp : fallback;
        }
        const boardEl = $('boardContainer') && $('boardContainer').querySelector('.shogi-board');
        let showB = !!specs.b;
        let showW = !!specs.w;
        let wantCell = null;
        if (boardEl && (showB || showW)) {
          const area = stage.querySelector('.board-area');
          const handsW = ['oppHand', 'myHand'].reduce((s, id) => {
            const el = $(id); return s + (el ? el.offsetWidth : 0);
          }, 0);
          const areaGap = area ? (parseFloat(getComputedStyle(area).columnGap) || 0) * 2 : 28;
          const bcs = getComputedStyle(boardEl);
          const pad = (parseFloat(bcs.paddingLeft) || 0) + (parseFloat(bcs.paddingRight) || 0);
          const rootCell = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--cell-size'), 10);
          const fit = global.Portrait.fitColumns({
            left: showB, right: showW,
            stageW: stage.clientWidth, handsW, areaGap,
            stageGap: SPRITE_GAP, spriteW: SPRITE_COL_W, pad,
            minCell: MIN_SPRITE_CELL,
            baseCell: Number.isFinite(rootCell) && rootCell > 0 ? rootCell : 64,
          });
          showB = fit.show && showB;
          showW = fit.show && showW;
          wantCell = fit.show ? fit.cell : null;
        }
        // 覆盖值变化才写 + 重绘（render 按实时 cellSize 更新格子尺寸；同局面重绘不重播走子动画）
        if (boardEl && wantCell !== spriteCellOverride) {
          if (wantCell == null) boardEl.style.removeProperty('--cell-size');
          else boardEl.style.setProperty('--cell-size', wantCell + 'px');
          spriteCellOverride = wantCell;
          if (fb && fb.model) fb.render();
        }
        for (const seat of ['b', 'w']) {
          const box = boxes[seat];
          const show = seat === 'b' ? showB : showW;
          if (!show) { global.Portrait.render(box, null); continue; }
          global.Portrait.render(box, specs[seat]);
          global.Portrait.setState(box, winSeat ? (seat === winSeat ? 'win' : 'lose') : 'idle');
          box.classList.toggle('is-turn', !ended && st && st.turn === seat);
        }
      }
      let prevCutinPly = -1;
      let prevCutinStatus = null;
      teardown.push(api.on('state', (data) => {
        renderSprites(data);
        const A = global.Anime;
        const ply = data && Array.isArray(data.moves) ? data.moves.length : 0;
        if (A && A.allowCutin() && prevCutinPly >= 0) {
          const moverSeat = ply % 2 === 1 ? 'b' : 'w';
          const charFor = (seat) => ((myColor === 'w')
            ? (seat === 'w' ? A.activeChar() : A.opponentChar())
            : (seat === 'b' ? A.activeChar() : A.opponentChar()));
          if (data.status === 'FINISHED' && prevCutinStatus && prevCutinStatus !== 'FINISHED' && data.result) {
            if (data.result === '-') {
              A.showCutin({ type: 'draw', charId: A.activeChar().id });
            } else if (myColor === 'b' || myColor === 'w') {
              const iWon = data.result === myColor;
              A.showCutin({ type: iWon ? 'win' : 'lose', charId: A.activeChar().id });
            } else {
              A.showCutin({ type: 'win', charId: charFor(data.result).id });
            }
          } else if (ply === prevCutinPly + 1) {
            const lastUsi = data.moves[ply - 1];
            if (data.check) {
              A.showCutin({ type: 'check', charId: charFor(moverSeat).id });
            } else if (A.isPromoteUsi(lastUsi)) {
              A.showCutin({ type: 'promote', charId: charFor(moverSeat).id });
            }
          }
        }
        prevCutinPly = ply;
        prevCutinStatus = data ? data.status : null;
      }));
      // 窗口缩放：立绘显隐与棋盘让位都依赖舞台宽度，resize 后重新协商（节流 150ms）
      const onSpriteResize = () => {
        clearTimeout(spriteResizeTimer);
        spriteResizeTimer = setTimeout(() => renderSprites(lastSpriteState), 150);
      };
      window.addEventListener('resize', onSpriteResize);
      teardown.push(() => {
        window.removeEventListener('resize', onSpriteResize);
        clearTimeout(spriteResizeTimer);
        global.Portrait.dispose($('spriteB'));
        global.Portrait.dispose($('spriteW'));
        if (global.Anime && typeof global.Anime.hideCutin === 'function') global.Anime.hideCutin();
      });

      // ==================================================================
      // ★离开拦截（SPA）：对局进行中离开要提醒「离开即判负」
      //   - confirmLeave()：router 的 navigate / onPopState 在离开前调用，取消则阻断导航；
      //   - beforeunload：浏览器关闭 / 刷新时的原生提示，unmount 时解绑。
      // ==================================================================
      const onBeforeUnload = (e) => {
        if (!(isPlayer && state && state.status === 'PLAYING')) return;
        // 赛事局：离开/刷新不会判负（服务端明确不结算），但棋钟仍在走；
        // 普通局：离开即判负。两种语义不能共用一句“将判负”。
        const msg = state.roomType === 'tournament'
          ? '赛事对局正在计时，刷新/关闭后可稍后从赛事页回来继续'
          : '对局进行中，离开/刷新将判负（相当于认输）';
        e.preventDefault();
        e.returnValue = msg; // 旧浏览器需要赋值才弹
        return msg;
      };
      window.addEventListener('beforeunload', onBeforeUnload);
      teardown.push(() => window.removeEventListener('beforeunload', onBeforeUnload));
    },

    /**
     * ★离开守卫（router 契约）：返回 false 则**阻断**本次导航。
     * 对局进行中（有自己在下的、未结束的对局）→ 弹确认框，用户取消则留在原地；
     * 对局已结束 / 观战 / 赛事局（不判负）/ 用户已确认过 → 直接放行。
     */
    confirmLeave() {
      if (this._forceLeave) return true;
      const st = this._state;
      const ongoing = this._isPlayer && st && st.status === 'PLAYING';
      if (!ongoing) return true;
      // UI.alert 是异步模态、拿不到"确定/取消"结果；离开守卫需要同步布尔 → 用原生 confirm
      if (st.roomType === 'tournament') {
        return global.confirm('赛事对局离开不会判负，但棋钟会继续走；可稍后从赛事页回来继续。确定离开吗？') === true;
      }
      return global.confirm('对局进行中，离开本页将被判负（相当于认输）。确定离开吗？') === true;
    },

    /**
     * 真正离开对局页时同步服务端（Router 在确认放行后调用）。
     *
     * SPA 的 WebSocket 不会随切页断开：
     *  - 玩家：必须 leave，否则“确认了判负”实际没判、棋钟还在走（对手白等）；
     *  - 观战者：必须 leave，否则残留观战绑定（观众数虚高、继续收广播）；
     *  - 赛事局：leave 只是解绑，服务端不判负；稍后仍可从赛事页回到同一局。
     */
    onLeave() {
      if (this._forceLeave) return;
      this._forceLeave = true;
      global.API.send({ type: 'leave' });
    },

    unmount() {
      (this._teardown || []).forEach((fn) => { try { fn(); } catch (_) {} });
      this._teardown = [];
      this._handlers = null;
      // 子模块（4 个）：退订 WS / 解绑 DOM / 停定时器 / 复位内部状态
      if (global.PlayDemo && global.PlayDemo.destroy) { try { global.PlayDemo.destroy(); } catch (_) {} }
      if (global.PlayChat && global.PlayChat.destroy) { try { global.PlayChat.destroy(); } catch (_) {} }
      if (global.PlayClock && global.PlayClock.destroy) { try { global.PlayClock.destroy(); } catch (_) {} }
      if (this._views && this._views.destroy) { try { this._views.destroy(); } catch (_) {} }
      this._views = null;
      // 棋盘观察器：FreeBoard.destroy() 解除 resize/orientationchange 与 document 拖拽监听
      if (this._fb && this._fb.destroy) { try { this._fb.destroy(); } catch (_) {} }
      this._fb = null;
      // 对局 BGM：离开对局页即回菜单曲（原多页跳转时页面销毁自然停，SPA 文档常驻需手动停）
      if (global.Sound && global.Sound.bgmStop) { try { global.Sound.bgmStop(); } catch (_) {} }
      // 收敛命名空间：mount 挂的调试句柄一并清掉
      delete global.PlayParts;
      this._state = null;
      this._isPlayer = false;
      this._forceLeave = false;
    },
  };

  global.Views.play = View;

  // SPA：`UI.onAction` 是全局单槽委托（整页一个 click 监听），**模块级只注册一次**；
  // 处理器经 `Views.play._handlers` 中转——未挂载 / 已离开对局页时为空，静默忽略。
  UI.onAction('banner-close', () => {
    const H = View._handlers;
    if (H && typeof H.bannerClose === 'function') H.bannerClose();
  });
})(window);
