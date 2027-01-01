'use strict';

/**
 * 个人页 / 装扮异步生命周期回归（无服务器、无浏览器）：
 * 用最小 DOM + 可控的 ApiUtils / fetch 在 vm 中加载前端脚本，
 * 手动控制异步响应顺序，验证旧身份、旧挂载、旧快照、延迟确认不会覆盖当前界面或跨账号提交。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const PROFILE_ITEMS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'profile-items.js'), 'utf8');
const PROFILE_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'profile.js'), 'utf8');
const SOUND_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'sound.js'), 'utf8');

const isLoggedIn = (id) => typeof id === 'string' && id.includes('.');
const flush = () => new Promise((resolve) => setImmediate(resolve));

const ACCOUNT_A = 'acctA.token.sig';
const ACCOUNT_B = 'acctB.token.sig';
const GUEST_ID = '0123456789abcdef01234567';

const CATALOG = [
  { id: 'char_rin', type: 'character', name: '雾岛凛', desc: '角色', rarity: 'N', price: null, equipSlot: 'character', asset: { kind: 'image', value: '/img/anime/rin.webp' } },
  { id: 'char_kaede', type: 'character', name: '枫', desc: '角色', rarity: 'R', price: 300, equipSlot: 'character', asset: { kind: 'image', value: '/img/anime/kaede.webp' } },
  { id: 'board_kaya', type: 'board', name: '榧木棋盘', desc: '棋盘', rarity: 'N', price: null, skin: 'kaya', equipSlot: 'board', asset: { kind: 'glyph', value: 'kaya' } },
  { id: 'board_sumi', type: 'board', name: '墨染棋盘', desc: '棋盘', rarity: 'N', price: null, skin: 'sumi', equipSlot: 'board', asset: { kind: 'glyph', value: 'sumi' } },
  { id: 'pieces_ryoko', type: 'pieces', name: '龙虎棋子', desc: '棋子', rarity: 'N', price: null, skin: 'ryoko', equipSlot: 'pieces', asset: { kind: 'image', value: '/pieces/ryoko.png' } },
  { id: 'namecard_evening', type: 'namecard', name: '暮色名片', desc: '名片', rarity: 'N', price: null, equipSlot: 'namecard', asset: { kind: 'image', value: '/img/evening.webp' } },
  { id: 'namecard_hero', type: 'namecard', name: '英雄名片', desc: '名片', rarity: 'N', price: null, equipSlot: 'namecard', asset: { kind: 'image', value: '/img/hero-shogi.jpg' } },
  { id: 'bgm_menu', type: 'bgm', name: '菜单曲', desc: 'BGM', rarity: 'N', price: null, role: 'menu', equipSlot: 'bgm-menu', asset: { kind: 'audio', value: '/music/menu.mp3' } },
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    _map: map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

function makeElement(extra) {
  const attrs = new Map();
  const props = new Map();
  const classes = new Set();
  const listeners = {};
  return Object.assign({
    _attrs: attrs,
    _props: props,
    _classes: classes,
    _listeners: listeners,
    textContent: '',
    innerHTML: '',
    value: '',
    parentNode: { insertBefore() {}, appendChild() {} },
    style: {
      display: '',
      cssText: '',
      setProperty(k, v) { props.set(k, v); },
      removeProperty(k) { props.delete(k); },
      getPropertyValue(k) { return props.get(k) || ''; },
    },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
      toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeEventListener(ev, fn) { const a = listeners[ev] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    dispatch(ev, event) { (listeners[ev] || []).slice().forEach((fn) => fn(event)); },
  }, extra || {});
}

function snapshot(over) {
  const o = over || {};
  return {
    ok: true,
    wallet: o.wallet || { coin: 500 },
    owned: o.owned || ['board_kaya', 'pieces_ryoko', 'namecard_evening'],
    equipped: o.equipped || { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' },
    catalog: o.catalog || CATALOG,
  };
}

/**
 * 建立个人页 VM 环境。ApiUtils 与 fetch 的每个请求都进入可控队列，
 * 由测试决定响应顺序；身份通过 env.guest / localStorage 同步模拟。
 */
