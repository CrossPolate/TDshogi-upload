/**
 * rank.js — 站内段位的只读展示与升段/定级演出（2027-01）
 *
 * 数据来源：服务端 ranks.js 的 view()/settle() 结果（profile.rank、state.players.*.rank、
 * 终局 state.rankChanges）。本文件不计算晋升/降级，也不改 ELO/匹配/付费或对局规则。
 * 加载顺序：i18n.js 之后，hovercard.js / home.js / profile.js / play.js 之前。
 */
(function (global) {
  'use strict';

  const SEEN_KEY = 'tdshogi_rank_seen_v1';
  const memorySeen = new Set();
  let overlay = null;
  let autoTimer = null;
  let lastFocus = null;

  function tr(s, vars) {
    if (global.I18N && typeof global.I18N.t === 'function') {
      try { return global.I18N.t(s, vars); } catch (_) { /* 原文兜底 */ }
    }
    return s;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function normalize(rank) {
    if (rank && typeof rank === 'object') return rank;
    return { key: null, label: tr('定级中'), tier: 'provisional', provisional: true, gamesPlayed: 0, gamesNeeded: 10 };
  }

  function tierClass(rank) {
    if (rank.provisional || !rank.key) return 'rank-tier-provisional';
    return rank.tier === 'dan' ? 'rank-tier-dan' : 'rank-tier-kyu';
  }

  function rankTitle(rank) {
    const r = normalize(rank);
    if (r.provisional) {
      return tr('完成 {n} 场计入 ELO 的对局后定级（当前 {played}/{need}）', {
        n: r.gamesNeeded || 10, played: r.gamesPlayed || 0, need: r.gamesNeeded || 10,
      });
    }
    const parts = [tr('站内段位：{label}', { label: r.label })];
    if (r.highest && r.highest.label && r.highest.label !== r.label) {
      parts.push(tr('历史最高：{label}', { label: r.highest.label }));
    }
    if (r.next) parts.push(tr('达到 {elo} ELO 可晋升 {label}', { elo: r.next.min, label: r.next.label }));
    if (r.protection) {
      parts.push(tr('低于 {line} ELO 连续 3 场才会降段（当前保护计数 {n}/3）', {
        line: r.protection.threshold, n: r.protection.losses || 0,
      }));
    }
    parts.push(tr('段位只按 ELO 与有效对局结算，不影响匹配和等级'));
    return parts.join('；');
  }

  /** 徽章 HTML（全部值来自服务端/已知常量，仍统一转义） */
  function badgeHtml(rank, opts) {
    const r = normalize(rank);
    const o = opts || {};
    const cls = ['rank-badge', tierClass(r)];
    if (o.large) cls.push('rank-badge--lg');
    if (o.small) cls.push('rank-badge--sm');
    return `<span class="${cls.join(' ')}" title="${esc(rankTitle(r))}">${esc(r.label || tr('定级中'))}</span>`;
  }

  function formatRankDay(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n)) return '';
    const d = new Date(n);
    if (!Number.isFinite(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  /** 个人页身份卡：徽章 + 一行说明（保护提示 / 定级进度 / 最高段位 / 晋级所需 ELO）+ 最近段位历程 */
  function renderProfileRank(badgeEl, subEl, rank, historyEl) {
    const r = normalize(rank);
    if (badgeEl) {
      badgeEl.className = ['rank-badge', 'rank-badge--lg', tierClass(r)].join(' ');
      badgeEl.textContent = r.label || tr('定级中');
      badgeEl.title = rankTitle(r);
    }
    if (subEl) {
      if (r.provisional) {
        const left = Math.max(0, (r.gamesNeeded || 10) - (r.gamesPlayed || 0));
        subEl.textContent = left > 0
          ? tr('再完成 {n} 场计分对局后定级', { n: left })
          : tr('第 10 场结算完成后定级');
      } else {
        const parts = [];
        const prot = r.protection;
        // 保护提示完全由服务端派生字段驱动：低于降段线 + 已累计场次 + 剩余场次
        if (prot && prot.losses > 0 && prot.atRisk === true) {
          parts.push('⚠ ' + tr('当前低于降段线 {line}，已连续 {n} 场；若再连续 {left} 场低于该线，将降段。', {
            line: prot.threshold, n: prot.losses, left: Math.max(0, Number(prot.remaining) || 0),
          }));
        }
        if (r.highest && r.highest.label && r.highest.label !== r.label) parts.push(tr('最高 {label}', { label: r.highest.label }));
        if (r.next) parts.push(tr('距{label}还需 {n} ELO', { label: r.next.label, n: r.next.need == null ? '—' : r.next.need }));
        else parts.push(tr('已达当前最高段位'));
        subEl.textContent = parts.join(' · ');
      }
    }
    if (!historyEl) return;
    const hist = (Array.isArray(r.history) ? r.history : [])
      .filter((h) => h && h.direction).slice(-3).reverse();
    if (!hist.length) {
      historyEl.hidden = true;
      historyEl.innerHTML = '';
      if (historyEl.style) historyEl.style.display = 'none';
      return;
    }
    const items = hist.map((h) => {
      const label = h.direction === 'placed' ? tr('定级') : h.direction === 'up' ? tr('晋升') : h.direction === 'down' ? tr('降至') : '';
      const detail = h.direction === 'down'
        ? `${h.from || ''} → ${h.to || ''}`
        : `${h.to || ''}`;
      const day = formatRankDay(h.at);
      return `<span class="rank-history-item is-${esc(h.direction)}">${day ? `<span class="rank-history-date">${esc(day)}</span>` : ''}<span>${esc(label)} ${esc(detail)}</span></span>`;
    }).join('');
    historyEl.innerHTML = `<span class="rank-history-label">${esc(tr('段位历程'))}</span>${items}`;
    historyEl.hidden = false;
    if (historyEl.style) historyEl.style.display = '';
  }

  function readSeen() {
    try {
      const raw = JSON.parse(global.localStorage.getItem(SEEN_KEY) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (_) {
      return [];
    }
  }

  function markSeenOnce(key) {
    if (!key) return false;
    if (memorySeen.has(key)) return false;
    const seen = readSeen();
    if (seen.indexOf(key) >= 0) {
      memorySeen.add(key);
      return false;
    }
    seen.push(key);
    memorySeen.add(key);
    try { global.localStorage.setItem(SEEN_KEY, JSON.stringify(seen.slice(-30))); } catch (_) { /* 无存储仍用内存去重 */ }
    return true;
  }

  function ensureOverlay() {
    if (overlay && global.document.body.contains(overlay)) return overlay;
    const d = global.document;
    overlay = d.createElement('div');
    overlay.id = 'rankOverlay';
    overlay.className = 'rank-overlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'rankTitle');
    overlay.innerHTML = `
      <div class="rank-ceremony" role="document">
        <div class="rank-ceremony-kicker" id="rankKicker">RANK UP</div>
        <div class="rank-crest" aria-hidden="true"><span class="rank-crest-ink" id="rankCrest">初</span></div>
        <h2 class="rank-ceremony-title" id="rankTitle">升段</h2>
        <div class="rank-ceremony-path" id="rankPath"></div>
        <p class="rank-ceremony-note" id="rankNote"></p>
        <button class="btn btn-primary rank-close" id="rankClose" type="button">继续</button>
      </div>`;
    d.body.appendChild(overlay);
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || (ev.target && ev.target.closest && ev.target.closest('#rankClose'))) close();
    });
    d.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && overlay && !overlay.hidden) close();
    });
    return overlay;
  }

  function close() {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
    if (overlay) overlay.hidden = true;
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus(); } catch (_) { /* 元素可能已销毁 */ }
    }
    lastFocus = null;
  }

  function show(change) {
    const d = global.document;
    if (!d || !d.body) return;
    const o = ensureOverlay();
    const rank = change.rank || {};
    const placed = change.direction === 'placed';
    const prev = change.prev || null;
    const cur = change.current || { label: rank.label || '' };
    const dan = rank.tier === 'dan';
    lastFocus = d.activeElement;
    o.classList.toggle('rank-overlay--dan', dan);
    o.classList.toggle('rank-overlay--placed', placed);
    o.classList.remove('rank-overlay--show');
    const set = (id, text) => { const el = o.querySelector('#' + id); if (el) el.textContent = text || ''; };
    set('rankKicker', placed ? tr('定级完成 / PLACED') : tr('升段 / RANK UP'));
    set('rankCrest', String(cur.label || '段').charAt(0));
    set('rankTitle', placed ? tr('定级完成 · {label}', { label: cur.label }) : tr('升段 · {label}', { label: cur.label }));
    const path = o.querySelector('#rankPath');
    if (path) {
      path.innerHTML = placed
        ? `<span class="rank-new">${esc(cur.label)}</span>`
        : `<span class="rank-old">${esc(prev ? prev.label : '')}</span><span class="rank-arrow" aria-hidden="true">→</span><span class="rank-new">${esc(cur.label)}</span>`;
    }
    const noteParts = [];
    if (typeof change.elo === 'number') noteParts.push(`ELO ${change.elo}`);
    if (typeof change.delta === 'number') noteParts.push(`${change.delta >= 0 ? '+' : ''}${change.delta}`);
    if (rank.next) noteParts.push(tr('距{label}还需 {n} ELO', { label: rank.next.label, n: rank.next.need == null ? '—' : rank.next.need }));
    else if (!placed && !rank.provisional) noteParts.push(tr('已达当前最高段位'));
    set('rankNote', noteParts.join(' · '));
    o.hidden = false;
    o.classList.add('rank-overlay--show');
    try { o.querySelector('#rankClose').focus(); } catch (_) { /* 忽略 */ }
    autoTimer = setTimeout(close, 6500);
  }

  /**
   * 终局 state 到达时调用（只在我是对局者、且服务端带来了本局段位结算时行动）。
   * 升段/完成定级 → 演出；降段 → 轻提示；同一局重复推送/刷新不重播。
   */
  function maybeCelebrate(state, seat) {
    if (!state || !seat || state.status !== 'FINISHED' || state.rated === false) return;
    const changes = state.rankChanges;
    if (!changes || typeof changes !== 'object') return;
    const change = changes[seat];
    if (!change || !change.direction || change.direction === 'none' || change.direction === 'same') return;
    const curKey = change.current && change.current.key ? change.current.key : '';
    const seen = `${state.roomId || ''}:${seat}:${change.at || 0}:${curKey}:${change.direction}`;
    if (change.direction === 'down') {
      if (!markSeenOnce(seen)) return;
      if (global.UI && typeof global.UI.toast === 'function') {
        global.UI.toast(tr('段位调整：{from} → {to}', {
          from: (change.prev && change.prev.label) || '', to: (change.current && change.current.label) || '',
        }));
      }
      return;
    }
    if (change.direction !== 'up' && change.direction !== 'placed') return;
    if (!markSeenOnce(seen)) return;
    show(change);
  }

  global.RankUI = {
    badgeHtml,
    rankTitle,
    renderProfileRank,
    maybeCelebrate,
    close,
    _seenKey: SEEN_KEY,
  };
})(window);
