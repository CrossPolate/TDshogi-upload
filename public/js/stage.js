/**
 * stage.js — 四种棋局界面的统一舞台（练习 / 对弈 / 复盘 / 感想战）
 *
 * 设计目标：只统一「外壳」——页面头部、模式标识与切换、棋手栏、棋盘区、走子记录、
 * 操作区与手机端布局；各模式原有的规则、状态同步与专属面板一律保留。
 *
 * 使用方式（各 View 的 render 返回字符串，mount 时绑定）：
 *   Stage.head({ mode:'practice', title:'练习棋盘', subtitle:'…', extra:'<…>' })
 *   Stage.modeSwitch('practice')                  // 已包含在 head 内
 *   Stage.playerBar({ … }) / Stage.handRow({ … }) / Stage.boardArea({ … })
 *   Stage.scene({ … })                            // 棋盘 + 上下棋手栏
 *   Stage.panelHead('着法记录', { id:'…' })
 *   const stage = Stage.bind(root, { mode:'play', onSwitch })   // 绑定模式切换
 *   stage.setMode('demo'); stage.destroy();
 *
 * 角色：只读取 `character` 元数据（名称 / 称号 / 徽记）做一行只读小字，
 *      绝不渲染旧立绘、头像或横幅；头像由调用方通过 `avatarId` 独立填充。
 *      兼容 char.character.* 与 anime.js 归一化后的扁平字段。
 *
 * 样式全部在 css/stage.css；加载顺序：stage.js 在 practice.js 之前，
 * stage.css 在 app.html 所有样式之后（覆盖旧布局）。
 * 纯函数（modeSwitch / playerBar / characterText …）挂在 window.Stage，
 * 供 node:test 直接验证。
 */