function createEnv(options) {
  const opts = options || {};
  const elements = new Map();
  for (const id of ['itemsCard', 'itemsGuest', 'itemsBody', 'itemsMsg', 'itemsCoin', 'itemsSlots', 'itemsShopGrid', 'itemsCatTabs', 'itemsCode', 'btnRedeem', 'itemsSearch', 'profileHead']) {
    const el = makeElement();
    if (id === 'profileHead') {
      // 名片背景用的 head 已具备 classList/style/attrs；保留指向便于断言
      el.id = 'profileHead';
    }
    elements.set(id, el);
  }

  const rootAttrs = new Map();
  const rootStyle = new Map();
  const root = {
    _attrs: rootAttrs,
    _style: rootStyle,
    style: {
      setProperty(k, v) { rootStyle.set(k, v); },
      removeProperty(k) { rootStyle.delete(k); },
      getPropertyValue(k) { return rootStyle.get(k) || ''; },
    },
    setAttribute(k, v) { rootAttrs.set(k, String(v)); },
    removeAttribute(k) { rootAttrs.delete(k); },
    getAttribute(k) { return rootAttrs.has(k) ? rootAttrs.get(k) : null; },
  };
  const dispatched = [];
  const container = {
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  const doc = {
    documentElement: root,
    head: null,
    readyState: opts.autoBoot ? 'complete' : 'loading',
    _domListeners: {},
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return makeElement({ tagName: tag }); },
    querySelector() { return null; },
    addEventListener(ev, fn) { (this._domListeners[ev] = this._domListeners[ev] || []).push(fn); },
    dispatchEvent(ev) { dispatched.push(ev && ev.type); return true; },
  };

  const localStorage = makeStorage(opts.localStorage || {});
  const sessionStorage = makeStorage({});
  const identity = { guest: opts.guest || { id: GUEST_ID, name: '访客' } };
  const toasts = [];
  const notes = [];
  const apiCalls = [];
  const fetchCalls = [];

  const api = {
    get(pathname, optionsArg) {
      const d = deferred();
      const call = { kind: 'get', path: pathname, options: optionsArg, d };
      apiCalls.push(call);
      return d.promise;
    },
    post(pathname, body) {
      const d = deferred();
      const call = { kind: 'post', path: pathname, body, d };
      apiCalls.push(call);
      return d.promise;
    },
  };

  const sound = {
    calls: [],
    setBoardSkin(v) { this.calls.push(['setBoardSkin', v]); },
    setByoyomiVariant(v) { this.calls.push(['setByoyomiVariant', v]); },
    stopBgmPreview() { this.calls.push(['stopBgmPreview']); },
    playBgmPreview() { return false; },
    initFromServer() { this.calls.push(['initFromServer']); },
  };
  const anime = {
    syncCount: 0,
    syncRoster() { this.syncCount += 1; return Promise.resolve(); },
  };

  const fetch = (url, initArg) => {
    const d = deferred();
    const call = { url, init: initArg || {}, d };
    fetchCalls.push(call);
    return d.promise;
  };

  class CustomEventStub {
    constructor(type, init) { this.type = type; this.detail = init && init.detail; }
  }

  const win = {
    document: doc,
    localStorage,
    sessionStorage,
    location: { search: '', hash: '', pathname: '/profile', origin: 'http://127.0.0.1' },
    navigator: { onLine: true },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    fetch,
    ApiUtils: api,
    Sound: sound,
    Anime: anime,
    ProfileItems: null,
    NAV: {
      getGuest() { return identity.guest; },
      saveGuest(g) { identity.guest = g; localStorage.setItem('tdshogi_guest', JSON.stringify(g)); },
      refreshBadge() {},
    },
    Router: { reload() {} },
    API: {
      connected: true,
      on() { return () => {}; },
      send() {},
      reconnectAs() {},
    },
    Views: {},
    FEATURES: null,
    CustomEvent: CustomEventStub,
    Audio: class FakeAudio {
      constructor(url) { this.url = url; this.paused = true; }
      play() { this.paused = false; return Promise.resolve(); }
      pause() { this.paused = true; }
    },
    confirm() { return true; },
    scrollTo() {},
    requestAnimationFrame(fn) { fn(); },
  };
  win.window = win;

  // profile.js 里既有 global.X，也有裸 localStorage / location / window
  const context = vm.createContext({
    window: win,
    document: doc,
    localStorage,
    sessionStorage,
    location: win.location,
    navigator: win.navigator,
    fetch,
    CustomEvent: CustomEventStub,
    URLSearchParams,
    JSON,
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    confirm: win.confirm,
    Date,
    Math,
  });

  vm.runInContext(PROFILE_ITEMS_SRC, context, { filename: 'profile-items.js' });

  const env = {
    win,
    context,
    doc,
    elements,
    root,
    container,
    localStorage,
    sessionStorage,
    identity,
    api,
    apiCalls,
    fetchCalls,
    sound,
    anime,
    toasts,
    notes,
    dispatched,
    isSelf: opts.isSelf,
    get guest() { return identity.guest; },
    set guest(v) { identity.guest = v; },
  };
  return env;
}

function setIdentity(env, guest) {
  env.identity.guest = guest;
  env.localStorage.setItem('tdshogi_guest', JSON.stringify(guest));
}

function makeCtx(env, td) {
  const $ = (id) => env.elements.get(id) || null;
  return {
    $,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    sessionToken: () => (isLoggedIn(env.identity.guest.id) ? env.identity.guest.id : env.localStorage.getItem('tdshogi_session_token')),
    toast: (msg) => env.toasts.push(msg),
    container: env.container,
    td,
    on: (el, ev, fn) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      td.push(() => el.removeEventListener(ev, fn));
    },
    isLoggedIn,
    get guest() { return env.identity.guest; },
    get isSelf() { return env.isSelf !== undefined ? env.isSelf : true; },
  };
}

function mountItems(env) {
  const td = [];
  const ctx = makeCtx(env, td);
  const handle = env.win.ProfileItems.init(ctx);
  handle.initItemsCard();
  return {
    td,
    ctx,
    handle,
    unmount() {
      td.slice().forEach((fn) => { try { fn(); } catch (_) {} });
      td.length = 0;
    },
  };
}

function resolveSnap(call, data) {
  call.d.resolve(data || snapshot());
}

function resolveOk(call, value) {
  call.d.resolve(Object.assign({ ok: true }, value || {}));
}

function resolveFetch(call, appearance) {
  call.d.resolve({
    ok: true,
    json: () => Promise.resolve({ ok: true, appearance: appearance || null }),
  });
}

function resolveBgm(call, roles, appearance) {
  call.d.resolve({
    ok: true,
    json: () => Promise.resolve({
      ok: true,
      roles: roles || {},
      appearance: appearance || null,
    }),
  });
}

function loadSound(env) {
  vm.runInContext(SOUND_SRC, env.context, { filename: 'sound.js' });
  return env.win.Sound;
}

function profilePayload(over) {
  const o = over || {};
  return {
    profile: Object.assign({
      rating: 1500, level: 1, exp: 0, games: 0, wins: 0, losses: 0, draws: 0,
      points: 0, history: [], categories: {},
    }, o.profile || {}),
    records: o.records || [],
    honors: o.honors || { stats: {}, items: [] },
    namecard: o.namecard === undefined ? null : o.namecard,
    name: o.name || '',
    avatar: o.avatar === undefined ? null : o.avatar,
  };
}

function accountPayload(over) {
  const o = over || {};
  return {
    account: {
      profile: { phone: o.phone || '', style: o.style || '不设定' },
      email: o.email || '',
      emailVerified: false,
      createdAt: 1700000000000,
    },
  };
}

