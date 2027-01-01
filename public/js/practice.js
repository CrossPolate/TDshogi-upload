/**
 * practice.js — 同屏双人练习棋盘（View: `practice`，路由 `/practice` 与 `/practice.html`）
 *
 * 定位：没有对手时两个人共用一块屏幕，按标准将棋规则轮流走子；也可切到「挑战本地 AI」，
 * 由本机 Web Worker 中的 Fairy-Stockfish WASM 选点（不计分）。与在线评级**完全隔离**：
 *   - 不登录、不建房间、不匹配、不记战绩、不计分、不存棋谱；AI 只在浏览器本机运行；
 *   - 走法全部交给服务端规则引擎（`src/game.js`）判定：`POST /api/practice/state`
 *     重演着法返回局面 + 当前手番的合法落点；`POST /api/practice/move` 提交一手。
 *   - 服务端无持久状态：客户端持有服务端返回的着法序列 `moves` 与各步局面快照；
 *     悔棋/重开直接切回上一份**服务端快照**，不重放、不请求服务端（下一手再把短序列
 *     交给服务端校验）。页面刷新即重新开始。
 *
 * 复用前端棋盘栈：`ShogiBoard`（渲染 + 视角翻转 + 走子动效）与 `FreeBoard`
 * （点选/拖拽/键盘、持驹打入、升变二选一回调、王手/上一步高亮）。本文件只负责：
 * 页面结构、拉取/提交、悔棋/重开/翻转、终局提示与着法记录。
 *
 * 纯展示逻辑（`describeResult` / `moveRows` / `Practice.View`）挂在 `window.Practice`，
 * 页面 View 注册为 `window.Views.practice`。
 */
