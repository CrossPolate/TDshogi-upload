'use strict';

/**
 * study.js — 开局统计 + 异步共享研究板（1.9 / schema v8）。
 *
 * - 开局统计：只读公开棋谱摘要列，保持旧行为。
 * - 研究板：我的/公开筛选、新建研究、详情、owner 编辑与邀请码管理、
 *   条目（作者/备注/手数/复盘/查看锚点局面）增删、变着记录（列表/折叠添加/删除）、
 *   评论增删；mount 读取 URL `study` / `invite` 自动打开。
 * - 权限完全以服务端 detail 返回的 mine / canEdit / canComment / items[].canDelete /
 *   comments[].canDelete / variations[].canDelete 为准，前端不自行推断；游客只看到登录引导。
 * - 变着记录是异步补充（不是实时变化树）：界面称「变着记录」，备注/走法/作者均 esc 转义。
 * - 样式在 public/css/study.css；新文案走现有 tr，不改 i18n.js。
 */
(function (global) {
  'use strict';
  const UI = global.UI;

  function resultLabel(result, tr) {
    if (result === 'b') return tr('先手胜');
    if (result === 'w') return tr('后手胜');
    if (result === '-') return tr('和棋');
    return '';
  }

  const View = {
    title: '研究 · TDShogi',
    render() {
      return `
  <main class="container study-page">
    <div class="card pz-card study-openings">
      <div class="pz-head">
        <div>
          <div class="pz-title">开局统计</div>
          <div class="pz-sub" id="studyStats">按战法 / 围玉标签统计公开棋谱。</div>
        </div>
        <div class="study-head-tools">
          <span class="study-head-note">按战法 / 围玉聚合</span>
          <a class="btn btn-ghost btn-sm" href="gallery.html">棋谱广场</a>
        </div>
      </div>
      <div id="studyList"><div class="pz-placeholder">加载中…</div></div>
      <div class="pz-hint">统计只包含公开棋谱中带有「开局 / 战法 / 围玉」标签的对局；未标注棋谱归入未分类，不参与榜单。</div>
    </div>

    <div class="card pz-card study-board">
      <div class="pz-head">
        <div>
          <div class="pz-title">共享研究板</div>
          <div class="pz-sub">把棋谱整理成研究，邀请好友异步补充条目、变着记录与评论；公开研究所有人可看，私密研究仅自己与持邀请链接的成员可见。</div>
        </div>
      </div>

      <div id="studyGuest" class="study-guest" hidden>
        <span>登录账号后可创建研究、邀请协作与发表评论；游客可以浏览公开研究。</span>
        <a class="btn btn-primary btn-sm" href="profile.html">去登录 / 注册</a>
      </div>

      <div id="studyCollection">
        <div class="study-toolbar">
          <div class="study-filter" id="studyFilter" role="group" aria-label="研究筛选">
            <button class="study-chip active" type="button" data-study-filter="all" aria-pressed="true">全部<span class="study-count" id="studyFilterCountAll"></span></button>
            <button class="study-chip" type="button" data-study-filter="mine" aria-pressed="false">我的<span class="study-count" id="studyFilterCountMine"></span></button>
            <button class="study-chip" type="button" data-study-filter="public" aria-pressed="false">公开<span class="study-count" id="studyFilterCountPublic"></span></button>
          </div>
        </div>
        <div class="study-create" id="studyCreateRow">
          <input class="input study-input-title" id="studyTitle" maxlength="40" placeholder="研究标题（必填，≤40 字）" aria-label="研究标题">
          <select class="input study-input-vis" id="studyVisibility" aria-label="可见性"><option value="private">私密</option><option value="public">公开</option></select>
          <input class="input study-input-desc" id="studyDescription" maxlength="300" placeholder="研究描述（可选，≤300 字）" aria-label="研究描述">
          <button class="btn btn-primary btn-sm" id="studyCreate" type="button">新建研究</button>
        </div>
        <div id="studyStudies" class="study-list"><div class="fr-empty">加载中…</div></div>
        <div id="studyDetail" class="study-detail" hidden></div>
      </div>
    </div>
  </main>`;
    },

    mount(container, params) {
      this._teardown = [];
      let alive = true;
      const teardown = this._teardown;
      const $ = (id) => UI.$(id);
      const esc = (s) => UI.esc(s);
      const toast = (m) => UI.toast(m);
      const tr = (text, vars) => (global.I18N && global.I18N.t ? global.I18N.t(text, vars) : text);

      const guest = global.NAV.getGuest();
      const isAccount = typeof guest.id === 'string' && guest.id.includes('.');
      const token = isAccount ? guest.id : '';

      const urlParams = new URLSearchParams(global.location.search);
      const initStudy = (params && params.study) || urlParams.get('study') || '';
      const initInvite = (params && params.invite) || urlParams.get('invite') || '';

      let openId = null;
      let openInvite = '';
      let detailData = null;
      let detailSeq = 0;
      let listReq = 0;
      let allStudies = [];
      let filter = 'all';

      /** 当前渲染中的详情视图快照（研究 id + 请求代次 + 数据对象）；旧表单一律不可操作。 */
      function currentDetailView() {
        if (!alive || !openId || !detailData) return null;
        if (!detailData.study || detailData.study.id !== openId) return null;
        return { id: openId, data: detailData, seq: detailSeq };
      }

      /** 是否仍停留在发起操作时的同一次详情视图（校验 id、请求代次与渲染数据对象）。 */
      function isCurrentDetailView(view) {
        return !!view && alive && openId === view.id && detailSeq === view.seq && detailData === view.data;
      }

      // ---------------- 请求封装（身份放请求头，避免写进 URL/日志） ----------------
      function authHeaders(extra) {
        const h = Object.assign({}, extra || {});
        if (token) h['x-account-token'] = token;
        return h;
      }
      async function apiGet(path) {
        const r = await fetch(path, { headers: authHeaders() });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || d.ok === false) {
          const err = new Error(d.error || tr('请求失败，请稍后重试。'));
          err.status = r.status;
          err.code = d.code || '';
          throw err;
        }
        return d;
      }
      async function apiSend(method, path, body) {
        const r = await fetch(path, {
          method,
          headers: authHeaders(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || d.ok === false) {
          const err = new Error(d.error || tr('请求失败，请稍后重试。'));
          err.status = r.status;
          err.code = d.code || '';
          throw err;
        }
        return d;
      }
      function syncUrl(id, invite) {
        if (!global.history || !global.history.replaceState) return;
        let url = '/study';
        if (id) {
          url += `?study=${encodeURIComponent(id)}`;
          if (invite) url += `&invite=${encodeURIComponent(invite)}`;
        }
        try { global.history.replaceState({ viewName: 'study' }, '', url); } catch (_) { /* 地址栏不可写不影响页面 */ }
      }

      // ---------------- 开局统计（保留旧行为） ----------------
      async function loadOpenings() {
        try {
          const r = await fetch('/api/studies/openings?limit=20');
          const d = await r.json().catch(() => ({}));
          if (!alive) return;
          if (!r.ok || d.ok === false) {
            $('studyList').innerHTML = `<div class="pz-placeholder">${esc(d.error || tr('加载失败，请稍后重试。'))}</div>`;
            return;
          }
          $('studyStats').textContent = `公开棋谱 · 已标注 ${d.total || 0} 局 / 共 ${d.publicTotal || 0} 局${d.untagged ? ` · 未分类 ${d.untagged}` : ''}`;
          const list = d.list || [];
          $('studyList').innerHTML = list.length ? `
            <div class="study-opening-row study-opening-head">
              <span>#</span><span>战法 / 围玉</span><span>局数</span><span>先手胜率</span>
            </div>
            ${list.map((x, i) => `
              <div class="study-opening-row">
                <span class="study-opening-rank">${i + 1}</span>
                <a class="study-opening-tag" href="/gallery?opening=${encodeURIComponent(x.tag)}" title="${esc(tr('查看该战法的公开棋谱：{tag}', { tag: x.tag }))}">${esc(x.tag)}</a>
                <span>${Number(x.count) || 0}</span>
                <span><b class="study-opening-rate">${x.blackRate === null ? '—' : `${x.blackRate}%`}</b> <span class="study-opening-sub">(先 ${x.blackWins} / 后 ${x.whiteWins}${x.draws ? ` / 和 ${x.draws}` : ''})</span></span>
              </div>`).join('')}` : '<div class="pz-placeholder">暂无公开棋谱数据。</div>';
        } catch (_) {
          if (alive) $('studyList').innerHTML = '<div class="pz-placeholder">加载失败，请稍后重试。</div>';
        }
      }

      // ---------------- 列表与筛选 ----------------
      function filteredStudies() {
        if (filter === 'mine') return allStudies.filter((st) => st.mine);
        if (filter === 'public') return allStudies.filter((st) => st.visibility === 'public');
        return allStudies;
      }
      function updateFilterUi() {
        const buttons = $('studyFilter') ? $('studyFilter').querySelectorAll('[data-study-filter]') : [];
        buttons.forEach((btn) => {
          const on = btn.getAttribute('data-study-filter') === filter;
          btn.classList.toggle('active', on);
          btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        const count = (fn) => allStudies.filter(fn).length;
        if ($('studyFilterCountAll')) $('studyFilterCountAll').textContent = String(allStudies.length);
        if ($('studyFilterCountMine')) $('studyFilterCountMine').textContent = String(count((st) => st.mine));
        if ($('studyFilterCountPublic')) $('studyFilterCountPublic').textContent = String(count((st) => st.visibility === 'public'));
      }
      function renderList() {
        updateFilterUi();
        const list = filteredStudies();
        const emptyKey = filter === 'mine' ? '还没有自己的研究。' : (filter === 'public' ? '暂无公开研究。' : '还没有研究。');
        $('studyStudies').innerHTML = list.length ? list.map((st) => `
          <div class="study-row${st.mine ? ' study-row-mine' : ''}">
            <div class="study-row-main">
              <div class="study-row-title">
                <b>${esc(st.title)}</b>
                <span class="study-badge ${st.visibility === 'public' ? 'is-public' : 'is-private'}">${st.visibility === 'public' ? tr('公开') : tr('私密')}</span>
                ${st.mine ? `<span class="study-badge is-mine">${tr('我的')}</span>` : ''}
              </div>
              ${st.description ? `<div class="study-row-desc">${esc(st.description)}</div>` : ''}
              <div class="study-row-meta">${Number(st.itemCount) || 0} 条${st.mine ? ' · 我的研究' : ''}</div>
            </div>
            <div class="study-row-actions">
              <button class="btn btn-ghost btn-sm" data-study-open="${esc(st.id)}" type="button">${tr('打开')}</button>
              ${st.mine ? `<button class="btn btn-ghost btn-sm study-danger" data-study-del="${esc(st.id)}" type="button">${tr('删除')}</button>` : ''}
            </div>
          </div>`).join('') : `<div class="fr-empty">${esc(tr(emptyKey))}</div>`;
      }
      async function loadStudies() {
        if (!isAccount) {
          if ($('studyCreateRow')) $('studyCreateRow').hidden = true;
          if ($('studyGuest')) $('studyGuest').hidden = false;
        } else {
          if ($('studyCreateRow')) $('studyCreateRow').hidden = false;
          if ($('studyGuest')) $('studyGuest').hidden = true;
        }
        const req = ++listReq;
        try {
          const d = await apiGet('/api/studies');
          if (!alive || req !== listReq) return;
          allStudies = d.studies || [];
          renderList();
        } catch (e) {
          if (alive && req === listReq) $('studyStudies').innerHTML = `<div class="fr-empty">${esc(e.message)}</div>`;
        }
      }

      // ---------------- 详情渲染 ----------------
      function formatTime(ts) {
        if (global.I18N && global.I18N.fmt) {
          const s = global.I18N.fmt(ts);
          if (s) return s;
        }
        try { return new Date(ts).toLocaleString(); } catch (_) { return ''; }
      }

      function itemHtml(it) {
        const r = it.record;
        const hidden = !r;
        let titleHtml;
        if (hidden) {
          titleHtml = `<span class="study-item-locked">🔒 ${esc(tr(it.recordHidden ? '该棋谱为私密或不可访问，暂不可查看' : '该棋谱不可用（可能已被删除）'))}</span>`;
        } else {
          const names = Array.isArray(r.names) ? r.names.join(' vs ') : '';
          const res = resultLabel(r.result, tr);
          titleHtml = `<span class="study-item-title">${esc(names || '未命名棋谱')}</span>
            <span class="study-item-meta">${esc(res ? `${res} · ` : '')}${Number(r.moveCount) || 0} 手</span>`;
        }
        return `
          <div class="study-item${hidden ? ' study-item-hidden' : ''}">
            <div class="study-item-head">
              ${titleHtml}
            </div>
            <div class="study-item-sub">
              <span class="study-item-author">${esc(tr('作者：{name}', { name: it.name || tr('用户') }))}</span>
              ${it.ply ? `<span class="study-item-ply">${esc(tr('第 {n} 手', { n: it.ply }))}</span>` : ''}
              ${it.addedBy && detailData && detailData.study && it.addedBy === detailData.study.ownerId ? `<span class="study-badge is-owner">${esc(tr('作者添加'))}</span>` : ''}
            </div>
            ${it.note ? `<div class="study-item-note">${esc(it.note)}</div>` : ''}
            <div class="study-item-actions">
              ${!hidden && r ? `<a class="btn btn-ghost btn-sm" href="/review?id=${encodeURIComponent(r.id)}${it.ply ? `&ply=${encodeURIComponent(it.ply)}` : ''}">${esc(tr('复盘'))}</a>` : ''}
              ${!hidden && r ? `<a class="btn btn-ghost btn-sm" href="/review?id=${encodeURIComponent(r.id)}&ply=${encodeURIComponent(Number(it.ply) || 0)}">${esc(tr('查看锚点局面'))}</a>` : ''}
              ${it.canDelete ? `<button class="btn btn-ghost btn-sm study-danger" data-study-item-del="${esc(it.recordId)}" data-ply="${esc(it.ply || 0)}" type="button">${esc(tr('移除'))}</button>` : ''}
            </div>
            ${!hidden && r ? variationsHtml(it) : ''}
          </div>`;
      }

      function variationsFor(it) {
        const list = (detailData && detailData.variations) || [];
        const rid = String(it.recordId || '');
        const ply = Number(it.ply) || 0;
        return list.filter((v) => String(v.recordId) === rid && (Number(v.basePly) || 0) === ply);
      }

      function variationHtml(v) {
        const moves = Array.isArray(v.moves) ? v.moves.join(' ') : '';
        return `
          <div class="study-var" data-study-var-id="${esc(v.id)}">
            <div class="study-var-head">
              <span class="study-var-author">${esc(v.authorName || tr('用户'))}</span>
              <span class="study-var-base">${esc(tr('第 {n} 手后', { n: Number(v.basePly) || 0 }))}</span>
              <span class="study-var-time">${esc(formatTime(v.createdAt))}</span>
              ${v.canDelete ? `<button class="btn btn-ghost btn-sm study-danger study-var-del" data-study-var-del="${esc(v.id)}" type="button">${esc(tr('删除'))}</button>` : ''}
            </div>
            <code class="study-var-moves">${esc(moves)}</code>
            ${v.note ? `<div class="study-var-note">${esc(v.note)}</div>` : ''}
          </div>`;
      }

      function variationsHtml(it) {
        const vars = variationsFor(it);
        const canAdd = !!(detailData && detailData.canEdit);
        return `
          <div class="study-vars" data-study-vars-record="${esc(it.recordId)}" data-study-vars-ply="${esc(Number(it.ply) || 0)}">
            <div class="study-vars-head">
              <span class="study-vars-title">${esc(tr('变着记录'))}</span>
              <span class="study-var-count">${vars.length}</span>
            </div>
            ${vars.length
              ? `<div class="study-var-list">${vars.map(variationHtml).join('')}</div>`
              : `<div class="study-var-empty">${esc(tr('还没有变着记录。'))}</div>`}
            ${canAdd ? `
              <details class="study-var-add">
                <summary class="study-var-add-summary">${esc(tr('添加变着记录'))}</summary>
                <div class="study-var-form" data-study-var-record="${esc(it.recordId)}" data-study-var-ply="${esc(Number(it.ply) || 0)}">
                  <label class="study-field">
                    <span class="study-field-label">${esc(tr('变着走法（USI，空白分隔，1–120 手）'))}</span>
                    <textarea class="input study-textarea study-var-moves-input" rows="2" maxlength="1600" placeholder="${esc(tr('例如：2g2f 8c8d 2f2e（首手须与原谱下一手不同）'))}" aria-label="${esc(tr('变着走法（USI）'))}"></textarea>
                  </label>
                  <label class="study-field">
                    <span class="study-field-label">${esc(tr('备注（可选，≤200 字）'))}</span>
                    <input class="input study-var-note-input" maxlength="200" placeholder="${esc(tr('这条变着的思路（可选）'))}" aria-label="${esc(tr('变着备注（可选）'))}">
                  </label>
                  <div class="study-var-form-actions">
                    <button class="btn btn-primary btn-sm" data-study-var-submit type="button">${esc(tr('添加变着记录'))}</button>
                  </div>
                  <div class="study-var-error" role="alert" hidden></div>
                </div>
              </details>` : ''}
          </div>`;
      }

      function commentHtml(c) {
        return `
          <div class="study-comment${c.isMine ? ' study-comment-mine' : ''}">
            <div class="study-comment-head">
              <span class="study-comment-author">${esc(c.authorName || tr('用户'))}${c.isMine ? `<span class="study-comment-me">${esc(tr('（我）'))}</span>` : ''}</span>
              <span class="study-comment-time">${esc(formatTime(c.time || c.createdAt))}</span>
              ${c.canDelete ? `<button class="btn btn-ghost btn-sm study-danger study-comment-del" data-comment-del="${esc(c.id)}" type="button">${esc(tr('删除'))}</button>` : ''}
            </div>
            <div class="study-comment-body">${esc(c.body)}</div>
            ${c.ply ? `<div class="study-comment-meta">${esc(tr('第 {n} 手', { n: c.ply }))}</div>` : ''}
          </div>`;
      }

      function renderDetail(d) {
        detailData = d;
        const st = d.study || {};
        const items = d.items || [];
        const comments = d.comments || [];
        const isMine = !!d.mine;
        const inviteCode = isMine ? (st.inviteCode || '') : '';
        const inviteLink = inviteCode
          ? `${global.location.origin}/study?study=${encodeURIComponent(st.id)}&invite=${encodeURIComponent(inviteCode)}`
          : '';
        const roleLabel = isMine ? tr('我的研究') : (d.canEdit ? tr('受邀协作') : (d.canComment ? tr('公开 · 可评论') : tr('只读')));
        const el = $('studyDetail');
        el.hidden = false;
        el.innerHTML = `
          <div class="study-detail-head">
            <div class="study-detail-title-wrap">
              <div class="study-detail-title">${esc(st.title || '')}</div>
              <div class="study-detail-badges">
                <span class="study-badge ${st.visibility === 'public' ? 'is-public' : 'is-private'}">${st.visibility === 'public' ? tr('公开') : tr('私密')}</span>
                <span class="study-badge is-role">${esc(roleLabel)}</span>
              </div>
            </div>
            <button class="btn btn-ghost btn-sm" data-study-close type="button">${tr('收起')}</button>
          </div>
          ${st.description ? `<div class="study-detail-desc">${esc(st.description)}</div>` : ''}

          ${isMine ? `
            <section class="study-section study-edit-box">
              <div class="study-section-title">${esc(tr('编辑研究'))}</div>
              <div class="study-edit-grid">
                <label class="study-field">
                  <span class="study-field-label">${esc(tr('研究标题'))}</span>
                  <input class="input" id="studyEditTitle" maxlength="40" value="${esc(st.title || '')}">
                </label>
                <label class="study-field">
                  <span class="study-field-label">${esc(tr('可见性'))}</span>
                  <select class="input" id="studyEditVisibility">
                    <option value="private"${st.visibility !== 'public' ? ' selected' : ''}>${tr('私密')}</option>
                    <option value="public"${st.visibility === 'public' ? ' selected' : ''}>${tr('公开')}</option>
                  </select>
                </label>
                <label class="study-field study-field-wide">
                  <span class="study-field-label">${esc(tr('研究描述（≤300 字）'))}</span>
                  <textarea class="input study-textarea" id="studyEditDescription" maxlength="300" rows="2" placeholder="${esc(tr('这个研究关注什么？'))}">${esc(st.description || '')}</textarea>
                </label>
              </div>
              <div class="study-edit-actions">
                <button class="btn btn-primary btn-sm" data-study-save type="button">${esc(tr('保存修改'))}</button>
                <button class="btn btn-ghost btn-sm study-danger" data-study-del="${esc(st.id)}" type="button">${esc(tr('删除研究'))}</button>
              </div>
              ${inviteLink ? `
                <div class="study-invite-box">
                  <div class="study-section-title">${esc(tr('邀请协作'))}</div>
                  <div class="study-invite-hint">${esc(tr('持链接的登录成员可查看此研究、添加条目、变着记录与评论（条目仅限自己可看的棋谱，公开研究仅公开棋谱）；轮换后旧链接立即失效。'))}</div>
                  <div class="study-invite-row">
                    <input class="input study-invite-input" id="studyInviteLink" readonly value="${esc(inviteLink)}" aria-label="${esc(tr('邀请链接'))}">
                    <button class="btn btn-primary btn-sm" data-study-copy-invite type="button">${esc(tr('复制链接'))}</button>
                    <button class="btn btn-ghost btn-sm" data-study-rotate type="button">${esc(tr('轮换邀请码'))}</button>
                  </div>
                </div>` : ''}
            </section>` : ''}

          <section class="study-section">
            <div class="study-section-title">${esc(tr('研究条目'))} <span class="study-section-count">${items.length}</span></div>
            ${items.length ? `<div class="study-items">${items.map(itemHtml).join('')}</div>` : `<div class="fr-empty">${esc(tr('还没有收藏棋谱。'))}</div>`}
            ${d.canEdit ? `
              <div class="study-add-box">
                <div class="study-add-title">${esc(tr('添加条目'))}</div>
                <div class="study-add-grid">
                  <input class="input study-add-record" id="studyRecordId" maxlength="80" placeholder="${esc(tr('棋谱 ID（复盘页链接里的 id）'))}" aria-label="${esc(tr('棋谱 ID'))}">
                  <input class="input study-add-ply" id="studyPly" type="number" min="0" step="1" placeholder="${esc(tr('手数（可选）'))}" aria-label="${esc(tr('手数（可选）'))}">
                  <input class="input study-add-note" id="studyNote" maxlength="200" placeholder="${esc(tr('备注（可选）'))}" aria-label="${esc(tr('备注（可选）'))}">
                  <button class="btn btn-primary btn-sm" id="studyAddItem" type="button">${esc(tr('添加条目'))}</button>
                </div>
                <div class="study-add-hint">${esc(tr('受邀成员只能添加自己有权查看的棋谱；公开研究仅可添加公开棋谱。条目下可继续添加合法变着记录。'))}</div>
              </div>` : ''}
          </section>

          <section class="study-section">
            <div class="study-section-title">${esc(tr('评论'))} <span class="study-section-count">${comments.length}</span></div>
            ${comments.length ? `<div class="study-comments">${comments.map(commentHtml).join('')}</div>` : `<div class="fr-empty">${esc(tr('还没有评论，来说两句吧。'))}</div>`}
            ${d.canComment ? `
              <div class="study-comment-form">
                <textarea class="input study-textarea" id="studyCommentBody" maxlength="500" rows="2" placeholder="${esc(tr('写下你的研究心得或问题…（≤500 字）'))}" aria-label="${esc(tr('评论内容'))}"></textarea>
                <button class="btn btn-primary btn-sm" id="studyCommentSend" type="button">${esc(tr('发表评论'))}</button>
              </div>`
            : (!isAccount ? `<div class="study-login-hint">${esc(tr('登录账号后可参与评论与协作。'))} <a href="profile.html">${esc(tr('去登录 / 注册'))}</a></div>` : '')}
          </section>`;
      }

      function renderDetailError(message) {
        detailData = null;
        const el = $('studyDetail');
        el.hidden = false;
        el.innerHTML = `
          <div class="study-detail-head">
            <div class="study-detail-title">${esc(tr('无法打开该研究'))}</div>
            <button class="btn btn-ghost btn-sm" data-study-close type="button">${esc(tr('收起'))}</button>
          </div>
          <div class="study-detail-error">${esc(message || tr('无权查看该研究'))}</div>`;
      }

      async function openStudy(id, invite) {
        if (!id) return;
        const targetId = String(id);
        if (invite !== undefined) openInvite = String(invite || '');
        if (!openId || openId !== targetId) {
          detailData = null;
        }
        openId = targetId;
        const req = ++detailSeq;
        try {
          const q = openInvite ? `?invite=${encodeURIComponent(openInvite)}` : '';
          const d = await apiGet(`/api/studies/${encodeURIComponent(targetId)}${q}`);
          // 关闭 / 切换 / 同研究更新请求之后才返回的详情：过期响应不得重开或覆盖当前研究
          if (!alive || req !== detailSeq || openId !== targetId) return;
          renderDetail(d);
          if (d.mine) {
            // owner 不需要把邀请码留在地址栏；轮换/复制都以详情返回的最新码为准。
            openInvite = '';
            syncUrl(targetId, '');
          } else {
            syncUrl(targetId, openInvite);
          }
        } catch (e) {
          if (!alive || req !== detailSeq || openId !== targetId) return;
          renderDetailError(e.status === 403 ? tr('无权查看该研究（可能是私密研究，或邀请码已失效）。') : e.message);
          if (e.status === 403) {
            if (openId === targetId) syncUrl(targetId, '');
            // 私有邀请访问失败时不要把失效邀请码继续留在 URL 里
          }
        }
      }

      async function refreshDetail() {
        if (!openId) return;
        await openStudy(openId, openInvite);
      }

      /**
       * 写操作完成后：刷新列表；仅当用户仍停留在被写研究时才刷新详情，
       * 避免旧写结果把其他研究重新加载/覆盖成过期视图。
       */
      async function refreshAfterWrite(view) {
        if (!alive) return;
        await loadStudies();
        if (!isCurrentDetailView(view)) return;
        await refreshDetail();
      }

      function closeDetail() {
        detailSeq += 1;
        openId = null;
        openInvite = '';
        detailData = null;
        const el = $('studyDetail');
        if (el) { el.hidden = true; el.innerHTML = ''; }
        syncUrl(null, '');
      }

      // ---------------- 操作 ----------------
      async function createStudy() {
        if (!isAccount) return toast(tr('请先登录账号'));
        const title = ($('studyTitle') && $('studyTitle').value || '').trim();
        if (!title) return toast(tr('请输入研究标题'));
        const description = ($('studyDescription') && $('studyDescription').value || '').trim();
        const visibility = ($('studyVisibility') && $('studyVisibility').value) || 'private';
        const seqAtStart = detailSeq;
        try {
          const d = await apiSend('POST', '/api/studies', { title, description, visibility });
          if (!alive) return;
          toast(tr('研究已创建'));
          if ($('studyTitle')) $('studyTitle').value = '';
          if ($('studyDescription')) $('studyDescription').value = '';
          await loadStudies();
          // 创建期间用户已打开/切换/关闭其他研究：过期写结果不得抢占当前视图。
          if (!alive || detailSeq !== seqAtStart) return;
          if (d.study && d.study.id) await openStudy(d.study.id, '');
        } catch (e) { if (alive) toast(e.message); }
      }

      async function saveStudy() {
        const view = currentDetailView();
        if (!view || !detailData.mine) return;
        const targetId = view.id;
        const title = ($('studyEditTitle') && $('studyEditTitle').value || '').trim();
        if (!title) return toast(tr('标题不能为空'));
        const description = ($('studyEditDescription') && $('studyEditDescription').value || '').trim();
        const visibility = ($('studyEditVisibility') && $('studyEditVisibility').value) || 'private';
        try {
          await apiSend('PATCH', `/api/studies/${encodeURIComponent(targetId)}`, { title, description, visibility });
          if (isCurrentDetailView(view)) toast(tr('研究已保存'));
          await refreshAfterWrite(view);
        } catch (e) { if (isCurrentDetailView(view)) toast(e.message); }
      }

      async function deleteStudy(id) {
        if (!id) return;
        if (!global.confirm(tr('确认删除这个研究？删除后条目、变着记录与评论一并移除，无法恢复。'))) return;
        try {
          await apiSend('DELETE', `/api/studies/${encodeURIComponent(id)}`);
          if (!alive) return;
          toast(tr('研究已删除'));
          if (openId === id) closeDetail();
          await loadStudies();
        } catch (e) { if (alive) toast(e.message); }
      }

      async function rotateInvite() {
        const view = currentDetailView();
        if (!view || !detailData.mine) return;
        const targetId = view.id;
        if (!global.confirm(tr('轮换邀请码后，旧邀请链接将立即失效，确定继续？'))) return;
        try {
          await apiSend('POST', `/api/studies/${encodeURIComponent(targetId)}/invite/rotate`, {});
          if (isCurrentDetailView(view)) {
            toast(tr('邀请码已轮换，旧链接已失效'));
            openInvite = '';
            syncUrl(targetId, '');
          }
          await refreshAfterWrite(view);
        } catch (e) { if (isCurrentDetailView(view)) toast(e.message); }
      }

      async function copyInviteLink() {
        if (!currentDetailView()) return;
        const input = $('studyInviteLink');
        if (!input) return;
        const link = input.value || '';
        if (!link) return toast(tr('暂无可复制的邀请链接'));
        let ok = false;
        try {
          if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
            await global.navigator.clipboard.writeText(link);
            ok = true;
          }
        } catch (_) { ok = false; }
        if (!ok) {
          try {
            input.focus();
            input.select();
            ok = typeof global.document.execCommand === 'function' && global.document.execCommand('copy');
          } catch (_) { ok = false; }
        }
        if (ok) toast(tr('邀请链接已复制'));
        else toast(tr('复制失败，请手动选择文本复制'));
      }

      async function addItem() {
        const view = currentDetailView();
        if (!view || !detailData.canEdit) return;
        const targetId = view.id;
        const recordId = ($('studyRecordId') && $('studyRecordId').value || '').trim();
        if (!recordId) return toast(tr('请输入棋谱 ID'));
        const plyRaw = $('studyPly') && $('studyPly').value != null ? String($('studyPly').value).trim() : '';
        let ply = 0;
        if (plyRaw !== '') {
          if (!/^\d+$/.test(plyRaw) || !Number.isSafeInteger(Number(plyRaw))) {
            return toast(tr('手数必须是非负整数'));
          }
          ply = Number(plyRaw);
        }
        const note = ($('studyNote') && $('studyNote').value) || '';
        try {
          await apiSend('POST', `/api/studies/${encodeURIComponent(targetId)}/items`, { recordId, ply, note, invite: openInvite });
          if (isCurrentDetailView(view)) toast(tr('已收藏'));
          await refreshAfterWrite(view);
        } catch (e) {
          if (!isCurrentDetailView(view)) return;
          if (e.status === 403 && !detailData.mine) toast(tr('邀请码已失效或无权编辑该研究'));
          else toast(e.message);
        }
      }

      async function removeItem(recordId, ply) {
        const view = currentDetailView();
        if (!view || !recordId) return;
        const targetId = view.id;
        if (!global.confirm(tr('确认移除这个条目？'))) return;
        try {
          const q = `?ply=${encodeURIComponent(Number(ply) || 0)}`;
          await apiSend('DELETE', `/api/studies/${encodeURIComponent(targetId)}/items/${encodeURIComponent(recordId)}${q}`);
          if (isCurrentDetailView(view)) toast(tr('条目已移除'));
          await refreshAfterWrite(view);
        } catch (e) { if (isCurrentDetailView(view)) toast(e.message); }
      }

      // 变着记录：失败时不重渲染，保留已输入的走法与备注，并在表单内提示原因。
      async function addVariation(form) {
        const view = currentDetailView();
        if (!view || !detailData.canEdit || !form) return;
        const targetId = view.id;
        const recordId = form.getAttribute('data-study-var-record') || '';
        const basePly = Number(form.getAttribute('data-study-var-ply')) || 0;
        const movesEl = form.querySelector('.study-var-moves-input');
        const noteEl = form.querySelector('.study-var-note-input');
        const errEl = form.querySelector('.study-var-error');
        const moves = movesEl ? movesEl.value : '';
        const note = noteEl ? noteEl.value : '';
        const showError = (msg) => {
          if (errEl) { errEl.textContent = msg; errEl.hidden = false; }
          toast(msg);
        };
        if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
        if (!moves.trim()) return showError(tr('请输入变着走法（USI）'));
        try {
          await apiSend('POST', `/api/studies/${encodeURIComponent(targetId)}/variations`, {
            recordId, basePly, moves, note, invite: openInvite,
          });
          if (isCurrentDetailView(view)) toast(tr('变着记录已添加'));
          await refreshAfterWrite(view);
        } catch (e) {
          if (!isCurrentDetailView(view)) return;
          const msg = (e.status === 403 && !detailData.mine)
            ? tr('邀请码已失效或无权添加变着记录')
            : e.message;
          showError(msg);
        }
      }

      async function removeVariation(variationId) {
        const view = currentDetailView();
        if (!view || !variationId) return;
        const targetId = view.id;
        if (!global.confirm(tr('确认删除这条变着记录？'))) return;
        try {
          await apiSend('DELETE', `/api/studies/${encodeURIComponent(targetId)}/variations/${encodeURIComponent(variationId)}`);
          if (isCurrentDetailView(view)) toast(tr('变着记录已删除'));
          await refreshAfterWrite(view);
        } catch (e) { if (isCurrentDetailView(view)) toast(e.message); }
      }

      async function addComment() {
        const view = currentDetailView();
        if (!view || !detailData.canComment) return;
        const targetId = view.id;
        const body = ($('studyCommentBody') && $('studyCommentBody').value || '').trim();
        if (!body) return toast(tr('评论内容不能为空'));
        try {
          await apiSend('POST', `/api/studies/${encodeURIComponent(targetId)}/comments`, { body, invite: openInvite });
          if (isCurrentDetailView(view)) toast(tr('评论已保存'));
          await refreshAfterWrite(view);
        } catch (e) {
          if (!isCurrentDetailView(view)) return;
          if (e.status === 403 && !detailData.mine) toast(tr('邀请码已失效或无权评论该研究'));
          else toast(e.message);
        }
      }

      async function removeComment(commentId) {
        const view = currentDetailView();
        if (!view || !commentId) return;
        const targetId = view.id;
        if (!global.confirm(tr('删除这条评论？'))) return;
        try {
          await apiSend('DELETE', `/api/studies/${encodeURIComponent(targetId)}/comments/${encodeURIComponent(commentId)}`);
          if (isCurrentDetailView(view)) toast(tr('评论已删除'));
          await refreshAfterWrite(view);
        } catch (e) { if (isCurrentDetailView(view)) toast(e.message); }
      }

      // ---------------- 事件委托（无 inline handler） ----------------
      const collection = $('studyCollection');
      const onClick = async (e) => {
        const t = e.target;
        if (!t || typeof t.closest !== 'function') return;
        const filterBtn = t.closest('[data-study-filter]');
        if (filterBtn) {
          filter = filterBtn.getAttribute('data-study-filter') || 'all';
          renderList();
          return;
        }
        if (t.closest('#studyCreate')) return createStudy();
        const openBtn = t.closest('[data-study-open]');
        if (openBtn) return openStudy(openBtn.getAttribute('data-study-open'), '');
        const closeBtn = t.closest('[data-study-close]');
        if (closeBtn) return closeDetail();
        const copyBtn = t.closest('[data-study-copy-invite]');
        if (copyBtn) return copyInviteLink();
        const rotateBtn = t.closest('[data-study-rotate]');
        if (rotateBtn) return rotateInvite();
        const saveBtn = t.closest('[data-study-save]');
        if (saveBtn) return saveStudy();
        const delBtn = t.closest('[data-study-del]');
        if (delBtn) {
          // 列表行的删除始终可用；详情内的删除按钮仅在它仍属于当前渲染的详情时可点。
          if (t.closest('#studyDetail')) {
            const view = currentDetailView();
            if (!view || view.id !== delBtn.getAttribute('data-study-del')) return;
          }
          return deleteStudy(delBtn.getAttribute('data-study-del'));
        }
        const itemDel = t.closest('[data-study-item-del]');
        if (itemDel) return removeItem(itemDel.getAttribute('data-study-item-del'), itemDel.getAttribute('data-ply'));
        if (t.closest('#studyAddItem')) return addItem();
        const varSubmit = t.closest('[data-study-var-submit]');
        if (varSubmit) return addVariation(varSubmit.closest('.study-var-form'));
        const varDel = t.closest('[data-study-var-del]');
        if (varDel) return removeVariation(varDel.getAttribute('data-study-var-del'));
        if (t.closest('#studyCommentSend')) return addComment();
        const commentDel = t.closest('[data-comment-del]');
        if (commentDel) return removeComment(commentDel.getAttribute('data-comment-del'));
      };
      if (collection) {
        collection.addEventListener('click', onClick);
        teardown.push(() => collection.removeEventListener('click', onClick));
      }
      // 邀请链接输入框点击时全选，便于手动复制
      const onFocusIn = (e) => {
        if (e.target && e.target.id === 'studyInviteLink' && typeof e.target.select === 'function') {
          try { e.target.select(); } catch (_) { /* ignore */ }
        }
      };
      if (collection) {
        collection.addEventListener('focusin', onFocusIn);
        teardown.push(() => collection.removeEventListener('focusin', onFocusIn));
      }

      teardown.push(() => { alive = false; });

      // ---------------- 启动 ----------------
      loadOpenings();
      (async () => {
        await loadStudies();
        if (!alive) return;
        // 游客：公开研究可看；私有邀请链接也能查看但不能评论/编辑，由服务端 detail 判定。
        if (initStudy) await openStudy(initStudy, initInvite);
      })();
    },

    unmount() {
      (this._teardown || []).forEach((fn) => { try { fn(); } catch (_) {} });
      this._teardown = [];
    },
  };

  global.Views = global.Views || {};
  global.Views.study = View;
})(window);