function setupProfileView(env) {
  const getEl = (id) => {
    if (!env.elements.has(id)) env.elements.set(id, makeElement({ id }));
    return env.elements.get(id);
  };
  env.alerts = [];
  env.win.UI = {
    $: getEl,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    toast: (msg) => env.toasts.push(msg),
    alert: (title, msg) => env.alerts.push([title, msg]),
    setAvatarContent(el, avatar, name) { el.textContent = avatar || name || ''; },
  };
  env.win.I18N = {
    t: (s) => s,
    fmtDate: (v) => String(v || ''),
    fmt: (v) => String(v || ''),
  };
  vm.runInContext(PROFILE_SRC, env.context, { filename: 'profile.js' });
  return env.win.Views.profile;
}

function mountProfile(env, params) {
  const view = env.win.Views.profile;
  view.mount(env.container, params || {});
  return view;
}

function getsByPath(env, prefix) {
  return env.apiCalls.filter((c) => c.kind === 'get' && c.path.startsWith(prefix));
}

function lastGetByPath(env, prefix) {
  return getsByPath(env, prefix).pop();
}

function fireGrid(env, attrs) {
  const grid = env.elements.get('itemsShopGrid');
  const target = {
    closest(sel) {
      const m = /^\[([^\]]+)\]$/.exec(sel);
      if (!m) return null;
      return Object.prototype.hasOwnProperty.call(attrs, m[1])
        ? { getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null) }
        : null;
    },
  };
  grid.dispatch('click', { target });
}

function fireSlots(env, attrs) {
  const slots = env.elements.get('itemsSlots');
  const target = {
    closest(sel) {
      const m = /^\[([^\]]+)\]$/.exec(sel);
      if (!m) return null;
      return Object.prototype.hasOwnProperty.call(attrs, m[1])
        ? { getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null) }
        : null;
    },
  };
  slots.dispatch('click', { target });
}

function fireRedeem(env) {
  env.elements.get('btnRedeem').dispatch('click', {});
}

function skinAttrs(env) {
  return {
    board: env.root._attrs.get('data-board-skin') || null,
    pieces: env.root._attrs.get('data-piece-skin') || null,
  };
}

function renderedCoin(env) {
  return String(env.elements.get('itemsCoin').textContent);
}

function itemsMsg(env) {
  const box = env.elements.get('itemsMsg');
  return { text: String(box.textContent || ''), className: box.className, display: box.style.display };
}

function lastGet(env) {
  return env.apiCalls.filter((c) => c.kind === 'get').pop();
}

function lastPost(env) {
  return env.apiCalls.filter((c) => c.kind === 'post').pop();
}

test('旧账号的延迟快照不能覆盖新账号的界面、钱包与皮肤', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  const getA = lastGet(env);
  assert.ok(getA, '登录账号挂载后应拉取快照');
  assert.strictEqual(getA.options.accountToken, ACCOUNT_A);

  // 当前标签换号并重挂当前页面
  first.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  const second = mountItems(env);
  const getB = lastGet(env);
  assert.notStrictEqual(getB, getA);
  assert.strictEqual(getB.options.accountToken, ACCOUNT_B);

  // 新账号快照先到
  resolveSnap(getB, snapshot({
    wallet: { coin: 880 },
    owned: ['board_sumi', 'namecard_hero'],
    equipped: { board: 'board_sumi', pieces: 'pieces_ryoko', namecard: 'namecard_hero' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '880');
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' });
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');

  // 旧账号响应晚到：不得改写当前账号任何状态
  resolveSnap(getA, snapshot({
    wallet: { coin: 100 },
    owned: ['board_kaya', 'namecard_evening', 'char_kaede'],
    equipped: { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '880', '旧快照不得覆盖新账号钱包');
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' }, '旧快照不得覆盖新账号皮肤');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")', '旧快照不得覆盖新账号名片');
  const gridHtml = env.elements.get('itemsShopGrid').innerHTML;
  assert.strictEqual(gridHtml.includes('data-buy="char_kaede"'), true, '新账号未拥有的付费角色仍应显示购买');
  assert.strictEqual(gridHtml.includes('data-equip="char_kaede"'), false, '旧账号的拥有态不应写进新账号');

  second.unmount();
});

test('旧挂载的换装确认不写新界面、不拿新账号令牌二次请求', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ equipped: { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' } }));
  await flush();

  // A 发起换装（POST 挂起）
  fireGrid(env, { 'data-equip': 'char_rin', 'data-slot': 'character' });
  const equipA = lastPost(env);
  assert.ok(equipA);
  assert.strictEqual(equipA.body.token, ACCOUNT_A);
  assert.strictEqual(equipA.body.slot, 'character');

  // 切到 B 并重挂
  first.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  const second = mountItems(env);
  const getB = lastGet(env);
  resolveSnap(getB, snapshot({
    wallet: { coin: 200 },
    owned: ['board_sumi'],
    equipped: { board: 'board_sumi', pieces: 'pieces_ryoko', namecard: 'namecard_hero' },
  }));
  await flush();
  const callsBefore = env.apiCalls.length;
  const toastsBefore = env.toasts.length;

  // A 的延迟成功确认到达
  resolveOk(equipA, { equipped: { board: 'board_sumi' } });
  await flush();

  assert.strictEqual(env.apiCalls.length, callsBefore, '旧挂载确认后不得再以新身份拉快照（跨账号请求）');
  assert.strictEqual(env.toasts.length, toastsBefore, '旧账号的确认 toast 不得出现在新账号页面');
  assert.strictEqual(env.anime.syncCount, 0, '旧换装确认不得触发新账号角色同步');
  assert.strictEqual(renderedCoin(env), '200');
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' });
  assert.strictEqual(itemsMsg(env).text, '');

  second.unmount();
});

test('旧挂载的失败确认不把错误提示写进新账号页面', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  resolveSnap(lastGet(env));
  await flush();

  fireGrid(env, { 'data-buy': 'board_sumi' });
  const buyA = lastPost(env);
  assert.strictEqual(buyA.body.token, ACCOUNT_A);

  first.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  const second = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 777 }, owned: [], equipped: {} }));
  await flush();

  buyA.d.reject(new Error('HTTP 401'));
  await flush();
  assert.strictEqual(itemsMsg(env).text, '', '旧账号的失败提示不得出现在新账号提示位');
  assert.strictEqual(itemsMsg(env).className, 'shop-msg');
  second.unmount();
});

