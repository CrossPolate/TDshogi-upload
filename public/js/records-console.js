/**
 * records-console.js — 棋谱检索台（profile 页子模块，可从任意容器 mount 的可复用模块）
 *
 * 2026-10-04：由原 `history.js` 抽出。原实现自带 `NAV.renderNav('history')` +
 * `API.connect()` 的**页面引导**逻辑，直接塞进个人页会与 `profile.js` 双重初始化
 * 导航与 WS 连接，故改造成「只负责绑定元素 id + 收发 record_search」的可复用件。
 *
 * SPA 迁移（2026-10-09）：再去掉「加载即自启」——改为被 profile 的 mount/unmount
 * **调用/驱动**的函数集合（导出 `window.ProfileParts.RecordsConsole`）：
 *   - `mount()`   由 profile 激活「棋谱」标签时**懒调用**（只挂一次）：绑元素、
 *     订阅 `record_search_result`（退订句柄记进内部 teardown）、发起首次检索。
 *   - `destroy()` 由 profile.unmount 调用：退订 WS、解绑全部监听、复位状态，零残留。
 *
 * 检索走 WS 而非 REST 的理由见原 history.js 头注（PLAN §Q7 越权修复）：
 * 身份由连接握手时绑定并**强制过滤**，客户端不传 playerId（传了也无效）。
 *
 * 2026-12 检索体验升级（不新增控件、不改 profile 模板）：
 *   - 筛选输入先校验再发请求：手数支持 `20-80` / `20-` / `-80` / `60`（至少 60 手），
 *     开局支持空格、中英文逗号分隔的 USI 序列；格式不对当场提示并聚焦输入框，不再“静默无效”。
 *   - 显式 `limit: 200`（WS 端上限）并在触顶时说明“仅显示最近 200 局”，不再默认只给 100 局。
 *   - 检索中禁用按钮 + 超时（8s）提示，避免离线时“点了没反应”。
 *   - 关键词在双方名中高亮；空结果区分“没有匹配”与“还没有对局”；记录条目可 Tab 聚焦、回车进入复盘。
 */
