/**
 * board.js — 棋子渲染 + 棋盘渲染 + 走子交互
 *
 * 棋子：使用木棋子图集（内置 /pieces/kinki.png、ryoko.png、minase.png、kaisei.png、yuji.png，
 *       或后台/旧版上传的 8×4 图集；图源分辨率不影响绘制实际尺寸）。
 *  - 两方棋子用同一张图集（统一字体/风格）
 *  - 先手/后手以方向区分（后手旋转 180°）
 *  - 升变使用图集中对应的成駒 cell
 *
 * 棋盘：9x9，格内用 USI 坐标定位。支持渲染由服务端下发的 state.board。
 *
 * 统一打击感（2026-12-27）：
 *  - 每次真实走子（diff 出恰好一手）在微任务里结算一次 impact 事件：
 *      { id, kind:'move'|'drop', drop, capture, promote, captureLevel, check:0..3, checkSquares }
 *  - 事件出口：new ShogiBoard(el, { onImpact(ev) })、棋盘元素冒泡 CustomEvent('shogi-impact')、
 *    或 { impactSound: true | (ev)=>boolean } 自动调 Sound.playImpact(ev)；
 *  - 将军分级：王手/双王手按盘面几何自动识别；詰み(3 级) 需页面提示——
 *    extra.checkTier=3 / extra.mate / extra.check={ tier, mate }，或先调 board.setCheckTier(3)（一次性）；
 *  - 演出：impact.css 的新顿挫/碎金/升变/将军层；低动态(off)时只发事件不建装饰节点；
 *    首帧/同盘重绘/多格变更不发声、不重播；impactSound 自动播不适用于会回放/自由编辑同一棋盘的页面。
 */