test('同一挂载内乱序快照：后发起的快照先到后，旧快照不得覆盖', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot());
  await flush();

  // 换装 1：POST 成功 → 发起快照 1（挂起）
  fireGrid(env, { 'data-equip': 'board_sumi', 'data-slot': 'board' });
  const equip1 = lastPost(env);
  resolveOk(equip1);
  await flush();
  const snap1 = lastGet(env);
  assert.strictEqual(snap1.options.accountToken, ACCOUNT_A);

  // 换装 2：POST 成功 → 发起快照 2
  fireGrid(env, { 'data-equip': 'board_kaya', 'data-slot': 'board' });
  const equip2 = lastPost(env);
  assert.notStrictEqual(equip2, equip1);
  resolveOk(equip2);
  await flush();
  const snap2 = lastGet(env);
  assert.notStrictEqual(snap2, snap1);

  // 快照 2（新状态）先到
  resolveSnap(snap2, snapshot({
    wallet: { coin: 321 },
    owned: ['board_kaya', 'pieces_ryoko', 'namecard_evening'],
    equipped: { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '321');
  assert.deepStrictEqual(skinAttrs(env), { board: 'kaya', pieces: 'ryoko' });

  // 快照 1（旧状态）晚到，必须丢弃
  resolveSnap(snap1, snapshot({
    wallet: { coin: 111 },
    owned: ['board_sumi', 'pieces_ryoko', 'namecard_evening'],
    equipped: { board: 'board_sumi', pieces: 'pieces_ryoko', namecard: 'namecard_hero' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '321', '旧快照不得覆盖后发起的快照');
  assert.deepStrictEqual(skinAttrs(env), { board: 'kaya', pieces: 'ryoko' });
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');
  view.unmount();
});

test('延迟购买/兑换确认不覆盖新账号状态、不清空新输入、不弹旧 toast', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 500 }, owned: ['board_kaya'], equipped: { board: 'board_kaya' } }));
  await flush();

  fireGrid(env, { 'data-buy': 'board_sumi' });
  const buyA = lastPost(env);
  assert.strictEqual(buyA.path, '/api/items/buy');
  assert.strictEqual(buyA.body.token, ACCOUNT_A);

  env.elements.get('itemsCode').value = 'REDEEM-A';
  fireRedeem(env);
  const redeemA = lastPost(env);
  assert.strictEqual(redeemA.path, '/api/items/redeem');
  assert.strictEqual(redeemA.body.token, ACCOUNT_A);

  // 切到 B 并完成 B 的快照加载
  first.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  const second = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 900 }, owned: ['namecard_hero'], equipped: { namecard: 'namecard_hero' } }));
  await flush();
  env.elements.get('itemsCode').value = 'NEW-INPUT';
  const toastsBefore = env.toasts.length;

  // A 的延迟确认到达
  resolveOk(buyA, { wallet: { coin: 400 }, owned: ['board_sumi'] });
  resolveOk(redeemA, { wallet: { coin: 1200 }, owned: ['board_sumi', 'namecard_hero'] });
  await flush();

  assert.strictEqual(renderedCoin(env), '900', '旧账号购买/兑换不得改写新账号钱包');
  assert.strictEqual(env.elements.get('itemsCode').value, 'NEW-INPUT', '旧兑换确认不得清空新账号输入');
  assert.strictEqual(env.toasts.length, toastsBefore, '旧账号的确认 toast 不得出现在新账号页面');
  assert.strictEqual(itemsMsg(env).text, '');
  second.unmount();
});

test('延迟确认不覆盖同账号已应用的新快照', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 500 }, owned: [], equipped: {} }));
  await flush();

  // 购买请求挂起
  fireGrid(env, { 'data-buy': 'board_kaya' });
  const buy = lastPost(env);
  assert.strictEqual(buy.path, '/api/items/buy');

  // 购买挂起期间对另一项发起换装并拿到权威快照（已包含购买结果）
  fireGrid(env, { 'data-equip': 'pieces_ryoko', 'data-slot': 'pieces' });
  const equip = lastPost(env);
  assert.strictEqual(equip.path, '/api/items/equip');
  resolveOk(equip);
  await flush();
  const snap = lastGet(env);
  resolveSnap(snap, snapshot({
    wallet: { coin: 380 },
    owned: ['board_kaya', 'pieces_ryoko'],
    equipped: { pieces: 'pieces_ryoko' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '380');
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: 'ryoko' });

  // 旧的购买确认此刻才到达，不得把钱包/拥有态退回旧值
  resolveOk(buy, { wallet: { coin: 500 }, owned: ['board_kaya'] });
  await flush();
  assert.strictEqual(renderedCoin(env), '380', '迟到的购买确认不得覆盖更新的权威快照');
  assert.strictEqual(env.elements.get('itemsSlots').innerHTML.includes('龙虎棋子'), true);
  // 迟到确认触发一次新的权威快照合并（不是回写旧响应）
  const reconcile = lastGet(env);
  assert.notStrictEqual(reconcile, snap);
  resolveSnap(reconcile, snapshot({
    wallet: { coin: 380 },
    owned: ['board_kaya', 'pieces_ryoko', 'char_kaede'],
    equipped: { pieces: 'pieces_ryoko' },
  }));
  await flush();
  assert.strictEqual(renderedCoin(env), '380');
  const gridHtml = env.elements.get('itemsShopGrid').innerHTML;
  assert.strictEqual(gridHtml.includes('data-equip="char_kaede"'), true);
  assert.strictEqual(gridHtml.includes('data-buy="char_kaede"'), false);
  view.unmount();
});

