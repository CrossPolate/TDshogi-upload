/**
 * home.js — 首页 View：随机观战、平台数据条、系统公告、ELO 排行榜、最新对局战报
 *
 * SPA 迁移（2026-10-09）：从「IIFE 加载即自启」改为**有生命周期的 View**——
 *   render(params)          → 返回 `<main class="container">…`（原 index.html 的主体）
 *   mount(container, params)→ 绑定事件 / 订阅 WS / 起轮询，句柄记进 this._teardown
 *   unmount()               → 统一清理，切页零泄漏
 *
 * 范式（其余页面照此转换）：
 *   - 不再调用 `NAV.renderNav`（外壳已渲染一次，router 更新 active）。
 *   - 不再调用 `api.connect`（外壳持有唯一 WS）。
 *   - `location.href = 'xxx.html?…'` → `Router.navigate('…')`。
 *   - 所有 setInterval / api.on / document 监听，统一在 unmount 清理。
 */
(function (global) {
  'use strict';

  const UI = global.UI;

  const View = {
    title: 'TDShogi · 在线将棋对战平台',

    render() {
      return `
  <main class="container dojo-home">
    <!-- 二次元看板娘大厅（FEATURE_ANIME 开启且非传统模式时显示） -->
    <section class="anime-lobby" id="animeLobby" hidden aria-label="看板娘大厅">
      <div class="anime-lobby-petals" aria-hidden="true">
        <span class="anime-petal" style="left:8%;--dur:11s;--delay:0s;"></span>
        <span class="anime-petal" style="left:24%;--dur:14s;--delay:-3s;"></span>
        <span class="anime-petal" style="left:41%;--dur:12.5s;--delay:-6s;"></span>
        <span class="anime-petal" style="left:62%;--dur:15s;--delay:-2s;"></span>
        <span class="anime-petal" style="left:82%;--dur:13s;--delay:-8s;"></span>
      </div>

      <div class="anime-stage" id="animeStage" role="button" tabindex="0" aria-label="点击与看板娘对话">
        <img class="anime-stage-img" id="animeStageImg" src="/img/anime/koharu.webp" alt="小春">
        <div class="anime-stage-vignette"></div>
        <div class="anime-stage-top">
          <div class="anime-char-tag">
            <strong id="animeCharName">小春</strong>
            <span class="anime-char-badge" id="animeCharBadge">見習</span>
          </div>
          <div class="anime-stage-actions">
            <button type="button" class="anime-chip-btn" id="animeSwitchChar">切换角色</button>
            <button type="button" class="anime-chip-btn" id="animeZenBtn" aria-pressed="false">欣赏角色</button>
          </div>
        </div>
        <div class="anime-dialogue" id="animeDialogue">
          <div class="anime-dialogue-head">
            <span id="animeCharTitle">天锻道场见习生</span>
            <span class="anime-dialogue-hint">点击角色对话</span>
          </div>
          <p class="anime-dialogue-text" id="animeDialogueText">欢迎回到天锻道场！今天也一起下一盘好棋吧。</p>
        </div>
      </div>

      <div class="anime-panel">
        <div class="anime-panel-brand">
          <div class="anime-panel-kicker" aria-hidden="true">TD SHOGI &nbsp; / &nbsp; DOJO</div>
          <h1 class="anime-panel-title">天锻将棋道场</h1>
          <p class="anime-panel-sub">日本将棋 · 在线实时对战 · 和风角色陪伴</p>
        </div>

        <div class="anime-cta-stack">
          <a class="anime-cta-main" href="lobby.html">
            <span>
              <strong>开始对局</strong>
              <small>快速匹配 · 好友房 · 11 种让子手合</small>
            </span>
            <span class="anime-cta-arrow" aria-hidden="true">→</span>
          </a>
          <div class="anime-cta-row">
            <button type="button" class="anime-cta-sub" id="animeRandomWatch">随机观战</button>
            <a class="anime-cta-sub" href="practice.html">练习棋盘</a>
          </div>
        </div>

        <div class="anime-quick-grid">
          <a class="anime-quick-card" href="characters.html">
            <strong>角色寮</strong>
            <small>持有角色、出战与商城</small>
          </a>
          <a class="anime-quick-card" href="tournaments.html">
            <strong>棋手赛事</strong>
            <small>赛程报名与对阵</small>
          </a>
          <a class="anime-quick-card" href="gallery.html">
            <strong>棋谱广场</strong>
            <small>公开名局与逐手复盘</small>
          </a>
          <a class="anime-quick-card" href="profile.html">
            <strong>个人主页</strong>
            <small>战绩、段位与装扮</small>
          </a>
        </div>

        <div class="anime-mode-bar">
          <span>当前演出：<strong id="animeModeLabel">完整演出</strong></span>
          <button type="button" class="anime-mode-pill" id="animeModeBtn">切换模式</button>
        </div>
      </div>
    </section>

    <!-- 传统 Hero 区（FEATURE_ANIME 关闭或选择传统道场时显示） -->
    <section class="hero" id="classicHero">
      <div class="dojo-kicker" aria-hidden="true">TD SHOGI  &nbsp; / &nbsp;  DOJO</div>
      <h1 class="hero-title">天锻将棋道场</h1>
      <p class="hero-sub">日本将棋 · 在线实时对战 · 免注册即刻对局</p>
      <div class="hero-actions">
        <a class="btn btn-primary btn-lg" href="lobby.html"><svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#play"/></svg>开始对局</a>
        <button class="btn btn-ghost btn-lg" id="btnRandomWatch"><svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#watch"/></svg>随机观战</button>
        <button type="button" class="btn btn-ghost btn-lg" id="btnEnableAnime" hidden>切换看板娘大厅</button>
      </div>
    </section>

    <!-- 平台数据条 -->
    <section class="live-strip" id="statStrip" aria-label="平台实时数据">
      <div class="live-pill"><span><span class="dot"></span>在线</span><span class="num" id="statOnline">–</span></div>
      <div class="live-pill"><span>对局中</span><span class="num" id="statPlaying">–</span></div>
      <div class="live-pill"><span>等待对局</span><span class="num" id="statWaiting">–</span></div>
      <div class="live-pill"><span>复盘中</span><span class="num" id="statReviewing">–</span></div>
      <div class="live-pill"><span>累计棋谱</span><span class="num" id="statRecords">–</span></div>
    </section>

    <div class="home-status" id="homeStatus" role="status" aria-live="polite" hidden></div>

    <div class="dojo-portals" id="classicPortals">
      <a class="card" href="practice.html">
        <svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#play"/></svg>
        <span><strong>练习棋盘</strong><small>同屏对弈，随时悔棋</small></span>
      </a>
      <a class="card" href="tournaments.html">
        <svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#cup"/></svg>
        <span><strong>棋手赛事</strong><small>查看赛程、报名与对阵</small></span>
      </a>
      <a class="card" href="gallery.html">
        <svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#book"/></svg>
        <span><strong>棋谱广场</strong><small>浏览公开棋谱，逐手复盘</small></span>
      </a>
      <a class="card" href="profile.html">
        <svg class="dojo-icon" aria-hidden="true"><use href="/img/dojo.svg#player"/></svg>
        <span><strong>个人主页</strong><small>管理账号、战绩与装扮</small></span>
      </a>
    </div>

    <!-- 主内容 + 侧栏 两栏 Dashboard -->
    <div class="dash-grid">
      <!-- 左：主内容 -->
      <div class="dash-main">
        <!-- 最新对局战报 -->
        <section class="card pad-card">
          <h2 class="section-title">
            <span>最新对局战报</span>
            <span class="spacer"></span>
            <a class="section-link" href="profile.html#records">查看我的棋谱 →</a>
          </h2>
          <div id="recentBattles"></div>
        </section>
      </div>

      <!-- 右：侧栏 -->
      <aside class="dash-side">
        <!-- 系统公告 -->
        <section class="card pad-card">
          <h2 class="section-title">系统公告</h2>
          <div id="announcements"></div>
        </section>

        <!-- ELO 排行榜 -->
        <section class="card pad-card">
          <h2 class="section-title">ELO 排行榜</h2>
          <div class="lb-tabs" id="leaderboardTabs" role="tablist" aria-label="排行榜时制">
            <button type="button" class="lb-tab active" id="lbTabOverall" data-lb-category="overall" role="tab" aria-selected="true" aria-controls="leaderboard">总榜</button>
            <button type="button" class="lb-tab" id="lbTabStandard" data-lb-category="standard" role="tab" aria-selected="false" aria-controls="leaderboard" tabindex="-1">标准</button>
            <button type="button" class="lb-tab" id="lbTabUltra" data-lb-category="ultra" role="tab" aria-selected="false" aria-controls="leaderboard" tabindex="-1">极速</button>
          </div>
          <div class="lb-status" id="leaderboardStatus" role="status" aria-live="polite" hidden></div>
          <div id="leaderboard" role="tabpanel" aria-labelledby="lbTabOverall"></div>
        </section>
      </aside>
    </div>

    <!-- 将棋规则速查 -->
    <section class="card rule-card pad-card">
      <h2 class="section-title">将棋规则速查</h2>
      <details>
        <summary>目标：将死对方的王（玉将）</summary>
        <div class="rule-body">轮流走子，攻击对方的王使其无路可逃即为「詰み」（将死）获胜。被将军时必须应将；本平台服务端自动判定王手与将死。</div>
      </details>
      <details>
        <summary>升变：进入敌阵可强化棋子</summary>
        <div class="rule-body">棋子进入、离开或在对方三段阵地内移动时可以选择升变（翻面）：飞车→龙王、角行→龙马、银将/桂马/香车/步兵均获得金将走法。玉与金不能升变。</div>
      </details>
      <details>
        <summary>打入：吃掉的棋子归你使用</summary>
        <div class="rule-body">吃掉的对方棋子放入自己的驹台，之后可在任意空格「打入」重新上战场——这是将棋最独特的规则（二步、打步詰等禁手已由服务端校验）。</div>
      </details>
      <details>
        <summary>棋钟：包干与每手读秒</summary>
        <div class="rule-body">常规时制为每方「10+0」包干用时；快棋采用「0+10」形式——不设总时长，每手棋 10 秒读秒，超时即负。时间耗尽前留意读秒提示音。</div>
      </details>
    </section>
  </main>`;
    },

    mount(container) {
      this._teardown = [];
      const guest = global.NAV.getGuest();
      // 对局玩家 id：账号的 guest.id 是会话令牌，榜单/名单里存的是 accountId
      const myPlayerId = guest.id && String(guest.id).includes('.')
        ? String(guest.id).split('.')[0]
        : guest.id;

      const api = global.API;
      const $ = (id) => UI.$(id);
      const esc = (s) => UI.esc(s);
      const toast = (m) => UI.toast(m);

      // 随机观战
      const btnWatch = $('btnRandomWatch');
      const btnAnimeWatch = $('animeRandomWatch');
      const onWatch = () => api.send({ type: 'random_spectate' });
      if (btnWatch) btnWatch.addEventListener('click', onWatch);
      if (btnAnimeWatch) btnAnimeWatch.addEventListener('click', onWatch);

      // WS 订阅（api.on 返回退订函数 → 记进 teardown）
      this._teardown.push(api.on('spectating', (data) => {
        global.Router.navigate(`play.html?room=${data.roomId}&spectate=1`);
      }));
      this._teardown.push(api.on('error', (data) => {
        if (data && data.message) toast(data.message);
      }));
      if (btnWatch) this._teardown.push(() => btnWatch.removeEventListener('click', onWatch));
      if (btnAnimeWatch) this._teardown.push(() => btnAnimeWatch.removeEventListener('click', onWatch));

      // ---- 二次元看板娘大厅（受 FEATURE_ANIME 与 Settings.animeMode 控制） ----
      const animeLobby = $('animeLobby');
      const classicHero = $('classicHero');
      const classicPortals = $('classicPortals');
      const btnEnableAnime = $('btnEnableAnime');
      const animeStage = $('animeStage');
      const animeSwitchChar = $('animeSwitchChar');
      const animeZenBtn = $('animeZenBtn');
      const animeModeBtn = $('animeModeBtn');
      let lastGreetIdx = -1;
      let lastCharId = '';

      function syncAnimeLobby() {
        const A = global.Anime;
        const featureOn = !!(A && A.isFeatureOn());
        const enabled = !!(A && A.isEnabled());
        if (animeLobby) animeLobby.hidden = !enabled;
        if (classicHero) classicHero.hidden = enabled;
        if (classicPortals) classicPortals.hidden = enabled;
        if (btnEnableAnime) btnEnableAnime.hidden = !(featureOn && !enabled);
        if (!enabled || !A) return;
        const ch = A.activeChar();
        const img = $('animeStageImg');
        if (img && img.getAttribute('src') !== ch.portrait) {
          img.setAttribute('src', ch.portrait);
          img.alt = ch.name;
        }
        if ($('animeCharName')) $('animeCharName').textContent = ch.name;
        if ($('animeCharBadge')) $('animeCharBadge').textContent = ch.badge;
        if ($('animeCharTitle')) $('animeCharTitle').textContent = ch.title;
        if ($('animeModeLabel')) $('animeModeLabel').textContent = A.MODE_LABELS[A.mode()] || '完整演出';
        if (ch.id !== lastCharId) {
          lastCharId = ch.id;
          lastGreetIdx = 0;
          if ($('animeDialogueText')) $('animeDialogueText').textContent = (ch.greets && ch.greets[0]) || '';
        }
      }

      const onStageInteract = (ev) => {
        if (ev && ev.target && ev.target.closest && ev.target.closest('.anime-stage-actions')) return;
        const A = global.Anime;
        if (!A || !A.isEnabled()) return;
        const ch = A.activeChar();
        const picked = A.pickGreet(ch.id, lastGreetIdx);
        lastGreetIdx = picked.index;
        if ($('animeDialogueText')) $('animeDialogueText').textContent = picked.text;
      };
      const onStageKey = (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onStageInteract(ev);
        }
      };
      const onSwitchChar = (ev) => {
        ev.stopPropagation();
        if (global.Anime) global.Anime.cycleChar();
        syncAnimeLobby();
      };
      const onZenToggle = (ev) => {
        ev.stopPropagation();
        if (!animeLobby || !animeZenBtn) return;
        const zen = animeLobby.classList.toggle('is-zen');
        animeZenBtn.setAttribute('aria-pressed', zen ? 'true' : 'false');
        animeZenBtn.textContent = zen ? '恢复面板' : '欣赏角色';
      };
      const onModeCycle = () => {
        if (global.Anime) global.Anime.cycleMode();
        syncAnimeLobby();
      };
      const onEnableAnime = () => {
        if (global.Settings) global.Settings.set('animeMode', 'full');
        syncAnimeLobby();
      };

      if (animeStage) {
        animeStage.addEventListener('click', onStageInteract);
        animeStage.addEventListener('keydown', onStageKey);
        this._teardown.push(() => {
          animeStage.removeEventListener('click', onStageInteract);
          animeStage.removeEventListener('keydown', onStageKey);
        });
      }
      if (animeSwitchChar) {
        animeSwitchChar.addEventListener('click', onSwitchChar);
        this._teardown.push(() => animeSwitchChar.removeEventListener('click', onSwitchChar));
      }
      if (animeZenBtn) {
        animeZenBtn.addEventListener('click', onZenToggle);
        this._teardown.push(() => animeZenBtn.removeEventListener('click', onZenToggle));
      }
      if (animeModeBtn) {
        animeModeBtn.addEventListener('click', onModeCycle);
        this._teardown.push(() => animeModeBtn.removeEventListener('click', onModeCycle));
      }
      if (btnEnableAnime) {
        btnEnableAnime.addEventListener('click', onEnableAnime);
        this._teardown.push(() => btnEnableAnime.removeEventListener('click', onEnableAnime));
      }
      const onFeatures = () => syncAnimeLobby();
      global.addEventListener('tdshogi-features', onFeatures);
      global.addEventListener('tdshogi-characters', onFeatures);
      this._teardown.push(() => {
        global.removeEventListener('tdshogi-features', onFeatures);
        global.removeEventListener('tdshogi-characters', onFeatures);
      });
      if (global.Settings && typeof global.Settings.subscribe === 'function') {
        this._teardown.push(global.Settings.subscribe((_s, key) => {
          if (key === 'animeMode' || key === 'animeChar') syncAnimeLobby();
        }));
      }
      syncAnimeLobby();

      // ---- 首页动态数据 / 时制榜状态 ----
      const doc = global.document || null;
      const LEADERBOARD_CATEGORIES = ['overall', 'standard', 'ultra'];
      const POLL_MS = 5000;
      const LB_TAB_IDS = { overall: 'lbTabOverall', standard: 'lbTabStandard', ultra: 'lbTabUltra' };
      const tabsEl = $('leaderboardTabs');
      const lbStatusEl = $('leaderboardStatus');
      const lbEl = $('leaderboard');
      const homeStatusEl = $('homeStatus');
      const lbTabs = tabsEl && typeof tabsEl.querySelectorAll === 'function'
        ? Array.prototype.slice.call(tabsEl.querySelectorAll('[data-lb-category]'))
        : [];
      let alive = true;
      let activeCategory = 'overall';
      let homeReqId = 0;          // 只认最新一次 /api/home 请求
      let lbReqId = 0;            // 只认最新一次时制榜请求（切页签 / 卸载后自增，作废旧响应）
      let homeInFlight = false;
      let lbInFlight = false;
      let lbInFlightCategory = null;
      let lbRenderedCategory = null; // 当前 #leaderboard 里的行属于哪个时制
      let lbRenderedSignature = null; // 已渲染数据的指纹：同榜同数据不重建 DOM
      let overallLb = null;          // 最近一次 /api/home 返回的总榜（切回总榜时复用）
      let overallLbLoaded = false;
      let lbStatusKind = 'none';     // none | loading | error
      let homeStatusKind = 'none';   // none | error
      let pollTimer = null;
      // 先登记失效：unmount 后任何在途响应都不能再改 DOM
      this._teardown.push(() => {
        alive = false;
        homeReqId += 1;
        lbReqId += 1;
      });

      const isPageHidden = () => !!(doc && (doc.visibilityState === 'hidden' || doc.hidden === true));

      // ---- 状态提示（首页接口 / 排行榜接口各自独立，可单独重试与恢复） ----
      function paintHomeStatus(kind) {
        if (!homeStatusEl || kind === homeStatusKind) return;
        homeStatusKind = kind;
        if (kind === 'error') {
          homeStatusEl.hidden = false;
          homeStatusEl.classList.add('is-error');
          homeStatusEl.innerHTML = '<span class="home-status-text">首页数据加载失败，请稍后重试</span><button type="button" class="home-retry" data-home-retry>重试</button>';
        } else {
          homeStatusEl.hidden = true;
          homeStatusEl.classList.remove('is-error');
          homeStatusEl.innerHTML = '';
        }
      }

      function paintLbStatus(kind) {
        if (!lbStatusEl || kind === lbStatusKind) return;
        lbStatusKind = kind;
        lbStatusEl.classList.toggle('is-loading', kind === 'loading');
        lbStatusEl.classList.toggle('is-error', kind === 'error');
        if (kind === 'none') {
          lbStatusEl.hidden = true;
          lbStatusEl.innerHTML = '';
          return;
        }
        lbStatusEl.hidden = false;
        lbStatusEl.innerHTML = kind === 'loading'
          ? '<span class="lb-status-text">正在加载排行榜…</span>'
          : '<span class="lb-status-text">排行榜加载失败，请稍后重试</span><button type="button" class="lb-retry" data-lb-retry>重试</button>';
      }

      function showBoardLoading(category) {
        if (lbRenderedCategory !== category) {
          if (lbEl) lbEl.innerHTML = '';
          lbRenderedCategory = null;
          lbRenderedSignature = null;
        }
        paintLbStatus('loading');
        if (lbEl) lbEl.setAttribute('aria-busy', 'true');
      }

      function showBoardError() {
        if (lbEl) {
          lbEl.setAttribute('aria-busy', 'false');
          if (lbRenderedCategory !== activeCategory) {
            lbEl.innerHTML = '';
            lbRenderedCategory = null;
            lbRenderedSignature = null;
          }
        }
        paintLbStatus('error');
      }

      // 成功拿到某个时制的数据：同榜同数据时 renderLeaderboard 会直接复用旧 DOM（不重建、不丢焦点）
      function showLeaderboard(lb, category) {
        renderLeaderboard(lb, myPlayerId, category);
        paintLbStatus('none');
        if (lbEl) lbEl.setAttribute('aria-busy', 'false');
      }

      // ---- 请求（乱序：只接受最新请求；首页与榜单互不覆盖） ----
      async function loadHome(opts) {
        const force = !!(opts && opts.force);
        if (!alive) return;
        if (homeInFlight && !force) return; // 轮询不叠加；手动重试可强制发起
        const reqId = ++homeReqId;
        homeInFlight = true;
        try {
          const data = await global.ApiUtils.get('/api/home');
          if (!alive || reqId !== homeReqId) return; // 已卸载 / 已被更新的请求取代
          if (!data || typeof data !== 'object') throw new Error('bad home payload');
          renderStats(data.stats, data.recordsTotal);
          renderAnnouncements(data.announcements);
          renderRecent(data.recentBattles || []);
          // 总榜复用 /api/home 的返回，不再额外请求 /api/leaderboard?category=overall
          overallLb = data.leaderboard || { list: [], self: null };
          overallLbLoaded = true;
          if (activeCategory === 'overall') showLeaderboard(overallLb, 'overall');
          paintHomeStatus('none');
        } catch (e) {
          if (!alive || reqId !== homeReqId) return;
          console.error('load home failed', e);
          paintHomeStatus('error');
          // 总榜还没有任何可用数据时，让榜单区域也明确报错，而不是停在加载中
          if (activeCategory === 'overall' && !overallLbLoaded) showBoardError();
        } finally {
          if (reqId === homeReqId) homeInFlight = false;
        }
      }

      async function loadLeaderboard(category, opts) {
        const o = opts || {};
        // 总榜只从 /api/home 取；这里只负责标准 / 极速两个分时制榜
        if (!alive || (category !== 'standard' && category !== 'ultra')) return;
        if (!o.force && lbInFlight && lbInFlightCategory === category) return;
        const reqId = ++lbReqId;
        lbInFlight = true;
        lbInFlightCategory = category;
        if (o.showLoading) showBoardLoading(category);
        try {
          const data = await global.ApiUtils.get('/api/leaderboard?category=' + encodeURIComponent(category));
          if (!alive || reqId !== lbReqId || category !== activeCategory) return;
          if (!data || typeof data !== 'object' || !Array.isArray(data.list)) throw new Error('bad leaderboard payload');
          showLeaderboard(data, category);
        } catch (e) {
          if (!alive || reqId !== lbReqId || category !== activeCategory) return;
          console.error('load leaderboard failed', e);
          showBoardError();
        } finally {
          if (reqId === lbReqId) {
            lbInFlight = false;
            lbInFlightCategory = null;
          }
        }
      }

      // ---- 时制页签（总榜 / 标准 / 极速） ----
      function paintTabs() {
        lbTabs.forEach((tab) => {
          const on = tab.getAttribute('data-lb-category') === activeCategory;
          tab.classList.toggle('active', on);
          tab.setAttribute('aria-selected', on ? 'true' : 'false');
          tab.setAttribute('tabindex', on ? '0' : '-1');
        });
        if (lbEl) lbEl.setAttribute('aria-labelledby', LB_TAB_IDS[activeCategory] || 'lbTabOverall');
      }

      function focusTab(category) {
        const tab = lbTabs.find((t) => t.getAttribute('data-lb-category') === category);
        if (tab && typeof tab.focus === 'function') { try { tab.focus(); } catch (_) {} }
      }

      function switchCategory(category, opts) {
        const o = opts || {};
        if (!alive || LEADERBOARD_CATEGORIES.indexOf(category) < 0) return;
        if (category === activeCategory) {
          if (o.focus) focusTab(category);
          return;
        }
        activeCategory = category;
        // 作废旧时制在途的榜单请求：切回总榜后，旧的标准/极速响应不得写回
        lbReqId += 1;
        lbInFlight = false;
        lbInFlightCategory = null;
        paintTabs();
        if (o.focus) focusTab(category);
        if (category === 'overall') {
          if (overallLbLoaded) {
            // 总榜已有缓存：立即显示，不闪加载态；再静默刷新一次首页数据
            showLeaderboard(overallLb, 'overall');
            loadHome();
          } else {
            showBoardLoading('overall');
            loadHome();
          }
          return;
        }
        loadLeaderboard(category, { showLoading: true, force: true });
      }

      const onTabsClick = (ev) => {
        const target = ev && ev.target;
        const tab = target && typeof target.closest === 'function' ? target.closest('[data-lb-category]') : null;
        if (!tab) return;
        switchCategory(tab.getAttribute('data-lb-category'));
      };

      const onTabsKeydown = (ev) => {
        const key = ev && ev.key;
        if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
        const current = LEADERBOARD_CATEGORIES.indexOf(activeCategory);
        if (current < 0) return;
        let next;
        if (key === 'ArrowLeft') next = (current - 1 + LEADERBOARD_CATEGORIES.length) % LEADERBOARD_CATEGORIES.length;
        else if (key === 'ArrowRight') next = (current + 1) % LEADERBOARD_CATEGORIES.length;
        else if (key === 'Home') next = 0;
        else next = LEADERBOARD_CATEGORIES.length - 1;
        if (ev.preventDefault) ev.preventDefault();
        if (next === current) { focusTab(activeCategory); return; }
        switchCategory(LEADERBOARD_CATEGORIES[next], { focus: true });
      };

      // ---- 轮询 / 可见性：后台暂停，回到前台立即刷新并续上 ----
      function runPoll() {
        if (!alive || isPageHidden()) return;
        loadHome();
        // 总榜由 /api/home 一并刷新；只有切到标准/极速时才额外拉分时制榜
        if (activeCategory !== 'overall') loadLeaderboard(activeCategory);
      }

      function startPolling() {
        if (!alive || pollTimer != null || isPageHidden()) return;
        pollTimer = setInterval(runPoll, POLL_MS);
      }

      function stopPolling() {
        if (pollTimer != null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }

      const onVisibilityChange = () => {
        if (!alive) return;
        if (isPageHidden()) { stopPolling(); return; }
        runPoll();
        startPolling();
      };

      // ---- 事件绑定（统一记入 teardown） ----
      const onHomeStatusClick = (ev) => {
        const target = ev && ev.target;
        if (!target || typeof target.closest !== 'function' || !target.closest('[data-home-retry]')) return;
        if (activeCategory === 'overall' && !overallLbLoaded) showBoardLoading('overall');
        loadHome({ force: true });
      };
      const onLbStatusClick = (ev) => {
        const target = ev && ev.target;
        if (!target || typeof target.closest !== 'function' || !target.closest('[data-lb-retry]')) return;
        if (activeCategory === 'overall') {
          showBoardLoading('overall');
          loadHome({ force: true });
        } else {
          loadLeaderboard(activeCategory, { showLoading: true, force: true });
        }
      };
      if (tabsEl) {
        tabsEl.addEventListener('click', onTabsClick);
        tabsEl.addEventListener('keydown', onTabsKeydown);
        this._teardown.push(() => {
          tabsEl.removeEventListener('click', onTabsClick);
          tabsEl.removeEventListener('keydown', onTabsKeydown);
        });
      }
      if (homeStatusEl) {
        homeStatusEl.addEventListener('click', onHomeStatusClick);
        this._teardown.push(() => homeStatusEl.removeEventListener('click', onHomeStatusClick));
      }
      if (lbStatusEl) {
        lbStatusEl.addEventListener('click', onLbStatusClick);
        this._teardown.push(() => lbStatusEl.removeEventListener('click', onLbStatusClick));
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibilityChange);
        this._teardown.push(() => {
          if (typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibilityChange);
        });
      }
      this._teardown.push(stopPolling);

      // ---- 平台数据条 ----
      function renderStats(stats, recordsTotal) {
        const s = stats || {};
        $('statOnline').textContent = s.online != null ? s.online : '–';
        $('statPlaying').textContent = s.playing != null ? s.playing : '–';
        $('statWaiting').textContent = (s.waiting || 0) + (s.matching || 0);
        $('statReviewing').textContent = s.reviewing != null ? s.reviewing : '–';
        $('statRecords').textContent = recordsTotal != null ? recordsTotal : '–';
      }

      // ---- 公告 ----
      function renderAnnouncements(list) {
        const el = $('announcements');
        if (!el) return;
        if (!list || !list.length) {
          el.innerHTML = '<div style="color:var(--text-dim);font-size:13px;">暂无公告</div>';
          return;
        }
        el.innerHTML = list.slice(0, 5).map((a) => `
      <div class="announce-card">
        <div class="announce-title">${esc(a.title)}</div>
        <div class="announce-content">${esc(a.content)}</div>
        <div class="announce-date">${global.I18N.fmtDate(a.createdAt)}</div>
      </div>
    `).join('');
      }

      // ---- ELO 排行榜 ----
      // 数据指纹：同榜 + 同数据 + 同身份 → 不重写 innerHTML，避免轮询销毁行 DOM / 抢走焦点
      function leaderboardSignature(lb, myId) {
        const list = (lb && lb.list) || [];
        const self = (lb && lb.self) || null;
        const g = (global.NAV && global.NAV.getGuest) ? global.NAV.getGuest() : guest;
        return JSON.stringify({
          myId,
          myName: (g && g.name) || '',
          list: list.map((r) => [r.id, r.name == null ? null : r.name, r.rating, r.rankInfo && r.rankInfo.key]),
          self: self ? [self.rank, self.rating, self.rankInfo && self.rankInfo.key] : null,
        });
      }

      function renderLeaderboard(lb, myId, category) {
        const el = $('leaderboard');
        if (!el) return false;
        const cat = category || activeCategory;
        const sig = leaderboardSignature(lb, myId);
        if (lbRenderedCategory === cat && lbRenderedSignature === sig) return false;
        const list = (lb && lb.list) || [];
        if (!list.length) {
          el.innerHTML = '<div style="color:var(--text-dim);font-size:13px;">暂无对局记录</div>';
          lbRenderedCategory = cat;
          lbRenderedSignature = sig;
          return true;
        }
        // guest 是 mount 时读到的快照；hello 改名后 localStorage/对象已更新，
        // 这里按当前身份取名字，避免显示旧名或「我 ()」
        const g = (global.NAV && global.NAV.getGuest) ? global.NAV.getGuest() : guest;
        const myName = (g && g.name) || '';
        const selfLabel = myName ? `我 (${myName})` : '我';
        const rankBadge = (r) => (global.RankUI && typeof global.RankUI.badgeHtml === 'function' && r && r.rankInfo
          ? ' ' + global.RankUI.badgeHtml(r.rankInfo, { small: true }) : '');
        el.innerHTML = list.map((r, i) => `
      <div class="rank-row ${r.id === myId ? 'self' : ''}">
        <span class="rank-no ${i < 3 ? `top${i + 1}` : ''}">${i + 1}</span>
        <span class="rank-name" data-player-id="${esc(r.id)}">${esc(r.id === myId ? selfLabel : (r.name || r.id))}${rankBadge(r)}</span>
        <span class="rank-rating">${r.rating}</span>
      </div>
    `).join('');
        if (lb && lb.self && !list.find((r) => r.id === myId)) {
          el.insertAdjacentHTML('beforeend', `
        <div class="rank-row self">
          <span class="rank-no">${lb.self.rank}</span>
          <span class="rank-name">${esc(selfLabel)}${rankBadge(lb.self)}</span>
          <span class="rank-rating">${lb.self.rating}</span>
        </div>
      `);
        }
        lbRenderedCategory = cat;
        lbRenderedSignature = sig;
        return true;
      }

      // ---- 最新对局战报 ----
      function renderRecent(list) {
        const el = $('recentBattles');
        if (!el) return;
        if (!list.length) {
          el.innerHTML = '<div style="color:var(--text-dim);font-size:13px;">还没有完成的对局 —— 第一局就等你来下！</div>';
          return;
        }
        el.innerHTML = list.map((r) => {
          const names = r.names && r.names.length === 2 ? r.names : ['先手', '後手'];
          let resText;
          if (r.result === 'b') resText = `${names[0]} 胜`;
          else if (r.result === 'w') resText = `${names[1]} 胜`;
          else resText = r.resultDetail || '和棋';
          return `
        <div class="record-item" data-href="review.html?id=${encodeURIComponent(r.id)}">
          <div style="font-size:13px;display:flex;justify-content:space-between;gap:10px;">
            <span>
              <span data-player-id="${esc((r.playerIds && r.playerIds.b) || '')}">${esc(names[0])}</span>
              vs
              <span data-player-id="${esc((r.playerIds && r.playerIds.w) || '')}">${esc(names[1])}</span>
            </span>
            ${r.rated ? '<span style="font-size:11px;color:var(--gold-light);">ELO 战</span>' : ''}
          </div>
          <div class="r-result result-win">${esc(resText)}</div>
          <div style="font-size:11px;color:var(--text-dim);margin-top:3px;">${r.moveCount} 手 · ${global.I18N.fmt(r.createdAt)} · 点击复盘 →</div>
        </div>
      `;
        }).join('');
      }

      // 初始加载：默认只请求 /api/home（总榜复用其 leaderboard）；标准/极速按需再拉
      paintTabs();
      showBoardLoading('overall');
      loadHome({ force: true });
      startPolling();
    },

    unmount() {
      (this._teardown || []).forEach((fn) => { try { fn(); } catch (_) {} });
      this._teardown = [];
    },
  };

  global.Views.home = View;
})(window);
