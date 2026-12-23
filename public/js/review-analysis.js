/**
 * review-analysis.js — 复盘页的浏览器本地引擎分析
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（cursor / review / alive）通过 ctx 的 getter 读取。
 * ⚠️ 加载顺序：必须在 `review.js` 之前。
 */
(function (global) {
  'use strict';

  function init(ctx) {
    const { $, tr, renderMoveList, esc, recordId, on } = ctx;

      // ---- 1.6 引擎分析（FEATURE_ANALYSIS + 浏览器本地 WASM）----
      let analysisData = null;
      let analysisInit = false;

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

      function applyAnalysis(data) {
        analysisData = data;
        const body = $('rvAnalysisBody');
        if (body) body.style.display = '';
        const btn = $('btnAnalyze');
        if (btn) { btn.disabled = true; btn.textContent = tr('已完成'); }
        setAnalysisState(tr('已完成'));
        renderAnalysisSummary();
        drawAnalysisChart();
        renderMoveList();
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
        const ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);
        ctx.fillStyle = 'rgba(128,128,128,0.10)';
        ctx.fillRect(0, 0, cssW, cssH);
        ctx.strokeStyle = 'rgba(128,128,128,0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, cssH / 2);
        ctx.lineTo(cssW, cssH / 2);
        ctx.stroke();
        const pts = [];
        positions.forEach((p, i) => {
          const v = evalRate(p && p.cp);
          pts.push({ x: (i / (positions.length - 1)) * cssW, y: cssH - v * cssH });
        });
        if (!pts.length) return;
        ctx.beginPath();
        ctx.moveTo(pts[0].x, cssH);
        pts.forEach((pt) => ctx.lineTo(pt.x, pt.y));
        ctx.lineTo(pts[pts.length - 1].x, cssH);
        ctx.closePath();
        ctx.fillStyle = 'rgba(201,162,39,0.12)';
        ctx.fill();
        ctx.beginPath();
        pts.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
        ctx.strokeStyle = 'rgba(232,196,106,0.95)';
        ctx.lineWidth = 2;
        ctx.stroke();
        if (ctx.cursor >= 0 && ctx.cursor < pts.length) {
          const pt = pts[ctx.cursor];
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
          ctx.fillStyle = '#e8c46a';
          ctx.fill();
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
        const btn = $('btnAnalyze');
        if (!global.AnalysisEngine || !global.AnalysisEngine.isSupported || !global.AnalysisEngine.isSupported()) {
          setAnalysisState(tr('当前浏览器不支持本地引擎'), true);
          if (btn) { btn.disabled = false; btn.textContent = tr('重试'); }
          return;
        }
        if (!ctx.review) return;
        if (btn) { btn.disabled = true; btn.textContent = tr('分析中…'); }
        setAnalysisState(tr('分析中…'));
        try {
          const data = await global.AnalysisEngine.analyze(ctx.review, {
            onProgress: (done, total) => { if (ctx.alive) setAnalysisState(tr('分析中…') + ` ${done}/${total}`); },
          });
          if (ctx.alive) applyAnalysis(data);
        } catch (e) {
          if (!ctx.alive) return;
          setAnalysisState((e && e.message) || tr('分析请求失败'), true);
          if (btn) { btn.disabled = false; btn.textContent = tr('重试'); }
        }
      }

      function setupAnalysis() {
        if (!ctx.review || !ctx.alive) return;
        const card = $('rvAnalysisCard');
        if (!global.FEATURES || !global.FEATURES.isOn('analysis')) {
          if (card) card.style.display = 'none';
          return;
        }
        if (card) card.style.display = '';
        if (analysisInit) return;
        analysisInit = true;
        on($('btnAnalyze'), 'click', runAnalysis);
        loadCachedAnalysis();
      }

      if (global.FEATURES && global.FEATURES.ready) {
        global.FEATURES.ready.then(() => setupAnalysis()).catch(() => {});
      }

    return {
      setupAnalysis,
      drawAnalysisChart,
      get analysisData() { return analysisData; },
    };
  }

  global.ReviewAnalysis = { init };
})(window);
