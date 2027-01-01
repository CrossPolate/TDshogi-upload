/**
 * play-views.js — 对局页**视图层**：把 state 画到 DOM 上（渲染 + 横幅 + 持驹 + 棋谱 + 举报弹层）
 *
 * §M5（2026-09-28）：从 `public/js/play.js`（原 748 行）整段搬出，逻辑一字未改，
 * 只做两处机械变换：① 整体左移 2 格缩进；② 读到 play.js 闭包里**可变变量**的地方
 * （state / mySeat / isPlayer / fb / spectatorViewpoint）改成读注入的 `ctx` 属性。
 *
 * ⚠️ 为什么 `ctx` 的属性必须是 **getter**：这些都是 `let`，会在对局过程中被重新赋值
 * （换座位、切视角、切自由摆棋）。若在 make() 时按值捕获，视图层就会永远看到初始值
 * （症状：切了视角棋盘不跟着翻）。
 *
 * 装配见 `play.js`：`const views = window.PlayViews.make({ ctx, ... });`
 * SPA 迁移（2026-10-09）：本文件**绝不自启**——`make()` 由 `play.js` 的 mount 调用，
 * 每次装配把自己的 WS 订阅 / DOM 监听 / setTimeout 记入内部 teardown，由返回对象的
 * `destroy()` 全清（play.unmount 调）。`location.href` 跳页一律改经 `Router.navigate`
 * （btnLeave 的跳转改为调用注入的 `deps.leaveGame()`，与 View 的 confirmLeave 离开守卫协同）。
 * ⚠️ 本文件必须在 `play.js` **之前**加载（`play.js` 装配时会检查，缺失即抛错）。
 */
