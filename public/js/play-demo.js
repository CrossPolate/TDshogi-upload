/**
 * play-demo.js — 对局页「感想战」（PLAN §M5 前端拆分第 3 步）
 *
 * 从 `play.js` 抽出。感想战是终局后的推演玩法：同一棋盘组件切到 `demo-rules` 模式，
 * 双方（或观战者）轮流演示/推演，支持历史手回退与自由摆棋。
 *
 * 与 `play-chat.js` 不同，这块**与对局 core 是双向依赖**，所以拆法与 `play-clock.js` 一致
 * 用**回调注入**：
 *   注入进来（core → demo）：`getState` / `getFb` / `getSeat` / `getViewpoint` /
 *                            `ensureBoard` / `renderPlayerBars`
 *   暴露出去（demo → core）：`isActive` / `enter` / `exit` / `applyMode` / `updateUI` /
 *                            `sendMove` / `setPendingPromo` / `takePendingPromo` / `destroy`
 *
 * SPA 迁移（2026-10-09）：本模块**绝不自启**——`init(ctx)` 由 `play.js` 的 mount 调用
 * （注入依赖 + 注册订阅/监听，句柄记内部 teardown），`destroy()` 由 unmount 调用全清。
 *
 * ⚠️ 迁移原则：**逻辑一字未改**，只把「读 core 的闭包变量」换成注入的回调调用
 * （`reviewActive`→`isActive()`、`state`→`getState()`、`mySeat/isPlayer`→`getSeat()`、
 *  `fb`→`getFb()`）。状态（推演谱 / 光标 / 自由摆棋 …）整体搬进本模块。
 *
 * 依赖：`window.API`、`window.UI`（`$` / `esc` / `toast`）、`window.FreeBoard`、`window.Sound`
 *       DOM：`#demoBar` `#demoStatus` `#btnDemo*` `#btnFreeMode` `#moveList` `#topPlayerBar` `#bottomPlayerBar`
 *
 * ⚠️ 加载顺序：必须在 `play.js` **之前**。
 */