(function (global) {
  'use strict';

  /** 动态文案查词典（I18N 未加载时原样返回） */
  function tr(text) {
    try {
      if (global.I18N && typeof global.I18N.t === 'function') return global.I18N.t(text);
    } catch (_) { /* 翻译失败不影响舞台 */ }
    return text;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  // ==================================================================
  // 模式配置
  // ==================================================================
  const MODES = {
    practice: {
      id: 'practice', label: '练习', seal: '練', en: 'PRACTICE', href: '/practice',
      title: '练习棋盘', sub: '同屏双人 · 标准将棋 · 不记战绩',
    },
    play: {
      id: 'play', label: '对战', seal: '対', en: 'ONLINE MATCH', href: '/lobby',
      title: '对局', sub: '在线对局 · 实时同步',
    },
    review: {
      id: 'review', label: '复盘', seal: '譜', en: 'REVIEW', href: '/profile.html#records',
      title: '棋谱复盘', sub: '打谱 · 研究 · 分享',
    },
    demo: {
      id: 'demo', label: '感想战', seal: '感', en: 'POST-GAME', href: '',
      title: '感想战', sub: '终局推演 · 按规则演示，不入正式棋谱',
    },
  };
  /** 切换条的展示顺序 */
  const MODE_ORDER = ['practice', 'play', 'review', 'demo'];
  /** 需要切换模式时（练习/对弈/复盘）的落地页：对弈入口去大厅，其余直达 */
  const MODE_HREF = {
    practice: '/practice',
    play: '/lobby',
    review: '/profile.html#records',
    demo: '',
  };

  function modeConfig(id) {
    return MODES[id] || MODES.play;
  }

  /** 模式切换条（纯函数）。当前模式高亮；感想战只能由终局自动进入，因此非当前时锁定。 */
  function modeSwitch(activeId) {
    const items = MODE_ORDER.map((id) => {
      const m = MODES[id];
      const active = id === activeId;
      const cls = 'stage-switch-item' + (active ? ' is-active' : '') + (id === 'demo' && !active ? ' is-locked' : '');
      const inner = `<span class="stage-switch-glyph" aria-hidden="true">${m.seal}</span>`
        + `<span class="stage-switch-label">${esc(tr(m.label))}</span>`
        + `<span class="stage-switch-en">${m.en}</span>`;
      if (id === 'demo') {
        if (active) return `<span class="${cls}" data-stage-target="${id}" aria-current="page">${inner}</span>`;
        const attrs = ' aria-disabled="true" title="' + esc(tr('终局后自动进入感想战')) + '"';
        return `<button class="${cls}" type="button" data-stage-target="${id}"${attrs}>${inner}</button>`;
      }
      // 当前模式用 <span>：即使绑定脚本尚未执行，误点当前页签也不会触发导航（对局中不会误退）
      if (active) return `<span class="${cls}" data-stage-target="${id}" aria-current="page">${inner}</span>`;
      return `<a class="${cls}" data-stage-target="${id}" href="${MODE_HREF[id]}">${inner}</a>`;
    }).join('');
    return `<nav class="stage-switch" aria-label="${esc(tr('棋局模式'))}" data-stage-switch>${items}</nav>`;
  }

  // ==================================================================
  // 头部
  // ==================================================================
  /**
   * 统一页面头部：模式印章 + 标题 / 副标题 + 右侧扩展区（房间信息、回合、操作）+ 模式切换条。
   * @param {{mode:string,title?:string,subtitle?:string,titleId?:string,id?:string,extra?:string,className?:string}} opts
   */
  function head(opts) {
    const o = opts || {};
    const m = modeConfig(o.mode);
    const titles = Object.keys(MODES)
      .map((id) => ` data-stage-title-${id}="${esc(tr(MODES[id].title))}"`).join('');
    const subs = Object.keys(MODES)
      .map((id) => ` data-stage-sub-${id}="${esc(tr(MODES[id].sub))}"`).join('');
    const title = o.title != null ? esc(tr(o.title)) : esc(tr(m.title));
    const subtitle = o.subtitle != null ? esc(tr(o.subtitle)) : esc(tr(m.sub));
    return `<header class="stage-head${o.className ? ' ' + o.className : ''}"${o.id ? ` id="${esc(o.id)}"` : ''} data-stage-head>
  <div class="stage-head-top">
    <div class="stage-head-copy">
      <div class="stage-kicker">
        <span class="stage-seal" aria-hidden="true" data-stage-mode-seal>${m.seal}</span>
        <span class="stage-mode-name" data-stage-mode-name>${esc(tr(m.label))}</span>
        <span class="stage-mode-en" data-stage-mode-en>${m.en}</span>
      </div>
      <h1 class="stage-title"${o.titleId ? ` id="${esc(o.titleId)}"` : ''} data-stage-title${titles}>${title}</h1>
      <p class="stage-sub" data-stage-sub${subs}>${subtitle}</p>
    </div>
    ${o.extra ? `<div class="stage-head-extra">${o.extra}</div>` : ''}
  </div>
  ${modeSwitch(o.mode)}
</header>`;
  }

  // ==================================================================
  // 棋手栏 / 持驹 / 棋盘区 / 棋局场景
  // ==================================================================
  /**
   * 统一棋手栏。
   *  头像：avatarId（由调用方填 state.players[].avatar 等，独立于角色）；seatGlyph 为无头像时的座位徽记。
   *  角色：characterId 生成只读文本位（Stage.fillCharacter 填充），不渲染任何立绘。
   * @param {object} o
   */
  function playerBar(o) {
    o = o || {};
    const pos = o.position === 'top' ? 'top' : 'bottom';
    const color = o.color || '';
    const seatLabel = o.label != null ? o.label : (color === 'w' ? '後手' : '先手');
    const classes = ['stage-player', 'player-bar', 'stage-player--' + pos];
    if (o.className) classes.push(o.className);
    const aria = o.ariaLabel || (pos === 'top' ? '上方玩家' : '下方玩家');
    let avatar = '';
    if (o.avatarId) {
      avatar = `<span class="player-avatar stage-avatar" id="${esc(o.avatarId)}" aria-hidden="true">${o.avatarGlyph || ''}</span>`;
    } else if (o.seatGlyph) {
      avatar = `<span class="stage-avatar stage-avatar--seat" aria-hidden="true">${esc(o.seatGlyph)}</span>`;
    }
    const seat = o.labelId
      ? `<span class="stage-player-seat" id="${esc(o.labelId)}">${esc(tr(seatLabel))}</span>`
      : (o.showSeat ? `<span class="stage-player-seat">${esc(tr(seatLabel))}</span>` : '');
    const name = o.name === false ? '' : `<strong class="name"${o.nameId ? ` id="${esc(o.nameId)}"` : ''}>${o.name != null ? esc(o.name) : '—'}</strong>`;
    const role = o.roleId
      ? `<span class="stage-player-role stage-role" id="${esc(o.roleId)}" hidden>${esc(tr(o.roleLabel || '行棋中'))}</span>`
      : '';
    const sub = `<div class="rating stage-player-sub"${o.ratingId ? ` id="${esc(o.ratingId)}"` : ''}>${o.rating || ''}</div>`;
    const character = o.characterId
      ? `<div class="stage-character-line" id="${esc(o.characterId)}" hidden></div>`
      : '';
    const clock = o.clockId
      ? `<div class="player-clock stage-clock" id="${esc(o.clockId)}">${o.clock != null ? esc(o.clock) : '—'}</div>`
      : '';
    return `<section class="${classes.join(' ')}"${o.id ? ` id="${esc(o.id)}"` : ''}${color ? ` data-color="${esc(color)}"` : ''} aria-label="${esc(tr(aria))}">
      ${avatar}
      <div class="stage-player-body">
        <div class="stage-player-line">${seat}${name}${role}</div>
        ${sub}
        ${character}
      </div>
      ${clock}
    </section>`;
  }

  /** 持驹行：外层 hand-row 绑定样式，内层 hand-pieces 由 FreeBoard/ShogiBoard 填充棋子 */
  function handRow(o) {
    o = o || {};
    const label = o.label != null ? o.label : '持驹';
    return `<div class="hand-row stage-hand${o.className ? ' ' + o.className : ''}"${o.id ? ` id="${esc(o.id)}"` : ''}>
      <span class="hand-label">${esc(tr(label))}</span>
      <div class="hand-pieces"${o.piecesId ? ` id="${esc(o.piecesId)}"` : ''}></div>
    </div>`;
  }

  /** 棋盘区：上持驹（对手/上方）/ 棋盘 / 可选附加节点（如复盘自由摆放面板）/ 下持驹（自己/下方） */
  function boardArea(o) {
    o = o || {};
    const cls = ['board-area', 'stage-board-area'];
    if (o.className) cls.push(o.className);
    return `<div class="${cls.join(' ')}"${o.id ? ` id="${esc(o.id)}"` : ''}>
      ${o.topHand || ''}
      <div class="board-wrap${o.boardClass ? ' ' + o.boardClass : ''}"${o.boardId ? ` id="${esc(o.boardId)}"` : ''}></div>
      ${o.afterBoard || ''}
      ${o.bottomHand || ''}
    </div>`;
  }

  /**
   * 棋局场景：上棋手栏 → 棋盘区 → 下棋手栏。
   * @param {{id?:string,className?:string,viewpoint?:string,topPlayer?:string,board?:string,bottomPlayer?:string,after?:string}} o
   */
  function scene(o) {
    o = o || {};
    const cls = ['stage-arena'];
    if (o.className) cls.push(o.className);
    return `<div class="${cls.join(' ')}"${o.id ? ` id="${esc(o.id)}"` : ''}${o.viewpoint ? ` data-viewpoint="${esc(o.viewpoint)}"` : ''}>
      ${o.topPlayer || ''}
      ${o.board || ''}
      ${o.bottomPlayer || ''}
      ${o.flanks === false ? '' : flank('left') + flank('right')}
      ${o.after || ''}
    </div>`;
  }

  /**
   * 两侧透明角色（宽屏显示、窄屏由 CSS 隐藏）。放在棋盘区两侧的独立网格列内，
   * 结构上不覆盖棋盘、持驹与操作区；不接收指针事件。
   */
  function flank(side) {
    return `<div class="stage-flank stage-flank--${side}" aria-hidden="true" hidden>`
      + '<img class="stage-character-art" alt="" decoding="async"></div>';
  }

  /**
   * 取透明角色素材地址：优先 character.portrait，其次 sprite.value（仅 image），
   * 只接受站内绝对路径，避免把外部/非法内容注入 img.src。
   * 兼容 Anime.activeChar() 的扁平对象（自带 portrait）与 players[seat] 形状。
   */
  function characterPortrait(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') raw = { portrait: raw };
    const meta = (raw.character && typeof raw.character === 'object') ? raw.character : raw;
    let url = '';
    if (meta.portrait) url = meta.portrait;
    else if (raw.portrait) url = raw.portrait;
    else if (raw.sprite && raw.sprite.kind === 'image' && raw.sprite.value) url = raw.sprite.value;
    return (typeof url === 'string' && /^\/(?:img|uploads)\/[^\\\s"'<>]+$/.test(url)) ? url : '';
  }

  /**
   * 填充两侧透明角色。左 = 先手（b），右 = 后手（w）；传入 null / 无素材则隐藏该侧。
   * @param {Element|string} [root] 省略时取当前舞台根节点
   * @param {{b?:any,w?:any,left?:any,right?:any}} src
   */
  function setFlanks(root, src) {
    let el = null;
    if (root && root.nodeType === 1) el = root;
    else if (typeof root === 'string') el = document.getElementById(root);
    if (!el) el = currentRoot();
    if (!el) return;
    const s = charactersEnabled() && src ? src : {};
    const pairs = [
      ['left', s.b != null ? s.b : s.left],
      ['right', s.w != null ? s.w : s.right],
    ];
    pairs.forEach(([side, raw]) => {
      const box = el.querySelector('.stage-flank--' + side);
      if (!box) return;
      const img = box.querySelector('img');
      const url = characterPortrait(raw);
      if (!img || !url) {
        if (img) img.removeAttribute('src');
        box.hidden = true;
        return;
      }
      if (!img.__stageBound) {
        img.__stageBound = true;
        // 素材缺失时隐藏该侧，避免出现破图图标；素材到达后再显示（不遮挡棋盘）。
        img.addEventListener('error', () => { box.hidden = true; });
        img.addEventListener('load', () => { if (img.getAttribute('src')) box.hidden = false; });
      }
      if (img.getAttribute('src') !== url) {
        box.hidden = true;   // 等 load 事件再显示；error 则保持隐藏
        img.src = url;
      }
      if (img.complete && img.naturalWidth > 0) box.hidden = false;
    });
  }

  // ==================================================================
  // 面板 / 走子记录 / 操作区
  // ==================================================================
  /** 面板标题行（标题 + 右侧小工具/提示） */
  function panelHead(title, o) {
    o = o || {};
    const level = o.level === 2 ? 2 : 3;
    return `<div class="stage-panel-head">
      <h${level} class="stage-panel-title"${o.id ? ` id="${esc(o.id)}"` : ''}>${esc(tr(title))}</h${level}>
      ${o.extra || ''}
    </div>`;
  }

  /** 走子记录面板（练习 / 对弈 / 复盘共用外壳；列表内容由各模式生成） */
  function recordPanel(o) {
    o = o || {};
    const level = o.level === 2 ? 2 : 3;
    const tag = o.tag || 'div';
    return `<section class="stage-panel stage-panel--record${o.className ? ' ' + o.className : ''}"${o.id ? ` id="${esc(o.id)}"` : ''}${o.labelledBy ? ` aria-labelledby="${esc(o.labelledBy)}"` : (o.ariaLabel ? ` aria-label="${esc(tr(o.ariaLabel))}"` : '')}>
      ${panelHead(o.title, { id: o.titleId, level, extra: o.headExtra || '' })}
      <${tag} class="stage-moves${o.listClass ? ' ' + o.listClass : ''}"${o.listId ? ` id="${esc(o.listId)}"` : ''}></${tag}>
      ${o.foot || ''}
    </section>`;
  }

  /** 操作区外壳（按钮组 + 可选说明）；hidden 由调用方控制 */
  function dock(inner, o) {
    o = o || {};
    return `<div class="stage-dock${o.className ? ' ' + o.className : ''}"${o.id ? ` id="${esc(o.id)}"` : ''}${o.hidden ? ' hidden' : ''}${o.ariaLabel ? ` role="group" aria-label="${esc(tr(o.ariaLabel))}"` : ''}>
      ${o.label ? `<span class="stage-dock-label">${esc(tr(o.label))}</span>` : ''}
      ${inner}
    </div>`;
  }

  // ==================================================================
  // 角色只读文本（不渲染立绘 / 头像）
  // ==================================================================
  /**
   * 读取角色元数据为只读文本：优先 `character` 字段（仅名称 / 称号 / 徽记），
   * 兼容 anime.js 归一化后的扁平对象与纯字符串。绝不读取 portrait/asset 等图片字段。
   * @returns {string} 形如「小春 · 天锻道场见习生」，无可用字段时返回 ''
   */
  function characterText(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    const meta = (raw.character && typeof raw.character === 'object') ? raw.character : raw;
    const name = raw.name || meta.name || '';
    const title = meta.title || meta.badge || '';
    if (name && title) return name + ' · ' + title;
    return name || title || '';
  }

  /** 把角色只读文本写入文本位；无数据 / 关闭角色系统时隐藏该行 */
  function fillCharacter(el, raw) {
    if (!el) return;
    const text = charactersEnabled() && raw ? characterText(raw) : '';
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
  }

  /** 角色系统是否处于启用态（遵循 FEATURE_ANIME + Settings.animeMode，经 anime.js 判断） */
  function charactersEnabled() {
    try {
      return !!(global.Anime && typeof global.Anime.isEnabled === 'function' && global.Anime.isEnabled());
    } catch (_) { return false; }
  }

  // ==================================================================
  // 模式切换绑定 / 运行时切换模式
  // ==================================================================
  /**
   * 绑定模式切换条。点击当前模式不动；点击「感想战」时若不在感想战 → 阻止跳转并调用 onSwitch，
   * 未提供 onSwitch 时提示「终局后自动进入」。
   * @returns {{mode:string,setMode:Function,destroy:Function}}
   */
  function bind(root, opts) {
    const o = opts || {};
    const el = root && root.nodeType === 1 ? root : (root && root[0]) || null;
    const state = {
      mode: o.mode || (el && el.getAttribute('data-stage-mode')) || 'play',
      onSwitch: typeof o.onSwitch === 'function' ? o.onSwitch : null,
      destroyed: false,
    };
    if (!el) return { get mode() { return state.mode; }, setMode() {}, destroy() {} };

    function setMode(mode) {
      const m = modeConfig(mode);
      state.mode = m.id;
      const nav = el.querySelector('[data-stage-switch]');
      if (nav && el.getAttribute('data-stage-mode') !== m.id) nav.outerHTML = modeSwitch(m.id);
      el.setAttribute('data-stage-mode', m.id);
      const seal = el.querySelector('[data-stage-mode-seal]');
      if (seal) seal.textContent = m.seal;
      const name = el.querySelector('[data-stage-mode-name]');
      if (name) name.textContent = tr(m.label);
      const en = el.querySelector('[data-stage-mode-en]');
      if (en) en.textContent = m.en;
      const title = el.querySelector('[data-stage-title]');
      if (title) {
        const t = title.getAttribute('data-stage-title-' + m.id);
        title.textContent = t || tr(m.title);
      }
      const sub = el.querySelector('[data-stage-sub]');
      if (sub) {
        const t = sub.getAttribute('data-stage-sub-' + m.id);
        sub.textContent = t || tr(m.sub);
      }
      el.querySelectorAll('[data-stage-target]').forEach((item) => {
        const id = item.getAttribute('data-stage-target');
        const active = id === m.id;
        item.classList.toggle('is-active', active);
        item.classList.toggle('is-locked', id === 'demo' && !active);
        if (active) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
        if (id === 'demo') {
          if (active) {
            item.removeAttribute('aria-disabled');
            item.removeAttribute('title');
          } else {
            item.setAttribute('aria-disabled', 'true');
            item.setAttribute('title', tr('终局后自动进入感想战'));
          }
        }
      });
      try {
        el.dispatchEvent(new global.CustomEvent('stage-mode', { detail: { mode: m.id } }));
      } catch (_) { /* 老浏览器忽略 */ }
    }

    function onClick(ev) {
      const item = ev.target && ev.target.closest ? ev.target.closest('[data-stage-target]') : null;
      if (!item || !el.contains(item)) return;
      const target = item.getAttribute('data-stage-target');
      if (target === state.mode) { ev.preventDefault(); return; }
      if (target === 'demo') {
        ev.preventDefault();
        if (state.onSwitch && state.onSwitch('demo') === true) return;
        if (global.UI && typeof global.UI.toast === 'function') {
          global.UI.toast(tr('感想战在对局终局后自动进入；当前没有已结束的对局。'));
        }
        return;
      }
      if (state.onSwitch && state.onSwitch(target, ev) === false) ev.preventDefault();
    }

    el.addEventListener('click', onClick);
    // 初始同步：把模板里的 active 状态与 state.mode 对齐
    setMode(state.mode);

    const controller = {
      get mode() { return state.mode; },
      setMode,
      destroy() {
        if (state.destroyed) return;
        state.destroyed = true;
        if (el.__stageCtl === controller) { try { delete el.__stageCtl; } catch (_) { el.__stageCtl = null; } }
        try { el.removeEventListener('click', onClick); } catch (_) { /* 忽略 */ }
      },
    };
    // 供模块（如 play-demo.js 终局进入感想战）在不重复绑定监听的前提下切换模式
    el.__stageCtl = controller;
    return controller;
  }

  /**
   * 运行时切换当前已绑定舞台的模式（供 play-demo.js 等模块调用）。
   * @param {string} mode
   * @param {Element|string} [root] 省略时取文档中第一个已绑定舞台
   */
  function setMode(mode, root) {
    let el = null;
    if (root && root.nodeType === 1) el = root;
    else if (typeof root === 'string') el = document.getElementById(root);
    if (!el) el = currentRoot();
    if (!el) return false;
    const ctl = el.__stageCtl;
    if (!ctl) return false;
    ctl.setMode(mode);
    return true;
  }

  /** 查找当前舞台根节点（document 中第一个 [data-stage-mode]） */
  function currentRoot() {
    try { return document.querySelector('[data-stage-mode]'); } catch (_) { return null; }
  }

  global.Stage = {
    MODES,
    MODE_ORDER,
    MODE_HREF,
    tr,
    esc,
    modeConfig,
    modeSwitch,
    head,
    playerBar,
    handRow,
    boardArea,
    scene,
    panelHead,
    recordPanel,
    dock,
    characterText,
    characterPortrait,
    fillCharacter,
    charactersEnabled,
    setFlanks,
    bind,
    setMode,
    currentRoot,
  };
})(typeof window !== 'undefined' ? window : globalThis);