(function (global) {
  'use strict';

  function make(deps) {
    const ctx = deps.ctx;
    const $ = deps.$;
    const TIME_CONTROLS = deps.TIME_CONTROLS;
    const api = deps.api;
    const ensureBoard = deps.ensureBoard;
    const guest = deps.guest;
    const toast = deps.toast;
    // 「退出对局」按钮的跳转（确认 + 发 leave + 路由）统一由 play.js 注入——
    // 它还要置 confirmLeave 放行标志，避免离开守卫二次弹确认。
    const leaveGame = typeof deps.leaveGame === 'function'
      ? deps.leaveGame
      : () => { global.Router.navigate('lobby.html'); };

    // SPA：本次装配的副作用句柄（api.on 退订函数 + DOM 解绑 + clearTimeout）
    const teardown = [];
    const bind = (el, ev, fn) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      teardown.push(() => el.removeEventListener(ev, fn));
    };

function currentViewpoint() {
  return ctx.isPlayer ? (ctx.mySeat === 'w' ? 'w' : 'b') : ctx.spectatorViewpoint;
}

/**
 * §R5 观战信息增强：玩家栏副标题 —— 等级 / ELO / 称号。
 * 只对确实存在的值做拼接，避免出现 "Lv.undefined" 这种占位。
 */
function playerMeta(p) {
  if (!p) return '';
  const parts = [];
  if (p.rank && p.rank.label) parts.push(String(p.rank.label));
  if (p.level != null) parts.push(`Lv.${p.level}`);
  if (p.rating != null) parts.push(`ELO ${p.rating}`);
  const meta = parts.join(' · ');
  return p.title ? `${meta} · ${p.title}` : meta;
}

/**
 * 玩家栏渲染（名字 / ELO / 悬停信息卡所需的 data-player-id）。
 *
 * ⚠️ 必须独立成函数：终局时 `api.on('state')` 走的是 `enterDemo(state); return;`
 * ——**跳过了 render()**。此前玩家栏只写在 render() 里，于是「重进到一个已结束的房间」
 * 的人（首个 state 就是 FINISHED）玩家栏从未被渲染：显示占位符，且双方
 * `data-player-id` 为空导致悬停信息卡失效。
 * 这正是「退出再进来后看不到双方 id」的根因，重进者才中招、一直在页面上的人不受影响。
 */
function renderPlayerBars(st) {
  const players = st.players || {};
  const viewpoint = currentViewpoint();
  // 视角布局：上方=对面，下方=自己
  const oppSeat = viewpoint === 'b' ? 'w' : 'b';
  const mySeatX = viewpoint === 'b' ? 'b' : 'w';

  // 上方（对面）玩家栏
  const opp = players[oppSeat];
  const oppDisconnected = opp && opp.connected === false && st.status === 'PLAYING';
  $('topName').textContent = (opp && opp.name) || (oppSeat === 'b' ? '先手' : '後手');
  $('topName').setAttribute('data-player-id', (opp && opp.id) || ''); // 悬停信息卡
  if ($('topSeat')) $('topSeat').textContent = oppSeat === 'b' ? '先手' : '後手';
  // 断线文案按“谁在看”和“是不是赛事局”区分：
  //  - 观战者不会“获胜”（此前直接显示“判你获胜”）；
  //  - 赛事局按设计不断线判负（服务端直接跳过宽限计时），不能承诺 60 秒判胜。
  let disconnectText = '';
  if (oppDisconnected) {
    if (st.roomType === 'tournament') disconnectText = '⚠️ 断线 · 赛事局不判负，等待重连…';
    else if (!ctx.isPlayer) disconnectText = '⚠️ 选手断线 · 等待重连…';
    else disconnectText = '⚠️ 断线 · 60秒内未重连将判你获胜';
  }
  $('topRating').textContent = oppDisconnected ? disconnectText : (opp ? playerMeta(opp) : '');
  $('topPlayerBar').classList.toggle('disconnected', !!oppDisconnected);
  $('topPlayerBar').classList.toggle('active', st.turn === oppSeat && !oppDisconnected);
  // 头像（2026-09-20）：来自 state.players[].avatar（服务端按 playerId 查会话）
  // ⚠️ 2026-10-07：支持图片头像（道具上传的 /uploads/...）
  const setAv = (id, avatar, name) => {
    const node = $(id);
    if (!node) return;
    if (window.UI && window.UI.setAvatarContent) window.UI.setAvatarContent(node, avatar, name);
    else node.textContent = window.UI.avatarGlyph(avatar, name);
  };
  setAv('topAvatar', opp && opp.avatar, (opp && opp.name) || '');

  // 下方玩家栏：
  //  - 对局者：名字可优先用本地账号名（hello 会同步，服务端是权威）；
  //  - 观战者：**必须完全按该座位的选手渲染**。此前名字取观众自己的 guest，
  //    ID/段位/头像却取座位选手 → 出现“观众的名字 + 选手的资料”这种混拼。
  const me = players[mySeatX];
  const myName = ctx.isPlayer
    ? ((guest && guest.name) || (me && me.name) || (mySeatX === 'b' ? '先手' : '後手'))
    : ((me && me.name) || (mySeatX === 'b' ? '先手' : '後手'));
  $('bottomName').textContent = myName;
  $('bottomName').setAttribute('data-player-id', (me && me.id) || '');
  if ($('bottomSeat')) $('bottomSeat').textContent = mySeatX === 'b' ? '先手' : '後手';
  $('bottomRating').textContent = me ? playerMeta(me) : '';
  $('bottomPlayerBar').classList.toggle('active', st.turn === mySeatX);
  // 头像同理：只有对局者才回退到本地头像，观战者不能用观众头像冒充选手
  const myAvatar = (me && me.avatar) || (ctx.isPlayer && guest ? guest.avatar : null);
  setAv('bottomAvatar', myAvatar, myName);

  // 角色：只读 character 元数据（名称 / 称号）写到棋手栏小字，不渲染立绘；
  // 头像与角色解耦（上方 setAv 只使用账号头像）。服务端尚未下发 character 时,
  // 对局者用本地装备角色作只读回退；观战者不臆测选手角色。
  const S = global.Stage;
  const A = global.Anime;
  if (S && typeof S.fillCharacter === 'function') {
    const localOn = S.charactersEnabled && S.charactersEnabled();
    const charFor = (p, seat) => {
      if (ctx.isPlayer && seat === ctx.mySeat && localOn && A) return A.activeChar();
      if (p && p.character) return p.character;
      if (!ctx.isPlayer || !localOn || !A) return null;
      return seat === ctx.mySeat ? A.activeChar() : A.opponentChar();
    };
    S.fillCharacter($('topChar'), charFor(opp, oppSeat));
    S.fillCharacter($('bottomChar'), charFor(me, mySeatX));
    // 宽屏两侧透明角色：左 = 先手（b），右 = 后手（w）。优先 state.players[seat].character.portrait，
    // 回退 sprite.value；无素材则隐藏该侧。绝不用角色图充当头像（头像见上方 setAv）。
    if (typeof S.setFlanks === 'function') {
      S.setFlanks($('playPage'), { b: charFor(players.b, 'b'), w: charFor(players.w, 'w') });
    }
  }
}

/**
 * 手机/平板端首次拿到局面后，把对局区对齐到导航下方（PLAN §S2）。
 *
 * 2026-10-22：原先直接把棋盘 `block:'center'`，结果把房间码和「退出对局」滚到屏幕外
 * （顶部只剩半截按钮）。现在对齐**房间栏顶部**并留出 sticky 导航高度：房间信息、
 * 玩家栏、棋盘在 375×812 上全部完整可见，短屏也只是把上方空白滚掉。
 * 只用一次（后续走子不应打断用户正在看的内容），宽屏不执行。
 */
let boardScrolled = false;
function scrollBoardIntoViewOnce() {
  if (boardScrolled) return;
  boardScrolled = true;
  if (window.innerWidth > 900) return;
  // 屏幕矮的手机放不下房间信息栏：横屏直接对齐棋盘，竖屏从对手玩家栏开始，双方棋钟都留在屏内
  const { innerWidth: vw, innerHeight: vh } = window;
  let id = 'roomTop';
  if (vh <= 520 && vw > vh) id = 'boardContainer';
  else if (vw <= 640) id = 'topPlayerBar';
  const el = $(id) || $('boardContainer');
  if (!el) return;
  const t = setTimeout(() => {
    try { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (_) {}
  }, 80);
  teardown.push(() => clearTimeout(t)); // SPA：切页清掉未触发的滚动
}

function render(state) {
  const viewpoint = currentViewpoint();
  // 联机状态（context 缺省 = 在线：兼容旧的/最小装配，如测试 mock ctx）
  const online = ctx.online !== false;
  const busy = !!ctx.movePending || !!ctx.actionPending;
  const promoOpen = !!ctx.promotePending;
  renderPlayerBars(state);

  // 房间信息 + 时间控制
  const tcName = TIME_CONTROLS[state.timeControl] ? TIME_CONTROLS[state.timeControl].name : '';
  $('roomCodeLabel').textContent = state.code ? `房间 ${state.code}` : '对局';
  if (tcName) $('roomCodeLabel').textContent += ` · ${tcName}`;
  // 駒落ち（让子）：**必须显眼**——让子局的先手是"上手"（少棋子的那一方，即房主），
  // 与平手局相反；不提示的话，玩家会以为"对手凭什么先走"或盘面少了棋子是程序出错。
  if (state.handicapLabel) {
    $('roomCodeLabel').textContent += ` · ${state.handicapLabel}（上手先手 · 不计 ELO）`;
  }

  // 观战标识
  const spectator = !ctx.isPlayer;
  $('spectatorTag').style.display = spectator ? 'inline' : 'none';
  // 认输只在“自己是选手 + 对局进行中”时存在。终局后仍亮着会让用户以为还能操作
  //（服务端会拒绝，但按钮本身是错误暗示）。
  const canResign = !spectator && ctx.isPlayer && state.status === 'PLAYING';
  $('btnResign').style.display = canResign ? 'inline' : 'none';
  $('btnResign').disabled = !online || busy;
  // 退出按钮随身份/赛制变化：观战者是“退出观战”，赛事局离开不判负，普通局判负。
  const leaveBtn = $('btnLeave');
  if (leaveBtn) {
    leaveBtn.textContent = spectator ? '退出观战' : '退出对局';
    leaveBtn.title = spectator
      ? '退出观战并返回大厅'
      : state.roomType === 'tournament'
        ? '离开对局页（赛事局不判负，可稍后回来；棋钟继续走）'
        : '退出对局（普通对局判负）并返回大厅';
  }
  // 入玉宣言（§P1 R-d）：**只在服务端判定「可宣言」时亮出按钮**。
  // 规则只实现一处（`game.canDeclareNyugyoku`），前端不自己算点数；
  // 条件不满足 → 按钮不存在 → 不存在「误点被判反则负」的风险。
  const declareBtn = $('btnDeclare');
  if (declareBtn) {
    const d = state.canDeclare;
    // ⚠️ 2026-10-02 体验修复：canDeclare 按「当前手番方」算，必须再校验「是不是我」——
    // 否则对手回合/对手满足条件时，我方屏幕也会亮出按钮，一点即报错（看得见用不了的假按钮）。
    const canDecl = !spectator && ctx.isPlayer && state.status === 'PLAYING'
      && ctx.mySeat === state.turn && online && !busy && !!(d && d.ok);
    declareBtn.style.display = canDecl ? 'inline' : 'none';
    declareBtn.disabled = !online || busy;
    if (canDecl) {
      declareBtn.title = `入玉宣言（当前 ${d.points} 点 · 敌阵内 ${d.count} 枚）→ 宣言方获胜`;
    }
  }
  // 举报（2026-09-20）：观战者没有"对手"，不给按钮；对局者任何时候都能举报
  //（对局结束后仍可能要举报——比如对面半路挂机/辱骂）
  const reportBtn = $('btnReport');
  if (reportBtn) {
    reportBtn.style.display = spectator ? 'none' : 'inline';
    if (spectator) $('reportPanel').style.display = 'none';
  }
  // §R1：视角切换按钮仅观战者可见，文字反映当前视角
  const vpBtn = $('btnViewpoint');
  if (vpBtn) {
    vpBtn.style.display = spectator ? 'inline' : 'none';
    vpBtn.textContent = viewpoint === 'b' ? '🔄 视角·先手' : '🔄 视角·後手';
  }

  // 棋钟初始 + 读秒（PLAN §M5：逻辑已抽到 play-clock.js）
  window.PlayClock.syncFromState(state);

  // 感想战中：棋盘由推演谱渲染（state 推送仅更新横幅/时钟等周边）
  // §M5：感想战逻辑已抽到 play-demo.js
  if (window.PlayDemo.isActive() && ctx.fb) {
    ctx.fb.setViewpoint(viewpoint); // §R1：观战者在感想战中也能切视角
    if (state.status === 'FINISHED') { window.PlayDemo.applyMode(); }
    window.PlayDemo.updateUI();
    // ⚠️ 2026-10-02 体验修复：终局必须显示胜负横幅——此分支此前直接 return，
    // 把下面的 showResult 吞掉了，导致「进入感想战」后看不到正式结果。
    if (state.result) {
      showResult(state);
      const isTournament = state.roomType === 'tournament';
      $('btnRematch').style.display = (ctx.isPlayer && !isTournament) ? 'inline' : 'none';
      $('bannerRematch').style.display = (ctx.isPlayer && !isTournament) ? 'inline' : 'none';
    }
    refreshActionGuards();
    return;
  }

  // 棋盘渲染与交互统一交给 FreeBoard 组件（PLAN §G v6）
  ensureBoard(viewpoint);
  ctx.fb.setViewpoint(viewpoint); // §R1：切换观战视角（内部同视角则空转）
  ctx.fb.setModel({ board: state.board, hands: state.hands }, state.lastMove);
  // §J2：王手格此前作为第三个参数传给 setModel 被丢弃，改用专门的 setCheck
  ctx.fb.setCheck(state.check ? [findKingSq(state, state.turn)] : []);
  ctx.fb.setLegalTargets(state.legalTargetsBySq || {});
  ctx.fb.setTurn(state.turn); // 手番方持驹才可点选（打子符号与颜色无关，防误选对手驹台）
  // 断线 / 在途走子 / 在途动作 / 升变弹层期间一律不可操作：
  // 服务端 state 是权威，在途期间再点只会发出被拒的第二手或旧局面走法。
  const canMove = ctx.isPlayer && state.status === 'PLAYING' && ctx.mySeat === state.turn
    && online && !busy && !promoOpen;
  ctx.fb.setInteractive(canMove);
  ctx.fb.render();
  renderMoveList(state);
  // 观众列表：进场时用 state 快照初始化（此前只有 spectator_update 才渲染，
  // 导致刚进入的观战者一直看到"暂无观众"，直到有人进出才更新）
  // §M5：渲染实现已抽到 play-chat.js
  if (state.spectators) window.PlayChat.renderSpectators(state.spectators);

  // 胜负横幅
  if (state.result) {
    showResult(state);
    const isTournament = state.roomType === 'tournament';
    $('btnRematch').style.display = (ctx.isPlayer && !isTournament) ? 'inline' : 'none';
    $('bannerRematch').style.display = (ctx.isPlayer && !isTournament) ? 'inline' : 'none';  // 观战者/赛事局不可点再来一局
  } else {
    resultShown = false;
    $('banner').classList.remove('show');
    $('btnRematch').style.display = 'none';
  }
  refreshActionGuards();
}

function findKingSq(st, color) {
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      const cell = st.board[r][c];
      if (cell && cell.piece && cell.color === color && (cell.piece === '玉' || cell.piece === '王')) {
        return cell.sq;
      }
    }
  }
  return null;
}

function renderMoveList(st) {
  const el = $('moveList');
  const moves = st.moves || [];
  const kif = st.movesKif || [];
  if (!moves.length) {
    el.innerHTML = '<div class="stage-moves-empty">尚未走子</div>';
    return;
  }
  // 每手耗时（KIF 消費時間/累計時間样式）
  const times = st.moveTimes || [];
  let cum = 0;
  const fmt = (sec) => Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  el.innerHTML = moves.map((m, i) => {
    const player = i % 2 === 0 ? '▲' : '△';
    const label = kif[i] || m;
    const spent = Number(times[i]) || 0;
    cum += spent;
    const timeTxt = (spent || cum) ? ' <span style="color:var(--text-dim);font-size:11px;">(' + fmt(spent) + '/' + fmt(cum) + ')</span>' : '';
    // ⚠️ 2026-10-02 审查 P3：走子文本做防御性转义（同 play-demo.js 用 escHtml）——
    // 来源虽为服务端生成，仍应转义，避免将来引入用户可控内容时成为 XSS 面。
    // ⚠️ 2026-10-10 修复：原写法 `typeof esc === 'function' ? esc(label) : String(label)`
    // 里的 `esc` **从未定义**——typeof 守卫让它静默走 fallback，等于"声称转义、实际没转义"
    // （防御完全空转）。改为调用真实存在的 `UI.esc`。
    const escFn = (global.UI && global.UI.esc) || ((x) => String(x));
    const safeLabel = escFn(label);
    return `<div class="move-row stage-move"><span class="no">${i + 1}</span><span>${player} ${safeLabel}${timeTxt}</span></div>`;
  }).join('');
  el.scrollTop = el.scrollHeight;
}
function reportTarget() {
  if (!ctx.state || !ctx.state.players) return null;
  // ⚠️ 用 `currentViewpoint()` 而不是直接读 `viewpoint`——后者只是各渲染函数里的**局部**常量，
  // 在模块作用域读会直接 ReferenceError（本文件里 91/139/306 行都是各自声明的）。
  const oppSeat = currentViewpoint() === 'b' ? 'w' : 'b';
  const opp = ctx.state.players[oppSeat];
  return opp && opp.id ? opp : null;
}

function renderReportCategories(list) {
  const sel = $('reportCategory');
  if (!sel || !list || !list.length || sel.options.length) return; // 幂等：已填过就不再填
  sel.innerHTML = list.map((c) => `<option value="${window.UI.esc(c.id)}">${window.UI.esc(c.label)}</option>`).join('');
}

teardown.push(api.on('hello', (d) => { if (d) renderReportCategories(d.reportCategories); }));
// SPA：hello 可能在本页挂载前就已到达 → 先用 API 缓存的类别填充，避免下拉框为空
if (api.reportCategories) renderReportCategories(api.reportCategories);

if ($('btnReport')) {
  bind($('btnReport'), 'click', () => {
    const p = $('reportPanel');
    const show = p.style.display === 'none';
    p.style.display = show ? '' : 'none';
    // 按钮在顶部交互栏、表单在右侧「操作」卡里（2026-09-20 移动）——
    // 不滚过去的话，点完看着像"没反应"（尤其手机窄屏，表单在屏幕外）
    if (show) { try { p.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) {} }
  });
  bind($('btnReportCancel'), 'click', () => { $('reportPanel').style.display = 'none'; });
  bind($('btnReportSubmit'), 'click', () => {
    const t = reportTarget();
    if (!t) return toast('找不到可举报的对手');
    const category = $('reportCategory').value;
    if (!category) return toast('举报类别尚未加载，请稍后再试');
    const payload = {
      type: 'report',
      data: {
        targetId: t.id,
        targetName: t.name,
        category,
        detail: $('reportDetail').value,
        context: { roomId: (ctx.state && ctx.state.roomId) || null },
      },
    };
    // 举报是用户动作：离线时不塞进队列（否则可能很久以后才补发），明确告知未发送
    const sent = typeof api.trySend === 'function'
      ? api.trySend(payload)
      : (api.send(payload), true);
    if (!sent) return toast('当前未连接服务器，操作未发送，请稍后重试');
  });
  teardown.push(api.on('reported', () => {
    toast('举报已提交，管理员会尽快处理');
    $('reportPanel').style.display = 'none';
    $('reportDetail').value = '';
  }));
}

// 「再来一局」：双方同意才重开。请求方此前无任何回执（服务端只通知对手），
// 玩家会以为没反应而连点——这里本地即时给「已请求，等待对方同意」并禁用按钮。
// 服务端没有“拒绝/超时”事件，所以必须本地兜底复位，否则对方一直不点就永远禁用。
let rematchRequested = false;
let rematchTimer = null;
function resetRematch() {
  rematchRequested = false;
  if (rematchTimer) { clearTimeout(rematchTimer); rematchTimer = null; }
  refreshActionGuards();
}

/** 当前是否允许发起动作（ctx.online 缺省视为在线，兼容最小装配/旧测试） */
function isOnline() {
  if (ctx.online === false) return false;
  if (api && typeof api.isConnected === 'function') return api.isConnected();
  return true;
}

/**
 * 统一刷新「动作按钮是否可点」：
 * - 断线 → 认输/宣言/再来一局/举报提交全部禁用（连接恢复的 state 会重绘并解禁）；
 * - 在途走子或动作 → 禁用以防重复提交；
 * - 再来一局已请求 → 两个入口一起禁用（与 requestRematch 的锁一致）。
 * 由 render() 与 play.js 的连接/在途状态变化调用。
 */
function refreshActionGuards() {
  if (!ctx || !ctx.state) return;
  const online = isOnline();
  const busy = !!ctx.movePending || !!ctx.actionPending;
  const resign = $('btnResign');
  if (resign) resign.disabled = !online || busy;
  const declare = $('btnDeclare');
  if (declare) declare.disabled = !online || busy;
  ['btnRematch', 'bannerRematch'].forEach((id) => {
    const b = $(id);
    if (b) b.disabled = !online || rematchRequested;
  });
  const rep = $('btnReportSubmit');
  if (rep) rep.disabled = !online;
  // 棋盘下方统一操作区：只有存在可用主操作时才显示（观战中 / 赛事终局不占位）
  const dock = $('stageDock');
  if (dock) {
    const anyVisible = ['btnResign', 'btnDeclare', 'btnRematch'].some((id) => {
      const b = $(id);
      return !!(b && b.style.display !== 'none' && !b.hidden);
    });
    dock.hidden = !anyVisible;
  }
}
function requestRematch() {
  if (rematchRequested) return;
  if (!isOnline()) {
    toast('当前未连接服务器，操作未发送，请稍后重试');
    return;
  }
  // 不放进 api.send 离线队列：重连后补发“再来一局”可能与新对局/旧终局错位
  const sent = typeof api.trySend === 'function'
    ? api.trySend({ type: 'rematch' })
    : (api.send({ type: 'rematch' }), true);
  if (!sent) {
    toast('网络刚刚中断，操作未发送，请稍后重试');
    return;
  }
  rematchRequested = true;
  toast('已请求再来一局，等待对方同意…');
  // 两个入口共用同一状态（终局横幅 + 侧栏），避免一个禁用另一个还能点
  refreshActionGuards();
  rematchTimer = setTimeout(() => {
    resetRematch();
    toast('对手暂未响应，可稍后重试');
  }, 30000);
}
bind($('btnRematch'), 'click', () => requestRematch());
bind($('bannerRematch'), 'click', () => {
  requestRematch();
  $('banner').classList.remove('show');
});
teardown.push(api.on('game_start', () => resetRematch())); // 对局重开 → 复位
// 请求失败（不在对局中 / 赛事局 / 对局未结束）时服务端回 error，按钮必须恢复可点
teardown.push(api.on('error', () => { if (rematchRequested) resetRematch(); }));
// 断线时“等待对方同意”的状态无法确认：复位本地锁，重连后允许重试（服务端对重复请求幂等）
teardown.push(api.on('close', () => { if (rematchRequested) resetRematch(); }));
bind($('btnLeave'), 'click', () => leaveGame());
// §R1：观战视角切换（先手 ⇄ 后手）。仅观战者可用——对局者固定自己视角。
bind($('btnViewpoint'), 'click', () => {
  if (ctx.isPlayer) return;
  ctx.spectatorViewpoint = ctx.spectatorViewpoint === 'b' ? 'w' : 'b';
  if (ctx.state) render(ctx.state);
  else if (ctx.fb) ctx.fb.setViewpoint(ctx.spectatorViewpoint);
});

let resultShown = false;
function showResult(st) {
  if (resultShown) return;
  resultShown = true;
  const names = st.players || {};
  const bName = (names.b && names.b.name) || '先手';
  const wName = (names.w && names.w.name) || '後手';
  const winnerName = st.result === 'b' ? bName : st.result === 'w' ? wName : null;
  const loserName = st.result === 'b' ? wName : st.result === 'w' ? bName : null;
  // ⚠️ 2026-10-02 体验修复：统一中文 + 让「和棋」有明确注解，胜负方口径一致。
  let text;
  if (st.result === '-') {
    text = `和棋（${st.resultDetail || '和棋'}）`;
  } else if (!winnerName) {
    text = '对局结束';
  } else if (st.resultDetail === '投了') {
    text = `${loserName} 投了 · ${winnerName} 胜`;
  } else if (st.resultDetail === '接続切断') {
    text = `${loserName} 掉线 · ${winnerName} 胜`;
  } else if (st.resultDetail === '時間切れ') {
    text = `${winnerName} 胜（对手超时）`;
  } else if (st.resultDetail === '詰み') {
    text = `${winnerName} 胜（将死）`;
  } else if (st.resultDetail === '入玉宣言') {
    text = `${winnerName} 胜（入玉宣言）`;
  } else {
    text = `${winnerName} 胜`;
  }
  $('bannerText').textContent = text;
  $('banner').classList.add('show');
}

    return {
      boardScrolled,
      currentViewpoint,
      findKingSq,
      playerMeta,
      render,
      renderMoveList,
      renderPlayerBars,
      renderReportCategories,
      reportTarget,
      refreshActionGuards,
      resetRematch,
      scrollBoardIntoViewOnce,
      showResult,
      /** SPA：play.unmount 调用——退订 hello/reported/game_start、解绑全部按钮监听、清未触发滚动 */
      destroy() {
        teardown.forEach((fn) => { try { fn(); } catch (_) {} });
        teardown.length = 0;
        resetRematch();
        // ⚠️ boardScrolled 是模块级变量，SPA 下不会随 View 重建而复位。
        // 不复位的话，本次会话进过一次对局后，之后所有手机端对局都不会再自动滚到棋盘。
        boardScrolled = false;
      },
    };
  }

  global.PlayViews = { make };
})(typeof window !== 'undefined' ? window : globalThis);