test('游客回退：不请求接口、清掉旧账号皮肤与名片，旧账号快照晚到也不恢复', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  const getA = lastGet(env);
  const callsAfterMount = env.apiCalls.length;
  first.unmount();

  // 切为游客并挂载（登出/换号后重挂）
  setIdentity(env, { id: GUEST_ID, name: '游客' });
  const guestView = mountItems(env);
  assert.strictEqual(env.elements.get('itemsGuest').style.display, 'block');
  assert.strictEqual(env.elements.get('itemsBody').style.display, 'none');
  assert.strictEqual(env.apiCalls.length, callsAfterMount, '游客分支不得发任何接口请求');
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: null });
  assert.strictEqual(env.elements.get('profileHead')._props.has('--namecard-bg'), false);

  // 旧账号快照此刻才返回，不得恢复任何旧皮肤/名片
  resolveSnap(getA, snapshot({ equipped: { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' } }));
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: null });
  assert.strictEqual(env.elements.get('profileHead')._props.has('--namecard-bg'), false);
  assert.strictEqual(env.apiCalls.length, callsAfterMount);
  guestView.unmount();
});

test('正常换装与卸下：携带当前令牌提交并重拉快照、应用外观和提示', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ equipped: { board: 'board_kaya', pieces: 'pieces_ryoko', namecard: 'namecard_evening' } }));
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: 'kaya', pieces: 'ryoko' });
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/ryoko.png');
  assert.strictEqual(env.dispatched.includes('tdshogi-appearance'), true);

  fireGrid(env, { 'data-equip': 'board_sumi', 'data-slot': 'board' });
  const equip = lastPost(env);
  assert.strictEqual(equip.path, '/api/items/equip');
  assert.strictEqual(equip.body.token, ACCOUNT_A);
  assert.strictEqual(equip.body.slot, 'board');
  assert.strictEqual(equip.body.itemId, 'board_sumi');
  resolveOk(equip);
  await flush();
  const reload = lastGet(env);
  assert.notStrictEqual(reload, equip);
  resolveSnap(reload, snapshot({
    owned: ['board_kaya', 'board_sumi', 'pieces_ryoko', 'namecard_evening'],
    equipped: { board: 'board_sumi', pieces: 'pieces_ryoko', namecard: 'namecard_evening' },
  }));
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' });
  assert.strictEqual(env.elements.get('itemsSlots').innerHTML.includes('墨染棋盘'), true);
  assert.strictEqual(env.toasts[env.toasts.length - 1], '已更新装备');
  assert.strictEqual(env.sound.calls.some((c) => c[0] === 'setBoardSkin' && c[1] === null), true);

  // 卸下棋盘
  fireSlots(env, { 'data-unequip': 'board' });
  const unequip = lastPost(env);
  assert.strictEqual(unequip.body.token, ACCOUNT_A);
  assert.strictEqual(unequip.body.slot, 'board');
  assert.strictEqual(unequip.body.itemId, null);
  resolveOk(unequip);
  await flush();
  const reload2 = lastGet(env);
  resolveSnap(reload2, snapshot({
    owned: ['board_kaya', 'board_sumi', 'pieces_ryoko', 'namecard_evening'],
    equipped: { board: null, pieces: 'pieces_ryoko', namecard: 'namecard_evening' },
  }));
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: 'ryoko' });
  assert.strictEqual(env.toasts[env.toasts.length - 1], '已卸下装扮');
  view.unmount();
});

test('跨页皮肤刷新：旧身份的兜底外观响应不覆盖新身份或更新的快照', async () => {
  // 自动 boot：脚本加载即按 localStorage 当前身份拉取兜底外观
  const env = createEnv({
    guest: { id: ACCOUNT_A, name: 'A' },
    localStorage: { tdshogi_guest: JSON.stringify({ id: ACCOUNT_A, name: 'A' }) },
    autoBoot: true,
  });
  const bootA = env.fetchCalls[0];
  assert.ok(bootA, '启动应兜底拉取外观');
  assert.strictEqual(bootA.init.headers['x-account-token'], ACCOUNT_A);

  // 同账号页面：快照先应用（新棋盘 sumi），旧兜底响应（kaya）晚到不得覆盖
  const view = mountItems(env);
  const itemsGet = lastGet(env);
  resolveSnap(itemsGet, snapshot({
    equipped: { board: 'board_sumi', pieces: 'pieces_ryoko', namecard: 'namecard_hero' },
  }));
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' });

  resolveFetch(bootA, { atlas: '/pieces/ryoko.png', pieceSkin: 'kaya', board: null, boardSkin: 'kaya', byoyomi: null });
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'ryoko' }, '旧兜底外观响应不得覆盖更新的快照');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');
  view.unmount();

  // 切号：立即清空，只接受当前身份的兜底响应
  const P = env.win.ProfileItems;
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  P.refreshSkinAppearance();
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: null }, '切号瞬间先清旧皮肤');
  assert.strictEqual(env.elements.get('profileHead')._props.has('--namecard-bg'), false);
  const fetchB = env.fetchCalls[env.fetchCalls.length - 1];
  assert.strictEqual(fetchB.init.headers['x-account-token'], ACCOUNT_B);

  // 旧身份的响应更早到？已被代次过滤；当前身份响应正常生效
  resolveFetch(fetchB, { atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: null, boardSkin: 'sumi', byoyomi: null });
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: 'sumi', pieces: 'kinki' });

  // 登出：清空并保持清空
  setIdentity(env, { id: GUEST_ID, name: '游客' });
  P.refreshSkinAppearance();
  const fetchGuest = env.fetchCalls[env.fetchCalls.length - 1];
  assert.strictEqual(fetchGuest.init.headers['x-account-token'], undefined);
  resolveFetch(fetchGuest, { atlas: null, pieceSkin: null, board: null, boardSkin: null, byoyomi: null });
  await flush();
  assert.deepStrictEqual(skinAttrs(env), { board: null, pieces: null });
});