(function (global) {
  'use strict';

  const UI = global.UI;

  // WS 端 `record_search` 的 limit 上限为 200（见 src/protocol/handlers/social.js）；
  // 旧实现不带 limit → 服务端默认 100，个人棋谱超过 100 局时会被悄悄截断。
  const SEARCH_LIMIT = 200;
  const PAGE_SIZE = 20;
  const SEARCH_TIMEOUT_MS = 8000;

  let mounted = false;
  let records = [];
  let listPage = 1; // 列表当前页（每页 20 条，见 renderList）
  let teardown = [];
  let searching = false;
  let searchTimer = null;
  let lastQuery = {}; // 最近一次真正发出的检索条件（高亮 / 空结果文案用）

  // 公共工具（PLAN §M5）：实现统一在 util.js，此处只转发
  const $ = (id) => UI.$(id);
  const esc = (s) => UI.esc(s);
  const tt = (text, vars) => (global.I18N && global.I18N.t ? global.I18N.t(text, vars) : text);
  const resultText = (r, names) => UI.resultText(r, { names, withClass: true });

  // ==================================================================
  // 纯函数（筛选解析 / 高亮）：不依赖 DOM，挂在 RecordsConsole._pure 上供行为测试直接验证
  // ==================================================================

  /**
   * 解析手数范围输入。
   * 支持：`20-80`（范围）、`20-`（至少 20 手）、`-80`（至多 80 手）、`60`（至少 60 手）；
   * 全角数字 / 全角连字符 / `~` / `～` / 破折号按同一规则归一。
   * @returns {{ok:true,min?:number,max?:number}|{ok:false,error:'format'|'order'}}
   */
  function parseMovesRange(raw) {
    const s = String(raw == null ? '' : raw).trim()
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[－—–~～]/g, '-');
    if (!s) return { ok: true };
    let m = /^(\d+)\s*-\s*(\d+)$/.exec(s);
    if (m) {
      const min = parseInt(m[1], 10);
      const max = parseInt(m[2], 10);
      if (min > max) return { ok: false, error: 'order' };
      return { ok: true, min, max };
    }
    m = /^(\d+)\s*-$/.exec(s);
    if (m) return { ok: true, min: parseInt(m[1], 10) };
    m = /^-\s*(\d+)$/.exec(s);
    if (m) return { ok: true, max: parseInt(m[1], 10) };
    m = /^(\d+)$/.exec(s);
    if (m) return { ok: true, min: parseInt(m[1], 10) }; // 单手数 = 至少 N 手
    return { ok: false, error: 'format' };
  }

  /**
   * 规范化开局 USI 序列：允许空格 / 中英文逗号 / 顿号分隔，输出逗号序列。
   * 逐手校验 USI 形状（普通走子 / 升变 / 打子）；格式不对返回 ok:false（避免发一个必定 0 结果的查询）。
   * @returns {{ok:true,value:string}|{ok:false}}
   */
  function normalizeOpening(raw) {
    // 全角数字 / 字母（中文输入法常见）先归一成半角，再按 USI 校验
    const s = String(raw == null ? '' : raw).trim()
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    if (!s) return { ok: true, value: '' };
    const parts = s.split(/[\s,，、]+/).filter(Boolean);
    const usi = /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\*[1-9][a-i])$/;
    if (!parts.length || parts.some((p) => !usi.test(p))) return { ok: false, value: '' };
    return { ok: true, value: parts.join(',') };
  }

  /** 关键词高亮：先转义再替换，替换进去的也是已转义文本（不会引入 HTML 注入） */
  function highlightEscaped(text, kw) {
    const safe = esc(text);
    const needleRaw = String(kw == null ? '' : kw).trim();
    if (!needleRaw) return safe;
    const needle = esc(needleRaw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return safe.replace(new RegExp(needle, 'gi'),
        (m) => `<span style="color:var(--gold-light);font-weight:700;">${m}</span>`);
    } catch (_) { return safe; }
  }

  // 元素事件统一登记（元素虽随 DOM 销毁，仍一并记录，双保险）
  function on(el, ev, fn) {
    if (!el) return;
    el.addEventListener(ev, fn);
    teardown.push(() => el.removeEventListener(ev, fn));
  }

  // 检索条件（不含 player —— 身份由服务端按 WS 连接绑定，客户端无从指定）
  // 返回 `{ q }` 或 `{ error, focus, message }`（校验失败时不发请求）
  function buildQuery() {
    const q = { limit: SEARCH_LIMIT };
    const query = $('searchQuery').value.trim();
    const openingRaw = $('searchOpening').value.trim();
    const movesRaw = $('searchMoves').value.trim();
    const result = $('searchResult').value;

    const opening = normalizeOpening(openingRaw);
    if (!opening.ok) {
      return {
        error: 'opening',
        focus: 'searchOpening',
        message: '开局格式应为 USI 序列，如 7g7f,3c3d（可用空格或逗号分隔）',
      };
    }
    const moves = parseMovesRange(movesRaw);
    if (!moves.ok) {
      return {
        error: 'moves',
        focus: 'searchMoves',
        message: moves.error === 'order'
          ? '手数范围起点不能大于终点，如 20-80'
          : '手数格式应为 20-80、20- 或 -80（只填数字表示至少该手数）',
      };
    }
    if (query) q.query = query;
    if (opening.value) q.opening = opening.value;
    if (moves.min !== undefined) q.movesMin = moves.min;
    if (moves.max !== undefined) q.movesMax = moves.max;
    if (result) q.result = result;
    return { q };
  }

  /** 顶部计数：检索中 / 正常条数 / 触顶说明 */
  function updateCount() {
    const count = $('recordCount');
    if (!count) return;
    if (searching) { count.textContent = tt('检索中…'); return; }
    if (!records.length) { count.textContent = ''; return; }
    count.textContent = records.length >= SEARCH_LIMIT
      ? tt('已显示最近 {n} 局（可用筛选缩小范围）', { n: records.length })
      : tt('{n} 局', { n: records.length });
  }

  // 检索请求：走 WS（离线时 api 会入队，连上后自动发出）
  function loadRecords() {
    if (!mounted || searching) return;
    const built = buildQuery();
    if (built.error) {
      const focusEl = $(built.focus);
      if (focusEl) focusEl.focus();
      UI.toast(built.message);
      return;
    }
    lastQuery = built.q;
    searching = true;
    const btn = $('btnSearch');
    const resetBtn = $('btnResetSearch');
    const listEl = $('recordList');
    if (btn) btn.disabled = true;
    if (resetBtn) resetBtn.disabled = true;
    if (listEl) listEl.style.opacity = '0.55';
    updateCount();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (!mounted) return;
      searching = false;
      if (btn) btn.disabled = false;
      if (resetBtn) resetBtn.disabled = false;
      if (listEl) listEl.style.opacity = '';
      updateCount();
      UI.toast('检索超时，请检查网络后重试');
    }, SEARCH_TIMEOUT_MS);
    global.API.send({ type: 'record_search', data: built.q });
  }

  // 结果由服务端按本连接身份过滤后下发
  function onResult(d) {
    if (!mounted) return;
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    searching = false;
    const btn = $('btnSearch');
    const resetBtn = $('btnResetSearch');
    const listEl = $('recordList');
    if (btn) btn.disabled = false;
    if (resetBtn) resetBtn.disabled = false;
    if (listEl) listEl.style.opacity = '';
    records = (d && d.records) || [];
    listPage = 1; // 新结果 → 回到第 1 页（否则会停在上次页码上，看起来像"检索没生效"）
    updateCount();
    renderList();
  }

  function renderList() {
    const el = $('recordList');
    if (!el) return;
    if (!records.length) {
      // 空结果区分“筛选后没有匹配”与“本来还没有对局”，并清掉分页条
      const filtered = !!(lastQuery.query || lastQuery.opening || lastQuery.result
        || lastQuery.movesMin !== undefined || lastQuery.movesMax !== undefined);
      el.innerHTML = filtered
        ? '<div style="color:var(--text-dim);font-size:13px;">没有找到匹配的棋谱。可尝试放宽筛选条件，或点击「重置」查看全部对局。</div>'
        : '<div style="color:var(--text-dim);font-size:13px;">暂无对局记录。完成对局后可在此检索与复盘。</div>';
      // 空结果也要清掉分页条，否则会留着上一次的「第 1 / 5 页」
      UI.paginate({ items: [], container: 'recordPager' });
      return;
    }
    // 分页（2026-09-13）：棋谱可能上千条，全量渲染会把页面与滚动条一起撑爆
    const pg = UI.paginate({
      items: records,
      page: listPage,
      size: PAGE_SIZE,
      container: 'recordPager',
      onPage: (n) => { listPage = n; renderList(); },
    });
    listPage = pg.page; // 页码被夹回时（检索后条数变少）同步回来
    // ⚠️ 词表按「整段文本节点精确匹配」翻译，动态拼接的句子匹配不到：
    //   - 能整段匹配的（🌐 公开 / 🔒 私有 / 空结果提示）交给 i18n 的 DOM 扫描自动翻译；
    //   - 拼接出来的（开局 / N 手 / N 局 / 进入复盘 →）在下方显式走 I18N.t()。
    const kw = lastQuery.query || '';
    el.innerHTML = pg.slice.map((r) => {
      const names = r.names || ['先手', '後手'];
      const myResult = resultText(r, names);
      const opening = r.opening ? `<span style="color:var(--gold-light);font-size:11px;">${global.I18N.t('开局 ')}${highlightEscaped(r.opening, kw)}</span>` : '';
      // 标出棋谱公开状态（私有/公开长得一样，打完一局看不出该谱有没有公开出去）
      const vis = r.visibility === 'public' ? '<span style="color:var(--gold-light);font-size:11px;">🌐 公开</span>'
        : (r.visibility ? '<span style="color:var(--text-dim);font-size:11px;">🔒 私有</span>' : '');
      // 管理员维护过展示信息（标题 / 赛事）的棋谱：列表里一并展示，检索时更容易认出来
      const meta = r.meta || {};
      const metaLine = (meta.title || meta.event)
        ? `<div style="font-size:12px;color:var(--text-dim);margin-top:2px;">${highlightEscaped([meta.title, meta.event].filter(Boolean).join(' · '), kw)}</div>`
        : '';
      return `
        <div class="record-item" role="link" tabindex="0" data-href="review.html?id=${encodeURIComponent(r.id)}">
          <div style="font-size:13px;">${highlightEscaped(names[0], kw)} vs ${highlightEscaped(names[1], kw)} ${vis}</div>
          ${metaLine}
          <div class="r-result ${myResult.cls}">${esc(myResult.text)}</div>
          <div style="font-size:11px;color:var(--text-dim);margin-top:3px;">${global.I18N.t('{n} 手', { n: r.moveCount || 0 })} · ${global.I18N.fmt(r.createdAt)} · ${opening} · ${global.I18N.t('进入复盘 →')}</div>
        </div>
      `;
    }).join('');
  }

  /**
   * 挂载检索台。幂等：重复调用只生效一次；容器不在则静默不做。
   * 由 profile 在「棋谱」标签激活时调用（懒挂载），**不在模块加载时自启**。
   */
  function mount() {
    if (mounted) return;
    if (!$('recordList')) return; // 容器不在（非棋谱页 / 未渲染）
    mounted = true;
    searching = false;
    lastQuery = {};

    // api.on 返回退订函数 → 记进 teardown（profile.unmount 经 destroy 一并清理）
    teardown.push(global.API.on('record_search_result', onResult));
    on($('btnSearch'), 'click', loadRecords);
    on($('btnResetSearch'), 'click', () => {
      if (searching) return;
      $('searchQuery').value = '';
      $('searchOpening').value = '';
      $('searchMoves').value = '';
      $('searchResult').value = '';
      loadRecords();
    });
    // 回车触发检索（中文输入法组词中的回车是“上屏”，不能当检索）
    ['searchQuery', 'searchOpening', 'searchMoves'].forEach((id) => {
      on($(id), 'keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') loadRecords();
      });
    });
    // 记录条目可 Tab 聚焦：回车 / 空格进入复盘（复用 data-href 的点击委托，导航仍只走一条路）
    on($('recordList'), 'keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target && e.target.closest && e.target.closest('.record-item');
      if (!item) return;
      e.preventDefault();
      item.click();
    });

    loadRecords();
  }

  /** 拆除：由 profile.unmount 调用（退订 WS、解绑监听、复位状态） */
  function destroy() {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    searching = false;
    teardown.forEach((fn) => { try { fn(); } catch (_) {} });
    teardown = [];
    mounted = false;
    records = [];
    listPage = 1;
    lastQuery = {};
  }

  global.ProfileParts = global.ProfileParts || {};
  global.ProfileParts.RecordsConsole = {
    mount,
    destroy,
    // 纯函数挂给行为测试（不参与渲染）：筛选解析 / 关键词高亮
    _pure: { parseMovesRange, normalizeOpening, highlightEscaped },
  };
})(window);
