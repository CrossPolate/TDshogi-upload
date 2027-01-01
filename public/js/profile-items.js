/**
 * profile-items.js — 个人页「我的装扮」卡片
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（guest / isSelf）通过 ctx 的 getter 读取。
 * ⚠️ 加载顺序：必须在 `profile.js` 之前。
 */
(function (global) {
  'use strict';

  // ==================================================================
  // 棋盘 / 棋子皮肤属性（2026-12-27）
  //
  // 约定：`html[data-board-skin="kaya|sumi|<物品 skin 键>"]`、
  //       `html[data-piece-skin="kinki|ryoko|minase|kaisei|yuji|<物品 skin 键>"]`；
  //       未装备 / 卸下 / 失效时**移除属性**（不写空串），CSS 回退基础样式。
  //       五套内置棋子由 skins.css 按属性强制图源；旧上传/外置项（item-*）无对应规则，
  //       由棋子内联图源回退。缩略图带 .shop-piece-cell，始终不跟随当前装备皮肤。
  // 皮肤键来自服务端 appearance / 快照的 `skin` 字段，前端不自行发明业务规则；
  // 启动时由本模块兜底拉一次 `/api/items/bgm-roles`，保证任意页面刷新后也生效
  // （实时换装由 applyAppearanceFromEquipped 写入，不依赖重新加载）。
  // ==================================================================
  const SKIN_ATTRS = [['boardSkin', 'data-board-skin'], ['pieceSkin', 'data-piece-skin']];

  function normalizeSkinToken(value) {
    const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : '';
  }

  /** 把皮肤键写入/移除 html 属性；非法或空值一律视为“未装备”。 */
  function writeSkinAttr(attr, value) {
    const doc = global.document;
    const root = doc && doc.documentElement;
    if (!root || typeof root.setAttribute !== 'function') return;
    const token = normalizeSkinToken(value);
    try {
      if (token) root.setAttribute(attr, token);
      else root.removeAttribute(attr);
    } catch (_) { /* 老浏览器忽略 */ }
  }

  /** 个人名片背景：把当前装备的站内图片 URL 写到 #profileHead 的 CSS 变量（换下/卸下即清除）。 */
  function writeNamecard(url) {
    const doc = global.document;
    const head = doc && typeof doc.getElementById === 'function' ? doc.getElementById('profileHead') : null;
    if (!head || !head.style) return;
    const v = typeof url === 'string' ? url.trim() : '';
    const safe = (v.charAt(0) === '/' && v.charAt(1) !== '/' && v.length > 1)
      ? v.replace(/["\\\n\r)]/g, '')
      : '';
    try {
      if (safe) {
        head.classList.add('has-namecard');
        head.style.setProperty('--namecard-bg', `url("${safe}")`);
        head.setAttribute('data-namecard', 'on');
      } else {
        head.classList.remove('has-namecard');
        head.style.removeProperty('--namecard-bg');
        head.removeAttribute('data-namecard');
      }
    } catch (_) { /* 老浏览器忽略 */ }
  }

  /** 应用服务端 appearance 的皮肤键（只处理 data-*；图集/纹理/音频仍由 Sound 负责）。 */
  function applySkinAppearance(ap) {
    if (!ap || typeof ap !== 'object') return;
    for (const [key, attr] of SKIN_ATTRS) {
      if (key in ap) writeSkinAttr(attr, ap[key]);
    }
  }

  /** 从快照里的目录项推导皮肤键：优先服务端 `skin`，旧数据按素材值兜底。 */
  function itemSkinToken(it) {
    if (!it || (it.type !== 'board' && it.type !== 'pieces')) return '';
    const explicit = normalizeSkinToken(it.skin);
    if (explicit) return explicit;
    const a = it.asset && typeof it.asset === 'object' ? it.asset : {};
    if (typeof a.value !== 'string') return '';
    if (a.kind === 'glyph') return normalizeSkinToken('item-' + a.value);
    const file = a.value.split(/[?#]/)[0].split('/').pop() || '';
    const base = file.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return normalizeSkinToken('item-' + base);
  }

  /** 当前登录身份（账号 id）——与 Sound.initFromServer 读取同一来源。 */
  function currentAccountToken() {
    try {
      const g = JSON.parse(global.localStorage.getItem('tdshogi_guest') || 'null');
      if (g && g.id && String(g.id).includes('.')) return String(g.id);
    } catch (_) { /* 隐私模式 / 无存储 */ }
    return null;
  }

  // ---- 模块级异步代次（跨页面 / 跨挂载共享） ----
  // identityEpoch: 身份切换或清空时递增，旧身份的任何外观响应都失效
  // appearanceSeq: 兜底外观请求的序号；更新的快照/外观写入会递增它，让旧兜底响应作废
  // appearanceRevision: 权威装扮版本（身份清空、换装确认、快照应用），
  // 供 profile.js 丢弃过期资料响应，也供 Sound.initFromServer 防止旧图集覆盖新快照
  let identityEpoch = 0;
  let appearanceSeq = 0;
  let appearanceRevision = 0;
  let itemsMountSeq = 0;

  function getAppearanceVersion() {
    return appearanceRevision;
  }

  /** 页面加载兜底：拉一次当前外观并写入皮肤属性（失败静默，保留现有属性）。 */
  function bootSkinAttributes() {
    if (typeof global.fetch !== 'function') return;
    const token = currentAccountToken();
    const epoch = identityEpoch;
    const seq = appearanceSeq;
    const headers = { Accept: 'application/json' };
    if (token) headers['x-account-token'] = token;
    try {
      global.fetch('/api/items/bgm-roles', { headers, credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          // 旧身份 / 已被更新的快照或兜底写入超越 → 丢弃
          if (epoch !== identityEpoch || seq !== appearanceSeq) return;
          if (token !== currentAccountToken()) return;
          if (d && d.ok && d.appearance) {
            appearanceSeq += 1;
            applySkinAppearance(d.appearance);
          }
        })
        .catch(() => {});
    } catch (_) { /* 离线 / 老浏览器 */ }
  }

  /**
   * 身份切换（登录 / 登出 / 其它标签页换号）后立即刷新外观：
   *  - 先清掉上一个身份的皮肤属性与名片背景，避免旧账号皮肤残留；
   *  - 再按 localStorage 里的当前身份重新拉服务端外观（游客得到 null → 保持已清除）。
   */
  function refreshSkinAppearance() {
    identityEpoch += 1;
    appearanceSeq += 1;
    appearanceRevision += 1;
    global.PIECE_ATLAS_DEFAULT = 'pieces/kinki.png';
    if (global.Anime) global.Anime.syncRoster();
    writeSkinAttr('data-board-skin', '');
    writeSkinAttr('data-piece-skin', '');
    writeNamecard(null);
    try {
      if (global.Sound && typeof global.Sound.setBoardSkin === 'function') global.Sound.setBoardSkin(null);
      if (global.Sound && typeof global.Sound.setByoyomiVariant === 'function') global.Sound.setByoyomiVariant(null);
    } catch (_) { /* Sound 未就绪 */ }
    bootSkinAttributes();
  }

  /**
   * 确保 wardrobe.css 已加载（名片背景 / 装扮缩略图样式）。
   * 正式入口由 app.html 引入；这里兜底：如果页面尚未登记该样式表，动态补一个，
   * 避免 SPA 首次进入个人页/装扮页时名片背景没有样式。
   */
  function ensureWardrobeStylesheet() {
    const doc = global.document;
    if (!doc || !doc.head || typeof doc.createElement !== 'function' || typeof doc.querySelector !== 'function') return;
    try {
      if (doc.querySelector('link[href*="wardrobe.css"]')) return;
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'css/wardrobe.css';
      link.setAttribute('data-wardrobe-css', '');
      doc.head.appendChild(link);
    } catch (_) { /* 老浏览器忽略 */ }
  }

  function init(ctx) {
    const { $, esc, sessionToken, toast, container, td, on, isLoggedIn } = ctx;

      // ⚠️ 2026-10-03 新功能：道具系统骨架 —— 个人页「🎒 我的装扮」区块
      //
      // 见 design/tdshogi-items/DESIGN.md §9 前端落点；REST 契约见 §6。
      // - 仅登录账号可用：游客（guest.id 不含 '.'）只显示引导、**不发任何请求**。
      // - 渲染遵循「服务端下发为准」：目录/拥有/装备/钱包全部来自 `GET /api/items`，
      //   前端不另抄一份规则（槽位顺序与 src/items/catalog.js 的 SLOTS 对齐）。
      // - 所有写操作（装备/购买/兑换）成功后重拉最新权威快照并 toast（购买/兑换可先用返回数据乐观刷新）；
      //   旧身份、旧挂载、旧快照与迟到确认一律丢弃，不写界面也不拿新身份继续请求；
      //   失败（含 401）在卡片内的 `#itemsMsg` 显示可见提示，绝不静默。
      // 说明：本段自包含，不改动本页既有逻辑；放在 `setupViewMode()` 之前，
      // 并在只读视图（看别人的个人页）自行隐藏整卡。
      // SPA：由 mount 调用（不再在模块加载时自启）；元素监听经 on() 记进 teardown，
      // 试听音频在 unmount 时停掉（td.push(stopPreview)）。
      // ==================================================================
      function initItemsCard() {
        const card = $('itemsCard');
        if (!card) return;
        // 每次挂载/重挂递增；旧挂载即使在 DOM 重建后也不能再写界面
        const mountId = ++itemsMountSeq;
        // 只读视图：我的装扮与「被查看者」无关 → 整卡隐藏
        if (!ctx.isSelf) { card.style.display = 'none'; return; }
        let alive = true;
        td.push(() => { alive = false; });

        const SLOT_LABELS = {
          character: '角色',
          avatar: '头像',
          namecard: '名片背景',
          'bgm-menu': '菜单BGM',
          'bgm-game': '开局BGM',
          'bgm-endgame': '终盘BGM',
          pieces: '棋子',
          board: '棋盘',
          byoyomi: '读秒音',
        };
        // 与 src/items/catalog.js 的 SLOTS 顺序一致
        const SLOTS = ['character', 'avatar', 'namecard', 'board', 'pieces', 'bgm-menu', 'bgm-game', 'bgm-endgame', 'byoyomi'];
        // BGM 可自由装配到任意一栏（菜单/开局/终盘），顺序与 SLOTS 中 BGM 槽一致
        const BGM_SLOTS = [['bgm-menu', '菜单'], ['bgm-game', '开局'], ['bgm-endgame', '终盘']];
        const el = (id) => $(id);

        // 本地快照：接口返回值合并后整体重渲染（局部刷新，不再整页拉取）
        let snap = { wallet: { coin: 0 }, owned: [], equipped: {}, catalog: [] };
        let catFilter = 'all';
        let searchQ = '';
        let snapshotSeq = 0;      // 最新快照请求序号：后发起者胜，旧快照与迟到确认都不能覆盖它

        const isOwned = (id) => (snap.owned || []).indexOf(id) >= 0;
        const catById = (id) => (snap.catalog || []).find((c) => c.id === id) || null;

        function artOf(it, thumb) {
          if (!it || !it.asset) return '<span class="glyph">❔</span>';
          const a = it.asset;
          // ⚠️ 2026-11-18：槽位缩略图必须限尺寸（thumb），否则大头像/立绘按原图尺寸
          // 渲染会把装备栏撑大；商城卡片不传 thumb，仍由 .shop-card-art CSS 约束。
          // ⚠️ 2026-10-08：棋子图集商品只显示**一枚**棋子（玉将 cell），不铺整张图集
          // 坐标 0 0 即 8×4 图集的左上角玉将；background-size 随 size 等比缩放，
          // 1024×512 内置高清图集与旧 512×256 上传都完整显示一格。带 .shop-piece-cell
          // 是为了让 skins.css 的内置图集规则跳过缩略图，保证各商品预览互不串图。
          if (it.type === 'pieces' && a.kind === 'image' && a.value) {
            const size = thumb || 64;
            return `<div class="piece-img shop-piece-cell" style="width:${size}px;height:${size}px;`
              + `background-image:url('${esc(a.value)}');background-position:0 0;`
              + `background-size:${8 * size}px auto;vertical-align:middle;"></div>`;
          }
          // 内置棋盘皮肤是无图片的 CSS 皮肤：缩略图用色块 + 名称，避免把皮肤键当文字/坏图
          if (it.type === 'board' && a.kind === 'glyph' && a.value) {
            const size = thumb || 64;
            return `<div class="skin-swatch" data-skin="${esc(it.skin || a.value)}" title="${esc(it.name || '')}"`
              + ` style="width:${size}px;height:${size}px;display:inline-flex;align-items:center;justify-content:center;`
              + `border-radius:6px;font-size:${thumb ? 10 : 12}px;background:linear-gradient(145deg,#d9b272,#8a5a2b);color:#fff;">${esc(it.name || '')}</div>`;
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
          return `<div class="shop-card rarity-${esc(rarity)}${equippedSlot ? ' equipped' : ''}" data-kind="${esc(it.type)}">`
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

        /** 捕获一次异步操作的上下文：挂载、当前身份、会话令牌、外观代次。 */
        function captureRequest() {
          return {
            mountId,
            identity: ctx.guest ? ctx.guest.id : null,
            token: token(),
            epoch: identityEpoch,
          };
        }

        /** 该上下文是否仍是当前页面/身份/挂载（任一变化则旧回调完全失效，不写界面、不再请求）。 */
        function isCurrent(req) {
          return alive
            && req.mountId === itemsMountSeq
            && req.epoch === identityEpoch
            && req.identity === (ctx.guest ? ctx.guest.id : null)
            && req.token === token();
        }

        async function loadSnapshot() {
          const req = captureRequest();
          if (!isCurrent(req)) return 'stale';
          const seq = ++snapshotSeq;
          try {
            const data = await global.ApiUtils.get('/api/items', { accountToken: req.token });
            // 旧身份 / 旧挂载 / 已被后发起的快照超越 / DOM 已销毁 → 丢弃
            if (!isCurrent(req) || seq !== snapshotSeq || !$('itemsCoin')) return 'stale';
            if (!data || !data.ok) {
              note((data && data.error) || '道具数据加载失败', true);
              return 'failed';
            }
            snap = {
              wallet: data.wallet || { coin: 0 },
              owned: data.owned || [],
              equipped: data.equipped || {},
              catalog: data.catalog || [],
            };
            note(''); // 成功后收起提示
            // 快照是当前身份的权威装扮：让更早发出的兜底外观响应失效
            appearanceSeq += 1;
            appearanceRevision += 1;
            applyAppearanceFromEquipped();
            render();
            return 'applied';
          } catch (e) {
            if (!isCurrent(req) || seq !== snapshotSeq || !$('itemsCoin')) return 'stale';
            // ⚠️ `ApiUtils.get` 失败只抛 `HTTP <status>`（不像 post 会带服务端 {error}）→
            // 401 补一句可读文案；其它失败同样可见，不静默。
            const msg = (e && e.message) || '';
            note('道具加载失败：' + (/401/.test(msg) ? '登录状态已失效，请重新登录' : (msg || '请稍后重试')), true);
            return 'failed';
          }
        }

        async function doEquip(slot, itemId) {
          const req = captureRequest();
          if (!isCurrent(req)) return;
          try {
            const res = await global.ApiUtils.post('/api/items/equip', { token: req.token, slot, itemId });
            if (!isCurrent(req)) return; // 旧身份 / 旧挂载的延迟确认：不写界面、不触发后续请求
            if (res && res.ok) {
              // 换装已在服务端生效：让更早的兜底外观与旧资料响应立即失效
              appearanceSeq += 1;
              appearanceRevision += 1;
              // ⚠️ 2026-10-08 修复：res.equipped 是原始 store 数据（不含 DEFAULT_EQUIP 回落），
              // 直接覆盖会丢掉默认装备 → 改用 loadSnapshot 重刷完整快照。
              const outcome = await loadSnapshot();
              if (!isCurrent(req)) return;
              // 角色 / BGM 是服务端已确认的独立副作用：即使本操作触发的快照被更新的快照取代，
              // 只要仍是当前身份/挂载就必须同步，不能因迟到确认而遗漏。
              if (slot === 'character' && global.Anime) {
                await global.Anime.syncRoster();
                if (!isCurrent(req)) return;
              }
              if (slot.indexOf('bgm-') === 0 && window.Sound && window.Sound.initFromServer) {
                window.Sound.initFromServer();
                if (!isCurrent(req)) return;
              }
              if (outcome !== 'stale') toast(itemId === null ? '已卸下装扮' : '已更新装备');
            } else {
              note((res && res.error) || '装备失败', true);
            }
          } catch (e) {
            if (!isCurrent(req)) return;
            note('装备失败：' + ((e && e.message) || '请稍后重试'), true);
          }
        }

        /**
         * 按当前 equipped 写入棋子图集 / 读秒音（board.js / Sound 读全局）。
         * ⚠️ `window.PIECE_ATLAS_DEFAULT` 是**棋盘栈共享的装扮配置**（board.js / pieces.js /
         * sound.js 都读写它），不是本页句柄——保留跨页生效，**不在 unmount 清理**
         * （清了会导致离开个人页后棋子皮肤丢失）。
         * 五套内置图集（kinki/ryoko/minase/kaisei/yuji）与后台上传都直接把 asset.value
         * 写入该全局；未装备/失效时回退基础 kinki，旧上传继续由内联图源渲染。
         */
        function applyAppearanceFromEquipped() {
          const eq = snap.equipped || {};
          const cat = (id) => (id ? catById(id) : null);
          const pieces = cat(eq.pieces);
          const board = cat(eq.board);
          const namecard = cat(eq.namecard);
          // 棋盘 / 棋子皮肤：实时写 html 属性（CSS 按 data-board-skin / data-piece-skin 换肤）
          writeSkinAttr('data-board-skin', itemSkinToken(board));
          writeSkinAttr('data-piece-skin', itemSkinToken(pieces));
          // 个人名片背景：实时换到个人页身份卡（卸下时清除，回到普通名片）
          writeNamecard(namecard && namecard.asset && namecard.asset.kind === 'image' ? namecard.asset.value : null);
          // 未装备 → 回到游戏基础图集（不是商品默认装扮）；五套内置皮肤走各自 /pieces/<skin>.png
          window.PIECE_ATLAS_DEFAULT = (pieces && pieces.asset && pieces.asset.value) || 'pieces/kinki.png';
          // 棋盘纹理：与 Sound 启动时同一入口（CSS 变量），棋盘已渲染也会即时换肤
          if (window.Sound && window.Sound.setBoardSkin) {
            // 内置 glyph 棋盘皮肤没有图片 URL → 传 null 清掉旧纹理，交给 data-board-skin + CSS
            const boardUrl = board && board.asset && board.asset.kind === 'image' ? board.asset.value : null;
            window.Sound.setBoardSkin(boardUrl);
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
          const req = captureRequest();
          if (!isCurrent(req)) return;
          const snapAtStart = snapshotSeq;
          const it = catById(itemId);
          try {
            const res = await global.ApiUtils.post('/api/items/buy', { token: req.token, itemId });
            if (!isCurrent(req)) return;
            if (res && res.ok) {
              // 等待期间已发起更新的快照：旧确认不再回写旧钱包/拥有态，只让权威快照合并结果
              if (snapshotSeq === snapAtStart) {
                if (res.wallet) snap.wallet = res.wallet; // 乐观刷新：钱包
                if (res.owned) snap.owned = res.owned;    // 乐观刷新：拥有清单
                note('');
                render();
                toast(`已购买「${it ? it.name : itemId}」`);
              }
              await loadSnapshot();
            } else {
              note((res && res.error) || '购买失败', true);
            }
          } catch (e) {
            if (!isCurrent(req)) return;
            note('购买失败：' + ((e && e.message) || '请稍后重试'), true);
          }
        }

        async function doRedeem() {
          const input = el('itemsCode');
          const code = ((input && input.value) || '').trim();
          const req = captureRequest();
          if (!isCurrent(req)) return;
          if (!code) { note('请输入兑换码', true); return; }
          const snapAtStart = snapshotSeq;
          try {
            const res = await global.ApiUtils.post('/api/items/redeem', { token: req.token, code });
            if (!isCurrent(req)) return;
            if (res && res.ok) {
              // 只清掉本次提交的那串码；若用户已在等待期间改了输入或换了身份，保留新输入
              if (input && input.value.trim() === code) input.value = '';
              if (snapshotSeq === snapAtStart) {
                if (res.wallet) snap.wallet = res.wallet;
                if (res.owned) snap.owned = res.owned;
                render();
                toast('兑换成功');
                note('兑换成功', false);
              }
              const outcome = await loadSnapshot();
              if (outcome === 'applied' && isCurrent(req)) note('兑换成功', false);
            } else {
              note((res && res.error) || '兑换失败', true);
            }
          } catch (e) {
            if (!isCurrent(req)) return;
            note('兑换失败：' + ((e && e.message) || '请稍后重试'), true);
          }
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
          // 登出 / 切换为游客：清掉上一个身份的皮肤属性与名片背景（旧头像/皮肤不能残留）
          refreshSkinAppearance();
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

  global.ProfileItems = {
    init, applySkinAppearance, itemSkinToken, writeSkinAttr, writeNamecard,
    refreshSkinAppearance, getAppearanceVersion,
  };

  // 放在脚本末尾：bundle 在 </body> 前加载，DOM 已就绪；页面刷新后无需进入个人页也生效。
  if (global.document) {
    ensureWardrobeStylesheet();
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', bootSkinAttributes, { once: true });
    } else {
      bootSkinAttributes();
    }
  }
  // 跨标签页身份切换（boot.js 的 storage 监听会重连+重挂当前 View；这里同步刷新皮肤属性）
  try {
    global.addEventListener('storage', (e) => {
      if (!e || e.key !== 'tdshogi_guest') return;
      refreshSkinAppearance();
      if (global.Sound && typeof global.Sound.initFromServer === 'function') {
        try { global.Sound.initFromServer(); } catch (_) { /* BGM 刷新失败不影响装扮 */ }
      }
    });
  } catch (_) { /* 老浏览器忽略 */ }
})(window);
