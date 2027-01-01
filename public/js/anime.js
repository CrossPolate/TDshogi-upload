/**
 * anime.js — 二次元角色系统（持有/装备/商城同步）、看板娘台词与对局高光 Cut-in 演出
 *
 * 定位：
 *  - 受服务端 `FEATURE_ANIME` 开关控制；关闭时全部回退为传统道场（零侵入）。
 *  - 角色来源：由服务端 `GET /api/characters` 下发（含所有已上架角色、免费/已购持有态、钱包与装备态）；
 *    本地保留小春 / 雾岛 凛作为首屏即时兜底，避免未加载完成前闪烁；同步完成后五名内置角色全部可选。
 *  - 五名内置角色对所有游客与注册用户免费，可直接装备；游客偏好留在本机，登录用户装备角色
 *    会同步落盘到服务端 `POST /api/items/equip`（slot='character'）。管理员另行上架的外置付费角色
 *    仍走 `POST /api/items/buy`。
 */
(function (global) {
  'use strict';

  const FALLBACK_LIST = [
    {
      id: 'char_koharu',
      name: '小春',
      desc: '天锻道场的见习少女，性格温柔元气，常伴棋士左右。',
      rarity: 'R',
      price: null,
      limited: false,
      owned: true,
      locked: false,
      equipped: true,
      asset: { kind: 'image', value: '/img/anime/koharu.webp' },
      character: {
        title: '天锻道场见习生',
        subtitle: '温柔元气 · 道场向导',
        badge: '見習',
        accent: '#efc486',
        greets: [
          '欢迎回到天锻道场！今天也一起下一盘好棋吧。',
          '小提示：点击右侧「开始对局」就能立刻匹配对手，或者先去练习棋盘热热身哦。',
          '将棋的魅力就在于「打入」——哪怕陷入劣势，一枚持驹也可能逆转全局！',
          '如果觉得步调太急，深呼吸一下再落子，好棋往往藏在冷静的思考里。',
          '夕阳洒在榧木棋盘上的时候，道场里格外安静呢……随时准备开局吧！',
          '可以在「角色寮」自由切换喜欢的陪伴角色哦。',
        ],
        lines: {
          check: '王手！请小心应对哦！',
          promote: '成駒！气势如虹的一手！',
          win: '太棒了，精彩绝伦的胜利！',
          lose: '承让了……下一局一定会赢回来的！',
          draw: '势均力敌的精彩对局呢。',
        },
      },
    },
    {
      id: 'char_rin',
      name: '雾岛 凛',
      desc: '擅长居飞车速攻的冷峻棋士，落子干脆凌厉。',
      rarity: 'R',
      price: null,
      limited: false,
      owned: true,
      locked: false,
      equipped: false,
      asset: { kind: 'image', value: '/img/anime/rin.webp' },
      character: {
        title: '苍穹居飞车棋士',
        subtitle: '冷峻凌厉 · 速攻派',
        badge: '居飛車',
        accent: '#e87461',
        greets: [
          '来了么。棋盘已经摆好，别让我等太久。',
          '飞车先手，步步紧逼——犹豫的那一瞬间，胜负就已经倾斜了。',
          '真正的高手不仅看眼前三手，更要算清对手持驹的每一条防线。',
          '复盘比盲目连战更有价值。输掉的棋谱，才是最好的老师。',
          '想要切磋的话，随时去「开始对局」。我会在这里看着你的表现。',
          '不需要多余的寒暄，用棋盘上的落子说话吧。',
        ],
        lines: {
          check: '王手。你已无路可退。',
          promote: '成！就此决出胜负。',
          win: '胜负已分，感谢指教。',
          lose: '……是我技不如人，下一次不会再输。',
          draw: '平局么。下次再分高下。',
        },
      },
    },
  ];

  const LEGACY_ID_MAP = { koharu: 'char_koharu', rin: 'char_rin' };
  const MODE_ORDER = ['full', 'quiet', 'classic'];
  const MODE_LABELS = {
    full: '完整演出',
    quiet: '仅角色',
    classic: '传统道场',
  };

  function normalizeChar(raw) {
    const ch = (raw && raw.character && typeof raw.character === 'object') ? raw.character : {};
    const portrait = (raw && raw.asset && raw.asset.value) || raw.portrait || '/img/anime/koharu.webp';
    const lines = Object.assign({
      check: '王手！',
      promote: '成駒！',
      win: '胜负已分，感谢指教！',
      lose: '承让了，下一局继续努力。',
      draw: '势均力敌的一局。',
    }, ch.lines || {});
    const greets = Array.isArray(ch.greets) && ch.greets.length
      ? ch.greets.slice()
      : [raw.desc || ('你好，我是' + (raw.name || '道场棋士') + '，请多指教！')];
    return {
      id: raw.id,
      name: raw.name || raw.id,
      desc: raw.desc || '',
      rarity: raw.rarity || 'R',
      price: raw.price === undefined ? null : raw.price,
      limited: !!raw.limited,
      unlock: raw.unlock || null,
      owned: !!raw.owned,
      locked: !!raw.locked,
      equipped: !!raw.equipped,
      portrait,
      title: ch.title || '天锻道场棋士',
      subtitle: ch.subtitle || raw.desc || '',
      badge: ch.badge || (raw.rarity || 'R'),
      accent: ch.accent || '#efc486',
      greets,
      lines,
    };
  }

  const rosterState = {
    loaded: false,
    loggedIn: false,
    wallet: { coin: 0 },
    equippedId: 'char_koharu',
    list: FALLBACK_LIST.map(normalizeChar),
  };

  let cutinTimer = 0;

  function normalizeId(id) {
    if (!id) return '';
    return LEGACY_ID_MAP[id] || String(id);
  }

  function accountToken() {
    try {
      const g = global.NAV && typeof global.NAV.getGuest === 'function' ? global.NAV.getGuest() : null;
      if (g && g.id && String(g.id).includes('.')) return String(g.id);
    } catch (_) { /* 忽略 */ }
    return null;
  }

  function authHeaders(extra) {
    const h = Object.assign({ Accept: 'application/json' }, extra || {});
    const tok = accountToken();
    if (tok) h['x-account-token'] = tok;
    return h;
  }

  function emitRoster() {
    try {
      global.dispatchEvent(new global.CustomEvent('tdshogi-characters', { detail: getRoster() }));
    } catch (_) { /* 老浏览器忽略 */ }
  }

  function isFeatureOn() {
    return !!(global.FEATURES && typeof global.FEATURES.isOn === 'function' && global.FEATURES.isOn('anime'));
  }

  function reducedMotion() {
    try {
      return !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_) {
      return false;
    }
  }

  function mode() {
    if (!isFeatureOn()) return 'classic';
    const m = global.Settings && typeof global.Settings.get === 'function'
      ? global.Settings.get('animeMode')
      : 'full';
    return MODE_ORDER.includes(m) ? m : 'full';
  }

  function isEnabled() {
    return mode() !== 'classic';
  }

  function allowCutin() {
    if (mode() !== 'full') return false;
    if (reducedMotion()) return false;
    if (global.Settings && global.Settings.get('animateMoves') === false) return false;
    return true;
  }

  function allList() {
    return rosterState.list.slice();
  }

  function ownedList() {
    return rosterState.list.filter((c) => c.owned);
  }

  function getRoster() {
    return {
      loaded: rosterState.loaded,
      loggedIn: rosterState.loggedIn,
      wallet: { coin: (rosterState.wallet && rosterState.wallet.coin) || 0 },
      equippedId: activeChar().id,
      characters: allList(),
    };
  }

  function getChar(id) {
    const nid = normalizeId(id);
    return rosterState.list.find((c) => c.id === nid) || rosterState.list[0];
  }

  function activeChar() {
    const owned = ownedList();
    // 已登录优先以服务端装备为准；游客/未同步前读取本地 Settings.animeChar
    const localPref = normalizeId(
      global.Settings && typeof global.Settings.get === 'function' ? global.Settings.get('animeChar') : '',
    );
    const preferred = rosterState.loggedIn && rosterState.equippedId
      ? normalizeId(rosterState.equippedId)
      : (localPref || normalizeId(rosterState.equippedId));
    const found = owned.find((c) => c.id === preferred);
    return found || owned[0] || rosterState.list[0];
  }

  function opponentChar(myId) {
    const base = normalizeId(myId) || activeChar().id;
    const owned = ownedList();
    const other = owned.find((c) => c.id !== base) || rosterState.list.find((c) => c.id !== base);
    return other || activeChar();
  }

  /** 从服务端拉取最新角色图鉴、持有态与钱包 */
  let rosterRequest = 0;
  async function syncRoster() {
    const request = ++rosterRequest;
    const identity = accountToken();
    try {
      const res = await fetch('/api/characters', { headers: authHeaders() });
      const data = await res.json().catch(() => null);
      if (request !== rosterRequest || identity !== accountToken()) return getRoster();
      if (res.ok && data && data.ok && Array.isArray(data.characters) && data.characters.length) {
        rosterState.loggedIn = !!data.loggedIn;
        rosterState.wallet = data.wallet || { coin: 0 };
        rosterState.equippedId = normalizeId(data.equippedId) || data.characters[0].id;
        rosterState.list = data.characters.map(normalizeChar);
        rosterState.loaded = true;
        emitRoster();
        return getRoster();
      }
    } catch (_) {
      // 离线/降级：保留本地默认小春/凛
    }
    rosterState.loaded = true;
    return getRoster();
  }

  /** 装备已持有角色（游客写本地，登录用户同步写服务端） */
  async function equipChar(charId) {
    const nid = normalizeId(charId);
    const target = rosterState.list.find((c) => c.id === nid);
    if (!target) return { ok: false, error: '角色不存在' };
    if (!target.owned) return { ok: false, error: '尚未持有该角色，请先购买解锁' };

    const tok = accountToken();
    if (tok) {
      try {
        const res = await fetch('/api/items/equip', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ slot: 'character', itemId: target.id }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          await syncRoster();
          return { ok: false, error: (data && data.error) || '装备角色失败' };
        }
      } catch (_) {
        return { ok: false, error: '网络异常，未能同步到服务器' };
      }
    }
    if (tok !== accountToken()) return { ok: false, error: '身份已切换' };
    rosterRequest += 1;
    rosterState.equippedId = target.id;
    rosterState.list = rosterState.list.map((c) => Object.assign({}, c, { equipped: c.id === target.id }));
    if (!tok && global.Settings) global.Settings.set('animeChar', target.id);
    emitRoster();
    return { ok: true, character: target };
  }

  /** 购买未持有的付费角色（需登录账号） */
  async function buyChar(charId) {
    const tok = accountToken();
    if (!tok) return { ok: false, code: 'AUTH_REQUIRED', error: '请先登录账号后再购买角色' };
    const nid = normalizeId(charId);
    try {
      const res = await fetch('/api/items/buy', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ itemId: nid }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return { ok: false, code: data && data.code, error: (data && data.error) || '购买失败' };
      }
      await syncRoster();
      return { ok: true, wallet: data.wallet };
    } catch (_) {
      return { ok: false, error: '网络异常，购买失败' };
    }
  }

  /** 使用兑换码解锁限定角色或领取铜币 */
  async function redeemCode(code) {
    const tok = accountToken();
    if (!tok) return { ok: false, code: 'AUTH_REQUIRED', error: '请先登录账号后再使用兑换码' };
    try {
      const res = await fetch('/api/items/redeem', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ code: String(code || '').trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return { ok: false, error: (data && data.error) || '兑换失败' };
      }
      await syncRoster();
      return { ok: true, wallet: data.wallet };
    } catch (_) {
      return { ok: false, error: '网络异常，兑换失败' };
    }
  }

  /** 在当前已持有角色之间轮换（大厅快捷切换按钮用） */
  function cycleChar() {
    const owned = ownedList();
    if (!owned.length) return activeChar();
    const cur = activeChar().id;
    const idx = owned.findIndex((c) => c.id === cur);
    const next = owned[(idx + 1) % owned.length];
    equipChar(next.id);
    return next;
  }

  function cycleMode() {
    const cur = mode();
    const next = MODE_ORDER[(MODE_ORDER.indexOf(cur) + 1) % MODE_ORDER.length];
    if (global.Settings && typeof global.Settings.set === 'function') {
      global.Settings.set('animeMode', next);
    }
    return next;
  }

  function pickGreet(charId, prevIndex) {
    const c = getChar(charId);
    const list = c.greets || [];
    if (!list.length) return { index: 0, text: '' };
    if (list.length === 1) return { index: 0, text: list[0] };
    let idx = Math.floor(Math.random() * list.length);
    if (idx === prevIndex) idx = (idx + 1) % list.length;
    return { index: idx, text: list[idx] };
  }

  /** 为对局座位返回默认角色立绘 spec（若玩家未在商城装备自定义立绘时兜底） */
  function defaultSpriteFor(seat, mySeat) {
    if (!isEnabled()) return null;
    const mine = activeChar();
    const opp = opponentChar(mine.id);
    const ch = (mySeat === 'w')
      ? (seat === 'w' ? mine : opp)
      : (seat === 'b' ? mine : opp);
    return { kind: 'image', value: ch.portrait };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function ensureCutinEl() {
    let el = document.getElementById('animeCutin');
    if (!el) {
      el = document.createElement('div');
      el.id = 'animeCutin';
      el.className = 'anime-cutin';
      el.setAttribute('aria-hidden', 'true');
      document.body.appendChild(el);
    }
    return el;
  }

  /**
   * 播放高光 Cut-in 横幅演出（不阻塞点击与键盘输入）。
   * @param {{ type:'check'|'promote'|'win'|'lose'|'draw', charId?:string, title?:string, sub?:string }} opts
   */
  function showCutin(opts) {
    if (!allowCutin()) return false;
    const o = opts || {};
    const type = o.type || 'check';
    const ch = getChar(o.charId || activeChar().id);
    const defaultTitle = {
      check: '王手！',
      promote: '成駒！',
      win: '勝利',
      lose: '敗北',
      draw: '和棋',
    }[type] || '王手！';
    const title = o.title || defaultTitle;
    const sub = o.sub || (ch.lines && ch.lines[type]) || '';

    const el = ensureCutinEl();
    if (cutinTimer) {
      clearTimeout(cutinTimer);
      cutinTimer = 0;
    }
    el.className = 'anime-cutin';
    el.innerHTML = ''
      + '<div class="anime-cutin-band">'
      + '  <div class="anime-cutin-glow"></div>'
      + '  <div class="anime-cutin-portrait"><img src="' + escapeHtml(ch.portrait) + '" alt=""></div>'
      + '  <div class="anime-cutin-copy">'
      + '    <span class="anime-cutin-char">' + escapeHtml(ch.name) + ' · ' + escapeHtml(ch.badge) + '</span>'
      + '    <strong class="anime-cutin-title">' + escapeHtml(title) + '</strong>'
      + (sub ? '<span class="anime-cutin-sub">' + escapeHtml(sub) + '</span>' : '')
      + '  </div>'
      + '</div>';
    void el.offsetWidth;
    el.classList.add('is-active', 'anime-cutin--' + type);
    el.style.setProperty('--cutin-accent', ch.accent);

    const dur = (type === 'win' || type === 'lose' || type === 'draw') ? 1450 : 920;
    cutinTimer = setTimeout(() => {
      el.classList.remove('is-active');
      cutinTimer = 0;
    }, dur);
    return true;
  }

  function hideCutin() {
    if (cutinTimer) {
      clearTimeout(cutinTimer);
      cutinTimer = 0;
    }
    const el = document.getElementById('animeCutin');
    if (el) el.classList.remove('is-active');
  }

  function isPromoteUsi(usi) {
    return typeof usi === 'string' && usi.endsWith('+');
  }

  // 启动时异步拉取一次角色目录与持有态
  if (typeof fetch === 'function') syncRoster();

  global.Anime = {
    MODE_ORDER,
    MODE_LABELS,
    isFeatureOn,
    mode,
    isEnabled,
    allowCutin,
    allList,
    ownedList,
    getRoster,
    getChar,
    activeChar,
    opponentChar,
    syncRoster,
    equipChar,
    buyChar,
    redeemCode,
    cycleChar,
    cycleMode,
    pickGreet,
    defaultSpriteFor,
    showCutin,
    hideCutin,
    isPromoteUsi,
  };
})(window);
