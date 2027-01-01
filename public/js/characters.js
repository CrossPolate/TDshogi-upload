/**
 * characters.js — 角色寮（角色图鉴、出战装备与角色商城，View: `characters`，路由 `/characters`）
 *
 * 定位（对标雀魂「寮舍」）：
 *  - 内置五名角色（小春、雾岛 凛、白露、橘 枫、浅葱 水仙）对所有游客与注册用户免费，可直接装备；
 *  - 管理员另行上架的外置付费角色（type='character', price>0）仍会出现在本页「商城待解锁」，
 *    游客购买时引导登录/注册，已登录账号可用铜币购买解锁；
 *  - 选中的角色可一键设为大厅看板娘与对局出战角色（登录账号同步服务端，游客偏好留在本机）。
 */
(function (global) {
  'use strict';

  const UI = global.UI;

  const View = {
    title: '角色寮 · TDShogi',

    render() {
      return `
  <main class="container char-dorm">
    <header class="char-dorm-head card">
      <div>
        <div class="anime-panel-kicker" aria-hidden="true">CHARACTER DORM &nbsp; / &nbsp; 寮舎</div>
        <h1 class="char-dorm-title">角色寮</h1>
        <p class="char-dorm-sub">选择陪伴你进入大厅与棋局的角色。头像、名片和棋具可在<a href="profile.html#items">个人装扮</a>中单独更换。</p>
      </div>
      <div class="char-dorm-wallet" id="charDormWallet">
        <span class="char-wallet-pill" id="charWalletPill">加载中…</span>
        <a class="btn btn-ghost btn-sm" href="profile.html" id="charLoginBtn" hidden>登录 / 注册</a>
      </div>
    </header>

    <div class="char-dorm-body">
      <section class="char-dorm-list card">
        <div class="char-dorm-toolbar">
          <div class="char-filter-tabs" id="charFilterTabs" role="tablist">
            <button type="button" class="char-filter-tab active" data-filter="all" role="tab" aria-selected="true">全部角色</button>
            <button type="button" class="char-filter-tab" data-filter="owned" role="tab" aria-selected="false">已持有</button>
            <button type="button" class="char-filter-tab" data-filter="shop" role="tab" aria-selected="false">商城待解锁</button>
          </div>
          <span class="char-dorm-count" id="charDormCount">0 位角色</span>
        </div>
        <div class="char-grid" id="charGrid"></div>
      </section>

      <aside class="char-detail card" id="charDetail">
        <div class="char-detail-art">
          <img id="charDetailImg" src="/img/anime/koharu.webp" alt="角色立绘">
          <div class="char-detail-vignette"></div>
          <div class="char-detail-badges">
            <span class="char-rarity-tag" id="charDetailRarity">R</span>
            <span class="char-badge-tag" id="charDetailBadge">見習</span>
          </div>
        </div>
        <div class="char-detail-info">
          <div class="char-detail-head">
            <h2 id="charDetailName">小春</h2>
            <span class="char-detail-title" id="charDetailTitle">天锻道场见习生</span>
          </div>
          <p class="char-detail-desc" id="charDetailDesc"></p>

          <div class="char-detail-quote" id="charDetailQuoteBox" role="button" tabindex="0" title="点击切换台词">
            <div class="char-detail-quote-head">
              <span>角色台词</span>
              <span class="char-detail-quote-hint">点击切换下一句</span>
            </div>
            <p id="charDetailQuote"></p>
          </div>

          <div class="char-detail-actions" id="charDetailActions"></div>
          <div class="char-detail-msg" id="charDetailMsg" role="status" aria-live="polite" hidden></div>
        </div>

        <form class="char-redeem" id="charRedeemForm" hidden>
          <input class="input" id="charRedeemInput" placeholder="输入角色 / 铜币兑换码" maxlength="32" autocomplete="off">
          <button class="btn btn-ghost btn-sm" type="submit">兑换</button>
        </form>
      </aside>
    </div>
  </main>`;
    },

    mount() {
      this._teardown = [];
      const td = this._teardown;
      const $ = (id) => UI.$(id);
      const esc = (s) => UI.esc(s);
      const toast = (m) => UI.toast(m);
      const A = global.Anime;

      let alive = true;
      td.push(() => { alive = false; });

      let filter = 'all';
      let selectedId = A ? A.activeChar().id : 'char_koharu';
      let quoteIdx = 0;
      let busy = false;

      function setMsg(text, isErr) {
        const el = $('charDetailMsg');
        if (!el) return;
        if (!text) {
          el.hidden = true;
          el.textContent = '';
          el.className = 'char-detail-msg';
          return;
        }
        el.hidden = false;
        el.textContent = text;
        el.className = 'char-detail-msg ' + (isErr ? 'is-err' : 'is-ok');
      }

      function renderAll() {
        if (!alive || !A) return;
        const roster = A.getRoster();
        const all = roster.characters || [];
        const ownedCount = all.filter((c) => c.owned).length;

        // 顶部钱包 / 游客提示
        const walletPill = $('charWalletPill');
        const loginBtn = $('charLoginBtn');
        const redeemForm = $('charRedeemForm');
        if (walletPill) {
          walletPill.textContent = roster.loggedIn
            ? `💰 ${roster.wallet.coin} 铜币 · 已持有 ${ownedCount}/${all.length}`
            : `游客可直接使用 ${ownedCount} 位角色 · 登录可保存装扮`;
        }
        if (loginBtn) loginBtn.hidden = roster.loggedIn;
        if (redeemForm) redeemForm.hidden = !roster.loggedIn;

        // 筛选列表
        const filtered = all.filter((c) => {
          if (filter === 'owned') return c.owned;
          if (filter === 'shop') return !c.owned;
          return true;
        });
        if ($('charDormCount')) $('charDormCount').textContent = `${filtered.length} 位角色`;

        // 保证选中项有效
        if (!all.some((c) => c.id === selectedId) && all.length) {
          selectedId = roster.equippedId || all[0].id;
        }

        const grid = $('charGrid');
        if (grid) {
          if (!filtered.length) {
            grid.innerHTML = `<div class="char-grid-empty">${filter === 'shop' ? '暂无待解锁的新角色，敬请期待后续上新！' : '暂无角色'}</div>`;
          } else {
            grid.innerHTML = filtered.map((c) => {
              const isSel = c.id === selectedId;
              const isEq = c.id === roster.equippedId;
              let statusHtml;
              if (isEq) statusHtml = '<span class="char-card-status is-equipped">出战中</span>';
              else if (c.owned) statusHtml = '<span class="char-card-status is-owned">已持有</span>';
              else if (c.limited) statusHtml = '<span class="char-card-status is-locked">限定</span>';
              else statusHtml = `<span class="char-card-status is-price">💰 ${c.price}</span>`;
              return `
                <button type="button" class="char-card${isSel ? ' is-selected' : ''}${c.owned ? '' : ' is-locked'}" data-char-id="${esc(c.id)}">
                  <img class="char-card-img" src="${esc(c.portrait)}" alt="${esc(c.name)}" loading="lazy">
                  <div class="char-card-vignette"></div>
                  <span class="char-card-rarity rarity-${esc(c.rarity)}">${esc(c.rarity)}</span>
                  ${statusHtml}
                  <div class="char-card-foot">
                    <strong>${esc(c.name)}</strong>
                    <small>${esc(c.title)}</small>
                  </div>
                </button>`;
            }).join('');
          }
        }

        // 右侧详情
        const cur = all.find((c) => c.id === selectedId) || all[0];
        if (!cur) return;
        const img = $('charDetailImg');
        if (img && img.getAttribute('src') !== cur.portrait) {
          img.src = cur.portrait;
          img.alt = cur.name;
        }
        if ($('charDetailRarity')) {
          $('charDetailRarity').textContent = cur.rarity;
          $('charDetailRarity').className = 'char-rarity-tag rarity-' + cur.rarity;
        }
        if ($('charDetailBadge')) $('charDetailBadge').textContent = cur.badge;
        if ($('charDetailName')) $('charDetailName').textContent = cur.name;
        if ($('charDetailTitle')) $('charDetailTitle').textContent = cur.title;
        if ($('charDetailDesc')) $('charDetailDesc').textContent = cur.desc || cur.subtitle || '';
        const greets = cur.greets || [];
        if ($('charDetailQuote')) {
          $('charDetailQuote').textContent = greets[quoteIdx % Math.max(1, greets.length)] || '';
        }

        const actions = $('charDetailActions');
        if (actions) {
          const isEq = cur.id === roster.equippedId;
          if (isEq) {
            actions.innerHTML = '<button type="button" class="btn btn-ghost btn-lg char-act-btn" disabled>✓ 当前看板娘 / 出战中</button>';
          } else if (cur.owned) {
            actions.innerHTML = `<button type="button" class="btn btn-primary btn-lg char-act-btn" data-act="equip" ${busy ? 'disabled' : ''}>设为当前角色并出战</button>`;
          } else if (cur.limited) {
            actions.innerHTML = '<button type="button" class="btn btn-ghost btn-lg char-act-btn" disabled>限定角色 · 活动或兑换码获取</button>';
          } else if (!roster.loggedIn) {
            actions.innerHTML = `<a class="btn btn-primary btn-lg char-act-btn" href="profile.html">登录账号购买（💰 ${cur.price} 铜币）</a>`;
          } else {
            const enough = roster.wallet.coin >= cur.price;
            actions.innerHTML = `<button type="button" class="btn btn-primary btn-lg char-act-btn" data-act="buy" ${busy || !enough ? 'disabled' : ''}>${enough ? `购买解锁（💰 ${cur.price} 铜币）` : `铜币不足（需 ${cur.price}，当前 ${roster.wallet.coin}）`}</button>`;
          }
        }
      }

      // 事件监听
      const tabsEl = $('charFilterTabs');
      const onTabClick = (ev) => {
        const btn = ev.target && ev.target.closest && ev.target.closest('[data-filter]');
        if (!btn) return;
        filter = btn.getAttribute('data-filter') || 'all';
        tabsEl.querySelectorAll('[data-filter]').forEach((b) => {
          const act = b === btn;
          b.classList.toggle('active', act);
          b.setAttribute('aria-selected', act ? 'true' : 'false');
        });
        renderAll();
      };
      if (tabsEl) {
        tabsEl.addEventListener('click', onTabClick);
        td.push(() => tabsEl.removeEventListener('click', onTabClick));
      }

      const gridEl = $('charGrid');
      const onGridClick = (ev) => {
        const card = ev.target && ev.target.closest && ev.target.closest('[data-char-id]');
        if (!card) return;
        selectedId = card.getAttribute('data-char-id');
        quoteIdx = 0;
        setMsg('');
        renderAll();
      };
      if (gridEl) {
        gridEl.addEventListener('click', onGridClick);
        td.push(() => gridEl.removeEventListener('click', onGridClick));
      }

      const quoteBox = $('charDetailQuoteBox');
      const onQuoteClick = () => {
        quoteIdx += 1;
        renderAll();
      };
      if (quoteBox) {
        quoteBox.addEventListener('click', onQuoteClick);
        td.push(() => quoteBox.removeEventListener('click', onQuoteClick));
      }

      const actionsEl = $('charDetailActions');
      const onActClick = async (ev) => {
        const btn = ev.target && ev.target.closest && ev.target.closest('[data-act]');
        if (!btn || busy || !A) return;
        const act = btn.getAttribute('data-act');
        busy = true;
        setMsg('');
        renderAll();
        try {
          if (act === 'equip') {
            const r = await A.equipChar(selectedId);
            if (!alive) return;
            if (r.ok) {
              toast(`已切换出战角色：${r.character.name}`);
              setMsg(`已将「${r.character.name}」设为看板娘与对局出战角色。`, false);
            } else {
              setMsg(r.error || '切换失败', true);
            }
          } else if (act === 'buy') {
            const r = await A.buyChar(selectedId);
            if (!alive) return;
            if (r.ok) {
              await A.equipChar(selectedId);
              toast('购买成功！已自动设为出战角色');
              setMsg('解锁成功，已为你设为看板娘与出战角色！', false);
            } else {
              setMsg(r.error || '购买失败', true);
            }
          }
        } finally {
          busy = false;
          if (alive) renderAll();
        }
      };
      if (actionsEl) {
        actionsEl.addEventListener('click', onActClick);
        td.push(() => actionsEl.removeEventListener('click', onActClick));
      }

      const redeemForm = $('charRedeemForm');
      const onRedeem = async (ev) => {
        ev.preventDefault();
        if (busy || !A) return;
        const input = $('charRedeemInput');
        const code = input ? input.value.trim() : '';
        if (!code) return setMsg('请输入兑换码', true);
        busy = true;
        setMsg('');
        renderAll();
        try {
          const r = await A.redeemCode(code);
          if (!alive) return;
          if (r.ok) {
            if (input) input.value = '';
            toast('兑换成功！');
            setMsg('兑换成功，角色/铜币已到账。', false);
          } else {
            setMsg(r.error || '兑换失败', true);
          }
        } finally {
          busy = false;
          if (alive) renderAll();
        }
      };
      if (redeemForm) {
        redeemForm.addEventListener('submit', onRedeem);
        td.push(() => redeemForm.removeEventListener('submit', onRedeem));
      }

      const onRoster = () => renderAll();
      global.addEventListener('tdshogi-characters', onRoster);
      td.push(() => global.removeEventListener('tdshogi-characters', onRoster));

      renderAll();
      if (A) A.syncRoster();
    },

    unmount() {
      (this._teardown || []).forEach((fn) => { try { fn(); } catch (_) {} });
      this._teardown = [];
    },
  };

  global.Views = global.Views || {};
  global.Views.characters = View;
})(window);
