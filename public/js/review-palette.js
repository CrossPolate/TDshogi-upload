/**
 * review-palette.js — 复盘页自由摆放的棋子编辑面板
 *
 * 依赖由宿主页面在 init(ctx) 时注入；会变化的值（freeMode / fb / viewpoint）通过 ctx 的 getter 读取。
 * ⚠️ 加载顺序：必须在 `review.js` 之前。
 */
(function (global) {
  'use strict';

  function init(ctx) {
    const { $, onDoc, toast } = ctx;

      // ⚠️ 2026-10-04 新功能：自由摆放棋子编辑面板 —— 面板逻辑与插入点
      // ------------------------------------------------------------------
      // 规格：自由摆放（freeMode）下单击选中棋盘一格后，在棋盘下方（#boardContainer
      // 之后，即 review.html 里的 #freePalette 空容器）显示面板，提供
      //   ① 棋种选择（基本 8 种 / 成駒 6 种）→ 就地替换该格棋种
      //   ② 成 / 不成 切换（等价于原双击升变，只是多了一个显式按钮）
      //   ③ 翻转归属（先手 ⇄ 后手）——**真的改数据**：free 模型 cell 本就有 color 字段，
      //      board.js 渲染时按 piece.color 决定棋子朝向，翻转后视觉朝向随之改变；
      //      若模型无法表达归属才该禁用此按钮，本仓库并不属于那种情况。
      //   ④ 清空该格 / 关闭面板（Esc 亦可）
      // 写入一律经 FreeBoard.getSquare / setSquare（复用 _pushHistory + _afterOp，
      // 故 Ctrl+Z 同样能回退面板的编辑）；仍遵守自由摆放原语义：不入谱，
      // 翻页 / 退出自由摆放时由 render() 重装局面丢弃。
      // 按钮全部是真 <button>（Tab 可达、Enter/空格触发），样式全 inline（禁止改 CSS）。
      // ==================================================================
      const PALETTE_BASE = ['歩', '香', '桂', '銀', '金', '角', '飛', '玉'];
      const PALETTE_PROMO = ['と', '杏', '圭', '全', '馬', '龍'];
      const PK = window.PieceKinds || {}; // 棋种映射的单一来源（promoteOf / DEMOTE / isPromoted）
      let paletteSq = null;               // 面板当前作用的格名（跟随 fb.selectedSq）

      /** 面板宿主：优先用 review.html 的 #freePalette，缺失时兜底动态插到 #boardContainer 之后 */
      function paletteHost() {
        let host = $('freePalette');
        if (host) return host;
        const bc = $('boardContainer');
        if (!bc || !bc.parentNode) return null;
        host = document.createElement('div');
        host.id = 'freePalette';
        bc.parentNode.insertBefore(host, bc.nextSibling);
        return host;
      }

      /** 面板当前是否可见（Esc 用它判断这次按键要不要处理） */
      function paletteVisible() {
        const host = $('freePalette');
        return !!host && host.style.display !== 'none';
      }

      /** 创建面板骨架：幂等（按钮只建一次，之后靠 refreshPalette 改状态） */
      function buildPalette() {
        const host = paletteHost();
        if (!host || host.dataset.fpBuilt === '1') return host;
        host.dataset.fpBuilt = '1';
        host.style.cssText = 'display:none;margin-top:10px;padding:10px 12px;'
          + 'border:1px solid var(--border, #3a3f47);border-radius:10px;'
          + 'background:rgba(255,255,255,0.03);font-size:13px;';

        const mkRow = () => {
          const d = document.createElement('div');
          d.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;';
          return d;
        };
        const mkLabel = (text) => {
          const s = document.createElement('span');
          s.textContent = text;
          s.style.cssText = 'font-size:12px;color:var(--text-dim, #999);';
          return s;
        };
        const mkBtn = (label, title) => {
          const b = document.createElement('button');
          b.type = 'button'; // 真按钮：可 Tab 聚焦、Enter/空格触发
          b.className = 'btn btn-ghost btn-sm';
          b.textContent = label;
          b.style.minWidth = '38px';
          if (title) b.title = title;
          return b;
        };

        // 标题行：作用格 + 当前棋子状态（翻归属 / 升变后立刻反馈）
        const head = mkRow();
        const headTxt = mkLabel('');
        headTxt.id = 'fpHead';
        headTxt.style.cssText = 'font-weight:700;font-size:13px;color:var(--gold-light, #e0c46c);';
        head.appendChild(headTxt);
        const closeBtn = mkBtn('✕ 关闭', '关闭面板（Esc 亦可）');
        closeBtn.id = 'fpClose';
        closeBtn.style.marginLeft = 'auto';
        closeBtn.addEventListener('click', () => {
          // 只 hidePalette() 不够：事件冒泡到 document 的 syncPalette 看到 fb.selectedSq
          // 仍在，会立刻把面板重新显示出来（表现为「关闭按钮没反应」）。同步清掉棋盘选中态。
          if (ctx.freeMode && ctx.fb && ctx.fb.clearSelection) ctx.fb.clearSelection();
          hidePalette();
        });
        head.appendChild(closeBtn);
        host.appendChild(head);

        // 棋种行（上）：基本 8 种
        const rowBase = mkRow();
        rowBase.style.marginTop = '8px';
        rowBase.appendChild(mkLabel('基本：'));
        PALETTE_BASE.forEach((name) => {
          const b = mkBtn(name, `替换为「${name}」（保留原归属与成 / 不成）`);
          b.dataset.piece = name;
          b.addEventListener('click', () => applyPieceSel(name));
          rowBase.appendChild(b);
        });
        host.appendChild(rowBase);

        // 棋种行（下）：成駒 6 种
        const rowPromo = mkRow();
        rowPromo.style.marginTop = '6px';
        rowPromo.appendChild(mkLabel('成駒：'));
        PALETTE_PROMO.forEach((name) => {
          const b = mkBtn(name, `替换为「${name}」（保留原归属）`);
          b.dataset.piece = name;
          b.addEventListener('click', () => applyPieceSel(name));
          rowPromo.appendChild(b);
        });
        host.appendChild(rowPromo);

        // 操作行：成 / 不成 · 翻转归属 · 清空该格
        const rowOps = mkRow();
        rowOps.style.marginTop = '10px';
        const tgBtn = mkBtn('成 / 不成', '切换该格棋子的升变状态（金、玉不可成）');
        tgBtn.id = 'fpPromote';
        tgBtn.addEventListener('click', togglePromoteSel);
        rowOps.appendChild(tgBtn);
        const flipBtn = mkBtn('翻转（先手↔后手）', '把该格棋子的所属方取反，棋子朝向随之翻转');
        flipBtn.id = 'fpFlip';
        flipBtn.addEventListener('click', flipOwnerSel);
        rowOps.appendChild(flipBtn);
        const clrBtn = mkBtn('清空该格', '移除该格棋子（可继续用上方棋种按钮放新子）');
        clrBtn.id = 'fpClear';
        clrBtn.addEventListener('click', clearSquareSel);
        rowOps.appendChild(clrBtn);
        host.appendChild(rowOps);

        const hint = mkLabel('自由摆放是本地草稿，不入谱；翻页 / 退出自由摆放即丢弃。');
        hint.style.cssText = 'display:block;margin-top:8px;font-size:11px;color:var(--text-dim, #999);';
        host.appendChild(hint);
        return host;
      }

      /** 刷新面板状态：标题（格 / 归属 / 成不成）+ 成不成按钮可用性 + 棋种按钮高亮 */
      function refreshPalette() {
        if (!paletteSq || !ctx.fb) return;
        const p = ctx.fb.getSquare(paletteSq);
        const host = $('freePalette');
        const head = $('fpHead');
        if (head) {
          head.textContent = (p && p.piece)
            ? `${paletteSq} · ${p.color === 'b' ? '先手 ▲' : '后手 △'} ${p.piece}${p.promoted ? '（成）' : '（不成）'}`
            : `${paletteSq} · 空格（点上方棋种放置；归属默认当前视角方）`;
        }
        const tg = $('fpPromote');
        if (tg) {
          tg.disabled = !(p && p.piece);
          tg.style.opacity = tg.disabled ? '0.5' : '';
        }
        if (host && host.querySelectorAll) {
          host.querySelectorAll('button[data-piece]').forEach((b) => {
            b.style.outline = (p && p.piece && p.piece === b.dataset.piece) ? '2px solid var(--gold, #c9a227)' : '';
          });
        }
      }

      /** 显示面板并绑定作用格 */
      function showPalette(sq) {
        const host = buildPalette();
        if (!host || !sq) return;
        paletteSq = sq;
        host.style.display = 'block';
        refreshPalette();
      }

      /** 隐藏面板（不动棋盘选中态） */
      function hidePalette() {
        const host = $('freePalette');
        paletteSq = null;
        if (host) host.style.display = 'none';
      }

      /**
       * 显隐同步：只有「自由摆放中 + 棋盘上选中了某格」才显示。两个触发源覆盖全部路径：
       *   1) 棋盘点击 / 键盘 Enter 选格 → freeboard-dnd 的 _activateSq 回执 fb.onSqSelect；
       *   2) 页面其它点击（点驹台、点棋盘空白、点工具按钮）→ 本监听（冒泡在 freeboard 的
       *      处理器之后，读到的 fb.selectedSq 已是最终值）。
       */
      function syncPalette() {
        if (ctx.fb && ctx.fb.onSqSelect !== syncPalette) ctx.fb.onSqSelect = syncPalette; // 幂等接线
        if (!ctx.freeMode || !ctx.fb || !ctx.fb.selectedSq) { hidePalette(); return; }
        showPalette(ctx.fb.selectedSq);
      }
      onDoc('click', syncPalette);

      /** 棋种按钮：就地替换该格棋种（保留原归属）；空格则以当前视角方归属放一枚 */
      function applyPieceSel(name) {
        if (!ctx.freeMode || !ctx.fb || !paletteSq) return;
        const cur = ctx.fb.getSquare(paletteSq);
        const promoted = typeof PK.isPromoted === 'function'
          ? PK.isPromoted(name)
          : /^(と|成香|杏|成桂|圭|成銀|全|馬|龍)$/.test(name);
        ctx.fb.setSquare(paletteSq, {
          piece: name,
          color: (cur && cur.color) ? cur.color : ctx.viewpoint, // 空格：归属取当前视角方
          promoted,
        });
        refreshPalette();
      }

      /** 成 / 不成：复用 freeboard.togglePromote（与双击升变同一条路径，归属不变） */
      function togglePromoteSel() {
        if (!ctx.freeMode || !ctx.fb || !paletteSq) return;
        const p = ctx.fb.getSquare(paletteSq);
        if (!p || !p.piece) return toast('该格没有棋子，无法升变');
        // 可成判定：未成駒查 PROMOTE，成駒查 DEMOTE；金 / 玉两边都查不到 → 不可成
        const can = !!((PK.promoteOf && PK.promoteOf(p.piece)) || (PK.DEMOTE && PK.DEMOTE[p.piece]));
        if (!can) return toast(`「${p.piece}」不能升变 / 降级（金、玉没有成駒形态）`);
        ctx.fb.togglePromote(paletteSq);
        refreshPalette();
      }

      /** 翻转归属：真的把模型里的 color 取反（先手 ⇄ 后手），重绘后朝向随之翻转 */
      function flipOwnerSel() {
        if (!ctx.freeMode || !ctx.fb || !paletteSq) return;
        const p = ctx.fb.getSquare(paletteSq);
        if (!p || !p.piece) return toast('该格没有棋子，无法翻转归属');
        const next = p.color === 'b' ? 'w' : 'b';
        ctx.fb.setSquare(paletteSq, { piece: p.piece, color: next, promoted: p.promoted });
        refreshPalette();
        toast(`已翻转归属：${next === 'b' ? '先手 ▲' : '后手 △'}`);
      }

      /** 清空该格（面板保留，紧接着可用棋种按钮放新子） */
      function clearSquareSel() {
        if (!ctx.freeMode || !ctx.fb || !paletteSq) return;
        if (!ctx.fb.getSquare(paletteSq)) return toast('该格已是空格');
        ctx.fb.setSquare(paletteSq, null);
        refreshPalette();
      }

      // Esc 关闭面板（沿用页面「Esc 取消」的习惯，同时清掉棋盘上的选中态）
      onDoc('keydown', (e) => {
        if (e.key !== 'Escape' || !paletteVisible()) return;
        if (ctx.freeMode && ctx.fb && ctx.fb.clearSelection) ctx.fb.clearSelection();
        hidePalette();
      });

    return {
      hidePalette,
    };
  }

  global.ReviewPalette = { init };
})(window);
