/**
 * review-analysis.js — 复盘页的浏览器本地引擎分析 + 「复盘成长」关键手 / 问题手
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（cursor / review / alive / positions / viewpoint / freeMode）
 * 通过 ctx 的 getter 读取。navigate / formatMove 由 review.js 注入（缺失时降级：不跳转 / 直接显示 USI）。
 * ⚠️ 加载顺序：必须在 `review.js` 之前。
 */
(function (global) {
  'use strict';

  const DEFAULT_MATE_CP = 30000;
  // 默认「关键手」= 失误 + 恶手；不精确仅在「全部」里展示
  const KEY_TAGS = { mistake: true, blunder: true };
  const TAG_TEXT = { inaccuracy: '不精确', mistake: '失误', blunder: '恶手' };

  /**
   * 从 deriveMistakes 的结果中筛出要展示的问题手（纯函数）。
   * type='key'（默认）只含失误+恶手，'all' 含不精确；side='mine' 表示当前棋盘视角一方。
   */
  function filterFindings(findings, opts) {
    const o = opts || {};
    const list = Array.isArray(findings) ? findings : [];
    const type = o.type === 'all' ? 'all' : 'key';
    const side = (o.side === 'mine' || o.side === 'b' || o.side === 'w') ? o.side : 'both';
    const vp = o.viewpoint === 'w' ? 'w' : 'b';
    return list.filter((m) => {
      if (!m || !Number.isFinite(m.ply) || (m.mover !== 'b' && m.mover !== 'w')) return false;
      if (type !== 'all' && !KEY_TAGS[m.tag]) return false;
      if (side === 'mine') return m.mover === vp;
      if (side === 'b' || side === 'w') return m.mover === side;
      return true;
    });
  }

  /** 损失展示：普通厘差按 -X.X（与评估数字同单位），将死级损失单独标注 */
  function formatLoss(loss, tr, mateCp) {
    if (!Number.isFinite(loss)) return '—';
    const mate = Number.isFinite(mateCp) ? mateCp : DEFAULT_MATE_CP;
    if (loss >= mate) return tr ? tr('绝杀级') : '绝杀级';
    return `-${(Math.max(0, loss) / 100).toFixed(1)}`;
  }

  /** USI 拆成起止格（打子只有落点），用于棋盘箭头；非法格式返回 null */
  function parseUsiSquares(usi) {
    const s = typeof usi === 'string' ? usi.trim() : '';
    const drop = /^([PLNSGBR])\*([1-9][a-i])$/.exec(s);
    if (drop) return { drop: true, to: drop[2] };
    const mv = /^([1-9][a-i])([1-9][a-i])\+?$/.exec(s);
    if (mv) return { drop: false, from: mv[1], to: mv[2] };
    return null;
  }

  function init(ctx) {
    const { $, tr, renderMoveList, esc, recordId, on } = ctx;

      // ---- 1.6 引擎分析（FEATURE_ANALYSIS + 浏览器本地 WASM）----
      let analysisData = null;
      let analysisInit = false;
      let analysisAbort = null; // 在途分析的 AbortController；离开复盘时取消
      let analysisRunning = false;
      let disposed = false;
      // ---- 复盘成长 A1：关键手 / 问题手 ----
      let mistakes = [];        // deriveMistakes 的全量结果（分析完成 / 旧缓存载入后派生一次）
      let typeFilter = 'key';   // 'key' = 失误+恶手（默认）；'all' = 含不精确
      let sideFilter = 'both';  // 'both' | 'mine'（当前视角方）| 'b' | 'w'
      let activePly = 0;        // 当前高亮 / 定位的问题手（1-based；0 = 无）
      let arrowLayer = null;    // 棋盘箭头覆盖层（绝对定位，不参与布局）
      let resizeTimer = 0;

      function setAnalysisState(text, isErr) {
        const el = $('rvAnalysisState');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('err', !!isErr);
      }

      function evalRate(cp) {
        if (!Number.isFinite(cp)) return 0.5;
        return 1 / (1 + Math.pow(10, -cp / 400));
      }

      function engineReady() {
        return !!(global.AnalysisEngine
          && typeof global.AnalysisEngine.isSupported === 'function'
          && global.AnalysisEngine.isSupported());
      }

      function currentViewpoint() {
        return ctx.viewpoint === 'w' ? 'w' : 'b';
      }

      function shownMistakes() {
        return filterFindings(mistakes, {
          type: typeFilter,
          side: sideFilter,
          viewpoint: currentViewpoint(),
        });
      }

      function collectMistakes() {
        const AE = global.AnalysisEngine;
        if (!analysisData || !AE || typeof AE.deriveMistakes !== 'function') return [];
        try {
          const list = AE.deriveMistakes(ctx.review, analysisData);
          return Array.isArray(list) ? list : [];
        } catch (_) { return []; }
      }

      /** 走法显示：优先宿主的 formatMove（日式 / USI 随显示模式）；缺失或异常时退回 USI 原文 */
      function displayMove(usi, beforePos) {
        if (!usi) return '';
        try {
          if (typeof ctx.formatMove === 'function') {
            const text = ctx.formatMove(usi, beforePos);
            if (typeof text === 'string' && text) return text;
          }
        } catch (_) { /* 格式化失败不影响列表 */ }
        return usi;
      }

      function tagText(tag) {
        return tr(TAG_TEXT[tag] || tag);
      }

      // ---- 骨架：新文案全部经 tr() 生成，不在模板里写死静态中文 ----
      function ensureGrowthUI() {
        let host = $('rvGrowth');
        if (!host) {
          const body = $('rvAnalysisBody');
          if (!body || typeof document === 'undefined' || !document.createElement) return;
          host = document.createElement('div');
          host.id = 'rvGrowth';
          host.className = 'rv-growth';
          body.appendChild(host);
        }
        if (host.getAttribute && host.getAttribute('data-rv-growth-built') === '1') return;
        if (host.setAttribute) host.setAttribute('data-rv-growth-built', '1');
        host.innerHTML = `
          <div class="rv-growth-report" id="rvGrowthReport" hidden style="display:none;"></div>
          <div class="rv-growth-head">
            <div class="rv-growth-title">${esc(tr('关键手 / 问题手'))}</div>
            <div class="rv-growth-tools">
              <div class="rv-growth-seg" id="rvMistakeType" role="group" aria-label="${esc(tr('问题手类型'))}">
                <button type="button" class="rv-growth-chip active" data-type-filter="key" aria-pressed="true">${esc(tr('关键手'))}</button>
                <button type="button" class="rv-growth-chip" data-type-filter="all" aria-pressed="false">${esc(tr('全部'))}</button>
              </div>
              <select class="select rv-growth-side" id="rvMistakeSide" aria-label="${esc(tr('问题手阵营'))}">
                <option value="both">${esc(tr('双方'))}</option>
                <option value="mine">${esc(tr('己方（当前视角）'))}</option>
                <option value="b">${esc(tr('先手'))} ▲</option>
                <option value="w">${esc(tr('後手'))} △</option>
              </select>
            </div>
          </div>
          <div class="rv-growth-list" id="rvMistakeList" aria-label="${esc(tr('关键手与问题手列表'))}"></div>
          <div class="rv-growth-empty" id="rvMistakeEmpty" hidden style="display:none;"></div>
          <div class="rv-growth-legend">${esc(tr('点击一项可定位到走错之前的局面；棋盘箭头：红色为实战着法，绿色为推荐着法。'))}</div>
        `;
      }

      /** 跨局复盘摘要：只读 AnalysisEngine 本机缓存并聚合；样本不足/混合配置/无缓存时降级 */
      function renderGrowthReport() {
        const box = $('rvGrowthReport');
        if (!box) return;
        const AE = global.AnalysisEngine;
        let rep = null;
        try {
          if (AE && typeof AE.recentAnalyses === 'function' && typeof AE.buildGrowthReport === 'function') {
            rep = AE.buildGrowthReport(AE.recentAnalyses(20));
          }
        } catch (_) { rep = null; }
        if (!rep || !rep.games) {
          box.hidden = true;
          box.innerHTML = '';
          if (box.style) box.style.display = 'none';
          return;
        }
        const p100 = (k) => (rep.per100 && rep.per100[k] != null ? String(rep.per100[k]) : '—');
        const phases = rep.phases || {};
        const phaseHtml = ['opening', 'middle', 'endgame'].map((ph) => {
          const label = ph === 'opening' ? tr('开局') : ph === 'middle' ? tr('中盘') : tr('残局');
          const v = phases[ph] || { per100: null, moves: 0 };
          return `<span class="rv-report-phase" title="${esc(tr('该阶段有效手数：{n}', { n: v.moves || 0 }))}"><span class="rv-report-k">${esc(label)}</span><b>${esc(v.per100 == null ? '—' : v.per100)}</b><span class="rv-report-unit">${esc(tr('/百手'))}</span></span>`;
        }).join('');
        let trendHtml = '';
        const t = rep.trend || {};
        if (t.direction) {
          const tclass = t.direction === 'better' ? ' is-better' : t.direction === 'worse' ? ' is-worse' : '';
          const word = t.direction === 'better' ? tr('较此前样本减少') : t.direction === 'worse' ? tr('较此前样本增多') : tr('与此前样本接近');
          const change = t.changePct == null ? '—' : `${t.changePct > 0 ? '+' : ''}${t.changePct}%`;
          trendHtml = `<span class="rv-report-trend${tclass}">${esc(tr('最近 {a} 局 vs 此前 {b} 局（按分析保存时间）：关键手每百手 {from} → {to}，{word}（{change}）。', { a: t.recentGames, b: t.earlierGames, from: t.earlierPer100, to: t.recentPer100, word, change }))}</span>`;
        } else if (t.reason === 'mixed_config') {
          trendHtml = `<span class="rv-report-trend is-muted">${esc(tr('趋势：本机分析使用的引擎/深度不一致，暂不跨局比较。'))}</span>`;
        } else if (t.reason === 'insufficient') {
          trendHtml = `<span class="rv-report-trend is-muted">${esc(tr('趋势：最近与此前两组各至少需要 3 局有效分析（当前共 {n} 局），样本不足暂不比较。', { n: rep.games }))}</span>`;
        }
        const config = rep.comparable
          ? tr('引擎/深度一致（深度 {d}）', { d: rep.comparable.depth == null ? '—' : rep.comparable.depth })
          : tr('多种引擎/深度混合，仅供参考');
        box.innerHTML = `
          <div class="rv-report-head">
            <span class="rv-report-title">${esc(tr('本机复盘摘要'))}</span>
            <span class="rv-report-sample">${esc(tr('近 {g} 局 · 有效 {m} 手', { g: rep.games, m: rep.moves }))}</span>
            <span class="rv-report-config">${esc(config)}</span>
          </div>
          <div class="rv-report-metrics">
            <span class="rv-report-main">${esc(tr('关键手密度'))} <b>${esc(p100('key'))}</b> ${esc(tr('/百手'))}</span>
            <span>${esc(tr('恶手'))} ${Number(rep.blunders) || 0}</span>
            <span>${esc(tr('失误'))} ${Number(rep.mistakes) || 0}</span>
            <span>${esc(tr('不精确'))} ${Number(rep.inaccuracies) || 0}</span>
          </div>
          <div class="rv-report-phases">${phaseHtml}</div>
          ${trendHtml ? `<div class="rv-report-trend-row">${trendHtml}</div>` : ''}
          <div class="rv-report-note">${esc(tr('统计本机浏览器保存的最近 {n} 局分析（双方走子合计，按分析保存时间排序），不随设备同步，也不代表真实胜率或棋力评级。', { n: rep.games }))}</div>
        `;
        box.hidden = false;
        if (box.style) box.style.display = '';
      }

      // ---- 棋盘箭头（轻量 SVG 覆盖层：红=实战着法，绿=推荐着法；不参与布局）----
      function clearBoardArrows() {
        if (arrowLayer && arrowLayer.parentNode) arrowLayer.parentNode.removeChild(arrowLayer);
        arrowLayer = null;
        // 兜底清掉可能残留的旧层（宿主重建棋盘 DOM 后变量可能已失效）
        const host = $('boardContainer');
        if (host && host.querySelectorAll) {
          const stale = host.querySelectorAll('.rv-arrow-layer');
          for (let i = 0; i < stale.length; i += 1) {
            if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
          }
        }
      }

      function drawBoardArrows(shown) {
        clearBoardArrows();
        if (!analysisData || !activePly || ctx.freeMode) return;
        if (ctx.cursor !== activePly - 1) return;
        const active = (shown || []).find((m) => m && m.ply === activePly);
        if (!active) return;
        if (typeof document === 'undefined' || !document.createElement) return;
        const host = $('boardContainer');
        const boardEl = host && host.querySelector ? host.querySelector('.shogi-board') : null;
        if (!boardEl || !boardEl.getBoundingClientRect || !boardEl.querySelectorAll) return;
        const rect = boardEl.getBoundingClientRect();
        if (!rect || !(rect.width > 0) || !(rect.height > 0)) return;
        const cells = {};
        const nodes = boardEl.querySelectorAll('.cell[data-sq]');
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i];
          if (node.closest && node.closest('.shogi-board') !== boardEl) continue;
          const sq = node.getAttribute('data-sq');
          if (sq) cells[sq] = node;
        }
        const centerOf = (sq) => {
          const cell = cells[sq];
          if (!cell || !cell.getBoundingClientRect) return null;
          const r = cell.getBoundingClientRect();
          if (!(r.width > 0) || !(r.height > 0)) return null;
          return {
            x: r.left - rect.left + r.width / 2,
            y: r.top - rect.top + r.height / 2,
            r: Math.min(r.width, r.height),
          };
        };
        const parts = [];
        const addMove = (usi, color) => {
          const parsed = parseUsiSquares(usi);
          if (!parsed) return;
          const to = centerOf(parsed.to);
          if (!to) return;
          if (parsed.drop) {
            const rad = Math.max(6, to.r * 0.3);
            parts.push(`<circle cx="${to.x.toFixed(1)}" cy="${to.y.toFixed(1)}" r="${rad.toFixed(1)}" fill="${color}" fill-opacity="0.25" stroke="${color}" stroke-width="3"/>`);
            parts.push(`<circle cx="${to.x.toFixed(1)}" cy="${to.y.toFixed(1)}" r="${Math.max(2.5, rad * 0.34).toFixed(1)}" fill="${color}"/>`);
            return;
          }
          const from = centerOf(parsed.from);
          if (!from) return;
          const dx = to.x - from.x;
          const dy = to.y - from.y;
          const len = Math.hypot(dx, dy);
          if (!(len > 1)) return;
          const ux = dx / len;
          const uy = dy / len;
          const cutFrom = Math.min(len * 0.2, from.r * 0.24);
          const cutTo = Math.min(len * 0.3, to.r * 0.3 + 4);
          if (len - cutFrom - cutTo < 4) return;
          const x1 = from.x + ux * cutFrom;
          const y1 = from.y + uy * cutFrom;
          const x2 = to.x - ux * cutTo;
          const y2 = to.y - uy * cutTo;
          const headLen = Math.max(9, to.r * 0.24);
          const headHalf = Math.max(6, to.r * 0.16);
          const bx = x2 - ux * headLen;
          const by = y2 - uy * headLen;
          const px = -uy * headHalf;
          const py = ux * headHalf;
          parts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}" stroke="${color}" stroke-opacity="0.88" stroke-width="5" stroke-linecap="round"/>`);
          parts.push(`<polygon points="${x2.toFixed(1)},${y2.toFixed(1)} ${(bx + px).toFixed(1)},${(by + py).toFixed(1)} ${(bx - px).toFixed(1)},${(by - py).toFixed(1)}" fill="${color}" fill-opacity="0.92"/>`);
        };
        // 实战着法红色、推荐着法绿色；两者相同时只画一次推荐色，避免叠压
        if (active.played && active.played !== active.best) addMove(active.played, '#d94832');
        if (active.best) addMove(active.best, '#1f8f5b');
        if (!parts.length) return;
        const layer = document.createElement('div');
        layer.className = 'rv-arrow-layer';
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText = 'position:absolute;inset:0;z-index:9;pointer-events:none;overflow:visible;';
        layer.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(rect.width)}" height="${Math.round(rect.height)}" viewBox="0 0 ${rect.width.toFixed(1)} ${rect.height.toFixed(1)}" preserveAspectRatio="none" aria-hidden="true" style="display:block;width:100%;height:100%;overflow:visible;">${parts.join('')}</svg>`;
        boardEl.appendChild(layer);
        arrowLayer = layer;
      }

      function renderMistakes() {
        const listEl = $('rvMistakeList');
        if (!listEl) return;
        const shown = shownMistakes();
        const positions = Array.isArray(ctx.positions) ? ctx.positions : [];
        const html = [];
        for (let i = 0; i < shown.length; i += 1) {
          const m = shown[i];
          const isActive = activePly === m.ply;
          const beforePos = positions[m.ply - 1] || null;
          const playedText = displayMove(m.played, beforePos);
          const bestText = displayMove(m.best, beforePos);
          const seat = m.mover === 'b' ? `▲ ${tr('先手')}` : `△ ${tr('後手')}`;
          const loss = formatLoss(m.loss, tr, global.AnalysisEngine && global.AnalysisEngine.MATE_CP);
          const lossTitle = tr('损失 {n} 厘', { n: Math.round(m.loss) });
          const title = `${tr('实战')} ${m.played || tr('未记录')} → ${tr('推荐')} ${m.best || tr('未记录')}`;
          html.push(`<button type="button" class="rv-growth-item rv-growth-${esc(m.tag)}${isActive ? ' is-active' : ''}" data-ply="${m.ply}" aria-pressed="${isActive ? 'true' : 'false'}" title="${esc(title)}">
          <span class="rv-growth-top">
            <span class="rv-growth-no">${m.ply}</span>
            <span class="rv-growth-seat">${esc(seat)}</span>
            <span class="rv-eval-tag rv-growth-tag ${esc(m.tag)}">${esc(tagText(m.tag))}</span>
            <span class="rv-growth-loss" title="${esc(lossTitle)}">${esc(tr('损失'))} <b>${esc(loss)}</b></span>
          </span>
          <span class="rv-growth-moves">
            <span class="rv-growth-move rv-growth-played${playedText ? '' : ' is-missing'}"><span class="rv-growth-k">${esc(tr('实战'))}</span><b>${esc(playedText || tr('未记录'))}</b></span>
            <span class="rv-growth-arrow" aria-hidden="true">→</span>
            <span class="rv-growth-move rv-growth-best${bestText ? '' : ' is-missing'}"><span class="rv-growth-k">${esc(tr('推荐'))}</span><b>${esc(bestText || tr('未记录'))}</b></span>
          </span>
        </button>`);
        }
        listEl.innerHTML = html.join('');
        const emptyEl = $('rvMistakeEmpty');
        if (emptyEl) {
          let msg = '';
          if (!shown.length) {
            if (!mistakes.length) msg = tr('本局没有发现明显问题手');
            else if (typeFilter === 'key' && sideFilter === 'both') msg = tr('本局没有失误或恶手；切换到「全部」可查看不精确着法');
            else msg = tr('当前筛选下没有符合条件的问题手');
          }
          emptyEl.textContent = msg;
          emptyEl.hidden = !msg;
          if (emptyEl.style) emptyEl.style.display = msg ? '' : 'none';
        }
        const typeBox = $('rvMistakeType');
        if (typeBox && typeBox.querySelectorAll) {
          typeBox.querySelectorAll('[data-type-filter]').forEach((b) => {
            const onNow = b.getAttribute('data-type-filter') === typeFilter;
            if (b.classList) b.classList.toggle('active', onNow);
            b.setAttribute('aria-pressed', onNow ? 'true' : 'false');
          });
        }
        const sideEl = $('rvMistakeSide');
        if (sideEl && sideEl.value !== sideFilter) sideEl.value = sideFilter;
        drawBoardArrows(shown);
      }

      /** 游标 / 棋盘重绘后同步列表高亮与箭头；用户离开原局面（cursor ≠ ply-1）或自由摆放时自动收起 */
      function syncMistakes() {
        if (!analysisData) { clearBoardArrows(); return; }
        if (ctx.freeMode) {
          activePly = 0;
          clearBoardArrows();
        } else if (activePly && ctx.cursor !== activePly - 1) {
          activePly = 0;
        }
        renderMistakes();
      }

      function refreshBoardArrows() {
        if (!analysisData || !ctx.alive) return;
        drawBoardArrows(shownMistakes());
      }

      function scheduleArrowRedraw() {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          resizeTimer = 0;
          if (!ctx.alive || !analysisData) return;
          refreshBoardArrows();
        }, 200);
      }

      function bindMistakeUI() {
        const typeBox = $('rvMistakeType');
        on(typeBox, 'click', (ev) => {
          const btn = ev.target && ev.target.closest ? ev.target.closest('[data-type-filter]') : null;
          if (!btn || (typeBox.contains && !typeBox.contains(btn))) return;
          const next = btn.getAttribute('data-type-filter') === 'all' ? 'all' : 'key';
          if (next === typeFilter) return;
          typeFilter = next;
          activePly = 0;
          syncMistakes();
        });
        const sideEl = $('rvMistakeSide');
        on(sideEl, 'change', (ev) => {
          const val = ev.target && ev.target.value;
          sideFilter = (val === 'mine' || val === 'b' || val === 'w') ? val : 'both';
          activePly = 0;
          syncMistakes();
        });
        const listEl = $('rvMistakeList');
        on(listEl, 'click', (ev) => {
          const btn = ev.target && ev.target.closest ? ev.target.closest('.rv-growth-item') : null;
          if (!btn || (listEl.contains && !listEl.contains(btn))) return;
          const ply = parseInt(btn.getAttribute('data-ply'), 10);
          if (!Number.isFinite(ply) || ply < 1) return;
          activePly = ply;
          // 统一定位到「走错之前」的局面：cursor = ply - 1，仍走宿主 navigate（会同步地址栏与棋盘）
          if (typeof ctx.navigate === 'function') {
            ctx.navigate(ply - 1);
            // navigate 若先退出自由摆放并在旧游标下重绘，高亮可能被清除；落点正确后重新钉住当前项
            if (ctx.cursor === ply - 1) {
              activePly = ply;
              syncMistakes();
            }
          } else {
            syncMistakes();
          }
          // 键盘触发（Enter / 空格）后恢复焦点到重建后的当前项，鼠标点击不抢焦点
          if (ev.detail === 0 && listEl.querySelector) {
            const cur = listEl.querySelector('.rv-growth-item.is-active');
            if (cur && cur.focus) cur.focus({ preventScroll: true });
          }
        });
      }

      function applyAnalysis(data) {
        analysisData = data;
        mistakes = collectMistakes();
        activePly = 0;
        ensureGrowthUI();
        renderGrowthReport();
        const body = $('rvAnalysisBody');
        if (body) body.style.display = '';
        const btn = $('btnAnalyze');
        if (btn) { btn.disabled = true; btn.textContent = tr('已完成'); }
        setAnalysisState(tr('已完成'));
        renderAnalysisSummary();
        drawAnalysisChart();
        renderMoveList();
        syncMistakes();
      }

      function renderAnalysisSummary() {
        const box = $('rvAnalysisSummary');
        if (!box) return;
        if (!analysisData) { box.textContent = ''; return; }
        const s = analysisData.summary || {};
        const total = Math.max(0, (analysisData.positions || []).length - 1);
        box.innerHTML = `<span>${tr('共 {n} 手', { n: total })}</span>`
          + `<span>${tr('不精确')} <b>${s.inaccuracies || 0}</b></span>`
          + `<span>${tr('失误')} <b>${s.mistakes || 0}</b></span>`
          + `<span>${tr('恶手')} <b>${s.blunders || 0}</b></span>`
          + `<span style="margin-left:auto;">${tr('深度 {n}', { n: esc(String(analysisData.depth || '—')) })}</span>`;
      }

      function drawAnalysisChart() {
        const canvas = $('rvEvalChart');
        const positions = analysisData && analysisData.positions;
        if (!canvas || !positions || positions.length < 2) return;
        const cssW = canvas.clientWidth || 640;
        const cssH = canvas.clientHeight || 120;
        const dpr = global.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(cssW * dpr));
        canvas.height = Math.max(1, Math.round(cssH * dpr));
        const g = canvas.getContext && canvas.getContext('2d');
        if (!g) return;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, cssW, cssH);
        g.fillStyle = 'rgba(128,128,128,0.10)';
        g.fillRect(0, 0, cssW, cssH);
        g.strokeStyle = 'rgba(128,128,128,0.35)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(0, cssH / 2);
        g.lineTo(cssW, cssH / 2);
        g.stroke();
        const pts = [];
        positions.forEach((p, i) => {
          const v = evalRate(p && p.cp);
          pts.push({ x: (i / (positions.length - 1)) * cssW, y: cssH - v * cssH });
        });
        if (!pts.length) return;
        g.beginPath();
        g.moveTo(pts[0].x, cssH);
        pts.forEach((pt) => g.lineTo(pt.x, pt.y));
        g.lineTo(pts[pts.length - 1].x, cssH);
        g.closePath();
        g.fillStyle = 'rgba(201,162,39,0.12)';
        g.fill();
        g.beginPath();
        pts.forEach((pt, i) => { if (i === 0) g.moveTo(pt.x, pt.y); else g.lineTo(pt.x, pt.y); });
        g.strokeStyle = 'rgba(232,196,106,0.95)';
        g.lineWidth = 2;
        g.stroke();
        if (ctx.cursor >= 0 && ctx.cursor < pts.length) {
          const pt = pts[ctx.cursor];
          g.beginPath();
          g.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
          g.fillStyle = '#e8c46a';
          g.fill();
        }
      }

      function loadCachedAnalysis() {
        const cached = global.AnalysisEngine && global.AnalysisEngine.loadCached
          ? global.AnalysisEngine.loadCached(recordId) : null;
        if (cached) { applyAnalysis(cached); return; }
        setAnalysisState(tr('尚未分析'));
        const btn = $('btnAnalyze');
        if (btn) { btn.disabled = false; btn.textContent = tr('开始分析'); }
      }

      async function runAnalysis() {
        if (disposed || analysisRunning) return;
        const btn = $('btnAnalyze');
        if (!global.AnalysisEngine || !global.AnalysisEngine.isSupported || !global.AnalysisEngine.isSupported()) {
          setAnalysisState(tr('当前浏览器不支持本地引擎'), true);
          if (btn) { btn.disabled = false; btn.textContent = tr('重试'); }
          return;
        }
        if (!ctx.review) return;
        analysisRunning = true;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        analysisAbort = controller;
        if (btn) { btn.disabled = true; btn.textContent = tr('分析中…'); }
        setAnalysisState(tr('分析中…'));
        try {
          const opts = {
            onProgress: (done, total) => {
              if (!ctx.alive || disposed) return;
              setAnalysisState(tr('分析中…') + ` ${done}/${total}`);
            },
          };
          if (controller) opts.signal = controller.signal;
          const data = await global.AnalysisEngine.analyze(ctx.review, opts);
          if (!ctx.alive || disposed) return;
          applyAnalysis(data);
        } catch (e) {
          if (!ctx.alive || disposed) return;
          setAnalysisState((e && e.message) || tr('分析请求失败'), true);
          if (btn) { btn.disabled = false; btn.textContent = tr('重试'); }
        } finally {
          if (analysisAbort === controller) analysisAbort = null;
          analysisRunning = false;
        }
      }

      /** 复盘卸载：取消在途分析、清理箭头/重绘定时器；迟到结果与失败不再写入页面 */
      function dispose() {
        disposed = true;
        const ctrl = analysisAbort;
        analysisAbort = null;
        if (ctrl) {
          try { ctrl.abort(); } catch (_) { /* 已结束 */ }
        }
        if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = 0; }
        clearBoardArrows();
      }

      function setupAnalysis() {
        if (!ctx.alive) return;
        const card = $('rvAnalysisCard');
        const featureOn = !!(global.FEATURES
          && typeof global.FEATURES.isOn === 'function'
          && global.FEATURES.isOn('analysis'));
        // 仍只在 FEATURE_ANALYSIS 且浏览器引擎可用时显示分析 / 关键手 UI
        if (!featureOn || !engineReady()) {
          if (card) card.style.display = 'none';
          return;
        }
        if (!ctx.review) return;
        if (card) card.style.display = '';
        if (analysisInit) return;
        analysisInit = true;
        ensureGrowthUI();
        on($('btnAnalyze'), 'click', runAnalysis);
        bindMistakeUI();
        on(global, 'resize', scheduleArrowRedraw);
        on(global, 'orientationchange', scheduleArrowRedraw);
        loadCachedAnalysis();
      }

      if (global.FEATURES && global.FEATURES.ready) {
        global.FEATURES.ready.then(() => setupAnalysis()).catch(() => {});
      }

    return {
      setupAnalysis,
      dispose,
      drawAnalysisChart,
      syncMistakes,
      refreshBoardArrows,
      get analysisData() { return analysisData; },
    };
  }

  global.ReviewAnalysis = {
    init,
    _pure: { filterFindings, formatLoss, parseUsiSquares, TAG_TEXT, KEY_TAGS },
  };
})(typeof window !== 'undefined' ? window : global);