(function (global) {
  'use strict';

  const API_BASE = '/api/practice';

  /** 单次请求超时（毫秒）：服务端正常远低于此值；无回应时中止请求并给出可重试提示 */
  const REQUEST_TIMEOUT_MS = 10000;

  /** 手番/胜负方名称（固定原文，动态生成后经 I18N.t 查词典） */
  const SIDE_LABEL = { b: '先手', w: '后手' };

  /**
   * 服务端 `resultDetail`（沿用正式对局的中文/日文规则名）→ 练习页展示用中文。
   * 未知值原样显示，避免新增终局类型时静默丢信息。
   */
  const RESULT_DETAIL_LABEL = {
    '詰み': '将死',
    '困毙': '困毙',
    '千日手': '千日手',
    '連続王手の千日手': '连续王手千日手',
    '入玉宣言': '入玉宣言',
    '投了': '认输',
  };

  /** 动态文案查词典（I18N 未加载时原样返回，保证页面可用） */
  function tr(text, vars) {
    try {
      if (global.I18N && typeof global.I18N.t === 'function') return global.I18N.t(text, vars);
    } catch (_) { /* 翻译失败不影响练习 */ }
    if (!vars) return text;
    return String(text).replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : String(vars[k])));
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  /**
   * 把服务端 state 的结果字段翻成展示文案（纯函数）。
   *  - `result: 'b'|'w'` → `先手胜` / `后手胜`，副标题为终局方式（将死 / 困毙 / …）
   *  - `result: '-'`（千日手等和棋）→ `和棋`
   *  - 未结束 → null
   * @returns {{result:string, title:string, detail:string}|null}
   */
  function describeResult(state) {
    if (!state || !state.result) return null;
    let title;
    if (state.result === '-') title = tr('和棋');
    else if (state.result === 'b') title = tr('先手胜');
    else if (state.result === 'w') title = tr('后手胜');
    else title = tr('对局结束');
    const rawDetail = state.resultDetail || '';
    const detail = rawDetail ? tr(RESULT_DETAIL_LABEL[rawDetail] || rawDetail) : '';
    return { result: state.result, title, detail };
  }

  /** 着法记录行（纯函数）：每手编号按回合递增，先手为奇数手、后手为偶数手 */
  function moveRows(state) {
    const moves = state && Array.isArray(state.moves) ? state.moves : [];
    return moves.map((usi, index) => ({
      ply: index + 1,
      no: Math.floor(index / 2) + 1,
      side: index % 2 === 0 ? 'b' : 'w',
      usi,
    }));
  }

  /** 着法记录 HTML（纯函数；USI 已由服务端正则校验，仍做转义兜底） */
  function movesHtml(state) {
    const rows = moveRows(state);
    if (!rows.length) return '<li class="practice-moves-empty stage-moves-empty">尚未走子</li>';
    return rows.map((row) => '<li class="practice-move stage-move" data-ply="' + row.ply + '" data-side="' + row.side + '">'
      + '<span class="practice-move-no">' + row.no + '.</span>'
      + '<span class="practice-move-side">' + escapeHtml(tr(SIDE_LABEL[row.side])) + '</span>'
      + '<span class="practice-move-usi">' + escapeHtml(row.usi) + '</span>'
      + '</li>').join('');
  }

  // ==================================================================
  // View：practice
  // ==================================================================
  const View = {
    title: '练习棋盘 · TDShogi',

    render() {
      const S = global.Stage;
      const topHand = S.handRow({ id: 'practiceTopHand', piecesId: 'practiceTopHandPieces', label: '持驹' });
      const bottomHand = S.handRow({ id: 'practiceBottomHand', piecesId: 'practiceBottomHandPieces', label: '持驹' });
      return `
  <main class="container stage-page practice-page" id="practicePage" data-stage-mode="practice">
    ${S.head({
      mode: 'practice',
      title: '练习棋盘',
      subtitle: '双人同屏或本地 AI 对弈 · 不登录、不记战绩、不计分',
      extra: '<div class="practice-turn" id="practiceTurn" role="status" aria-live="polite" data-turn="">正在准备棋盘…</div>',
    })}
    <div class="stage-layout">
      <div class="stage-main">
        ${S.scene({
          id: 'practiceStage', className: 'practice-stage', viewpoint: 'b',
          topPlayer: S.playerBar({
            id: 'practiceTop', position: 'top', color: 'w', labelId: 'practiceTopLabel', name: false,
            roleId: 'practiceTopRole', characterId: 'practiceTopChar', seatGlyph: '△', ariaLabel: '上方玩家',
          }),
          board: S.boardArea({
            className: 'practice-board-area', topHand, boardId: 'practiceBoard', boardClass: 'practice-board', bottomHand,
          }),
          bottomPlayer: S.playerBar({
            id: 'practiceBottom', position: 'bottom', color: 'b', labelId: 'practiceBottomLabel', name: false,
            roleId: 'practiceBottomRole', characterId: 'practiceBottomChar', seatGlyph: '▲', ariaLabel: '下方玩家',
          }),
        })}
        ${S.dock(`
          <div class="practice-modes" role="group" aria-label="练习模式">
            <button class="btn btn-ghost btn-sm practice-mode-btn active" data-practice-mode="duo" type="button" aria-pressed="true">双人同屏</button>
            <button class="btn btn-ghost btn-sm practice-mode-btn" data-practice-mode="ai" type="button" aria-pressed="false">挑战本地 AI</button>
          </div>
          <div class="practice-ai-bar" id="practiceAiBar" hidden>
            <label class="practice-ai-field" for="practiceAiLevel">难度
              <select class="select practice-ai-select" id="practiceAiLevel">
                <option value="novice">入门</option>
                <option value="easy">初级</option>
                <option value="normal">中级</option>
                <option value="hard">高级</option>
              </select>
            </label>
            <label class="practice-ai-field" for="practiceAiSide">执子
              <select class="select practice-ai-select" id="practiceAiSide">
                <option value="b">先手</option>
                <option value="w">后手</option>
              </select>
            </label>
            <button class="btn btn-ghost btn-sm practice-btn" id="practiceHint" type="button" disabled>提示</button>
            <button class="btn btn-ghost btn-sm practice-btn practice-retry" id="practiceAiRetry" type="button" hidden>AI 重试</button>
            <span class="practice-ai-note">本地引擎 · 不计分</span>
          </div>
          <div class="stage-actions practice-controls" role="group" aria-label="练习操作">
            <button class="btn btn-ghost btn-sm practice-btn" id="practiceUndo" type="button" disabled>悔棋</button>
            <button class="btn btn-ghost btn-sm practice-btn" id="practiceRestart" type="button" disabled>重新开始</button>
            <button class="btn btn-ghost btn-sm practice-btn" id="practiceFlip" type="button" disabled aria-pressed="false">翻转棋盘</button>
          </div>
          <div class="practice-promote" id="practicePromote" role="group" aria-label="选择是否升变" hidden>
            <span class="practice-promote-text" id="practicePromoteText">这手可以升变，请选择：</span>
            <div class="practice-promote-actions">
              <button class="btn btn-primary btn-sm practice-btn" id="practicePromoteYes" type="button">升变</button>
              <button class="btn btn-ghost btn-sm practice-btn" id="practicePromoteNo" type="button">不升变</button>
              <button class="btn btn-ghost btn-sm practice-btn" id="practicePromoteCancel" type="button">取消</button>
            </div>
          </div>
          <div class="practice-result" id="practiceResult" role="alert" hidden>
            <strong class="practice-result-title" id="practiceResultTitle"></strong>
            <p class="practice-result-detail" id="practiceResultDetail"></p>
            <div class="practice-result-actions">
              <button class="btn btn-primary btn-sm practice-btn" id="practiceAgain" type="button">再来一局</button>
            </div>
          </div>
          <div class="practice-status-row stage-status">
            <div class="practice-status" id="practiceStatus" role="status" aria-live="polite">正在准备棋盘…</div>
            <button class="btn btn-ghost btn-sm practice-btn practice-retry" id="practiceRetry" type="button" hidden>重试加载</button>
          </div>
        `, { className: 'stage-dock--stack', ariaLabel: '练习操作' })}
      </div>
      <aside class="stage-side">
        ${S.recordPanel({
          title: '着法记录', titleId: 'practiceMovesTitle', level: 2, tag: 'ol', listId: 'practiceMoves',
          listClass: 'practice-moves', className: 'practice-record', labelledBy: 'practiceMovesTitle',
          headExtra: '<span class="stage-panel-hint">USI</span>',
        })}
        <p class="stage-note">双人同屏时双方轮流走子；切到「挑战本地 AI」后你只走自己的一方，可选入门到高级、点「提示」参考一步，悔棋会一次退回你和 AI 各一手。AI 只在本机浏览器运行，练习局不登录、不记战绩、不计分、不保存棋谱，不参与匹配和排名。</p>
      </aside>
    </div>
  </main>`;
    },

    mount() {
      this._teardown = [];
      const teardown = this._teardown;
      let alive = true;
      teardown.push(() => { alive = false; });

      const $ = (id) => document.getElementById(id);

      let state = null;              // 当前服务端局面快照
      let viewpoint = 'b';           // 当前视角方（翻转棋盘时切换）
      let board = null;              // ShogiBoard 实例
      let fb = null;                 // FreeBoard 实例
      let busy = false;              // 有异步工作在途：冻结棋盘；网络请求期间同时冻结操作，AI 作业可取消
      let pendingPromotion = null;   // { usiMove, usiPromote }
      let requestSeq = 0;            // 状态请求序号：旧响应不覆盖新状态
      const snapshots = new Map();   // moveCount → 服务端 state（悔棋/重开用）
      // ---- 本地 AI 陪练（practice-ai.js；全在本机浏览器运行，不写库/不计分） ----
      let practiceMode = 'duo';      // 'duo' 同屏双人 | 'ai' 挑战本地 AI
      let humanSide = 'b';           // AI 模式下玩家执子
      let aiEpoch = 0;               // 每次重开/悔棋/切模式递增，作废旧异步 AI 结果
      let aiTimer = null;
      let aiError = '';
      let aiRetryReady = false;
      let aiJob = null;              // 在途 AI 走子/提示作业 { epoch }；非空时 busy 可被悔棋/重开/切换取消
      let engineHost = null;
      const requestAborts = new Set(); // 在途网络请求的 AbortController，卸载时统一中止

      // ---------- 小工具 ----------
      function on(el, ev, fn) {
        if (!el || !el.addEventListener) return;
        el.addEventListener(ev, fn);
        teardown.push(() => { try { el.removeEventListener(ev, fn); } catch (_) { /* 忽略 */ } });
      }

      function aiSide() {
        return global.PracticeAI ? global.PracticeAI.other(humanSide) : (humanSide === 'b' ? 'w' : 'b');
      }

      function sideLabel(color) {
        if (practiceMode !== 'ai') return tr(SIDE_LABEL[color]);
        const who = color === humanSide ? tr('你') : tr('本地 AI');
        return `${who} · ${tr(SIDE_LABEL[color])}`;
      }

      function currentAiLevelKey() {
        const el = $('practiceAiLevel');
        return (el && el.value) || 'novice';
      }

      function clearAiTimer() {
        if (aiTimer) { clearTimeout(aiTimer); aiTimer = null; }
      }

      /** 是否有不可取消的网络请求在途（加载/恢复/确认走法）；AI 思考与提示可由悔棋/重开/切换作废 */
      function requestLocked() {
        return busy && !aiJob;
      }

      /** 棋盘是否应接受落子：网络/AI 作业、升变未决、终局与 AI 回合都冻结 */
      function canInteract() {
        return alive && !busy && !pendingPromotion && !!state && !state.result
          && (practiceMode !== 'ai' || state.turn === humanSide);
      }

      /** 单一出口同步 FreeBoard 交互态，避免各分支各写一套冻结条件 */
      function syncInteraction() {
        if (fb) fb.setInteractive(canInteract());
      }

      /** 开始一项 AI 走子/提示作业；完成时只允许该 epoch 的作业释放 busy */
      function beginAiJob(epoch) {
        aiJob = { epoch };
        busy = true;
        syncInteraction();
      }

      /** 结束当前 AI 作业并释放 busy；已取消/过期的作业不触碰后续状态 */
      function endAiJob(epoch) {
        if (!aiJob || aiJob.epoch !== epoch) return false;
        aiJob = null;
        busy = false;
        return true;
      }

      /** 作废并中止在途 AI 思考/提示，清理延迟定时器与失败重试态；不触碰局面与快照 */
      function resetAi() {
        aiEpoch += 1;
        clearAiTimer();
        const hadJob = !!aiJob;
        aiJob = null;
        if (hadJob) {
          busy = false;
          if (engineHost && typeof engineHost.cancel === 'function') {
            try { engineHost.cancel(); } catch (_) { /* 已取消 */ }
          }
        }
        aiError = '';
        aiRetryReady = false;
      }

      function getEngine() {
        if (!engineHost) {
          if (!global.PracticeAI || typeof global.PracticeAI.createEngine !== 'function') {
            throw new Error(tr('当前浏览器不支持本地 AI 引擎'));
          }
          engineHost = global.PracticeAI.createEngine(global);
        }
        return engineHost;
      }

      /**
       * 统一 POST JSON：网络错误 / 超时 / 非 2xx / ok:false 都转成带中文文案的 Error。
       * 超时/卸载用 AbortController 中止挂起的请求与读取响应体（避免按钮永久卡住或无法退出）。
       * `Practice.requestTimeoutMs` 可在测试/排障时覆盖超时值。
       */
      async function post(path, payload) {
        const timeoutMs = Number(global.Practice && global.Practice.requestTimeoutMs) || REQUEST_TIMEOUT_MS;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timer = null;
        let timedOut = false;
        if (ctrl) {
          requestAborts.add(ctrl);
          timer = setTimeout(() => {
            timedOut = true;
            try { ctrl.abort(); } catch (_) { /* 已结束 */ }
          }, timeoutMs);
        }
        let res;
        let data;
        try {
          res = await fetch(API_BASE + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: ctrl ? ctrl.signal : undefined,
          });
          try {
            data = await res.json();
          } catch (bodyErr) {
            // 超时/卸载发生在读取响应体期间也必须继续走超时/网络失败分支，不能当成坏 JSON 吞掉
            if (timedOut || (bodyErr && bodyErr.name === 'AbortError')) throw bodyErr;
            data = null;
          }
        } catch (reqErr) {
          const isTimeout = timedOut || !!(reqErr && reqErr.name === 'AbortError');
          const err = new Error(isTimeout
            ? tr('请求超时，请检查网络后重试。')
            : tr('网络异常，请检查连接后重试。'));
          err.code = isTimeout ? 'TIMEOUT' : 'NETWORK';
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
          if (ctrl) requestAborts.delete(ctrl);
        }
        if (!res.ok || !data || data.ok === false || !data.state) {
          const err = new Error((data && data.error) || tr('请求失败，请稍后重试。'));
          err.code = data && data.code;
          throw err;
        }
        return data;
      }

      // ---------- 棋盘栈（ShogiBoard + FreeBoard） ----------
      function ensureBoard() {
        if (fb) return fb;
        board = new global.ShogiBoard($('practiceBoard'), { impactSound: () => liveImpact });
        fb = new global.FreeBoard({
          board,
          viewpoint,
          interactive: false,
          mode: 'play',
          hands: {
            my: $('practiceBottomHandPieces'),
            myColor: viewpoint,
            opp: $('practiceTopHandPieces'),
            oppColor: viewpoint === 'b' ? 'w' : 'b',
          },
          onMove: (usi) => { submitMove(usi); },
          onPromoteChoice: ({ usiMove, usiPromote }) => { openPromotion(usiMove, usiPromote); },
        });
        fb.attach();
        fb.bindHands($('practiceBottomHandPieces'), viewpoint, $('practiceTopHandPieces'), viewpoint === 'b' ? 'w' : 'b');
        return fb;
      }

      /** 把当前 state 画到棋盘上（不碰 DOM 文案）；busy 时保持冻结 */
      function paintBoard() {
        if (!fb || !state) return;
        fb.setViewpoint(viewpoint);
        fb.setModel({ board: state.board, hands: state.hands }, state.lastMove || null);
        fb.setCheck(state.checkSquares || []);
        fb.setLegalTargets(state.legalTargetsBySq || {});
        fb.setTurn(state.turn);
        fb.setInteractive(canInteract());
        fb.render();
      }

      function hidePromotion() {
        const el = $('practicePromote');
        if (el) el.hidden = true;
      }

      function setStatus(text, isError) {
        const el = $('practiceStatus');
        if (el) {
          el.textContent = text || '';
          el.classList.toggle('practice-status--error', !!isError);
        }
        const retry = $('practiceRetry');
        if (retry) retry.hidden = !(isError && !state);
      }

      /**
       * 刷新所有非棋盘的 DOM 文案与控件状态。
       * @param {{message?:string, error?:boolean}} [opts]
       */
      function renderChrome(opts) {
        const o = opts || {};
        const topColor = viewpoint === 'b' ? 'w' : 'b';
        const bottomColor = viewpoint;

        // 视角/翻转：上下玩家标签、行棋方高亮、翻转按钮状态
        const stage = $('practiceStage');
        if (stage) {
          stage.classList.toggle('practice-stage--flipped', viewpoint === 'w');
          stage.dataset.viewpoint = viewpoint;
        }
        const topEl = $('practiceTop');
        const bottomEl = $('practiceBottom');
        if (topEl) topEl.dataset.color = topColor;
        if (bottomEl) bottomEl.dataset.color = bottomColor;
        if ($('practiceTopLabel')) $('practiceTopLabel').textContent = sideLabel(topColor);
        if ($('practiceBottomLabel')) $('practiceBottomLabel').textContent = sideLabel(bottomColor);
        const activeColor = state && !state.result ? state.turn : null;
        if (topEl) {
          topEl.classList.toggle('practice-player--active', activeColor === topColor);
          topEl.classList.toggle('is-active', activeColor === topColor);
        }
        if (bottomEl) {
          bottomEl.classList.toggle('practice-player--active', activeColor === bottomColor);
          bottomEl.classList.toggle('is-active', activeColor === bottomColor);
        }
        if ($('practiceTopRole')) $('practiceTopRole').hidden = activeColor !== topColor;
        if ($('practiceBottomRole')) $('practiceBottomRole').hidden = activeColor !== bottomColor;

        // 角色只读一行元数据（character），不再展示旧立绘 / 横幅；头像与角色解耦。
        const A = global.Anime;
        const S = global.Stage;
        if (S && A && typeof S.fillCharacter === 'function') {
          S.fillCharacter($('practiceTopChar'), topColor === 'b' ? A.activeChar() : A.opponentChar());
          S.fillCharacter($('practiceBottomChar'), bottomColor === 'b' ? A.activeChar() : A.opponentChar());
        }
        // 宽屏两侧透明角色：先手在左、后手在右（窄屏由 CSS 隐藏；不遮棋盘）
        if (S && A && typeof S.setFlanks === 'function') {
          S.setFlanks($('practicePage'), {
            b: typeof A.activeChar === 'function' ? A.activeChar() : null,
            w: typeof A.opponentChar === 'function' ? A.opponentChar() : null,
          });
        }
        const flipBtn = $('practiceFlip');
        if (flipBtn) flipBtn.setAttribute('aria-pressed', viewpoint === 'w' ? 'true' : 'false');

        // 手番提示
        const turnEl = $('practiceTurn');
        if (turnEl) {
          turnEl.classList.remove('practice-turn--b', 'practice-turn--w', 'practice-turn--ended', 'practice-turn--loading');
          if (!state) {
            turnEl.textContent = tr('正在准备棋盘…');
            turnEl.dataset.turn = '';
            turnEl.classList.add('practice-turn--loading');
          } else if (state.result) {
            turnEl.textContent = tr('对局结束');
            turnEl.dataset.turn = '';
            turnEl.classList.add('practice-turn--ended');
          } else {
            turnEl.textContent = tr(SIDE_LABEL[state.turn] + '行棋');
            turnEl.dataset.turn = state.turn;
            turnEl.classList.add(state.turn === 'b' ? 'practice-turn--b' : 'practice-turn--w');
          }
        }

        // 终局提示
        const resultEl = $('practiceResult');
        const desc = describeResult(state);
        if (resultEl) {
          resultEl.hidden = !desc;
          resultEl.classList.remove('practice-result--win-b', 'practice-result--win-w', 'practice-result--draw');
          if (desc) {
            resultEl.classList.add(desc.result === 'b' ? 'practice-result--win-b'
              : desc.result === 'w' ? 'practice-result--win-w' : 'practice-result--draw');
            resultEl.dataset.result = desc.result;
            if ($('practiceResultTitle')) $('practiceResultTitle').textContent = desc.title;
            if ($('practiceResultDetail')) $('practiceResultDetail').textContent = desc.detail;
          } else {
            delete resultEl.dataset.result;
            if ($('practiceResultTitle')) $('practiceResultTitle').textContent = '';
            if ($('practiceResultDetail')) $('practiceResultDetail').textContent = '';
          }
        }

        // 着法记录
        const movesEl = $('practiceMoves');
        if (movesEl) {
          movesEl.innerHTML = state ? movesHtml(state) : '<li class="practice-moves-empty stage-moves-empty">尚未走子</li>';
          // 记录栏限高（CSS max-height + overflow-y:auto）时，保证最后一步始终滚进视区。
          if (state && state.moveCount) movesEl.scrollTop = movesEl.scrollHeight;
        }

        // 操作按钮
        const undoBtn = $('practiceUndo');
        if (undoBtn) {
          let canUndo = false;
          if (state && !requestLocked()) {
            if (practiceMode === 'ai' && global.PracticeAI) {
              canUndo = global.PracticeAI.undoPointer(state, humanSide, 'ai') !== null;
            } else {
              canUndo = !!state.moveCount;
            }
          }
          undoBtn.disabled = !canUndo;
        }
        const restartBtn = $('practiceRestart');
        if (restartBtn) restartBtn.disabled = !state || requestLocked();
        if (flipBtn) flipBtn.disabled = !state || busy;
        const againBtn = $('practiceAgain');
        if (againBtn) againBtn.disabled = busy;
        // 模式切换、AI 控件
        document.querySelectorAll('[data-practice-mode]').forEach((btn) => {
          const active = btn.getAttribute('data-practice-mode') === practiceMode;
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
          btn.disabled = !state || requestLocked();
        });
        const aiBar = $('practiceAiBar');
        if (aiBar) aiBar.hidden = practiceMode !== 'ai';
        const levelSel = $('practiceAiLevel');
        if (levelSel) levelSel.disabled = busy;
        const sideSel = $('practiceAiSide');
        if (sideSel) {
          sideSel.disabled = requestLocked();
          if (sideSel.value !== humanSide) sideSel.value = humanSide;
        }
        const hintBtn = $('practiceHint');
        if (hintBtn) hintBtn.disabled = !(practiceMode === 'ai' && state && !state.result && !busy && !pendingPromotion && state.turn === humanSide);
        const retryBtn = $('practiceAiRetry');
        if (retryBtn) retryBtn.hidden = !(practiceMode === 'ai' && aiRetryReady && !busy);

        // 状态行（未显式传消息时按局面推导）
        if (o.message) setStatus(o.message, !!o.error);
        else if (!state) setStatus(tr('正在准备棋盘…'), false);
        else if (state.result) setStatus(tr('对局结束，可悔棋或重新开始。'), false);
        else if (practiceMode === 'ai' && aiRetryReady && state.turn === aiSide()) {
          // 失败提示属于状态而非一次性通知：无关重绘（角色/动效同步）后仍要保留重试入口的说明
          setStatus(aiError ? tr('本地 AI 暂时无法走子：{msg}', { msg: aiError }) : tr('本地 AI 暂时无法走子'), true);
        }
        else if (state.check) setStatus(tr('王手！请应将。'), false);
        else if (practiceMode === 'ai' && state.turn === aiSide()) setStatus(tr('等待本地 AI 走子…'), false);
        else if (practiceMode === 'ai') setStatus(tr('轮到你走子；需要参考可点「提示」。'), false);
        else setStatus(tr('点击棋子选择走法；点持驹可打入。'), false);
      }

      // ---------- 状态应用 ----------
      let liveImpact = false;
      function applyState(next, opts) {
        if (!next) return;
        const prevCount = state ? state.moveCount : -1;
        liveImpact = prevCount >= 0 && next.moveCount === prevCount + 1;
        state = next;
        snapshots.set(next.moveCount, next);
        for (const k of Array.from(snapshots.keys())) {
          if (k > next.moveCount) snapshots.delete(k);
        }
        pendingPromotion = null;
        hidePromotion();
        paintBoard();
        renderChrome(opts);

        // 新落子高光 Cut-in：终局 > 王手 > 升变（悔棋/初始加载不触发）
        const A = global.Anime;
        if (A && A.allowCutin() && prevCount >= 0 && next.moveCount === prevCount + 1) {
          const moverColor = next.moveCount % 2 === 1 ? 'b' : 'w';
          const moverChar = moverColor === 'b' ? A.activeChar() : A.opponentChar();
          const lastUsi = next.moves && next.moves[next.moves.length - 1];
          if (next.result) {
            const winChar = next.result === 'w' ? A.opponentChar() : A.activeChar();
            A.showCutin({ type: next.result === '-' ? 'draw' : 'win', charId: winChar.id });
          } else if (next.check) {
            A.showCutin({ type: 'check', charId: moverChar.id });
          } else if (A.isPromoteUsi(lastUsi)) {
            A.showCutin({ type: 'promote', charId: moverChar.id });
          }
        }
        // AI 模式：轮到我方（人类）走时冻结交互；若轮到 AI，由 scheduleAiMove 自动落子
        if (alive) scheduleAiMove();
      }

      /** 首次加载 / 兜底重新拉取：从初始局面取一份服务端快照 */
      async function loadInitial() {
        if (busy) return;
        busy = true;
        const seq = ++requestSeq;
        state = null;
        snapshots.clear();
        pendingPromotion = null;
        hidePromotion();
        syncInteraction();
        renderChrome();
        try {
          const data = await post('/state', { moves: [] });
          if (!alive || seq !== requestSeq) return;
          busy = false;
          applyState(data.state);
        } catch (err) {
          if (!alive || seq !== requestSeq) return;
          busy = false;
          paintBoard();
          renderChrome({ message: (err && err.message) || tr('棋盘加载失败，请重试。'), error: true });
        }
      }

      /** 从服务端取某个着法前缀的局面（悔棋/重开的兜底；正常走快照缓存） */
      async function requestState(moves, message) {
        if (busy) return;
        busy = true;
        const seq = ++requestSeq;
        pendingPromotion = null;
        hidePromotion();
        syncInteraction();
        renderChrome({ message: tr('正在恢复局面…') });
        try {
          const data = await post('/state', { moves });
          if (!alive || seq !== requestSeq) return;
          busy = false;
          applyState(data.state, { message });
        } catch (err) {
          if (!alive || seq !== requestSeq) return;
          busy = false;
          paintBoard();
          renderChrome({ message: (err && err.message) || tr('请求失败，请稍后重试。'), error: true });
        }
      }

      // ---------- 走子 / 升变 ----------
      async function submitMove(usi) {
        if (!alive || busy || !state || state.result || pendingPromotion) return;
        if (typeof usi !== 'string' || !usi) return;
        const seq = ++requestSeq;
        busy = true;
        syncInteraction();
        renderChrome({ message: tr('正在确认走法…') });
        // 接口约定：moves 为**走这手之前**的完整着法序列，usi 为待校验的新着法；
        // 服务端重演 moves 后执行 usi，并在返回的 state.moves 末尾追加 usi。
        try {
          const data = await post('/move', { moves: state.moves, usi });
          if (!alive || seq !== requestSeq) return;
          busy = false;
          applyState(data.state);
        } catch (err) {
          if (!alive || seq !== requestSeq) return;
          busy = false;
          // 失败不改变当前局面（服务端无状态，本次请求未产生任何副作用）；
          // 恢复交互让玩家重新选择，并在状态行给出原因。
          paintBoard();
          renderChrome({ message: (err && err.message) || tr('走法提交失败，请重试。'), error: true });
        }
      }

      function openPromotion(usiMove, usiPromote) {
        if (!alive || busy || !state || state.result) return;
        pendingPromotion = { usiMove, usiPromote };
        // 选择期间冻结棋盘：避免弹层未决时又改选别的棋子（取消或落子后恢复交互）。
        syncInteraction();
        const panel = $('practicePromote');
        if ($('practicePromoteText')) $('practicePromoteText').textContent = tr('这手可以升变，请选择：');
        if (panel) panel.hidden = false;
        const yes = $('practicePromoteYes');
        if (yes && typeof yes.focus === 'function') {
          try { yes.focus(); } catch (_) { /* 焦点失败不影响选择 */ }
        }
        renderChrome({ message: tr('请选择是否升变。') });
      }

      function choosePromotion(promote) {
        if (!pendingPromotion || busy) return;
        const pending = pendingPromotion;
        pendingPromotion = null;
        hidePromotion();
        submitMove(promote ? pending.usiPromote : pending.usiMove);
      }

      function cancelPromotion() {
        if (!pendingPromotion) return;
        pendingPromotion = null;
        hidePromotion();
        syncInteraction();
        if (fb) fb.render(); // 重铺高亮，清除被取消的选中态
        renderChrome();
      }

      // ---------- 悔棋 / 重开 / 翻转 ----------
      function undo() {
        if (!alive || requestLocked() || !state || !state.moveCount) return;
        let targetCount;
        if (practiceMode === 'ai' && global.PracticeAI) {
          targetCount = global.PracticeAI.undoPointer(state, humanSide, 'ai');
          if (targetCount === null) return;
        } else {
          targetCount = state.moveCount - 1;
        }
        // 作废在途/排队中的 AI 结果，避免悔棋后旧思考结果落回来（含 AI 思考中直接取消）
        resetAi();
        pendingPromotion = null;
        hidePromotion();
        const message = practiceMode === 'ai' ? tr('已悔棋，轮到你重新考虑。') : tr('已悔棋。');
        const cached = snapshots.get(targetCount);
        if (cached) {
          // 快照来自服务端先前返回的局面：直接回退，零网络、零重演。
          for (const k of Array.from(snapshots.keys())) {
            if (k > targetCount) snapshots.delete(k);
          }
          applyState(cached, { message });
          return;
        }
        // 兜底（理论上不会发生：每一手都存了快照）——请服务端按前缀重建。
        requestState(state.moves.slice(0, targetCount), message);
      }

      function restart() {
        if (!alive || requestLocked()) return;
        resetAi();
        pendingPromotion = null;
        hidePromotion();
        const initial = snapshots.get(0);
        const message = practiceMode === 'ai'
          ? tr('已重新开始，你执{side}。', { side: tr(SIDE_LABEL[humanSide]) })
          : tr('已重新开始，轮到先手行棋。');
        if (initial) {
          snapshots.clear();
          applyState(initial, { message });
          return;
        }
        requestState([], message);
      }

      function flip() {
        if (!alive || busy || !fb) return;
        const hadPending = !!pendingPromotion;
        if (hadPending) {
          pendingPromotion = null;
          hidePromotion();
        }
        viewpoint = viewpoint === 'b' ? 'w' : 'b';
        fb.setViewpoint(viewpoint);
        if (hadPending) syncInteraction();
        renderChrome();
      }

      // ---------- 本地 AI 陪练（单机 WASM；服务端只做规则校验） ----------
      function scheduleAiMove(delay = 260) {
        if (!alive || practiceMode !== 'ai' || !state || state.result || busy) return;
        if (state.turn !== aiSide()) return;
        const epoch = ++aiEpoch;
        clearAiTimer();
        aiTimer = setTimeout(() => {
          aiTimer = null;
          runAiMove(epoch);
        }, delay);
      }

      async function runAiMove(epoch) {
        if (!alive || epoch !== aiEpoch || practiceMode !== 'ai' || busy || !state || state.result) return;
        if (state.turn !== aiSide()) return;
        const snap = { moves: state.moves.slice(), moveCount: state.moveCount, turn: state.turn };
        beginAiJob(epoch);
        aiError = '';
        aiRetryReady = false;
        renderChrome({ message: tr('本地 AI 思考中…') });
        try {
          const host = getEngine();
          const levelKey = currentAiLevelKey();
          const usi = await host.bestMove(snap.moves, levelKey);
          if (!alive || epoch !== aiEpoch) return;
          const data = await post('/move', { moves: snap.moves, usi });
          if (!alive || epoch !== aiEpoch) return;
          if (!endAiJob(epoch)) return;
          applyState(data.state);
        } catch (err) {
          if (!alive || epoch !== aiEpoch) return;
          if (!endAiJob(epoch)) return;
          aiError = (err && err.message) || '';
          aiRetryReady = true;
          paintBoard();
          const message = aiError ? tr('本地 AI 暂时无法走子：{msg}', { msg: aiError }) : tr('本地 AI 暂时无法走子');
          renderChrome({ message, error: true });
        }
      }

      async function requestHint() {
        if (!alive || busy || practiceMode !== 'ai' || !state || state.result || pendingPromotion) return;
        if (state.turn !== humanSide) return;
        const epoch = aiEpoch;
        const moves = state.moves.slice();
        beginAiJob(epoch);
        renderChrome({ message: tr('正在计算提示…') });
        try {
          const usi = await getEngine().bestMove(moves, currentAiLevelKey());
          if (!alive || epoch !== aiEpoch) return;
          if (!endAiJob(epoch)) return;
          paintBoard();
          renderChrome({ message: tr('提示：推荐着法 {m}（本地引擎建议，可自行决定）', { m: usi }), error: false });
        } catch (err) {
          if (!alive || epoch !== aiEpoch) return;
          if (!endAiJob(epoch)) return;
          paintBoard();
          renderChrome({ message: (err && err.message) || tr('提示计算失败，请稍后再试'), error: true });
        }
      }

      function setPracticeMode(next) {
        const m = next === 'ai' ? 'ai' : 'duo';
        if (!alive || requestLocked() || !state || m === practiceMode) return;
        practiceMode = m;
        if (m === 'ai') {
          const sideEl = $('practiceAiSide');
          humanSide = sideEl && sideEl.value === 'w' ? 'w' : 'b';
          viewpoint = humanSide;
          if (fb) fb.setViewpoint(viewpoint);
        }
        restart();
      }

      // ---------- 事件绑定 + 启动 ----------
      on($('practiceUndo'), 'click', () => undo());
      on($('practiceRestart'), 'click', () => restart());
      on($('practiceFlip'), 'click', () => flip());
      on($('practiceAgain'), 'click', () => restart());
      on($('practiceRetry'), 'click', () => loadInitial());
      on($('practicePromoteYes'), 'click', () => choosePromotion(true));
      on($('practicePromoteNo'), 'click', () => choosePromotion(false));
      on($('practicePromoteCancel'), 'click', () => cancelPromotion());
      document.querySelectorAll('[data-practice-mode]').forEach((btn) => {
        on(btn, 'click', () => setPracticeMode(btn.getAttribute('data-practice-mode')));
      });
      on($('practiceHint'), 'click', () => requestHint());
      on($('practiceAiRetry'), 'click', () => {
        if (!alive || requestLocked() || practiceMode !== 'ai' || !state || state.result) return;
        if (state.turn !== aiSide() || !aiRetryReady) return;
        aiRetryReady = false;
        aiError = '';
        scheduleAiMove(30);
        renderChrome();
      });
      on($('practiceAiSide'), 'change', () => {
        const sideEl = $('practiceAiSide');
        const next = sideEl && sideEl.value === 'w' ? 'w' : 'b';
        if (!alive || requestLocked() || practiceMode !== 'ai' || !state) {
          if (sideEl) sideEl.value = humanSide;
          return;
        }
        if (next === humanSide) return;
        humanSide = next;
        viewpoint = humanSide;
        if (fb) fb.setViewpoint(viewpoint);
        restart();
      });

      // 统一舞台：绑定模式切换条（练习 / 对弈 / 复盘 / 感想战）
      const stageCtl = global.Stage ? global.Stage.bind($('practicePage'), { mode: 'practice' }) : null;
      teardown.push(() => { if (stageCtl) stageCtl.destroy(); });

      ensureBoard();
      renderChrome();
      loadInitial();

      const onAnimeSync = () => renderChrome();
      global.addEventListener('tdshogi-features', onAnimeSync);
      global.addEventListener('tdshogi-characters', onAnimeSync);
      teardown.push(() => {
        global.removeEventListener('tdshogi-features', onAnimeSync);
        global.removeEventListener('tdshogi-characters', onAnimeSync);
      });
      if (global.Settings && typeof global.Settings.subscribe === 'function') {
        teardown.push(global.Settings.subscribe((_s, key) => {
          if (key === 'animeMode' || key === 'animeChar') renderChrome();
          if (state && (key === 'showCoords' || key === 'highlightLastMove')) paintBoard();
        }));
      }

      teardown.push(() => {
        if (global.Anime && typeof global.Anime.hideCutin === 'function') global.Anime.hideCutin();
        aiEpoch += 1;
        clearAiTimer();
        aiJob = null;
        for (const ctrl of Array.from(requestAborts)) {
          try { ctrl.abort(); } catch (_) { /* 已结束 */ }
        }
        requestAborts.clear();
        if (engineHost) { try { engineHost.destroy(); } catch (_) { /* 已销毁 */ } engineHost = null; }
        pendingPromotion = null;
        snapshots.clear();
        state = null;
        if (fb) {
          try { fb.destroy(); } catch (_) { /* 忽略卸载异常 */ }
          fb = null;
        }
        if (board) board.destroy();
        board = null;
      });
    },

    unmount() {
      (this._teardown || []).forEach((fn) => { try { fn(); } catch (_) { /* 忽略 */ } });
      this._teardown = [];
    },
  };

  global.Views = global.Views || {};
  global.Views.practice = View;
  // 供单元测试直接验证的纯函数/常量（与页面 View 同一份实现）
  global.Practice = {
    View,
    API_BASE,
    REQUEST_TIMEOUT_MS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    SIDE_LABEL,
    RESULT_DETAIL_LABEL,
    describeResult,
    moveRows,
    movesHtml,
  };
})(window);