test('加载失败提示只展示给当前挂载；旧挂载失败不污染新挂载', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const first = mountItems(env);
  const getA = lastGet(env);

  // 当前挂载真实失败：401 可见提示（保留既有行为）
  // 先切号并挂载新页面，再让旧请求失败
  first.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  const second = mountItems(env);
  const getB = lastGet(env);
  getA.d.reject(new Error('HTTP 401'));
  await flush();
  assert.strictEqual(itemsMsg(env).text, '', '旧挂载的 401 不应显示在新账号页面');

  // 当前账号失败才有可见提示
  getB.d.reject(new Error('HTTP 401'));
  await flush();
  assert.match(itemsMsg(env).text, /登录状态已失效/);
  second.unmount();
});

test('不同操作的迟到确认仍同步角色/BGM，且旧快照不覆盖最新快照', async () => {
  // 角色：先装备角色、再购买；购买先完成，角色确认后到仍必须同步角色
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 500 }, owned: [], equipped: {} }));
  await flush();

  fireGrid(env, { 'data-equip': 'char_rin', 'data-slot': 'character' });
  const equip = lastPost(env);
  assert.strictEqual(equip.path, '/api/items/equip');
  fireGrid(env, { 'data-buy': 'char_kaede' });
  const buy = lastPost(env);
  assert.strictEqual(buy.path, '/api/items/buy');
  assert.strictEqual(buy.body.token, ACCOUNT_A);

  // 购买先确认 → 乐观刷新并触发权威快照 #1
  resolveOk(buy, { wallet: { coin: 200 }, owned: ['char_kaede'] });
  await flush();
  const buySnap = lastGet(env);
  assert.strictEqual(renderedCoin(env), '200');
  assert.strictEqual(env.toasts.includes('已购买「枫」'), true);

  // 角色装备确认后到 → 触发更新的权威快照 #2
  resolveOk(equip, { equipped: { character: 'char_rin' } });
  await flush();
  const equipSnap = lastGet(env);
  assert.notStrictEqual(equipSnap, buySnap);

  // 新快照 #2 先到：角色同步不得因购买先完成而丢失
  resolveSnap(equipSnap, snapshot({
    wallet: { coin: 200 }, owned: ['char_kaede'], equipped: { character: 'char_rin' },
  }));
  await flush();
  assert.strictEqual(env.anime.syncCount, 1, '迟到的角色换装确认仍必须同步角色');
  assert.strictEqual(env.elements.get('itemsSlots').innerHTML.includes('雾岛凛'), true);
  assert.strictEqual(env.toasts.includes('已更新装备'), true);

  // 旧快照 #1 晚到不得覆盖装备结果
  resolveSnap(buySnap, snapshot({ wallet: { coin: 200 }, owned: ['char_kaede'], equipped: { character: null } }));
  await flush();
  assert.strictEqual(env.elements.get('itemsSlots').innerHTML.includes('雾岛凛'), true);
  view.unmount();

  // BGM：同理，迟到的 BGM 换装确认必须重拉 BGM 三轨
  const env2 = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env2, { id: ACCOUNT_A, name: 'A' });
  const view2 = mountItems(env2);
  resolveSnap(lastGet(env2), snapshot({ wallet: { coin: 500 }, owned: [], equipped: {} }));
  await flush();

  fireGrid(env2, { 'data-equip': 'bgm_menu', 'data-slot': 'bgm-menu' });
  const equipBgm = lastPost(env2);
  assert.strictEqual(equipBgm.body.slot, 'bgm-menu');
  fireGrid(env2, { 'data-buy': 'char_kaede' });
  const buy2 = lastPost(env2);
  resolveOk(buy2, { wallet: { coin: 200 }, owned: ['char_kaede'] });
  await flush();
  const buySnap2 = lastGet(env2);

  resolveOk(equipBgm, { equipped: { 'bgm-menu': 'bgm_menu' } });
  await flush();
  const equipSnap2 = lastGet(env2);
  assert.notStrictEqual(equipSnap2, buySnap2);
  resolveSnap(equipSnap2, snapshot({
    wallet: { coin: 200 }, owned: ['char_kaede'], equipped: { 'bgm-menu': 'bgm_menu' },
  }));
  await flush();
  assert.strictEqual(env2.sound.calls.some((c) => c[0] === 'initFromServer'), true, '迟到的 BGM 换装确认仍必须重拉 BGM');
  assert.strictEqual(env2.elements.get('itemsSlots').innerHTML.includes('菜单曲'), true);

  resolveSnap(buySnap2, snapshot({ wallet: { coin: 200 }, owned: ['char_kaede'], equipped: { 'bgm-menu': null } }));
  await flush();
  assert.strictEqual(env2.elements.get('itemsSlots').innerHTML.includes('菜单曲'), true);
  view2.unmount();
});

test('正常购买与兑换：响应后重拉权威快照并保留反馈', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ wallet: { coin: 500 }, owned: [], equipped: {} }));
  await flush();

  fireGrid(env, { 'data-buy': 'char_kaede' });
  const buy = lastPost(env);
  assert.strictEqual(buy.body.token, ACCOUNT_A);
  resolveOk(buy, { wallet: { coin: 200 }, owned: ['char_kaede'] });
  await flush();
  assert.strictEqual(renderedCoin(env), '200');
  const buySnap = lastGet(env);
  assert.notStrictEqual(buySnap, undefined);
  resolveSnap(buySnap, snapshot({ wallet: { coin: 200 }, owned: ['char_kaede'], equipped: {} }));
  await flush();
  assert.strictEqual(renderedCoin(env), '200');
  assert.strictEqual(env.elements.get('itemsShopGrid').innerHTML.includes('data-equip="char_kaede"'), true);
  assert.strictEqual(env.toasts.includes('已购买「枫」'), true);

  env.elements.get('itemsCode').value = 'CODE-OK';
  fireRedeem(env);
  const redeem = lastPost(env);
  assert.strictEqual(redeem.path, '/api/items/redeem');
  assert.strictEqual(redeem.body.code, 'CODE-OK');
  resolveOk(redeem, { wallet: { coin: 320 }, owned: ['char_kaede', 'board_sumi'] });
  await flush();
  assert.strictEqual(env.elements.get('itemsCode').value, '', '兑换成功应清掉本次输入');
  const redeemSnap = lastGet(env);
  resolveSnap(redeemSnap, snapshot({ wallet: { coin: 320 }, owned: ['char_kaede', 'board_sumi'], equipped: {} }));
  await flush();
  assert.strictEqual(renderedCoin(env), '320');
  assert.strictEqual(env.toasts.includes('兑换成功'), true);
  assert.strictEqual(itemsMsg(env).text, '兑换成功');
  view.unmount();
});

