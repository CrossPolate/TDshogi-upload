/**
 * practice.js — 同屏双人练习棋盘（View: `practice`，路由 `/practice` 与 `/practice.html`）
 *
 * 定位：没有对手时两个人共用一块屏幕，按标准将棋规则轮流走子。与在线评级**完全隔离**：
 *   - 不登录、不建房间、不匹配、不记战绩、不计分、不存棋谱、不调用 AI；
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
  function tr(text) {
    try {
      if (global.I18N && typeof global.I18N.t === 'function') return global.I18N.t(text);
    } catch (_) { /* 翻译失败不影响练习 */ }
    return text;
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
    if (!rows.length) return '<li class="practice-moves-empty">尚未走子</li>';
    return rows.map((row) => '<li class="practice-move" data-ply="' + row.ply + '" data-side="' + row.side + '">'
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
      return `
  <main class="container practice-page" id="practicePage">
    <section class="card practice-card" id="practiceCard" aria-labelledby="practiceTitle">
      <aside class="practice-anime-rail" id="practiceAnimeRail" hidden aria-label="对局角色立绘">
        <div class="practice-rail-card" id="practiceRailTop">
          <img class="practice-rail-img" id="practiceRailTopImg" src="" alt="">
          <div class="practice-rail-vignette"></div>
          <div class="practice-rail-meta">
            <span class="practice-rail-side" id="practiceRailTopSide">后手</span>
            <strong class="practice-rail-name" id="practiceRailTopName">雾岛 凛</strong>
            <span class="practice-rail-turn" id="practiceRailTopTurn" hidden>行棋中</span>
          </div>
        </div>
        <div class="practice-rail-card" id="practiceRailBottom">
          <img class="practice-rail-img" id="practiceRailBottomImg" src="" alt="">
          <div class="practice-rail-vignette"></div>
          <div class="practice-rail-meta">
            <span class="practice-rail-side" id="practiceRailBottomSide">先手</span>
            <strong class="practice-rail-name" id="practiceRailBottomName">小春</strong>
            <span class="practice-rail-turn" id="practiceRailBottomTurn" hidden>行棋中</span>
          </div>
        </div>
      </aside>

      <header class="practice-head">
        <div class="practice-head-text">
          <h1 class="practice-title" id="practiceTitle">练习棋盘</h1>
          <p class="practice-sub">同屏双人 · 标准将棋 · 不登录、不记战绩、不计分</p>
        </div>
        <div class="practice-turn" id="practiceTurn" role="status" aria-live="polite" data-turn="">正在准备棋盘…</div>
      </header>

      <div class="practice-stage" id="practiceStage" data-viewpoint="b">
        <section class="practice-player practice-player--top" id="practiceTop" data-color="w" aria-label="上方玩家">
          <div class="practice-anime-avatar" id="practiceTopAvatar" hidden><img src="" alt=""></div>
          <div class="practice-player-meta">
            <span class="practice-player-label" id="practiceTopLabel">后手</span>
            <span class="practice-anime-name" id="practiceTopChar" hidden></span>
            <span class="practice-player-role" id="practiceTopRole" hidden>行棋中</span>
          </div>
          <div class="practice-hand" id="practiceTopHand" role="group" aria-label="持驹">
            <span class="practice-hand-label">持驹</span>
          </div>
        </section>

        <div class="board-wrap practice-board" id="practiceBoard"></div>

        <section class="practice-player practice-player--bottom" id="practiceBottom" data-color="b" aria-label="下方玩家">
          <div class="practice-anime-avatar" id="practiceBottomAvatar" hidden><img src="" alt=""></div>
          <div class="practice-player-meta">
            <span class="practice-player-label" id="practiceBottomLabel">先手</span>
            <span class="practice-anime-name" id="practiceBottomChar" hidden></span>
            <span class="practice-player-role" id="practiceBottomRole" hidden>行棋中</span>
          </div>
          <div class="practice-hand" id="practiceBottomHand" role="group" aria-label="持驹">
            <span class="practice-hand-label">持驹</span>
          </div>
        </section>
      </div>

      <div class="practice-anime-banner" id="practiceAnimeBanner" hidden>
        <div class="practice-anime-banner-pic"><img id="practiceAnimeBannerImg" src="" alt=""></div>
        <div class="practice-anime-banner-body">
          <div class="practice-anime-banner-name" id="practiceAnimeBannerName"></div>
          <div class="practice-anime-banner-line" id="practiceAnimeBannerLine"></div>
        </div>
      </div>

      <div class="practice-controls" role="group" aria-label="练习操作">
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

      <div class="practice-status-row">
        <div class="practice-status" id="practiceStatus" role="status" aria-live="polite">正在准备棋盘…</div>
        <button class="btn btn-ghost btn-sm practice-btn practice-retry" id="practiceRetry" type="button" hidden>重试加载</button>
      </div>

      <section class="practice-record" aria-labelledby="practiceMovesTitle">
        <h2 class="practice-record-title" id="practiceMovesTitle">着法记录</h2>
        <ol class="practice-moves" id="practiceMoves"></ol>
      </section>

      <p class="practice-note">同屏双人轮流走子：点击棋子再点合法落点，持驹可打入；可悔棋、重新开始或翻转棋盘。练习局不登录、不记战绩、不计分、不保存棋谱，也不会匹配对手或调用 AI。</p>
    </section>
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
      let busy = false;              // 有请求在途：冻结棋盘与操作按钮
      let pendingPromotion = null;   // { usiMove, usiPromote }
      let requestSeq = 0;            // 状态请求序号：旧响应不覆盖新状态
      const snapshots = new Map();   // moveCount → 服务端 state（悔棋/重开用）

      // ---------- 小工具 ----------
      function on(el, ev, fn) {
        if (!el || !el.addEventListener) return;
        el.addEventListener(ev, fn);
        teardown.push(() => { try { el.removeEventListener(ev, fn); } catch (_) { /* 忽略 */ } });
      }

      /**
       * 统一 POST JSON：网络错误 / 超时 / 非 2xx / ok:false 都转成带中文文案的 Error。
       * 超时用 AbortController 中止挂起的请求（避免按钮永久卡在「正在确认走法…」）。
       * `Practice.requestTimeoutMs` 可在测试/排障时覆盖超时值。
       */
      async function post(path, payload) {
        const timeoutMs = Number(global.Practice && global.Practice.requestTimeoutMs) || REQUEST_TIMEOUT_MS;
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timer = null;
        let timedOut = false;
        if (ctrl) {
          timer = setTimeout(() => {
            timedOut = true;
            try { ctrl.abort(); } catch (_) { /* 已结束 */ }
          }, timeoutMs);
        }
        let res;
        try {
          res = await fetch(API_BASE + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: ctrl ? ctrl.signal : undefined,
          });
        } catch (fetchErr) {
          const isTimeout = timedOut || !!(fetchErr && fetchErr.name === 'AbortError');
          const err = new Error(isTimeout
            ? tr('请求超时，请检查网络后重试。')
            : tr('网络异常，请检查连接后重试。'));
          err.code = isTimeout ? 'TIMEOUT' : 'NETWORK';
          throw err;
        } finally {
          if (timer) clearTimeout(timer);
        }
        let data;
        try { data = await res.json(); } catch (_) { data = null; }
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
        board = new global.ShogiBoard($('practiceBoard'), {});
        fb = new global.FreeBoard({
          board,
          viewpoint,
          interactive: false,
          mode: 'play',
          hands: {
            my: $('practiceBottomHand'),
            myColor: viewpoint,
            opp: $('practiceTopHand'),
            oppColor: viewpoint === 'b' ? 'w' : 'b',
          },
          onMove: (usi) => { submitMove(usi); },
          onPromoteChoice: ({ usiMove, usiPromote }) => { openPromotion(usiMove, usiPromote); },
        });
        fb.attach();
        fb.bindHands($('practiceBottomHand'), viewpoint, $('practiceTopHand'), viewpoint === 'b' ? 'w' : 'b');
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
        fb.setInteractive(!busy && !state.result);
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
        if ($('practiceTopLabel')) $('practiceTopLabel').textContent = tr(SIDE_LABEL[topColor]);
        if ($('practiceBottomLabel')) $('practiceBottomLabel').textContent = tr(SIDE_LABEL[bottomColor]);
        const activeColor = state && !state.result ? state.turn : null;
        if (topEl) topEl.classList.toggle('practice-player--active', activeColor === topColor);
        if (bottomEl) bottomEl.classList.toggle('practice-player--active', activeColor === bottomColor);
        if ($('practiceTopRole')) $('practiceTopRole').hidden = activeColor !== topColor;
        if ($('practiceBottomRole')) $('practiceBottomRole').hidden = activeColor !== bottomColor;

        // 二次元角色立绘与状态台词（受 FEATURE_ANIME 与 Settings.animeMode 控制）
        const A = global.Anime;
        const animeOn = !!(A && A.isEnabled());
        const charForColor = (c) => (c === 'b' ? A.activeChar() : A.opponentChar());
        const pageEl = $('practicePage');
        const cardEl = $('practiceCard');
        const railEl = $('practiceAnimeRail');
        if (pageEl) pageEl.classList.toggle('has-anime', animeOn);
        if (cardEl) cardEl.classList.toggle('has-anime', animeOn);
        if (railEl) railEl.hidden = !animeOn;
        if (topEl) topEl.classList.toggle('practice-player--has-anime', animeOn);
        if (bottomEl) bottomEl.classList.toggle('practice-player--has-anime', animeOn);
        const topAv = $('practiceTopAvatar');
        const botAv = $('practiceBottomAvatar');
        const topCh = $('practiceTopChar');
        const botCh = $('practiceBottomChar');
        const banner = $('practiceAnimeBanner');
        if (animeOn) {
          const tc = charForColor(topColor);
          const bc = charForColor(bottomColor);
          // 左侧大立绘卡（桌面端主展示）
          const syncRail = (prefix, ch, color) => {
            const card = $(prefix);
            const img = $(prefix + 'Img');
            const side = $(prefix + 'Side');
            const name = $(prefix + 'Name');
            const turn = $(prefix + 'Turn');
            const isAct = activeColor === color;
            const isWin = !!(state && state.result && state.result === color);
            const isLose = !!(state && state.result && state.result !== '-' && state.result !== color);
            if (card) {
              card.classList.toggle('is-active', isAct);
              card.classList.toggle('is-win', isWin);
              card.classList.toggle('is-lose', isLose);
            }
            if (img && img.getAttribute('src') !== ch.portrait) { img.src = ch.portrait; img.alt = ch.name; }
            if (side) side.textContent = tr(SIDE_LABEL[color]);
            if (name) name.textContent = ch.name;
            if (turn) turn.hidden = !isAct;
          };
          syncRail('practiceRailTop', tc, topColor);
          syncRail('practiceRailBottom', bc, bottomColor);

          if (topAv) {
            topAv.hidden = false;
            const img = topAv.querySelector('img');
            if (img && img.getAttribute('src') !== tc.portrait) { img.src = tc.portrait; img.alt = tc.name; }
          }
          if (botAv) {
            botAv.hidden = false;
            const img = botAv.querySelector('img');
            if (img && img.getAttribute('src') !== bc.portrait) { img.src = bc.portrait; img.alt = bc.name; }
          }
          if (topCh) { topCh.hidden = false; topCh.textContent = tc.name; }
          if (botCh) { botCh.hidden = false; botCh.textContent = bc.name; }
          if (banner) {
            banner.hidden = false;
            const focusColor = state && state.result
              ? (state.result === 'w' ? 'w' : 'b')
              : (activeColor || 'b');
            const fc = charForColor(focusColor);
            const bImg = $('practiceAnimeBannerImg');
            if (bImg && bImg.getAttribute('src') !== fc.portrait) { bImg.src = fc.portrait; bImg.alt = fc.name; }
            if ($('practiceAnimeBannerName')) $('practiceAnimeBannerName').textContent = fc.name + ' · ' + fc.title;
            let line = (fc.greets && fc.greets[0]) || '';
            if (state && state.result) {
              line = state.result === '-' ? fc.lines.draw : fc.lines.win;
            } else if (state && state.check) {
              line = fc.lines.check;
            } else if (state && state.moveCount > 0) {
              line = focusColor === 'b' ? '轮到先手行棋，思考下一步好棋吧。' : '轮到后手行棋，看清局势再落子。';
            }
            if ($('practiceAnimeBannerLine')) $('practiceAnimeBannerLine').textContent = line;
          }
        } else {
          if (topAv) topAv.hidden = true;
          if (botAv) botAv.hidden = true;
          if (topCh) topCh.hidden = true;
          if (botCh) botCh.hidden = true;
          if (banner) banner.hidden = true;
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
          movesEl.innerHTML = state ? movesHtml(state) : '<li class="practice-moves-empty">尚未走子</li>';
          // 记录栏限高（CSS max-height + overflow-y:auto）时，保证最后一步始终滚进视区。
          if (state && state.moveCount) movesEl.scrollTop = movesEl.scrollHeight;
        }

        // 操作按钮
        const undoBtn = $('practiceUndo');
        if (undoBtn) undoBtn.disabled = !state || busy || !state.moveCount;
        const restartBtn = $('practiceRestart');
        if (restartBtn) restartBtn.disabled = !state || busy;
        if (flipBtn) flipBtn.disabled = !state || busy;
        const againBtn = $('practiceAgain');
        if (againBtn) againBtn.disabled = busy;

        // 状态行（未显式传消息时按局面推导）
        if (o.message) setStatus(o.message, !!o.error);
        else if (!state) setStatus(tr('正在准备棋盘…'), false);
        else if (state.result) setStatus(tr('对局结束，可悔棋或重新开始。'), false);
        else if (state.check) setStatus(tr('王手！请应将。'), false);
        else setStatus(tr('点击棋子选择走法；点持驹可打入。'), false);
      }

      // ---------- 状态应用 ----------
      function applyState(next, opts) {
        if (!next) return;
        const prevCount = state ? state.moveCount : -1;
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
        if (fb) fb.setInteractive(false);
        renderChrome();
        try {
          const data = await post('/state', { moves: [] });
          if (!alive || seq !== requestSeq) return;
          busy = false;
          applyState(data.state);
        } catch (err) {
          if (!alive || seq !== requestSeq) return;
          busy = false;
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
        if (fb) fb.setInteractive(false);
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
        busy = true;
        if (fb) fb.setInteractive(false);
        renderChrome({ message: tr('正在确认走法…') });
        // 接口约定：moves 为**走这手之前**的完整着法序列，usi 为待校验的新着法；
        // 服务端重演 moves 后执行 usi，并在返回的 state.moves 末尾追加 usi。
        try {
          const data = await post('/move', { moves: state.moves, usi });
          if (!alive) return;
          busy = false;
          applyState(data.state);
        } catch (err) {
          if (!alive) return;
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
        if (fb) fb.setInteractive(false);
        const panel = $('practicePromote');
        if ($('practicePromoteText')) $('practicePromoteText').textContent = tr('这手可以升变，请选择：');
        if (panel) panel.hidden = false;
        const yes = $('practicePromoteYes');
        if (yes && typeof yes.focus === 'function') {
          try { yes.focus(); } catch (_) { /* 焦点失败不影响选择 */ }
        }
        setStatus(tr('请选择是否升变。'), false);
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
        if (fb) {
          fb.setInteractive(!busy && !(state && state.result));
          fb.render(); // 重铺高亮，清除被取消的选中态
        }
        renderChrome();
      }

      // ---------- 悔棋 / 重开 / 翻转 ----------
      function undo() {
        if (!alive || busy || !state || !state.moveCount) return;
        pendingPromotion = null;
        hidePromotion();
        const targetCount = state.moveCount - 1;
        const cached = snapshots.get(targetCount);
        if (cached) {
          // 快照来自服务端先前返回的局面：直接回退，零网络、零重演。
          for (const k of Array.from(snapshots.keys())) {
            if (k > targetCount) snapshots.delete(k);
          }
          applyState(cached, { message: tr('已悔棋。') });
          return;
        }
        // 兜底（理论上不会发生：每一手都存了快照）——请服务端按前缀重建。
        requestState(state.moves.slice(0, -1), tr('已悔棋。'));
      }

      function restart() {
        if (!alive || busy) return;
        pendingPromotion = null;
        hidePromotion();
        const initial = snapshots.get(0);
        if (initial) {
          snapshots.clear();
          applyState(initial, { message: tr('已重新开始，轮到先手行棋。') });
          return;
        }
        requestState([], tr('已重新开始，轮到先手行棋。'));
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
        if (hadPending) fb.setInteractive(!busy && !(state && state.result));
        renderChrome();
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
        }));
      }

      teardown.push(() => {
        if (global.Anime && typeof global.Anime.hideCutin === 'function') global.Anime.hideCutin();
        pendingPromotion = null;
        snapshots.clear();
        state = null;
        if (fb) {
          try { fb.destroy(); } catch (_) { /* 忽略卸载异常 */ }
          fb = null;
        }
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