(function () {
  'use strict';

  const api = window.API;
  const $ = (id) => window.UI.$(id);
  function escHtml(s) { return window.UI.esc(s); }
  function toast(msg) { return window.UI.toast(msg); }

  // ---- 注入的 core 依赖（init 时由 play.js 提供，先给安全默认值）----
  let getState = function () { return null; };
  let getFb = function () { return null; };
  let getSeat = function () { return { mySeat: null, isPlayer: false }; };
  let getViewpoint = function () { return 'b'; };
  let ensureBoard = function () {};
  let renderPlayerBars = function () {};
  let clearSelection = function () {};   // 进入感想战时清掉 core 的选中/目标高亮

  // ---- 本模块自己的状态（原 play.js 的闭包变量，整体搬入）----
  let reviewActive = false;       // 感想战模式中
  let demoInfo = null;            // 推演谱（服务端载荷）
  let demoCursor = 0;             // 联合谱浏览位置
  let originalPositions = null;   // 原谱各手局面缓存
  let pendingDemoPromo = null;    // 感想战升变选择
  let freeMode = false;           // 自由摆棋（本地草稿，不入谱不同步）
  let demoLegalCache = {};        // 历史手合法走法按需缓存（PLAN §H）
  let demoLegalReqKeys = {};      // 在途 demo_legal 请求对应的缓存键（防旧分支响应串味）
  let teardown = [];              // SPA：本模块的副作用句柄（api.on 退订 + DOM 解绑），destroy 全清

  function demoEdge() {
    return demoInfo ? demoInfo.baseIndex + demoInfo.moves.length : 0;
  }

  /**
   * 历史手合法走法的缓存键。
   * ⚠️ 审查 P3：写入（demo_legal 回调）与读取（requestDemoLegal）必须共用**同一个键形态**。
   * 此前写入用裸 `d.index`、读取用 `index:手数:基索引` → 永远不命中，浏览历史手会反复发 demo_legal。
   * 同一 index 在不同推演分支 / 手数下合法目标不同（服务端按 index 当时的谱面重算），
   * 所以要带手数与基索引，避免把旧分支的结果串到新分支。
   */
  function demoLegalKey(index) {
    return index + ':' + (demoInfo ? demoInfo.moves.length : 0) + ':' + (demoInfo ? demoInfo.baseIndex : 0);
  }

  /** 同步舞台模式标识：进入感想战 → 'demo'，退出 → 'play'（未加载 stage.js 时静默跳过） */
  function setStageMode(mode) {
    try {
      if (window.Stage && typeof window.Stage.setMode === 'function') window.Stage.setMode(mode);
    } catch (_) { /* 舞台只是外壳，失败不影响推演 */ }
  }

  function enterDemo(st) {
    // 终局分支会在 api.on('state') 里 enterDemo 后直接 return（不跑 render），
    // 所以玩家栏必须在这里补渲染一次，否则重进者永远看不到双方名字与 id
    renderPlayerBars(st);
    if (reviewActive && getFb()) {
      if (st && st.demo) {
        demoInfo = st.demo;
        demoLegalCache = {};
        demoLegalReqKeys = {};
      }
      if (demoCursor > demoEdge()) demoCursor = demoEdge();
      applyDemoMode();
      renderDemoMoveList();
      updateDemoUI();
      return;
    }
    reviewActive = true;
    freeMode = false;
    clearSelection(); // 原 core 里的 `selected = null; targets = [];`
    ensureBoard(getViewpoint());
    demoInfo = st.demo || { moves: [], kif: [], baseIndex: (getState().moves || []).length, baseCount: (getState().moves || []).length, legalTargetsBySq: {}, legalMoves: [], turn: 'b', demonstratorSeat: null, demonstratorName: null };
    demoCursor = demoEdge();
    if ($('demoBar')) $('demoBar').style.display = 'flex';
    setStageMode('demo');
    applyDemoMode();
    // 进入终局时 views.render() 在感想战分支直接 return，不会调用普通 renderMoveList；
    // 此前这里漏了 renderDemoMoveList()，导致终局后的棋谱列表停留在旧内容（甚至为空），
    // 且无法点击行跳转历史手，直到收到下一条 demo_state（需先有人取得演示权）。
    renderDemoMoveList();
    updateDemoUI();
    if (window.Sound) window.Sound.playEnd();
  }

  function exitDemo() {
    reviewActive = false;
    freeMode = false;
    demoInfo = null;
    demoCursor = 0;
    pendingDemoPromo = null;
    // 终局缓存属于「这一局」：对局重开/换房后必须清掉，否则下一局终局会沿用上一局的原谱局面
    originalPositions = null;
    demoLegalCache = {};
    demoLegalReqKeys = {};
    if ($('demoBar')) $('demoBar').style.display = 'none';
    setStageMode('play');
  }

  function ensureOriginalPositions() {
    if (originalPositions) return originalPositions;
    const arr = [window.FreeBoard.initialModel()];
    for (const usi of (getState().moves || [])) {
      const prev = arr[arr.length - 1];
      const model = { board: JSON.parse(JSON.stringify(prev.board)), hands: JSON.parse(JSON.stringify(prev.hands)) };
      const color = (arr.length - 1) % 2 === 0 ? 'b' : 'w';
      window.FreeBoard.applyUsiOnModel(model, usi, color);
      arr.push(model);
    }
    originalPositions = arr;
    return arr;
  }

  function applyDemoMode() {
    const fb = getFb();
    const state = getState();
    if (!fb) return;
    // 棋盘 = 联合谱 cursor 对应局面（原谱重放 + 推演叠加）
    const k = Math.min(demoCursor, demoEdge());
    const bi = demoInfo.baseIndex;
    const ops = ensureOriginalPositions();
    let model;
    if (k <= bi) model = ops[k];
    else {
      const basePos = ops[bi];
      model = { board: JSON.parse(JSON.stringify(basePos.board)), hands: JSON.parse(JSON.stringify(basePos.hands)) };
      for (let i = 0; i < k - bi; i++) {
        const color = (bi + i) % 2 === 0 ? 'b' : 'w';
        window.FreeBoard.applyUsiOnModel(model, demoInfo.moves[i], color);
      }
    }
    // §J4：光标停在「最新一手」时，改用**服务端下发的权威局面**覆盖本地重放结果。
    // 只在这一手覆盖的原因：服务端只维护推演终局这一个局面（历史手仍要本地重放——
    // 那是「任意手跳转」的必要代价），而最新一手恰恰是大家在看的、也最容易暴露
    // 持驹/盘面漂移的地方（J3「吃馬得角」就是这么潜伏到用户吃子才发现的）。
    // 深拷贝后再交给组件，避免自由摆棋等交互原地改动服务端载荷。
    if (k === demoEdge() && demoInfo.board && demoInfo.hands) {
      model = {
        board: JSON.parse(JSON.stringify(demoInfo.board)),
        hands: JSON.parse(JSON.stringify(demoInfo.hands)),
      };
    }
    let lastMove = null;
    if (k > 0) lastMove = k <= bi ? ((state.moves || [])[k - 1] || null) : (demoInfo.moves[k - bi - 1] || null);
    fb.setModel(model, lastMove);
    // 合法走法表：最新一手用服务端随 demo_state 下发的；历史手不能用最新一手的目标表，
    // 否则高亮/走法全是错的（应取 demo_legal 缓存，没有则先留空，由 updateDemoUI 请求）。
    if (k === demoEdge()) {
      fb.setLegalTargets(demoInfo.legalTargetsBySq || {});
    } else {
      const cached = demoLegalCache[demoLegalKey(k)];
      fb.setLegalTargets(cached || {});
    }
  }

  function renderDemoMoveList() {
    const state = getState();
    const el = $('moveList');
    if (!demoInfo) return;
    const bi = demoInfo.baseIndex;
    const base = demoInfo.baseCount;
    const kifAll = (state.movesKif || []);
    const html = [];
    for (let no = 1; no <= base; no++) {
      const mark = no % 2 === 1 ? '▲' : '△';
      const cur = demoCursor === no ? ' current' : '';
      const off = no > bi;
      const style = off ? ' style="color:var(--text-dim);text-decoration:line-through;opacity:.55;"' : '';
      const times = state.moveTimes || [];
      const spent = Number(times[no - 1]) || 0;
      let cum = 0; for (let k = 0; k <= no - 1; k++) cum += Number(times[k]) || 0;
      const timeTxt = (spent || cum) ? ' (' + Math.floor(spent / 60) + ':' + String(spent % 60).padStart(2, '0') + '/' + Math.floor(cum / 3600) + ':' + Math.floor((cum % 3600) / 60) + ':' + String(cum % 60).padStart(2, '0') + ')' : '';
      // ⚠️ 2026-10-02 审查 P3：div 不能把整段属性串 style="…" 拼进已有 style 里（会产出畸形
      // style="…" style="…"）；这里只拼「值」。span 那处本就是独立属性、可继续用 style 串。
      html.push('<div class="move-row stage-move' + cur + '" data-no="' + no + '" style="cursor:pointer;' + (off ? 'color:var(--text-dim);opacity:.55;' : '') + '"><span class="no">' + no + '</span><span' + (off ? style : '') + '>' + mark + ' ' + escHtml(kifAll[no - 1] || (state.moves || [])[no - 1] || '') + timeTxt + '</span></div>');
    }
    for (let i = 0; i < demoInfo.moves.length; i++) {
      const no = bi + i + 1;
      const mark = no % 2 === 1 ? '▲' : '△';
      const cur = demoCursor === no ? ' current' : '';
      const live = no === demoEdge() ? ' 🎤' : '';
      html.push('<div class="move-row stage-move' + cur + '" data-no="' + no + '" style="cursor:pointer;color:var(--gold-light);"><span class="no">' + no + '</span><span>' + mark + ' ' + escHtml(demoInfo.kif[i] || demoInfo.moves[i]) + live + '</span></div>');
    }
    el.innerHTML = html.join('') || '<div class="stage-moves-empty">尚未走子</div>';
    el.querySelectorAll('.move-row').forEach((row) => {
      row.addEventListener('click', () => {
        demoCursor = Math.min(parseInt(row.dataset.no, 10), demoEdge());
        applyDemoMode();
        updateDemoUI();
        const curEl = el.querySelector('.move-row.current');
        if (curEl) curEl.scrollIntoView({ block: 'nearest' });
      });
    });
    const curEl = el.querySelector('.move-row.current');
    if (curEl) curEl.scrollIntoView({ block: 'nearest' });
  }

  function updateDemoUI() {
    const fb = getFb();
    const seatInfo = getSeat();
    const mySeat = seatInfo.mySeat;
    const seat = demoInfo ? demoInfo.demonstratorSeat : null;
    const name = demoInfo ? demoInfo.demonstratorName : null;
    const amDemo = !!mySeat && seat === mySeat;
    let status;
    if (freeMode) status = '✋ 自由摆棋中（本地草稿，不入谱不同步）';
    else if (seat && amDemo) status = '🎤 正在由你演示（对方实时观看）';
    else if (seat) {
      // ⚠️ 这一句是**拼接**出来的，词典查不到整句 —— 必须在调用点用 `{name}` 模板来查，
      // 否则切到英/日后它永远停在中文（2026-09-23 补 i18n 时发现）。
      // 其余三句都是完整字面量，交给 i18n 的 DOM 观察器翻译，不必在这里手动查。
      const t = (s, v) => (window.I18N ? window.I18N.t(s, v) : s);
      status = t('🎤 正在由 {name} 演示', { name: name || t('对方') });
    }
    else status = '💤 演示暂停——点「我来演示」开始行棋';
    $('demoStatus').textContent = status;
    $('btnDemoClaim').style.display = (mySeat && !seat && !freeMode) ? 'inline-block' : 'none';
    [ $('btnDemoTransfer'), $('btnDemoUndo'), $('btnDemoClear') ]
      .forEach((b) => { b.style.display = (amDemo && !freeMode) ? 'inline-block' : 'none'; });
    // ⚠️ 2026-10-02 体验修复：只有**当前演示者**能开自由摆棋——此前按 mySeat 显示，
    // 非演示者点了会 toast「已开启」但棋盘不可交互（假成功）。
    $('btnFreeMode').style.display = amDemo ? 'inline-block' : 'none';
    $('btnFreeMode').textContent = freeMode ? '🧑‍🔧 退出自由摆棋' : '✋ 自由摆棋';
    $('btnDemoLatest').style.display = (demoCursor < demoEdge()) ? 'inline-block' : 'none';
    const turn = demoInfo ? (demoInfo.turn || 'b') : 'b';
    const turnHint = $('turnHint');
    if (turnHint) turnHint.textContent = turn === 'b' ? '当前轮到 先手▲' : '当前轮到 後手△';
    const topBar = $('topPlayerBar'), bottomBar = $('bottomPlayerBar');
    // 玩家栏是「上=对方、下=己方（视角方）」布局：轮次高亮必须按当前视角映射，
    // 否则后手玩家（己方在下方=w）高亮会反到上方
    const vp = getViewpoint();
    const topSeat = vp === 'b' ? 'w' : 'b';
    const bottomSeat = vp === 'b' ? 'b' : 'w';
    if (topBar) topBar.classList.toggle('active', turn === topSeat);
    if (bottomBar) bottomBar.classList.toggle('active', turn === bottomSeat);
    if (fb) {
      fb.setMode(freeMode ? 'free' : 'demo-rules');
      // 感想战不限制驹台：演示时两方持驹都要能选（手番合法性由服务端校验），
      // 清掉对战模式留下的手番限制
      fb.setTurn(null);
      // 合法走法表：最新一手用 demo_state 下发的；历史手按需向服务端请求（demo_legal）。
      // ⚠️ 演示者在历史手也应可点：服务端 demo_legal 会按该手局面给出合法目标，
      // 之前这里写成 `amDemo && (freeMode || atEdge)` 把历史手的棋盘直接禁用，
      // 导致「点历史手后棋盘完全没反应」（感想战看起来像失灵）。
      const atEdge = demoCursor === demoEdge();
      if (freeMode) fb.setLegalTargets({});
      else if (atEdge) fb.setLegalTargets(demoInfo.legalTargetsBySq || {});
      else {
        const cached = demoLegalCache[demoLegalKey(demoCursor)];
        fb.setLegalTargets(cached || {});
        if (!cached) requestDemoLegal(demoCursor);
      }
      fb.setInteractive(amDemo);
    }
  }

  function requestDemoLegal(index) {
    const key = demoLegalKey(index);
    if (demoLegalCache[key]) { getFb().setLegalTargets(demoLegalCache[key]); return; }
    if (demoLegalReqKeys[index] === key) return; // 同一局面已有在途请求
    demoLegalReqKeys[index] = key;
    api.send({ type: 'demo_legal', data: { index } });
  }

  /**
   * 在「推演谱中间位置」另走一手时，将被服务端丢掉的推演手数。
   *
   * 依据 `src/rooms/demo.js` `demoAction('move')`：当 `index !== baseIndex + moves.length` 时
   *   - index ≤ baseIndex      → `demo.moves = []`（清空全部推演手）
   *   - baseIndex < index < 边 → `demo.moves = demo.moves.slice(0, index - baseIndex)`
   * 即光标之后的推演手会被**静默丢弃**（无任何提示）。此函数把「将被丢弃的手数」算出来供二次确认。
   */
  function demoTruncatedCountOnBranch() {
    if (!demoInfo) return 0;
    if (demoCursor >= demoEdge()) return 0; // 在最新一手落子 = 正常续推，不截断
    return demoInfo.moves.length - Math.max(0, demoCursor - demoInfo.baseIndex);
  }

  /** 演示走子（带当前光标 index）——core 的棋盘 onMove 会调它 */
  function sendMove(usi) {
    // ⚠️ 2026-10-02 体验修复：在推演谱中间位置另走一手会**静默覆盖**此后的推演手
    // （服务端按 index 截断，见 demoTruncatedCountOnBranch 注释）。这里先弹确认，
    // 避免辛苦摆出的变化被无声抹掉；取消则原地不动、不发送。
    const cut = demoTruncatedCountOnBranch();
    if (cut > 0 && !window.confirm('在当前手另走一手会覆盖此后的 ' + cut + ' 手推演（服务端会丢弃它们），确定继续？')) return;
    api.send({ type: 'demo_move', data: { usi, index: demoCursor } });
  }

  function init(ctx) {
    // SPA：重复 mount 先清上一轮的订阅/监听（幂等接线，不会双收消息）
    destroy();
    const c = ctx || {};
    if (typeof c.getState === 'function') getState = c.getState;
    if (typeof c.getFb === 'function') getFb = c.getFb;
    if (typeof c.getSeat === 'function') getSeat = c.getSeat;
    if (typeof c.getViewpoint === 'function') getViewpoint = c.getViewpoint;
    if (typeof c.ensureBoard === 'function') ensureBoard = c.ensureBoard;
    if (typeof c.renderPlayerBars === 'function') renderPlayerBars = c.renderPlayerBars;
    if (typeof c.clearSelection === 'function') clearSelection = c.clearSelection;

    teardown.push(api.on('demo_legal', (d) => {
      const curKey = demoLegalKey(d.index);
      const reqKey = demoLegalReqKeys[d.index];
      delete demoLegalReqKeys[d.index];
      // 请求发出后推演谱可能已经变化（新分支/撤销），旧响应不能写进新谱的缓存
      if (reqKey && reqKey !== curKey) return;
      const key = reqKey || curKey;
      demoLegalCache[key] = d.legalTargetsBySq;
      const fb = getFb();
      if (fb && reviewActive && demoCursor === d.index) {
        fb.setLegalTargets(d.legalTargetsBySq);
        fb.render();
      }
    }));

    // DOM 监听统一经 bind() 登记（unmount/destroy 一并解绑，双保险）
    const bind = (el, fn) => {
      if (!el) return;
      el.addEventListener('click', fn);
      teardown.push(() => el.removeEventListener('click', fn));
    };
    bind($('btnDemoClaim'), () => {
      $('banner')?.classList.remove('show');
      api.send({ type: 'demo_claim' });
    });
    bind($('btnDemoTransfer'), () => api.send({ type: 'demo_transfer' }));
    bind($('btnDemoUndo'), () => api.send({ type: 'demo_undo' }));
    bind($('btnDemoClear'), () => { if (confirm('清空全部推演手，回到本谱终局局面？')) api.send({ type: 'demo_reset' }); });
    bind($('btnDemoLatest'), () => { demoCursor = demoEdge(); applyDemoMode(); updateDemoUI(); });
    bind($('btnFreeMode'), () => {
      if (!getFb()) return;
      freeMode = !freeMode;
      if (freeMode) {
        demoCursor = Math.min(demoCursor, demoEdge());
        applyDemoMode();
        toast('自由摆棋开启：任意移动/吃子/双击升变（本地草稿，不入谱不同步）');
      } else {
        demoCursor = demoEdge();
        applyDemoMode();
        toast('已退出自由摆棋，回到推演谱最新一手');
      }
      updateDemoUI();
    });

    teardown.push(api.on('demo_state', (d) => {
      if (!reviewActive) {
        const state = getState();
        if (state && state.status === 'FINISHED' && state.result) enterDemo(state);
        return;
      }
      // 光标自动跟随：之前在最新一手 → 跟进新一手；浏览历史则停留（可点「回到最新」）
      const prevEdge = demoEdge();
      demoInfo = d;
      demoLegalCache = {};
      demoLegalReqKeys = {};
      if (demoCursor >= prevEdge || demoCursor > demoEdge()) demoCursor = demoEdge();
      applyDemoMode();
      renderDemoMoveList();
      updateDemoUI();
    }));
  }

  /**
   * SPA 生命周期（2026-10-09）：`play.unmount` 调用——退订 WS（demo_legal / demo_state）、
   * 解绑演示栏按钮，并把感想战状态（推演谱 / 光标 / 自由摆棋 / 缓存 / 注入回调）全部复位，
   * 保证下次进对局页是干净的初始态。
   */
  function destroy() {
    teardown.forEach((fn) => { try { fn(); } catch (_) {} });
    teardown = [];
    reviewActive = false;
    demoInfo = null;
    demoCursor = 0;
    originalPositions = null;
    pendingDemoPromo = null;
    freeMode = false;
    demoLegalCache = {};
    demoLegalReqKeys = {};
    // 注入回调复位为安全默认值（避免 destroy 后仍摸到旧页面的 DOM / 闭包）
    getState = function () { return null; };
    getFb = function () { return null; };
    getSeat = function () { return { mySeat: null, isPlayer: false }; };
    getViewpoint = function () { return 'b'; };
    ensureBoard = function () {};
    renderPlayerBars = function () {};
    clearSelection = function () {};
  }

  window.PlayDemo = {
    init,
    destroy,                                       // SPA：play.unmount 调（清订阅/监听/状态）
    isActive: function () { return reviewActive; },
    enter: enterDemo,
    exit: exitDemo,
    applyMode: applyDemoMode,
    updateUI: updateDemoUI,
    renderMoveList: renderDemoMoveList,
    sendMove,                                        // 棋盘 onMove（带光标 index）
    getCursor: function () { return demoCursor; },
    setPendingPromo: function (v) { pendingDemoPromo = v; },
    takePendingPromo: function () { const v = pendingDemoPromo; pendingDemoPromo = null; return v; },
  };
})();