test('Sound.initFromServer：同账号旧兜底响应不覆盖新快照图集/棋盘纹理，但 BGM 三轨仍生效', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const S = loadSound(env);
  S.initFromServer();
  const oldInit = env.fetchCalls[env.fetchCalls.length - 1];
  assert.strictEqual(oldInit.url, '/api/items/bgm-roles');
  assert.strictEqual(oldInit.init.headers['x-account-token'], ACCOUNT_A);

  const view = mountItems(env);
  resolveSnap(lastGet(env), snapshot({ equipped: { board: 'board_kaya', pieces: 'pieces_ryoko' } }));
  await flush();
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/ryoko.png');
  assert.deepStrictEqual(skinAttrs(env), { board: 'kaya', pieces: 'ryoko' });

  // 旧请求晚到：BGM 三轨按当前身份更新，但旧图集/棋盘纹理不得覆盖新快照
  resolveBgm(oldInit, { menu: '/music/menu-new.mp3', game: null, endgame: null }, {
    atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: '/img/old-board.webp', boardSkin: 'kaya', byoyomi: null,
  });
  await flush();
  assert.strictEqual(S.getTracks().menu, '/music/menu-new.mp3', 'BGM 三轨仍应更新');
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/ryoko.png', '同账号旧响应不得把图集改回旧值');
  assert.strictEqual(env.root.style.getPropertyValue('--board-skin'), '', '旧棋盘纹理不得覆盖新快照的清除结果');
  assert.deepStrictEqual(skinAttrs(env), { board: 'kaya', pieces: 'ryoko' }, '旧响应的数据属性不得覆盖新快照');
  view.unmount();
});

test('Sound.initFromServer：切号后旧账号响应整包丢弃，当前与更新的请求才生效', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const S = loadSound(env);
  S.initFromServer();
  const reqA = env.fetchCalls[env.fetchCalls.length - 1];
  assert.strictEqual(reqA.init.headers['x-account-token'], ACCOUNT_A);

  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  S.initFromServer();
  const reqB = env.fetchCalls[env.fetchCalls.length - 1];
  assert.strictEqual(reqB.init.headers['x-account-token'], ACCOUNT_B);

  resolveBgm(reqB, { menu: '/music/b.mp3', game: null, endgame: null }, {
    atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: null, boardSkin: 'sumi', byoyomi: null,
  });
  await flush();
  assert.strictEqual(S.getTracks().menu, '/music/b.mp3');
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/kinki.png');

  // A 的延迟响应整包丢弃：既不写 BGM，也不写外观
  resolveBgm(reqA, { menu: '/music/a.mp3', game: '/music/a-game.mp3', endgame: null }, {
    atlas: '/pieces/ryoko.png', pieceSkin: 'ryoko', board: null, boardSkin: 'kaya', byoyomi: null,
  });
  await flush();
  assert.strictEqual(S.getTracks().menu, '/music/b.mp3');
  assert.strictEqual(S.getTracks().game, null);
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/kinki.png');

  // 同账号连续两次重拉：旧请求被新请求取代
  S.initFromServer();
  const reqOld = env.fetchCalls[env.fetchCalls.length - 1];
  S.initFromServer();
  const reqNew = env.fetchCalls[env.fetchCalls.length - 1];
  resolveBgm(reqNew, { menu: '/music/new.mp3', game: null, endgame: null }, {
    atlas: '/pieces/ryoko.png', pieceSkin: 'ryoko', board: null, boardSkin: 'kaya', byoyomi: null,
  });
  await flush();
  resolveBgm(reqOld, { menu: '/music/old.mp3', game: null, endgame: null }, {
    atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: null, boardSkin: 'sumi', byoyomi: null,
  });
  await flush();
  assert.strictEqual(S.getTracks().menu, '/music/new.mp3');
  assert.strictEqual(env.win.PIECE_ATLAS_DEFAULT, '/pieces/ryoko.png');
});

