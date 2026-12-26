/**
 * review-share.js — 复盘页的收藏到研究与分享局面
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（cursor / positions / review / freeMode）通过 ctx 的 getter 读取。
 * ⚠️ 加载顺序：必须在 `review.js` 之前。
 */
(function (global) {
  'use strict';

  const UI = global.UI;

  function init(ctx) {
    const { guest, $, toast, recordId, on, doExport, tr, buildShareLink, onDoc } = ctx;

      // ---- 收藏到研究（1.9）：复盘页直接选研究，不再要求手输棋谱 ID ----
      const accountToken = typeof guest.id === 'string' && guest.id.includes('.') ? guest.id : '';
      const saveStudyBtn = $('btnSaveStudy');
      if (saveStudyBtn && accountToken) {
        saveStudyBtn.style.display = '';
        if (global.FEATURES && global.FEATURES.ready) {
          global.FEATURES.ready.then(() => {
            if (saveStudyBtn && !global.FEATURES.isOn('studies')) saveStudyBtn.style.display = 'none';
          });
        }
      }
      async function openStudySave() {
        try {
          const r = await fetch('/api/studies', { headers: { 'X-Account-Token': accountToken } });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || d.ok === false) throw new Error(d.error || '加载研究失败');
          const mine = (d.studies || []).filter((s) => s.mine);
          if (!mine.length) return toast('请先在研究页创建研究');
          $('studySaveSelect').innerHTML = mine
            .map((s) => `<option value="${UI.esc(s.id)}">${UI.esc(s.title)}（${s.itemCount || 0} 条）</option>`)
            .join('');
          $('studySavePly').textContent = String(ctx.cursor);
          $('studySaveNote').value = '';
          $('studySaveModal').style.display = 'flex';
        } catch (e) { toast(e.message); }
      }
      async function confirmStudySave() {
        const studyId = $('studySaveSelect') && $('studySaveSelect').value;
        if (!studyId) return;
        try {
          const r = await fetch(`/api/studies/${encodeURIComponent(studyId)}/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Account-Token': accountToken },
            body: JSON.stringify({ recordId, ply: ctx.cursor, note: $('studySaveNote').value || '' }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || d.ok === false) throw new Error(d.error || '收藏失败');
          $('studySaveModal').style.display = 'none';
          toast('已收藏到研究');
        } catch (e) { toast(e.message); }
      }
      on($('btnSaveStudy'), 'click', openStudySave);
      on($('studySaveConfirm'), 'click', confirmStudySave);
      on($('studySaveClose'), 'click', () => { $('studySaveModal').style.display = 'none'; });
      on($('studySaveModal'), 'click', (e) => {
        if (e.target === $('studySaveModal')) $('studySaveModal').style.display = 'none';
      });

      on($('btnExportKif'), 'click', () => doExport('kif'));
      on($('btnExportCsa'), 'click', () => doExport('csa'));

      // ---- 分享当前局面：复制 SFEN（局面）或带 ?ply=N 的复盘深链 ----
      const shareModal = $('shareModal');

      /** 当前手 SFEN：优先用回放接口随局面下发的 sfen；仅初始局面可退回 startSfen */
      function currentSfen() {
        const pos = ctx.positions[ctx.cursor];
        if (pos && typeof pos.sfen === 'string' && pos.sfen) return pos.sfen;
        if (ctx.cursor === 0 && ctx.review && ctx.review.startSfen) return ctx.review.startSfen;
        return '';
      }

      function closeShareModal() {
        if (!shareModal || shareModal.style.display === 'none') return;
        shareModal.style.display = 'none';
        const trigger = $('btnSharePosition');
        if (trigger && trigger.focus) trigger.focus(); // 关闭后焦点回到触发按钮
      }

      function openShareModal() {
        if (!ctx.review || !shareModal) return;
        if (ctx.freeMode) return toast('请先退出自由摆放，再分享棋谱局面');
        $('sharePly').textContent = tr('第 {n} 手', { n: ctx.cursor });
        $('shareSfen').value = currentSfen();
        $('shareLink').value = buildShareLink(global.location.origin, recordId, ctx.cursor);
        shareModal.style.display = 'flex';
        const sfenEl = $('shareSfen');
        if (sfenEl) { sfenEl.focus(); try { sfenEl.select(); } catch (_) {} }
      }

      /** 复制文本：优先 Clipboard API，失败时回退到选中只读输入框 + execCommand('copy') */
      async function copyToClipboard(text, inputEl, okMsg) {
        if (!text) return toast('暂无可复制的局面 SFEN');
        let ok = false;
        try {
          if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
            await global.navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch (_) { ok = false; }
        if (!ok && inputEl) {
          try {
            inputEl.focus();
            if (inputEl.select) inputEl.select();
            if (inputEl.setSelectionRange) inputEl.setSelectionRange(0, text.length);
            ok = !!(document.execCommand && document.execCommand('copy'));
          } catch (_) { ok = false; }
        }
        if (ok) return toast(okMsg);
        if (inputEl && inputEl.select) { try { inputEl.select(); } catch (_) {} }
        toast('复制失败，请手动选择文本复制');
      }

      on($('btnSharePosition'), 'click', openShareModal);
      on($('shareClose'), 'click', closeShareModal);
      on($('shareModal'), 'click', (e) => { if (e.target === shareModal) closeShareModal(); });
      onDoc('keydown', (e) => {
        if (e.key === 'Escape' && shareModal && shareModal.style.display !== 'none') closeShareModal();
      });
      on($('btnCopySfen'), 'click', () => {
        const el = $('shareSfen');
        copyToClipboard((el && el.value) || '', el, '已复制');
      });
      on($('btnCopyLink'), 'click', () => {
        const el = $('shareLink');
        copyToClipboard((el && el.value) || '', el, '已复制');
      });
  }

  global.ReviewShare = { init };
})(window);