(function (global) {
  // 棋子中文名 → kind（来自服务端 KIND_NAME）
  // 单一来源：piece-kinds.js（PLAN §M6）；未加载时退回内联备份，保证旧页面不炸
  const NAME_TO_KEY = (global.PieceKinds && global.PieceKinds.NAME_TO_KEY) || {
    '歩': 'FU', '香': 'KY', '桂': 'KE', '銀': 'GI', '金': 'KI',
    '角': 'KA', '飛': 'HI', '玉': 'OU', '王': 'OU',
    'と': 'TO', '杏': 'NY', '圭': 'NK', '全': 'NG', '馬': 'UM', '龍': 'RY',
    '成香': 'NY', '成桂': 'NK', '成銀': 'NG',
  };

  /**
   * 当前棋子图集路径。
   * 优先级：外部显式覆盖（window.PIECE_ATLAS_DEFAULT，由装扮装备写入）> 默认 kinki。
   * 五套内置图集与后台上传都走这一入口：棋盘、持驹、自由摆放/拖拽幽灵与复盘共用同一图集，
   * 未装备或外观失效时回退到基础 kinki。
   * ⚠️ 2026-10-08：棋子图集从设置迁入装扮 —— 装备 pieces 道具后由 profile/init 写入
   * `window.PIECE_ATLAS_DEFAULT`，不再读 Settings.atlas。
   */
  function getAtlas() {
    if (window.PIECE_ATLAS_DEFAULT) return window.PIECE_ATLAS_DEFAULT;
    return 'pieces/kinki.png';
  }

  /**
   * 两枚棋子的「身份」是否相同（用于比较前后两帧的同一格）。
   *
   * **刻意不含 `sq`**：棋子移动后 `sq` 会变，若把 sq 算进身份，正常移动会被误判成
   * 「旧子消失 + 新子出现」，diff 就退化成"整盘都变了"。只比 名/色/是否成駒。
   */
  function samePiece(a, b) {
    const pa = (a && a.piece) ? a : null;
    const pb = (b && b.piece) ? b : null;
    if (!pa && !pb) return true;
    if (!pa || !pb) return false;
    return pa.piece === pb.piece && pa.color === pb.color && !!pa.promoted === !!pb.promoted;
  }

  /**
   * 比较前后两帧棋盘，推断「刚刚发生的那一手」（走子动效用）。
   *
   * 用 **状态 diff** 而不是解析 USI 是刻意的：`lastMove` 在两条链路上格式并不统一——
   * 对局页传完整 USI（`7g7f` / `P*5e` / `8h2b+`），回放页只传**落点格**（`7f`）。
   * diff 对两者都成立，还能顺手认出"升变"（同一个子从 歩 变 と），这是解析 USI
   * 在回放链路上做不到的（落点格丢掉了 `+`）。
   *
   * 只认「本帧恰好出现 1 枚新棋子」的简单局面；一次变化多枚（装载新盘面、悔棋、
   * 自由编辑多格）一律返回 null → 不播动画（宁可不动，也不要播错）。
   *
   * @param {Array} prev 上一帧 board（9×9，服务端坐标系）
   * @param {Array} cur  本帧 board
   * @returns {{to:object, from:(object|null), isDrop:boolean, captured:boolean, capturedPiece:(object|null), promoted:boolean}|null}
   */
  function diffBoard(prev, cur) {
    if (!prev || !cur) return null;
    const added = [];
    const removed = [];
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const p = prev[r] && prev[r][c];
        const q = cur[r] && cur[r][c];
        if (samePiece(p, q)) continue;
        if (q && q.piece) added.push({ r, c, piece: q });
        if (p && p.piece) removed.push({ r, c, piece: p });
      }
    }
    if (added.length !== 1) return null;         // 不是"一手"的形态
    const to = added[0];
    // 同色棋子从别处消失 = 这枚子的出发格（打子时没有）
    const mine = removed.filter((x) => x.piece.color === to.piece.color);
    if (mine.length > 1) return null;            // 同色两处变化：说不清，不播
    const from = mine.length ? mine[0] : null;
    const capturedPiece = removed.find((x) => x.piece.color !== to.piece.color) || null;
    return {
      to: { r: to.r, c: to.c, piece: to.piece },
      from: from ? { r: from.r, c: from.c, piece: from.piece } : null,
      isDrop: !from,
      // 除"出发格"外还有棋子消失 → 那是被吃的敌子
      captured: !!capturedPiece || removed.length > (from ? 1 : 0),
      // 被吃子的身份（2026-12-27）：给吃子音/碎金层分重量（歩/香/桂 vs 大駒）
      capturedPiece: capturedPiece ? { piece: capturedPiece.piece.piece, color: capturedPiece.piece.color, promoted: !!capturedPiece.piece.promoted } : null,
      // 升变：出发未成駒、落点已成駒（同一枚子，piece 名也变了，如 歩→と）
      promoted: !!to.piece.promoted && !!from && !from.piece.promoted,
    };
  }

  /**
   * 两帧棋盘的内容是否完全相同（逐格比「棋子身份」，**不比引用**）。
   *
   * 必须比内容而非引用：自由摆放/复盘走的是同一个 `model.board` 原地修改
   * （freeboard.js 的 `_move/_drop`），引用永远相等，diff 就恒为空。
   */
  function boardEquals(a, b) {
    if (!a || !b) return a === b;
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        if (!samePiece(a[r] && a[r][c], b[r] && b[r][c])) return false;
      }
    }
    return true;
  }

  /** 局面快照（深拷贝棋子身份字段）——存快照而不是引用，理由见 boardEquals */
  function snapshotBoard(board) {
    const out = [];
    for (let r = 0; r < 9; r++) {
      const row = [];
      for (let c = 0; c < 9; c++) {
        const p = board[r] && board[r][c];
        row.push(p && p.piece
          ? { piece: p.piece, color: p.color, promoted: !!p.promoted, sq: p.sq }
          : { piece: null, color: null, promoted: false, sq: (p && p.sq) || null });
      }
      out.push(row);
    }
    return out;
  }

  // ==================================================================
  // 统一打击感（2026-12-27）：将军分级 / 吃子重量 / 动效档位
  // ----------------------------------------------------------------
  // 这一组纯函数只做盘面几何判断（不依赖规则引擎），供 board.js 事件与
  // Sound.playImpact 使用：
  //  - 双王手：数一下被将的玉同时被几枚敌子攻击（>=2 即双王手）；
  //  - 詰み：需要调用方给提示（extra.checkTier=3 / extra.mate / setCheckTier(3)），
  //    因为“无合法应手”要枚举规则，前端棋盘不重造规则引擎；
  //  - 吃子重量：按被吃棋种给 1..3 级，决定碎金层的密度（Sound 也只当强度用）。
  // ==================================================================
  const GOLD_LIKE = {
    '金': 1, 'と': 1, '成香': 1, '成桂': 1, '成銀': 1, '杏': 1, '圭': 1, '全': 1,
  };
  const CAPTURE_LEVEL = {
    '歩': 1, '香': 1, '桂': 1,
    '銀': 2, '金': 2, '角': 2, '飛': 2, 'と': 2, '成香': 2, '成桂': 2, '成銀': 2, '杏': 2, '圭': 2, '全': 2,
    '馬': 3, '龍': 3, '玉': 3, '王': 3,
  };

  /** check 既可能是旧的方格数组，也可能是 { squares, tier, mate } 对象 */
  function checkSquaresOf(extra) {
    const c = extra && extra.check;
    const list = Array.isArray(c) ? c : (c && typeof c === 'object' && Array.isArray(c.squares) ? c.squares : []);
    return list.filter((sq) => typeof sq === 'string' && sq.length >= 2);
  }

  function tierNumber(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(3, Math.round(v)));
    if (typeof v === 'string') {
      const s = v.toLowerCase().trim();
      if (s === 'check' || s === '王手') return 1;
      if (s === 'double' || s === 'double-check' || s === 'doublecheck' || s === '双王手') return 2;
      if (s === 'mate' || s === 'checkmate' || s === '詰み') return 3;
      const n = Number(s);
      if (Number.isFinite(n)) return Math.max(0, Math.min(3, Math.round(n)));
    }
    return v === true ? 1 : 0;
  }

  /** 找某方玉将（返回方格名；没有则 null） */
  function findKingSq(board, color) {
    if (!board || !color) return null;
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const p = board[r] && board[r][c];
        if (!p || !p.piece || p.color !== color) continue;
        if (p.piece === '玉' || p.piece === '王') {
          return p.sq || ((c + 1) + String.fromCharCode(97 + r));
        }
      }
    }
    return null;
  }

  /** 两格之间的路径是否全空（不含起点与终点；用于飛/角/香/龍/馬的滑动） */
  function pathClear(board, r, c, kr, kc) {
    const dr = Math.sign(kr - r);
    const dc = Math.sign(kc - c);
    let rr = r + dr;
    let cc = c + dc;
    while (rr !== kr || cc !== kc) {
      const cell = board[rr] && board[rr][cc];
      if (cell && cell.piece) return false;
      rr += dr;
      cc += dc;
    }
    return true;
  }

  /**
   * 盘面某格上的棋子是否攻击 (kr, kc)。
   * 坐标：r=0 为一段（顶部），c=0 为 1 筋。先手(b) 向 r 减小方向前进，后手(w) 向 r 增大方向。
   */
  function attacksKing(p, r, c, kr, kc, board) {
    const name = String(p.piece);
    const s = p.color === 'b' ? -1 : 1;         // 前进方向
    const drow = kr - r;
    const dcol = kc - c;
    const adr = Math.abs(drow);
    const adc = Math.abs(dcol);
    const adjacent = adr <= 1 && adc <= 1 && (adr + adc > 0);
    if (name === '玉' || name === '王') return adjacent;
    if (GOLD_LIKE[name]) {
      return (adc === 0 && (drow === s || drow === -s))
        || (adc === 1 && (drow === s || drow === 0));
    }
    if (name === '銀') return adc === 1 && (drow === s || drow === -s);
    if (name === '桂') return adc === 1 && drow === 2 * s;
    if (name === '歩') return adc === 0 && drow === s;
    if (name === '香') return adc === 0 && drow * s > 0 && pathClear(board, r, c, kr, kc);
    if (name === '角') return adr === adc && adr > 0 && pathClear(board, r, c, kr, kc);
    if (name === '飛') return (adr === 0 || adc === 0) && (adr + adc > 0) && pathClear(board, r, c, kr, kc);
    if (name === '馬') {
      return (adr === adc && adr > 0 && pathClear(board, r, c, kr, kc))
        || (adr + adc === 1);
    }
    if (name === '龍') {
      return ((adr === 0 || adc === 0) && (adr + adc > 0) && pathClear(board, r, c, kr, kc))
        || (adr === 1 && adc === 1);
    }
    return false;
  }

  /** 某方格（通常是玉将格）同时被多少枚敌子攻击；>=2 即双王手 */
  function countCheckers(board, sq) {
    if (!board || typeof sq !== 'string' || sq.length < 2) return 0;
    const file = parseInt(sq[0], 10);
    const rank = sq.charCodeAt(1) - 97;
    if (!(file >= 1 && file <= 9) || !(rank >= 0 && rank <= 8)) return 0;
    const kr = rank;
    const kc = file - 1;
    const king = board[kr] && board[kr][kc];
    if (!king || !king.piece || !king.color) return 0;
    let n = 0;
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const p = board[r] && board[r][c];
        if (!p || !p.piece || p.color === king.color) continue;
        if (attacksKing(p, r, c, kr, kc, board)) n++;
      }
    }
    return n;
  }

  /** 本次走子后的将军级别：0 无 / 1 王手 / 2 双王手 / 3 詰み（需显式提示） */
  function resolveCheckTier(board, extra, squares, hint) {
    if (!squares || !squares.length) return 0;
    const c = extra && extra.check;
    let explicit = null;
    if (extra && extra.checkTier != null) explicit = extra.checkTier;
    else if (extra && (extra.checkMate || extra.mate)) explicit = 3;
    else if (c && typeof c === 'object') {
      if (c.tier != null) explicit = c.tier;
      else if (c.mate === true || c.checkmate === true) explicit = 3;
    }
    if (explicit == null && hint) explicit = hint;
    const n = tierNumber(explicit);
    if (n > 0) return n;
    let max = 0;
    for (let i = 0; i < squares.length; i++) max = Math.max(max, countCheckers(board, squares[i]));
    return max >= 2 ? 2 : 1;
  }

  function captureLevelOf(piece) {
    if (!piece) return 1;
    const name = String(piece.piece || piece);
    return CAPTURE_LEVEL[name] || 1;
  }

  const IMPACT_STYLES = ['classic', 'cartoon', 'anime'];

  /** 当前动效档位：off（关闭/减少动态）/ lite（少量 DOM 层）/ full（完整 DOM 层） */
  function motionTier() {
    if (global.FX && typeof global.FX.tier === 'function') {
      try { return global.FX.tier(); } catch (_) { /* 回退手动判断 */ }
    }
    if (global.Settings && global.Settings.get('animateMoves') === false) return 'off';
    try {
      if (global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'off';
    } catch (_) { /* ignore */ }
    if (global.Settings && global.Settings.get('fxQuality') === 'lite') return 'lite';
    return 'full';
  }

  let boardUid = 0;

  /** 当前格尺寸（px），由 CSS 变量 --cell-size 驱动，窄屏响应式缩小。
   *  boardEl 上若有内联 --cell-size 覆盖（对局页立绘让位用，见 play.js renderSprites），
   *  优先于全局值——只影响这一块棋盘，复盘/自由摆棋不受牵连。 */
  function cellSize(boardEl) {
    const scoped = boardEl && boardEl.style && boardEl.style.getPropertyValue('--cell-size');
    const v = scoped || getComputedStyle(document.documentElement).getPropertyValue('--cell-size');
    const n = parseInt(v, 10);
    if (Number.isFinite(n) && n > 0 && /^\s*[\d.]+px/.test(v)) {
      const main = boardEl && boardEl.closest && boardEl.closest('.stage-main');
      if (!main || !main.clientWidth || window.innerHeight <= 520) return n;
      const coords = global.Settings && global.Settings.get('showCoords');
      const reserve = 362 + (main.querySelector('#demoBar')?.offsetHeight || 0) + (coords ? 22 : 0);
      const cap = Math.floor(Math.min(main.clientWidth - (coords ? 228 : 206), window.innerHeight - reserve) / 9);
      return Math.min(n, Math.max(38, cap));
    }
    // 移动端自适应（PLAN §N）：--cell-size 为 'auto' 时按视口宽度推导。
    // 注意：CSS 自定义属性不解析 vw/min()（getComputedStyle 拿到的是原始 token），
    // 因此手机端媒体查询里 --cell-size 设为 auto，由这里按视口算出像素值。
    const vw = Math.min(window.innerWidth, 640);
    // 扣除页面与棋盘自身的留白（≤640px 时普通页面容器左右各 12px、棋盘 padding 6px；
    // 对局页移动端收窄为左右各 4px、棋盘 padding 4px，尽量把宽度让给棋盘；
    // 开启坐标后棋盘 padding 变大）。留 4px 安全边。
    const vv = window.visualViewport;
    const vvH = vv && Number.isFinite(vv.height) ? vv.height : 0;
    const rawVh = vvH || window.innerHeight;
    const vh = Number.isFinite(rawVh) && rawVh > 0 ? rawVh : 0;
    const landscape = vh > 0 && window.innerWidth > vh;
    const playPage = !!(typeof document.querySelector === 'function' && document.querySelector('.play-layout'));
    // 对局页竖屏手机：页面可以纵向滚动，不能拿「整页必须一屏放下」来压缩棋盘
    // （移动浏览器地址栏会让 visualViewport.height 明显小于 innerHeight，旧算法在
    //  375×~560 的可用高度下会把格子压到 18px）。竖屏时只按宽度铺满。
    const mobilePlay = playPage && !landscape && vw <= 640;
    const coordsOn = !!(window.Settings && window.Settings.get('showCoords'));
    const chrome = coordsOn
      ? (mobilePlay ? 40 : 58)
      : (mobilePlay ? 20 : 40);
    const byViewport = Math.floor((vw - chrome) / 9);
    // 高度约束只用于横屏手机（宽度够、高度不够，只看宽度会让棋盘超出屏幕）。
    // 非对局页（练习/复盘等）竖屏沿用原预留，避免短视口溢出。
    // 横屏手机的对局页把玩家栏放到棋盘右侧（style.css 同条件），只需扣掉导航栏与边距。
    const reserved = playPage
      ? (landscape ? (vh <= 520 ? 62 : 175) : 0)
      : (landscape ? 130 : 200);
    // 测试/无头环境可能没有 innerHeight：此时只用宽度约束，避免退化到最小格。
    const byHeight = (vh && (landscape || !playPage)) 
      ? Math.floor((vh - reserved - (coordsOn ? 32 : 12)) / 9)
      : Infinity;
    const byBoard = mobilePlay ? byViewport : Math.min(byViewport, byHeight);
    return Math.max(18, Math.min(48, byBoard));
  }

  /**
   * 渲染一个棋子（返回 HTML），用于棋盘格和持驹区。
   * 现在改用图片素材（pieces.js.pieceHTML），传入 piece 对象。
   * 内部函数名避开 window.pieceHTML 避免递归。
   * @param {object} piece { piece, color, promoted, sq }
   * @param {number} size
   * @param {string} viewpoint 'b' | 'w'（决定棋子朝向）
   */
  function renderPiece(piece, size, viewpoint) {
    if (!window.pieceHTML) return '';  // pieces.js 未加载
    const kind = NAME_TO_KEY[piece.piece] || 'FU';
    return window.pieceHTML({
      kind,
      color: piece.color,
      promoted: !!piece.promoted,
      size,
      atlas: getAtlas(),
      viewpoint: viewpoint || 'b',
    });
  }

  /**
   * 棋盘渲染器。
   * @param {HTMLElement} container
   */
  class ShogiBoard {
    constructor(container, opts = {}) {
      this.container = container;
      this.opts = opts;
      this.onSelect = opts.onSelect || null;   // (fromSq, piece) => void
      this.onMove = opts.onMove || null;       // (usi) => void
      this.onDrop = opts.onDrop || null;       // (dropPiece, toSq) => void
      this.state = null;
      this.selected = null;     // 当前选中格名（'7g'）或打子符号（'P'）
      this.targets = [];        // 合法目标
      this.interactive = false; // 是否可交互（走子方）
      this.readonly = false;    // 完全只读（回放）
      // ---- 统一打击感（2026-12-27）----
      this.checkTierHint = 0;   // 一次性的将军级别提示（setCheckTier）；0=按盘面自动
      this.lastImpact = null;   // 最近一次已调度的事件（调试/页面可读）
      this._impactUid = ++boardUid;
      this._impactSeq = 0;
      this._impactToken = 0;
      this._pendingImpact = null;
      this._impactTimers = [];
      this._destroyed = false;
      this.build();
    }

    build() {
      this.container.innerHTML = '';
      this.boardEl = document.createElement('div');
      this.boardEl.className = 'shogi-board';
      this.boardEl.style.position = 'relative';
      this.boardEl.style.display = 'inline-block';
      this.renderEmptyBoard();
      this.buildCoords();
      this.container.appendChild(this.boardEl);
      // 完整档特效的 canvas 层（lite/off 档 attach 后不发射，零开销）
      if (global.FX) global.FX.attach(this.boardEl);
    }

    /** 视图卸载时调用：解绑 canvas 特效层，释放 rAF / ResizeObserver，清掉打击层与定时器 */
    destroy() {
      this._destroyed = true;
      this._impactToken += 1;            // 让尚未执行的微任务失效
      this._pendingImpact = null;
      this._clearImpactVisuals();
      if (global.FX && this.boardEl) global.FX.detach(this.boardEl);
      this.boardEl = null;
      this.cells = [];
    }

    /**
     * 将军级别提示（2026-12-27）：1 王手 / 2 双王手 / 3 詰み；0 = 按盘面自动推断。
     * 一次性：下一次真正改盘面的 render 把它锁进该手事件，结算时消费。页面在进入
     * 「詰み」局面的那次渲染之前调用即可（也容忍 render 后、微任务结算前才调用）；
     * 没赶上改盘面渲染的提示会在同盘重绘/首帧时作废，不会污染下一局。
     * 不调用也能自动识别王手/双王手，只是 3 级（詰み）必须由调用方给规则信号。
     */
    setCheckTier(tier) {
      this.checkTierHint = tierNumber(tier);
      return this;
    }

    /**
     * 棋盘坐标层（PLAN §S4）。
     *
     * 用**绝对定位的独立层**，而不是给每个 `.cell` 挂 `::before`：
     *  - 绝对定位元素不参与 `.board-grid` 的网格布局，不会挤格子
     *  - 不侵入 `.cell` 已有的伪元素（绿点/方块目标标记都用 `::after`）
     *  - `pointer-events: none` 保证绝不吃掉点击与拖拽
     *
     * 显示与否由 `Settings.showCoords` 决定（默认隐藏）；开关打开时给 `.shogi-board`
     * 加 `.coords-on`，由 CSS 扩大 padding 腾出标注空间。
     */
    buildCoords() {
      const wrap = document.createElement('div');
      wrap.className = 'board-coords';
      wrap.innerHTML = '<div class="coords coords-files coords-top"></div>'
        + '<div class="coords coords-files coords-bottom"></div>'
        + '<div class="coords coords-ranks coords-left"></div>'
        + '<div class="coords coords-ranks coords-right"></div>';
      this.coordsEl = wrap;
      this.boardEl.appendChild(wrap);
    }

    /**
     * 更新坐标内容与显隐，**跟随视角翻转**（与 render() 的行列映射保持同一口径）。
     *
     * 只保留**一对**标注（不是四边全给），并随视角换边：
     *  - 先手视角：筋号在上边、段名在右边
     *  - 后手视角：棋盘整体 180° 翻转 → 筋号落到下边、段名落到左边
     *
     * 四个容器仍在 DOM 中（CSS 已按四边定位），这里只填需要显示的那一对、
     * 清空另一对——空容器无内容即无视觉呈现，省掉一份位置切换逻辑。
     * 棋盘 padding 四边保持等宽，标注只在两处也不会让棋盘偏心。
     * @param {string} viewpoint 'b' | 'w'
     */
    renderCoords(viewpoint) {
      if (!this.coordsEl) return;
      const on = !!(window.Settings && window.Settings.get('showCoords'));
      this.boardEl.classList.toggle('coords-on', on);
      this.coordsEl.style.display = on ? '' : 'none';
      if (!on) return;
      const isB = viewpoint !== 'w';
      const nums = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
      const kanji = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];
      // 先手视角：DOM 左→右为 9…1 筋、上→下为 一…九 段；后手视角两者皆反向
      const files = isB ? nums.slice().reverse() : nums;
      const ranks = isB ? kanji : kanji.slice().reverse();
      const fHtml = files.map((t) => `<span>${t}</span>`).join('');
      const rHtml = ranks.map((t) => `<span>${t}</span>`).join('');
      const filesEl = this.coordsEl.querySelector(isB ? '.coords-top' : '.coords-bottom');
      const ranksEl = this.coordsEl.querySelector(isB ? '.coords-right' : '.coords-left');
      const filesOther = this.coordsEl.querySelector(isB ? '.coords-bottom' : '.coords-top');
      const ranksOther = this.coordsEl.querySelector(isB ? '.coords-left' : '.coords-right');
      if (filesEl) filesEl.innerHTML = fHtml;
      if (ranksEl) ranksEl.innerHTML = rHtml;
      if (filesOther) filesOther.innerHTML = '';
      if (ranksOther) ranksOther.innerHTML = '';
    }

    renderEmptyBoard() {
      const grid = document.createElement('div');
      grid.className = 'board-grid';
      grid.style.cssText = 'display:grid;grid-template-columns:repeat(9,1fr);gap:0;position:relative;';
      this.cells = [];
      const sz = cellSize(this.boardEl);
      for (let r = 0; r < 9; r++) {
        const row = [];
        for (let c = 0; c < 9; c++) {
          const cell = document.createElement('div');
          cell.className = 'cell';
          cell.id = `fb-cell-${r}-${c}`;   // §6.3：供 aria-activedescendant 引用
          cell.setAttribute('role', 'gridcell');
          cell.style.cssText = `position:relative;width:${sz}px;height:${sz}px;`;
          cell.dataset.r = r;
          cell.dataset.c = c;
          grid.appendChild(cell);
          row.push(cell);
        }
        this.cells.push(row);
      }
      this.boardEl.appendChild(grid);
    }

    /**
     * 更新棋盘显示。
     *
     * 服务端 board[r][col]：
     *   - board[0] = y=1 = 段 1（顶部，后手方）
     *   - board[8] = y=9 = 段 9（底部，先手方）
     *   - col 0 = 1筋，col 8 = 9筋
     *
     * 标准视角（自己永远在下方、近处）：
     *   - 先手(b) 视角：行不变（board[0]=后手在顶部=对面，board[8]=先手在底部=自己），
     *                    列反转（9筋在左）。
     *   - 后手(w) 视角：行镜像（board[0]=后手翻转到底部=自己，board[8]=先手翻到顶部=对面），
     *                    列不变（1筋在左）。
     *
     * 棋子方向由 viewpoint 决定（pieces.js：己方正立，对方旋转180°）。
     *
     * @param {object} state
     * @param {object} extra
     * @param {string} viewpoint 'b' | 'w'
     */
    render(state, extra = {}, viewpoint = 'b') {
      const prevBoard = this._prevBoard;   // 上一帧局面的**快照**（用于 diff 出"刚走的那一手"）
      this.state = state;
      this.extra = extra;
      this.viewpoint = viewpoint;
      this.renderCoords(viewpoint); // 坐标层与格子同口径翻转（PLAN §S4）
      const board = state.board;
      const flipRow = viewpoint === 'w'; // 后手视角：行镜像（自己翻到底部）
      const colFrom = (c) => viewpoint === 'b' ? (8 - c) : c; // 列方向（先手9筋左，后手1筋左）
      const sz = cellSize(this.boardEl);
      const atlas = getAtlas();
      for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) {
          const dr = flipRow ? (8 - r) : r;  // 行：后手镜像
          const cell = this.cells[dr][c];
          // 必须包含 has-piece：否则吃子目标（方块）的类残留到空格格子上，
          // 导致「合法目标空格」被污染成绿色方块而非绿点
          cell.classList.remove('sel', 'target', 'check', 'last', 'has-piece');
          const col = colFrom(c);
          const piece = board[r][col];
          // ---- 增量渲染（2026-10-11）----
          // 只重建「内容真的变了」的格子，而不是无脑 `innerHTML=''`。两个理由：
          //  ① 走子动效挂在格子上（`.anim-*` 类 + `.piece-anim` 包裹）。对局页同一帧内
          //     会连续重绘 4 次（play-views.render：setModel → setCheck → setInteractive
          //     → 显式 render，每个 setter 内部各自 render），若每次都清空重建，第 1 次
          //     挂上的动画会被第 2 次立刻抹掉 —— 对局主战场就永远看不到落子动画。
          //  ② 顺带修「转屏/缩放后格子尺寸不更新」：此前格子宽高只在 build() 写一次，
          //     而棋子按实时 cellSize() 画，两者会错配。
          // 签名含 viewpoint：切观战视角时棋子朝向要变，必须重画。
          const sig = (piece && piece.piece)
            ? `${atlas}|${viewpoint}|${piece.piece}|${piece.color}|${piece.promoted ? 1 : 0}|${sz}`
            : '';
          if (cell._sig !== sig) {
            cell._sig = sig;
            cell.innerHTML = (piece && piece.piece) ? renderPiece(piece, sz - 8, viewpoint) : '';
          }
          if (cell._size !== sz) {
            cell._size = sz;
            cell.style.width = sz + 'px';
            cell.style.height = sz + 'px';
          }
          cell.dataset.sq = (piece && piece.piece) ? piece.sq : this._rCToSq(r, c, viewpoint);
        }
      }
      this.applyHighlights(extra);
      this.animateMove(prevBoard, board, viewpoint);
      this._prevBoard = snapshotBoard(board);
    }

    /**
     * 走子事件调度（2026-12-27 统一打击感；取代旧的「同步只挂 CSS 类」）。
     *
     * 触发条件仍刻意收紧：
     *  - 首次渲染（prev 为 null）→ 不播、不发事件（进房/重连首帧不重放旧手）；
     *  - **本帧局面与上一帧完全相同**（选中/取消选中、切视角、resize、同帧内的后续重绘）
     *    → 直接返回，**既不清也不挂**：动画与事件都不打断、不重播；
     *  - 只有「本轮 diff 出恰好一枚新棋子」才结算；装载新盘面/悔棋（一次变多枚）→
     *    清掉上一手残留后不播。
     *
     * 为什么用微任务延后一拍结算：对局页同一帧内先 `setModel`（新盘面 + 上一步的
     * check 状态）再 `setCheck`（新 check）——若在第一次 render 就结算，会拿到**上一步**
     * 的将军格而误报。压到微任务里读最终 extra，既拿到正确的 check，又保证一手只触发一次。
     *
     * 事件字段（Sound.playImpact 可直接消费）：
     *   { id, kind:'move'|'drop', drop, capture, promote, captureLevel:0..3, check:0..3, checkSquares }
     *  - check 0 无 / 1 王手 / 2 双王手（盘面几何数出 >=2 个攻击子）/ 3 詰み（需显式提示）；
     *  - 页面接法：opts.onImpact(ev) / boardEl 上的 `shogi-impact` CustomEvent / opts.impactSound。
     *    注意 impactSound 自动播只适合「只有真实行棋会改盘面」的页面；对局页含感想战/自由摆棋，
     *    请用 onImpact 按真实对局状态门控（详见交付说明）。
     *
     * 动画挂在包裹层 `.piece-anim` 上（不是棋子本身）：棋子自带 180° 方向旋转
     * （内联 transform，后手棋子朝下），位移/翻转的 transform 若直接压在棋子上会把
     * 方向旋掉——包一层就互不干扰（外层做位移/翻转，内层保留朝向）。
     *
     * @param {Array|null} prevBoard 上一帧局面的快照
     * @param {Array} curBoard 本帧 board
     * @param {string} viewpoint 'b' | 'w'
     */
    animateMove(prevBoard, curBoard, viewpoint) {
      if (!prevBoard) { this.checkTierHint = 0; return; }      // 首次渲染：不播、不发声，丢弃未用提示
      if (boardEquals(prevBoard, curBoard)) {                  // 同一局面的重绘：保留动画与事件现场
        // 有待结算的一手时，后续同盘重绘期间的提示仍归这一手；否则说明提示没赶上改盘面渲染，作废（防泄漏）
        if (!this._pendingImpact) this.checkTierHint = 0;
        return;
      }
      const d = diffBoard(prevBoard, curBoard);
      this._impactToken += 1;
      // 提示在“改盘面”的这一刻就随 pending 定格：同帧后续重绘（boardEquals）不能把它清掉
      const hint = this.checkTierHint;
      this.checkTierHint = 0;
      if (!d) {
        // 一手说不清（整盘装载/悔棋/多格编辑）：撤销上一手残留，不播也不发声
        this._pendingImpact = null;
        this._clearImpactVisuals();
        return;
      }
      const token = this._impactToken;
      this._pendingImpact = { token, d, viewpoint, hint };
      const run = () => this._flushImpact(token);
      if (typeof queueMicrotask === 'function') queueMicrotask(run);
      else if (typeof Promise === 'function') Promise.resolve().then(run);
      else setTimeout(run, 0);
    }

    /** 微任务结算：读最终 extra/盘面，发事件一次，再按动效档位决定是否演出 */
    _flushImpact(token) {
      if (this._destroyed || token !== this._impactToken || !this.boardEl) return;
      const pending = this._pendingImpact;
      if (!pending) return;
      this._pendingImpact = null;
      const d = pending.d;
      const extra = this.extra || {};
      const board = (this.state && this.state.board) || null;
      // 被将方 = 刚走子那一方的对手。优先用页面给的 check 格；页面没接 check 时
      // 用盘面几何补一个（puzzles/correspondence 从未 setCheck，也能得到王手/双王手）。
      let squares = checkSquaresOf(extra);
      const mover = d.to && d.to.piece ? d.to.piece.color : null;
      const opp = mover === 'b' ? 'w' : (mover === 'w' ? 'b' : null);
      const kingSq = opp ? findKingSq(board, opp) : null;
      const attackers = kingSq ? countCheckers(board, kingSq) : 0;
      if (!squares.length && attackers > 0 && kingSq) squares = [kingSq];
      // setCheckTier 的一次性提示：优先用渲染时锁进 pending 的；兼容 render 之后、结算之前才设的情况
      const hint = pending.hint || this.checkTierHint;
      this.checkTierHint = 0;
      let check = resolveCheckTier(board, extra, squares, hint);
      if (check === 1 && attackers >= 2) check = 2;
      const ev = {
        id: this._impactUid + ':' + (++this._impactSeq),
        kind: d.isDrop ? 'drop' : 'move',
        drop: !!d.isDrop,
        capture: !!d.captured,
        promote: !!d.promoted,
        captureLevel: d.captured ? captureLevelOf(d.capturedPiece) : 0,
        check,
        checkSquares: squares.slice(),
      };
      this.lastImpact = ev;
      this._renderImpactVisual(pending, ev);
      this._emitImpactEvent(ev);
    }

    /** 事件出口：opts.onImpact → 棋盘元素冒泡 CustomEvent → （可选）opts.impactSound（true 或门控函数）自动播 */
    _emitImpactEvent(ev) {
      if (typeof this.opts.onImpact === 'function') {
        try { this.opts.onImpact(ev); } catch (_) { /* 页面回调异常不影响动画 */ }
      }
      try {
        if (this.boardEl && typeof global.CustomEvent === 'function' && this.boardEl.dispatchEvent) {
          this.boardEl.dispatchEvent(new global.CustomEvent('shogi-impact', { detail: ev, bubbles: true }));
        }
      } catch (_) { /* ignore */ }
      const snd = this.opts.impactSound;
      if (snd && global.Sound && typeof global.Sound.playImpact === 'function') {
        // impactSound 支持 true 或 (ev) => boolean：对局页可用函数按「是否真实行棋」门控
        let ok = true;
        if (typeof snd === 'function') {
          try { ok = snd(ev) !== false; } catch (_) { ok = false; }
        }
        if (ok) {
          try { global.Sound.playImpact(ev); } catch (_) { /* 静音失败不影响棋盘 */ }
        }
      }
    }

    /**
     * 演出：棋子本体沿用 board.css 的 `.anim-*` 类触发；impact.css 覆盖成新的
     * 「落定顿挫」并把出发格位移写进 `--td-dx/--td-dy`。碎金/升变/将军的层用
     * 绝对定位的 `.impact-layer`（pointer-events:none，不参与布局 → 不重排、不挡点击）。
     */
    _renderImpactVisual(pending, ev) {
      this._clearImpactVisuals();
      const tier = motionTier();
      if (tier === 'off' || !this.boardEl) return;          // 关闭动效 / 减少动态：仍保留事件与声音
      const rich = tier === 'full';
      // 打击风格与质量在每手结算时落到棋盘节点上，供 impact.css 选择；设置变化不重播当前手
      const stylePref = global.Settings && typeof global.Settings.get === 'function'
        ? global.Settings.get('impactStyle') : 'classic';
      this.boardEl.setAttribute('data-impact-style', IMPACT_STYLES.indexOf(stylePref) >= 0 ? stylePref : 'classic');
      this.boardEl.setAttribute('data-impact-quality', rich ? 'full' : 'lite');
      const d = pending.d;
      const viewpoint = this.viewpoint || pending.viewpoint || 'b';
      const flip = viewpoint === 'w';
      // ⚠️ `d.to/d.from` 是**服务端**行列；按当前视角反解成显示格（先手列镜像、后手行列同向）。
      const cellAt = (rc) => this.cells[flip ? (8 - rc.r) : rc.r][flip ? rc.c : (8 - rc.c)];
      const dest = cellAt(d.to);
      if (!dest) return;
      const sz = Number(dest._size) || cellSize(this.boardEl) || 40;
      dest.classList.add('anim-enter');
      if (d.isDrop) dest.classList.add('anim-drop');
      if (d.captured) dest.classList.add('anim-capture');
      if (d.promoted) dest.classList.add('anim-promote');
      let dx = 0;
      let dy = 0;
      if (d.from) {
        // 出发格 → 落点格的屏幕位移：翻转后依然指向真实的出发格（不在翻转时反向飞）
        const dcol = (c) => (flip ? c : (8 - c));
        const drow = (r) => (flip ? (8 - r) : r);
        dx = (dcol(d.from.c) - dcol(d.to.c)) * sz;
        dy = (drow(d.from.r) - drow(d.to.r)) * sz;
      } else if (d.isDrop) {
        dy = -Math.round(sz * 0.42);                      // 打子：从更高处压下来
      }
      dest.style.setProperty('--td-size', sz + 'px');
      dest.style.setProperty('--td-dx', dx + 'px');
      dest.style.setProperty('--td-dy', dy + 'px');
      this.wrapForAnimation(dest);
      this._focusCell(dest, d.promoted ? 640 : d.captured ? 480 : d.isDrop ? 420 : 360);
      const kind = d.promoted ? 'promote' : (d.captured ? 'capture' : (d.isDrop ? 'drop' : 'move'));
      this._mountLayer(dest, kind, { size: sz, rich, captureLevel: ev.captureLevel });
      let life = d.promoted ? 580 : d.captured ? 480 : d.isDrop ? 400 : 350;
      if (d.from) {
        const src = cellAt(d.from);
        if (src && src !== dest) {
          src.classList.add('anim-vacate');
          this._mountLayer(src, 'vacate', { size: Number(src._size) || sz, rich });
          this._focusCell(src, 250);
          this._scheduleImpact(() => src.classList.remove('anim-vacate'), 250);
        }
      }
      if (ev.check > 0) {
        const seen = {};
        (ev.checkSquares || []).forEach((sq) => {
          if (!sq || seen[sq]) return;
          seen[sq] = true;
          const kc = this._findCell(sq);
          if (!kc) return;
          const ks = Number(kc._size) || sz;
          this._focusCell(kc, ev.check >= 3 ? 700 : ev.check === 2 ? 560 : 440);
          this._mountLayer(kc, ev.check >= 3 ? 'mate' : ev.check === 2 ? 'check2' : 'check', { size: ks, rich });
          life = Math.max(life, ev.check >= 3 ? 720 : ev.check === 2 ? 580 : 480);
        });
      }
      // 收尾：解除落点动画类与焦点提升（层各自按寿命清理；新的一手到来时会整体提前清掉）
      this._scheduleImpact(() => {
        dest.classList.remove('anim-enter', 'anim-drop', 'anim-capture', 'anim-promote');
      }, life);
    }

    /**
     * 往格子里挂一层打击演出节点（纯装饰、绝对定位、aria-hidden）。
     * 关键定位用内联样式写死：即使 impact.css 尚未载入也不会变成 flex 子项把棋盘挤动。
     * @returns {HTMLElement|null}
     */
    _mountLayer(cell, kind, opt) {
      if (!cell || !cell.appendChild || !global.document) return null;
      const o = opt || {};
      const size = Math.max(18, Number(o.size) || 40);
      const rich = o.rich !== false;
      const layer = global.document.createElement('div');
      layer.className = 'impact-layer';
      layer.setAttribute('data-impact', kind);
      layer.setAttribute('aria-hidden', 'true');
      layer.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:8;';
      layer.style.setProperty('--td-size', size + 'px');
      const add = (cls, vars) => {
        const el = global.document.createElement('i');
        el.className = cls;
        el.setAttribute('aria-hidden', 'true');
        if (vars) { for (const k in vars) el.style.setProperty(k, vars[k]); }
        layer.appendChild(el);
        return el;
      };
      const dur = (a, b) => (a + Math.random() * (b - a)).toFixed(0) + 'ms';
      if (kind === 'move' || kind === 'drop') {
        add('impact-ring');
        if (kind === 'drop') add('impact-ring is-late');
      } else if (kind === 'vacate') {
        add('impact-ring is-soft');
      } else if (kind === 'capture') {
        add('impact-flash');
        add('impact-ring');
        const level = Math.max(1, Math.min(3, Number(o.captureLevel) || 1));
        let n = level >= 3 ? 10 : level >= 2 ? 8 : 6;       // 吃大子：碎金更多
        if (!rich) n = Math.max(3, Math.ceil(n / 2));         // 轻量档：减量，仍保留“碎金”识别
        for (let i = 0; i < n; i++) {
          const a = (Math.PI * 2 * i) / n + (Math.random() - 0.5) * 0.6;
          const dist = size * (0.3 + Math.random() * 0.4);
          add('impact-shard' + (i % 3 === 1 ? ' is-amber' : i % 3 === 2 ? ' is-pale' : ''), {
            '--td-tx': (Math.cos(a) * dist).toFixed(1) + 'px',
            '--td-ty': (Math.sin(a) * dist - size * 0.06).toFixed(1) + 'px',
            '--td-rot': Math.round((Math.random() * 2 - 1) * 180) + 'deg',
            '--td-delay': Math.round(Math.random() * 24) + 'ms',
            '--td-dur': dur(240, 400),
            '--td-scale': (0.55 + Math.random() * 0.45).toFixed(2),
          });
        }
      } else if (kind === 'promote') {
        add('impact-sheen');
        add('impact-ring');
        if (rich) add('impact-ring is-late');
        const n = rich ? 6 : 3;
        for (let i = 0; i < n; i++) {
          const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.2;
          const dist = size * (0.28 + Math.random() * 0.34);
          add('impact-mote', {
            '--td-tx': (Math.cos(a) * dist).toFixed(1) + 'px',
            '--td-ty': (Math.sin(a) * dist).toFixed(1) + 'px',
            '--td-delay': dur(20, 140),
            '--td-dur': dur(320, 460),
            '--td-w': (2.5 + Math.random() * 2).toFixed(1) + 'px',
          });
        }
      } else if (kind === 'check' || kind === 'check2' || kind === 'mate') {
        add('impact-flash');
        add('impact-ring');
        if (kind !== 'check') add('impact-ring is-late');
        if (kind === 'mate') {
          const corners = ['c1', 'c2', 'c3', 'c4'];
          for (let i = 0; i < corners.length; i++) {
            const sx = i % 2 === 0 ? -1 : 1;
            const sy = i < 2 ? -1 : 1;
            add('impact-corner ' + corners[i], {
              '--td-cx': (sx * size * 0.05).toFixed(1) + 'px',
              '--td-cy': (sy * size * 0.05).toFixed(1) + 'px',
            });
          }
        }
      }
      cell.appendChild(layer);
      const life = kind === 'mate' ? 720 : kind === 'promote' ? 600 : kind === 'check2' ? 580
        : kind === 'check' ? 480 : kind === 'capture' ? 480 : kind === 'vacate' ? 290
          : kind === 'drop' ? 400 : 350;
      // 定时兜底：即使页面在后台导致 animationend 不触发/CSS 未载入，也不留下装饰节点
      this._scheduleImpact(() => {
        if (layer.parentNode) layer.parentNode.removeChild(layer);
      }, life);
      return layer;
    }

    /** 短暂提升格子层级，让位移中的棋子/装饰层盖过相邻格，结束后自动复位（不改布局） */
    _focusCell(cell, ms) {
      if (!cell) return;
      cell.classList.add('impact-focus');
      this._scheduleImpact(() => cell.classList.remove('impact-focus'), ms);
    }

    /** 统一管理打击层定时器（下一手/销毁时全部撤销，杜绝旧定时器误删新节点） */
    _scheduleImpact(fn, ms) {
      const id = setTimeout(() => {
        const i = this._impactTimers.indexOf(id);
        if (i >= 0) this._impactTimers.splice(i, 1);
        try { fn(); } catch (_) { /* ignore */ }
      }, ms);
      this._impactTimers.push(id);
    }

    /** 清掉当前打击演出（层节点、动画类、层级提升、定时器），不动棋盘结构 */
    _clearImpactVisuals() {
      this._impactTimers.forEach((id) => clearTimeout(id));
      this._impactTimers = [];
      if (this.boardEl && this.boardEl.querySelectorAll) {
        const layers = this.boardEl.querySelectorAll('.impact-layer');
        for (let i = layers.length - 1; i >= 0; i--) {
          const n = layers[i];
          if (n.parentNode) n.parentNode.removeChild(n);
        }
      }
      this.clearAnimClasses();
    }

    /** 清掉全部格子的走子动效标记与位移变量（新的一手/新盘面/销毁时调用） */
    clearAnimClasses() {
      const CLS = ['anim-enter', 'anim-drop', 'anim-capture', 'anim-promote', 'anim-vacate', 'impact-focus'];
      for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) {
          const cell = this.cells[r] && this.cells[r][c];
          if (!cell) continue;
          cell.classList.remove(...CLS);
          if (cell.style && cell.style.removeProperty) {
            cell.style.removeProperty('--td-dx');
            cell.style.removeProperty('--td-dy');
            cell.style.removeProperty('--td-size');
          }
        }
      }
    }

    /** 把格子里的棋子包进 `.piece-anim`（动画载体），返回包裹层（无棋子则 null） */
    wrapForAnimation(cell) {
      const img = cell.querySelector ? cell.querySelector('.piece-img') : null;
      if (!img || !cell.appendChild) return null;
      const parent = img.parentNode;
      if (parent && parent.classList && parent.classList.contains('piece-anim')) return parent;
      const wrap = document.createElement('div');
      wrap.className = 'piece-anim';
      cell.appendChild(wrap);      // 真实 DOM 中 appendChild(img) 会把 img 移进来
      wrap.appendChild(img);
      return wrap;
    }

    _rCToSq(r, c, viewpoint = 'b') {
      // ⚠️ 参数是**混合坐标**（2026-10-12 注释修正）：r = 服务端行（0=一段），c = 显示列。
      //（不是「显示 (r,c)」——旧注释误导过一次坐标审查。）内部先把显示列反解回服务端列，
      // 再按服务端约定（row=段-1，col=筋-1）拼 USI，与 piece.sq（xyToUsiSquare(筋,段)）同口径。
      const col = viewpoint === 'b' ? (8 - c) : c;
      const y = r + 1;
      const x = col + 1;
      const rankChar = String.fromCharCode(97 + (y - 1));
      return `${x}${rankChar}`;
    }

    applyHighlights(extra) {
      // 上一步（USI 如 '7g7f' 或打子 'P*5e' → 只需高亮落点 '7f'/'5e'）
      // 修复：原直接传完整 USI 给 highlightSq，_findCell 永远匹配不到（格子 sq 是单格），
      //       导致「上一步」橙色高亮从不显示
      // 上一步高亮可在设置里关闭（PLAN §S1 highlightLastMove，默认开启）
      const showLast = !window.Settings || window.Settings.get('highlightLastMove') !== false;
      if (extra.lastMove && showLast) {
        // 完整 USI 形如 7g7f / P*5e / 8h2b+（升变带尾部 '+'）→ 落点恒为 [2,4)
        const lm = String(extra.lastMove);
        const lastTo = lm.length >= 4 ? lm.slice(2, 4) : lm;
        this.highlightSq(lastTo, 'last');
      }
      // 王手红格（extra.check 兼容旧方格数组与 { squares, tier, mate } 对象）
      checkSquaresOf(extra).forEach((sq) => this.highlightSq(sq, 'check'));
      // 选中
      if (this.selected) {
        this.highlightSq(this.selected, 'sel');
      }
      // 合法目标
      (this.targets || []).forEach((t) => this.highlightSq(t.to, 'target'));
    }

    highlightSq(sq, cls) {
      const cell = this._findCell(sq);
      if (cell) cell.classList.add(cls);
    }

    _findCell(sq) {
      for (let r = 0; r < 9; r++) {
        for (let c = 0; c < 9; c++) {
          const cell = this.cells[r][c];
          if (cell.dataset.sq === sq) return cell;
        }
      }
      return null;
    }

    /**
     * 设置交互状态（可走子时传 legalTargets 映射）。
     */
    setInteractive(interactive) {
      this.interactive = interactive;
    }

    setSelected(from) {
      this.selected = from;
    }
  }

  // 打子符号（服务端 legalTargets 用 'P','L','N','S','G','B','R'）
  const DROP_SYMBOLS = { P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛' };
  const DROP_KANJI = { P: 'FU', L: 'KY', N: 'KE', S: 'GI', G: 'KI', B: 'KA', R: 'HI' };

  /**
   * 渲染持驹区。只清除已渲染的棋子 (.hand-piece)，保留容器内其他节点
   * （如 label 标签），避免反复 append 造成内存泄漏与标签丢失。
   */
  function renderHands(container, hands, color, onPick, viewpoint = 'b') {
    // 只清除已渲染的棋子节点，保留容器内的 label 等
    container.querySelectorAll('.hand-piece').forEach((el) => el.remove());
    const list = hands && hands[color] ? hands[color] : [];
    // 与 board.css 的断点保持一致：≤640px 时 .hand-piece 盒为 36px，
    // 此前仍按 44px 画内层棋子 → 溢出盒外 8px 并和相邻持驹重叠。
    const vw = typeof window !== 'undefined' ? Number(window.innerWidth) : 0;
    const vh = typeof window !== 'undefined' ? Number(window.innerHeight) : 0;
    const landscapePhone = vh > 0 && vh <= 520 && vw > vh;
    const handSize = landscapePhone ? 34 : (vw > 0 && vw <= 640 ? 36 : 44);
    list.forEach((h) => {
      const wrap = document.createElement('div');
      wrap.className = 'hand-piece';
      wrap.dataset.piece = h.piece;
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.setAttribute('aria-label', `${color === 'b' ? '先手' : '后手'}持驹 ${h.piece}${h.count > 1 ? ' ×' + h.count : ''}`);
      const key = NAME_TO_KEY[h.piece] || 'FU';
      wrap.innerHTML = window.pieceHTML({
        kind: key, color, promoted: false, size: handSize, atlas: getAtlas(), viewpoint,
      });
      if (h.count > 1) {
        const count = document.createElement('span');
        count.className = 'count';
        count.textContent = h.count;
        wrap.appendChild(count);
      }
      if (onPick) {
        wrap.onclick = () => onPick(h.piece);
        // 键盘可达：Tab 聚焦持驹后 Enter/Space 等价于点选（与棋盘键盘走子同一套落子逻辑）
        wrap.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault();
            onPick(h.piece);
          }
        };
      }
      container.appendChild(wrap);
    });
  }

  // 纯盘面工具挂到类上，便于无浏览器单测（不新增全局名字）
  ShogiBoard.checkAttackers = countCheckers;      // (board, sq) => 攻击该格的敌子数（>=2 双王手）
  ShogiBoard.captureLevelOf = captureLevelOf;     // (piece) => 1..3
  ShogiBoard.findKingSq = findKingSq;             // (board, 'b'|'w') => 方格名|null

  global.ShogiBoard = ShogiBoard;
  global.diffBoard = diffBoard;          // 纯函数，供测试直接验证走子识别
  global.boardEquals = boardEquals;      // 纯函数：两帧局面内容是否相同
  global.snapshotBoard = snapshotBoard;  // 纯函数：局面快照
  global.renderHands = renderHands;
  global.DROP_SYMBOLS = DROP_SYMBOLS;
  global.DROP_KANJI = DROP_KANJI;
})(window);
