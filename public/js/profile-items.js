/**
 * profile-items.js — 个人页「我的装扮」卡片
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（guest / isSelf）通过 ctx 的 getter 读取。
 * ⚠️ 加载顺序：必须在 `profile.js` 之前。
 */
(function (global) {
  'use strict';

  function init(ctx) {
    const { $, esc, sessionToken, toast, container, td, on, isLoggedIn } = ctx;

      // ⚠️ 2026-10-03 新功能：道具系统骨架 —— 个人页「🎒 我的装扮」区块
      //
      // 见 design/tdshogi-items/DESIGN.md §9 前端落点；REST 契约见 §6。
      // - 仅登录账号可用：游客（guest.id 不含 '.'）只显示引导、**不发任何请求**。
      // - 渲染遵循「服务端下发为准」：目录/拥有/装备/钱包全部来自 `GET /api/items`，
      //   前端不另抄一份规则（槽位顺序与 src/items/catalog.js 的 SLOTS 对齐）。
      // - 所有写操作（装备/购买/兑换）成功后用**返回数据局部刷新**并 toast；
      //   失败（含 401）在卡片内的 `#itemsMsg` 显示可见提示，绝不静默。
      // 说明：本段自包含，不改动本页既有逻辑；放在 `setupViewMode()` 之前，
      // 并在只读视图（看别人的个人页）自行隐藏整卡。
      // SPA：由 mount 调用（不再在模块加载时自启）；元素监听经 on() 记进 teardown，
      // 试听音频在 unmount 时停掉（td.push(stopPreview)）。
      // ==================================================================
      function initItemsCard() {
        const card = $('itemsCard');
        if (!card) return;
        // 只读视图：我的装扮与「被查看者」无关 → 整卡隐藏
        if (!ctx.isSelf) { card.style.display = 'none'; return; }

        const SLOT_LABELS = {
          character: '角色',
          avatar: '头像',
          'bgm-menu': '菜单BGM',
          'bgm-game': '开局BGM',
          'bgm-endgame': '终盘BGM',
          sprite: '立绘',
          pieces: '棋子',
          board: '棋盘',
          byoyomi: '读秒音',
        };
        // 与 src/items/catalog.js 的 SLOTS 顺序一致
        const SLOTS = ['character', 'avatar', 'bgm-menu', 'bgm-game', 'bgm-endgame', 'sprite', 'pieces', 'board', 'byoyomi'];
        // BGM 可自由装配到任意一栏（菜单/开局/终盘），顺序与 SLOTS 中 BGM 槽一致
        const BGM_SLOTS = [['bgm-menu', '菜单'], ['bgm-game', '开局'], ['bgm-endgame', '终盘']];
        const el = (id) => $(id);

        // 本地快照：接口返回值合并后整体重渲染（局部刷新，不再整页拉取）
        let snap = { wallet: { coin: 0 }, owned: [], equipped: {}, catalog: [] };
        let catFilter = 'all';
        let searchQ = '';

        const isOwned = (id) => (snap.owned || []).indexOf(id) >= 0;
        const catById = (id) => (snap.catalog || []).find((c) => c.id === id) || null;

        function artOf(it, thumb) {
          if (!it || !it.asset) return '<span class="glyph">❔</span>';
          const a = it.asset;
          // ⚠️ 2026-11-18：槽位缩略图必须限尺寸（thumb），否则大头像/立绘按原图尺寸
          // 渲染会把装备栏撑大；商城卡片不传 thumb，仍由 .shop-card-art CSS 约束。
          // ⚠️ 2026-10-08：棋子图集商品只显示**一枚**棋子（玉将 cell），不铺整张图集
          if (it.type === 'pieces' && a.kind === 'image' && a.value) {
            const size = thumb || 64;
            return `<div class="piece-img shop-piece-cell" style="width:${size}px;height:${size}px;`
              + `background-image:url('${esc(a.value)}');background-position:0 0;`
              + `background-size:${8 * size}px auto;vertical-align:middle;"></div>`;
          }
          if (a.kind === 'image' && a.value) {
            const dim = thumb
              ? ` style="width:${thumb}px;height:${thumb}px;object-fit:cover;border-radius:6px;vertical-align:middle;"`
              : '';
            return `<img src="${esc(a.value)}" alt="" loading="lazy"${dim}>`;
          }
          if (a.kind === 'audio') return '<span class="glyph">🎵</span>';
          if (a.kind === 'audiopack') return '<span class="glyph">🎙</span>';
          return `<span class="glyph">${esc(a.value)}</span>`;
        }
        function unlockHint(it) {
          const u = it && it.unlock;
          if (!u) return '';
          return u.type === 'level' ? `需 Lv.${u.value}` : u.type === 'games' ? `需 ${u.value} 局` : '';
        }
        // 卡片内可见提示（成功金色 / 失败红色）；空字符串 → 收起
        function note(msg, isErr) {
          const box = el('itemsMsg');
          if (!box) return;
          if (!msg) {
            box.style.display = 'none';
            box.className = 'shop-msg';
            box.textContent = '';
            return;
          }
          box.className = 'shop-msg ' + (isErr ? 'err' : 'ok');
          box.textContent = msg;
        }

        // ---- 渲染 ----
        function renderSlots() {
          el('itemsSlots').innerHTML = SLOTS.map((slot) => {
            const eqId = snap.equipped ? snap.equipped[slot] : null;
            const it = eqId ? catById(eqId) : null;
            const name = it ? esc(it.name) : '未装备';
            return `<div class="shop-slot${it ? '' : ' empty'}"${it ? ` data-unequip="${slot}"` : ''} title="${it ? '点击卸下' + esc(it.name) : SLOT_LABELS[slot]}">`
              + `<div class="shop-slot-label">${SLOT_LABELS[slot]}</div>`
              + `<div class="shop-slot-name">${it ? artOf(it, 22) + ' ' : ''}${name}</div>`
              + (it ? `<button class="btn btn-ghost btn-sm shop-slot-unequip" data-unequip="${slot}" type="button">卸下</button>` : '')
              + `</div>`;
          }).join('');
        }

        function filteredCatalog() {
          const q = searchQ.trim().toLowerCase();
          return (snap.catalog || []).filter((it) => {
            // ⚠️ 2026-10-11（问题3）：**限定装扮**不进商城陈列（无法购买）。
            // 例外：已拥有的限定项仍显示，作为装备入口（否则拿到也无处装备）。
            if (it.limited && !isOwned(it.id)) return false;
            if (catFilter !== 'all' && it.type !== catFilter) return false;
            if (q) {
              const hay = ((it.name || '') + (it.desc || '') + (it.id || '')).toLowerCase();
              if (hay.indexOf(q) < 0) return false;
            }
            return true;
          });
        }

        function itemCard(it) {
          const owned = isOwned(it.id);
          const free = it.price === null;
          const isBgm = it.type === 'bgm';
          const eq = snap.equipped || {};
          // BGM 可装配到任意 BGM 栏：以 equipped 里实际占用情况判断（同一首可装多栏）
          const bgmEquippedSlots = isBgm ? BGM_SLOTS.filter(([slot]) => eq[slot] === it.id).map(([slot]) => slot) : [];
          // ⚠️ 2026-10-12（P1-④）：槽位用服务端下发的 `it.equipSlot`（唯一真相源），不再自算——
          // 自算遇到"缺 role 的 BGM"会退化成 'bgm'（非法槽 → 装备必报「槽位不合法」）。
          const equipSlot = it.equipSlot || (isBgm && it.role ? 'bgm-' + it.role : it.type);
          const equippedSlot = isBgm ? (bgmEquippedSlots[0] || null) : (eq[equipSlot] === it.id ? equipSlot : null);
          const rarity = it.rarity || 'N';
          const unlocked = unlockHint(it);
          const audioSrc = it.asset && it.asset.kind === 'audio' && it.asset.value ? it.asset.value : null;
          const previewBtn = audioSrc
            ? `<button class="btn btn-ghost btn-sm shop-preview" data-preview="${esc(audioSrc)}" type="button" title="试听" aria-label="试听">▶</button>`
            : '';
          let action;
          if (isBgm) {
            if (owned || free) {
              // 装配栏选择放在卡片正文里（每个 BGM 栏一个按钮，点已装配的栏可卸下）
              action = '';
            } else {
              action = `<button class="btn btn-primary btn-sm" data-buy="${esc(it.id)}" type="button">购买</button>`;
            }
          } else if (equippedSlot) {
            action = `<button class="btn btn-ghost btn-sm" disabled type="button">已装备</button>`;
          } else if (owned || free) {
            action = `<button class="btn btn-primary btn-sm" data-equip="${esc(it.id)}" data-slot="${esc(equipSlot)}" type="button">装备</button>`;
          } else {
            action = `<button class="btn btn-primary btn-sm" data-buy="${esc(it.id)}" type="button">购买</button>`;
          }
          const bgmSlotRow = (isBgm && (owned || free))
            ? `<div class="shop-bgm-slots"><span class="shop-bgm-label">装配到</span>`
              + BGM_SLOTS.map(([slot, label]) => {
                const on = eq[slot] === it.id;
                return on
                  ? `<button class="btn btn-primary btn-sm shop-bgm-slot active" data-unequip="${slot}" type="button" title="点击从${label}栏卸下">${label}✓</button>`
                  : `<button class="btn btn-ghost btn-sm shop-bgm-slot" data-equip="${esc(it.id)}" data-slot="${slot}" type="button">${label}</button>`;
              }).join('')
              + `</div>`
            : '';
          const priceHtml = free
            ? `<span class="shop-price free">自带</span>`
            : owned
              ? `<span class="shop-price owned">已拥有</span>`
              : `<span class="shop-price">💰 ${esc(String(it.price))}</span>`;
          const fullDesc = (it.desc || SLOT_LABELS[it.type] || it.type) + (unlocked ? ' · ' + unlocked : '');
          return `<div class="shop-card rarity-${esc(rarity)}${equippedSlot ? ' equipped' : ''}">`
            + `<div class="shop-card-badge rarity-${esc(rarity)}">${esc(rarity)}</div>`
            + (equippedSlot
              ? `<div class="shop-card-badge equipped-tag">装备中</div>`
              : owned ? `<div class="shop-card-badge owned">已拥有</div>` : '')
            + `<div class="shop-card-art">${artOf(it)}</div>`
            + `<div class="shop-card-body">`
            + `<div class="shop-card-name" title="${esc(it.name)}">${esc(it.name)}</div>`
            + `<div class="shop-card-desc" title="${esc(fullDesc)}">${esc(fullDesc)}</div>`
            + bgmSlotRow
            + `<div class="shop-card-foot">${priceHtml}<span class="shop-actions">${previewBtn}${action}</span></div>`
            + `</div></div>`;
        }

        function renderShop() {
          const list = filteredCatalog();
          el('itemsShopGrid').innerHTML = list.map(itemCard).join('')
            || '<div class="shop-empty">没有符合条件的商品</div>';
        }

        function render() {
          el('itemsCoin').textContent = (snap.wallet && snap.wallet.coin) || 0;
          renderSlots();
          renderShop();
        }

        // ---- 接口操作（成功后局部刷新 + toast；失败可见提示） ----
        const token = () => sessionToken();

        async function loadSnapshot() {
          try {
            const data = await global.ApiUtils.get('/api/items', { accountToken: token() });
            if (!data || !data.ok) { note((data && data.error) || '道具数据加载失败', true); return; }
            if (!$('itemsCoin')) return; // SPA：已切页，回调回来时 DOM 已销毁 → 放弃写入
            snap = {
              wallet: data.wallet || { coin: 0 },
              owned: data.owned || [],
              equipped: data.equipped || {},
              catalog: data.catalog || [],
            };
            note(''); // 成功后收起提示
            applyAppearanceFromEquipped();
            render();
          } catch (e) {
            // ⚠️ `ApiUtils.get` 失败只抛 `HTTP <status>`（不像 post 会带服务端 {error}）→
            // 401 补一句可读文案；其它失败同样可见，不静默。
            const msg = (e && e.message) || '';
            note('道具加载失败：' + (/401/.test(msg) ? '登录状态已失效，请重新登录' : (msg || '请稍后重试')), true);
          }
        }

        async function doEquip(slot, itemId) {
          try {
            const res = await global.ApiUtils.post('/api/items/equip', { token: token(), slot, itemId });
            if (res && res.ok) {
              // ⚠️ 2026-10-08 修复：res.equipped 是原始 store 数据（不含 DEFAULT_EQUIP 回落），
              // 直接覆盖会丢掉默认装备 → 改用 loadSnapshot 重刷完整快照。
              await loadSnapshot();
              if (slot.indexOf('bgm-') === 0 && window.Sound && window.Sound.initFromServer) {
                window.Sound.initFromServer();
              }
              toast(itemId === null ? '已卸下装扮' : '已更新装备');
            } else {
              note((res && res.error) || '装备失败', true);
            }
          } catch (e) { note('装备失败：' + ((e && e.message) || '请稍后重试'), true); }
        }

        /**
         * 按当前 equipped 写入棋子图集 / 读秒音（board.js / Sound 读全局）。
         * ⚠️ `window.PIECE_ATLAS_DEFAULT` 是**棋盘栈共享的装扮配置**（board.js / pieces.js /
         * sound.js 都读写它），不是本页句柄——保留跨页生效，**不在 unmount 清理**
         * （清了会导致离开个人页后棋子皮肤丢失）。
         */
        function applyAppearanceFromEquipped() {
          const eq = snap.equipped || {};
          const cat = (id) => (id ? catById(id) : null);
          const pieces = cat(eq.pieces);
          // 未装备 → 回到游戏基础图集（不是商品默认装扮）
          window.PIECE_ATLAS_DEFAULT = (pieces && pieces.asset && pieces.asset.value) || 'pieces/kinki.png';
          // 棋盘纹理：与 Sound 启动时同一入口（CSS 变量），棋盘已渲染也会即时换肤
          const board = cat(eq.board);
          if (window.Sound && window.Sound.setBoardSkin) {
            window.Sound.setBoardSkin((board && board.asset && board.asset.value) || null);
          }
          try { document.dispatchEvent(new CustomEvent('tdshogi-appearance')); } catch (_) {}
          const byo = cat(eq.byoyomi);
          if (window.Sound && window.Sound.setByoyomiVariant) {
            // 未装备 / 旧 synth 项 → null（静音），不再默认合成
            const val = byo && byo.asset && byo.asset.kind !== 'synth' ? byo.asset.value : null;
            window.Sound.setByoyomiVariant(val);
          }
        }

        // ---- 试听（BGM 小按钮） ----
        // 播放/互斥/恢复主 BGM 统一由 Sound.playBgmPreview 接管（BGM 单通道独占）：
        // 试听期间主页 BGM 暂时静音，停止/播完后自动恢复；音效不受影响。
        let previewSrc = null;
        function resetPreviewButtons() {
          container.querySelectorAll('.shop-preview.playing').forEach((b) => {
            b.classList.remove('playing');
            b.textContent = '▶';
            b.title = '试听';
            b.setAttribute('aria-label', '试听');
          });
        }
        function stopPreview() {
          if (previewSrc === null) return;
          previewSrc = null;
          if (window.Sound && window.Sound.stopBgmPreview) window.Sound.stopBgmPreview();
          resetPreviewButtons();
        }
        function togglePreview(btn, src) {
          if (previewSrc === src) { stopPreview(); return; }
          previewSrc = src;
          resetPreviewButtons();
          const onError = (reason) => {
            if (previewSrc !== src) return;
            previewSrc = null;
            resetPreviewButtons();
            note(reason === 'blocked' ? '试听被浏览器拦截，请再点一次' : '试听失败：音频不可用', true);
          };
          const ok = (window.Sound && window.Sound.playBgmPreview)
            ? window.Sound.playBgmPreview(src, {
                onEnded: () => {
                  if (previewSrc !== src) return;
                  previewSrc = null;
                  resetPreviewButtons();
                },
                onError,
              })
            : false;
          if (!ok) { previewSrc = null; resetPreviewButtons(); note('试听失败：音频不可用', true); return; }
          btn.classList.add('playing');
          btn.textContent = '■';
          btn.title = '停止试听';
          btn.setAttribute('aria-label', '停止试听');
        }
        // SPA：切页时停掉试听、恢复 BGM（否则音频会跟到别的页面继续响）
        td.push(stopPreview);

        async function doBuy(itemId) {
          const it = catById(itemId);
          try {
            const res = await global.ApiUtils.post('/api/items/buy', { token: token(), itemId });
            if (res && res.ok) {
              if (res.wallet) snap.wallet = res.wallet; // 局部刷新：钱包
              if (res.owned) snap.owned = res.owned;    // 局部刷新：拥有清单
              render();
              toast(`已购买「${it ? it.name : itemId}」`);
            } else {
              note((res && res.error) || '购买失败', true);
            }
          } catch (e) { note('购买失败：' + ((e && e.message) || '请稍后重试'), true); }
        }

        async function doRedeem() {
          const input = el('itemsCode');
          const code = (input.value || '').trim();
          if (!code) { note('请输入兑换码', true); return; }
          try {
            const res = await global.ApiUtils.post('/api/items/redeem', { token: token(), code });
            if (res && res.ok) {
              if (res.wallet) snap.wallet = res.wallet;
              if (res.owned) snap.owned = res.owned;
              input.value = '';
              render();
              toast('兑换成功');
              note('兑换成功', false);
            } else {
              note((res && res.error) || '兑换失败', true);
            }
          } catch (e) { note('兑换失败：' + ((e && e.message) || '请稍后重试'), true); }
        }

        // ---- 事件委托（列表可整体重渲染也不丢监听） ----
        function onGridClick(e) {
          const pv = e.target.closest('[data-preview]');
          if (pv) return togglePreview(pv, pv.getAttribute('data-preview'));
          const un = e.target.closest('[data-unequip]');
          if (un) return doEquip(un.getAttribute('data-unequip'), null);
          const eq = e.target.closest('[data-equip]');
          if (eq) return doEquip(eq.getAttribute('data-slot'), eq.getAttribute('data-equip'));
          const buy = e.target.closest('[data-buy]');
          if (buy) return doBuy(buy.getAttribute('data-buy'));
          return undefined;
        }
        on(el('itemsSlots'), 'click', (e) => {
          const b = e.target.closest('[data-unequip]');
          if (b) doEquip(b.getAttribute('data-unequip'), null);
        });
        on(el('itemsShopGrid'), 'click', onGridClick);
        on(el('btnRedeem'), 'click', doRedeem);
        on(el('itemsCode'), 'keydown', (e) => { if (e.key === 'Enter') doRedeem(); });
        // 分类页签
        const tabsBox = el('itemsCatTabs');
        if (tabsBox) {
          on(tabsBox, 'click', (e) => {
            const b = e.target.closest('[data-cat]');
            if (!b) return;
            catFilter = b.getAttribute('data-cat') || 'all';
            tabsBox.querySelectorAll('.shop-tab').forEach((t) => {
              t.classList.toggle('active', t.getAttribute('data-cat') === catFilter);
            });
            renderShop();
          });
        }
        // 搜索
        const searchInput = el('itemsSearch');
        if (searchInput) {
          on(searchInput, 'input', () => {
            searchQ = searchInput.value || '';
            renderShop();
          });
        }

        // ---- 初始化：按登录态分流 ----
        if (!isLoggedIn(ctx.guest.id)) {
          el('itemsGuest').style.display = 'block';
          el('itemsBody').style.display = 'none';
          return; // 游客：不发请求
        }
        el('itemsGuest').style.display = 'none';
        el('itemsBody').style.display = 'block';
        render();        // 先用空快照画骨架（目录显示"加载中"占位）
        loadSnapshot();  // 拉取真实数据后重渲染
      }

    return {
      initItemsCard,
    };
  }

  global.ProfileItems = { init };
})(window);