test('profile.js 旧挂载的资料/资料编辑响应不覆盖新挂载账号字段与名片', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = setupProfileView(env);
  mountProfile(env, {});
  const accountA = lastGetByPath(env, '/api/account/profile');
  const itemsA = lastGetByPath(env, '/api/items');
  const profileA = lastGetByPath(env, '/api/profile');
  assert.ok(accountA && itemsA && profileA, '本人挂载应发起资料、快照与个人资料请求');

  // 换号并重挂（等价于 applySession → 身份刷新 → Router.reload）
  view.unmount();
  setIdentity(env, { id: ACCOUNT_B, name: 'B' });
  mountProfile(env, {});
  const accountB = lastGetByPath(env, '/api/account/profile');
  const itemsB = lastGetByPath(env, '/api/items');
  const profileB = lastGetByPath(env, '/api/profile');
  assert.notStrictEqual(accountB, accountA);
  assert.notStrictEqual(itemsB, itemsA);
  assert.notStrictEqual(profileB, profileA);
  assert.strictEqual(profileB.path.includes('player=acctB'), true);

  resolveSnap(itemsB, snapshot({ equipped: { namecard: 'namecard_hero' } }));
  accountB.d.resolve(accountPayload({ phone: '13900000000', style: '力战型', email: 'b@example.com' }));
  await flush();
  profileB.d.resolve(profilePayload({ name: 'B棋士', profile: { rating: 1800 }, namecard: '/img/hero-shogi.jpg' }));
  await flush();
  assert.strictEqual(String(env.elements.get('pRating').textContent), '1800');
  assert.strictEqual(env.elements.get('pName').textContent, 'B');
  assert.strictEqual(env.elements.get('editPhone').value, '13900000000');
  assert.strictEqual(env.elements.get('editStyle').value, '力战型');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');

  // A 的延迟资料与账户响应：不得改写新挂载任何字段/名片
  accountA.d.resolve(accountPayload({ phone: '11111111111', style: '奇袭型', email: 'a@example.com' }));
  profileA.d.resolve(profilePayload({ name: 'A棋士', profile: { rating: 1111 }, namecard: '/img/evening.webp' }));
  await flush();
  assert.strictEqual(String(env.elements.get('pRating').textContent), '1800');
  assert.strictEqual(env.elements.get('pName').textContent, 'B');
  assert.strictEqual(env.elements.get('editPhone').value, '13900000000');
  assert.strictEqual(env.elements.get('editStyle').value, '力战型');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');
  view.unmount();
});

test('profile.js 他人视图：旧本人资料与 boot 兜底外观都不覆盖被查看者名片', async () => {
  const env = createEnv({
    guest: { id: ACCOUNT_A, name: 'A' },
    localStorage: { tdshogi_guest: JSON.stringify({ id: ACCOUNT_A, name: 'A' }) },
    autoBoot: true,
  });
  const bootA = env.fetchCalls[0];
  assert.ok(bootA, '启动兜底外观请求应存在');
  const view = setupProfileView(env);

  // 先发起本人视图资料请求（挂起），随后切到他人视图
  mountProfile(env, {});
  const selfProfile = lastGetByPath(env, '/api/profile');
  assert.ok(selfProfile);
  view.unmount();
  mountProfile(env, { player: 'otherAcct' });
  const otherProfile = lastGetByPath(env, '/api/profile');
  assert.notStrictEqual(otherProfile, selfProfile);
  assert.strictEqual(otherProfile.path.includes('player=otherAcct'), true);

  otherProfile.d.resolve(profilePayload({ name: '他人棋士', profile: { rating: 1700 }, namecard: '/img/evening.webp' }));
  await flush();
  assert.strictEqual(env.elements.get('pName').textContent, '他人棋士');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');

  // 旧本人资料晚到：不得改回本人名片/字段
  selfProfile.d.resolve(profilePayload({ name: '本人A', profile: { rating: 1111 }, namecard: '/img/hero-shogi.jpg' }));
  await flush();
  assert.strictEqual(env.elements.get('pName').textContent, '他人棋士');
  assert.strictEqual(String(env.elements.get('pRating').textContent), '1700');
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');

  // boot 兜底外观响应到达（只处理皮肤键）：不得清掉/覆盖他人名片
  resolveFetch(bootA, { atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: null, boardSkin: 'sumi', byoyomi: null });
  await flush();
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');
  assert.strictEqual(env.elements.get('profileHead')._classes.has('has-namecard'), true);
  assert.strictEqual(env.elements.get('pName').textContent, '他人棋士');
  view.unmount();
});

test('profile.js 本人最新换装的名片不被晚到的 loadProfile 旧资料覆盖', async () => {
  const env = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env, { id: ACCOUNT_A, name: 'A' });
  const view = setupProfileView(env);
  mountProfile(env, {});
  const itemsGet = lastGetByPath(env, '/api/items');
  const profileGet = lastGetByPath(env, '/api/profile');
  assert.ok(itemsGet && profileGet);

  // 初始装扮快照先应用（名片 evening）
  resolveSnap(itemsGet, snapshot({ equipped: { namecard: 'namecard_evening', pieces: 'pieces_ryoko' } }));
  await flush();
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');

  // 在装扮页换装名片为 hero：POST 成功 → 权威快照应用
  fireGrid(env, { 'data-equip': 'namecard_hero', 'data-slot': 'namecard' });
  const equip = lastPost(env);
  assert.strictEqual(equip.path, '/api/items/equip');
  resolveOk(equip, { equipped: { namecard: 'namecard_hero' } });
  await flush();
  const equipSnap = lastGetByPath(env, '/api/items');
  assert.notStrictEqual(equipSnap, itemsGet);
  resolveSnap(equipSnap, snapshot({ equipped: { namecard: 'namecard_hero', pieces: 'pieces_ryoko' } }));
  await flush();
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');

  // 初始 loadProfile 的旧资料此刻才返回（带旧名片 evening）：不得覆盖最新换装
  profileGet.d.resolve(profilePayload({ name: 'A', namecard: '/img/evening.webp' }));
  await flush();
  assert.strictEqual(env.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');
  view.unmount();

  // 兜底保留：初始资料先于装扮快照返回时，仍用资料名片显示；后续快照权威覆盖
  const env2 = createEnv({ guest: { id: ACCOUNT_A, name: 'A' } });
  setIdentity(env2, { id: ACCOUNT_A, name: 'A' });
  const view2 = setupProfileView(env2);
  mountProfile(env2, {});
  const itemsGet2 = lastGetByPath(env2, '/api/items');
  const profileGet2 = lastGetByPath(env2, '/api/profile');
  profileGet2.d.resolve(profilePayload({ name: 'A', namecard: '/img/evening.webp' }));
  await flush();
  assert.strictEqual(env2.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/evening.webp")');
  resolveSnap(itemsGet2, snapshot({ equipped: { namecard: 'namecard_hero' } }));
  await flush();
  assert.strictEqual(env2.elements.get('profileHead')._props.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');
  view2.unmount();
});
