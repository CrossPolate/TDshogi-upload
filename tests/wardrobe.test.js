'use strict';

/**
 * 装扮：内置角色 WebP 路径、免费棋盘/棋子皮肤、装备持久化与卸下、
 * appearance 皮肤键，以及 html data-board-skin / data-piece-skin 的写入约定。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { once } = require('events');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');
const { normalizeItem } = require('../src/items/catalog');

let server;
let base;
const ADMIN_PASS = 'TestAdminPass123';
const PIECE_SETS = {
  pieces_kinki: ['金棋楷书', 'kinki'],
  pieces_ryoko: ['绫子棋子', 'ryoko'],
  pieces_minase: ['水无濑·双字', 'minase'],
  pieces_kaisei: ['解星特明·单字', 'kaisei'],
  pieces_yuji: ['佑字肃·单字', 'yuji'],
};

test.before(async () => {
  server = await startServer({ ADMIN_PASSWORD: ADMIN_PASS, FEATURE_ANIME: '1' });
  base = `http://127.0.0.1:${server.port}`;
});
test.after(() => server.close());

async function register(username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'Zx9-kkqqw1' }),
  });
  return res.json();
}

async function adminLogin() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', data: {} }));
  ws.send(JSON.stringify({ type: 'admin_login', data: { password: ADMIN_PASS } }));
  for (let i = 0; i < 150; i += 1) {
    const m = inbox.find((x) => x.type === 'admin_logged_in');
    if (m) {
      ws.close();
      return m.data.token;
    }
    await sleep(20);
  }
  ws.close();
  throw new Error('管理员登录超时');
}

async function equip(token, slot, itemId) {
  const res = await fetch(`${base}/api/items/equip`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': token },
    body: JSON.stringify({ slot, itemId }),
  });
  return { status: res.status, body: await res.json() };
}

async function appearance(token) {
  const res = await fetch(`${base}/api/items/bgm-roles`, {
    headers: token ? { 'x-account-token': token } : {},
  });
  return (await res.json()).appearance;
}

test('内置角色立绘统一为透明 WebP：/img/anime/同名.webp', async () => {
  const data = await (await fetch(`${base}/api/characters`)).json();
  assert.strictEqual(data.ok, true);
  const expected = {
    char_koharu: '/img/anime/koharu.webp',
    char_rin: '/img/anime/rin.webp',
    char_shiratsuyu: '/img/anime/shiratsuyu.webp',
    char_kaede: '/img/anime/kaede.webp',
    char_suisen: '/img/anime/suisen.webp',
  };
  for (const [id, asset] of Object.entries(expected)) {
    const ch = data.characters.find((c) => c.id === id);
    assert.ok(ch, `应包含内置角色 ${id}`);
    assert.strictEqual(ch.asset.kind, 'image');
    assert.strictEqual(ch.asset.value, asset, `${id} 应使用 /img/anime/同名.webp`);
  }
});

test('目录内置棋盘/棋子免费皮肤，并带稳定 skin 键', async () => {
  const { catalog } = await (await fetch(`${base}/api/items/catalog`)).json();
  const expected = [
    ['board_kaya', 'board', 'kaya', 'glyph', 'kaya'],
    ['board_sumi', 'board', 'sumi', 'glyph', 'sumi'],
    ['pieces_kinki', 'pieces', 'kinki', 'image', '/pieces/kinki.png'],
    ['pieces_ryoko', 'pieces', 'ryoko', 'image', '/pieces/ryoko.png'],
  ];
  for (const [id, type, skin, kind, value] of expected) {
    const it = catalog.find((c) => c.id === id);
    assert.ok(it, `目录应包含 ${id}`);
    assert.strictEqual(it.type, type);
    assert.strictEqual(it.price, null, `${id} 应为免费`);
    assert.strictEqual(it.skin, skin);
    assert.strictEqual(it.equipSlot, type);
    assert.strictEqual(it.asset.kind, kind);
    assert.strictEqual(it.asset.value, value);
  }
  assert.strictEqual(catalog.filter((c) => c.type === 'board').length >= 2, true);
  assert.strictEqual(catalog.filter((c) => c.type === 'pieces').length >= 2, true);
});

test('内置五套棋子：保留原 ID 名称，新增三套免费且图集为真实 1024×512 PNG', async () => {
  const { catalog } = await (await fetch(`${base}/api/items/catalog`)).json();
  assert.deepStrictEqual(
    catalog.filter((c) => c.type === 'pieces').map((c) => c.id).sort(),
    Object.keys(PIECE_SETS).sort(),
    '棋子目录应恰为内置五套',
  );
  for (const [id, [name, skin]] of Object.entries(PIECE_SETS)) {
    const it = catalog.find((c) => c.id === id);
    assert.strictEqual(it.name, name, `${id} 名称`);
    assert.strictEqual(it.price, null, `${id} 应免费`);
    assert.strictEqual(it.skin, skin, `${id} skin 应与文件同 stem`);
    assert.deepStrictEqual([it.equipSlot, it.asset.kind, it.asset.value], ['pieces', 'image', `/pieces/${skin}.png`], `${id} 装备槽与图集`);
    const png = fs.readFileSync(path.join(__dirname, '..', 'public', 'pieces', `${skin}.png`));
    assert.strictEqual(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${skin}.png 应为真实 PNG`);
    assert.deepStrictEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 512], `${skin}.png 应为 1024×512（8 列 × 4 行）`);
  }
});

test('五套棋子均无需购买即可装备，appearance 输出对应皮肤键与图集', async () => {
  const user = await register('wardrobe_pieces');
  for (const [id, [, skin]] of Object.entries(PIECE_SETS)) {
    const eq = await equip(user.token, 'pieces', id);
    assert.strictEqual(eq.status, 200, `免费装备 ${id}：${JSON.stringify(eq.body)}`);
    const snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': user.token } })).json();
    assert.strictEqual(snap.equipped.pieces, id);
    const ap = await appearance(user.token);
    assert.strictEqual(ap.pieceSkin, skin);
    assert.strictEqual(ap.atlas, `/pieces/${skin}.png`);
  }
});

test('全部内置装扮免费：目录与我的装扮中均不标价、不锁定', async () => {
  const builtinIds = [
    'char_koharu', 'char_rin', 'char_shiratsuyu', 'char_kaede', 'char_suisen',
    'avatar_crane', 'avatar_maple',
    'board_kaya', 'board_sumi',
    'pieces_kinki', 'pieces_ryoko', 'pieces_minase', 'pieces_kaisei', 'pieces_yuji',
    'namecard_evening', 'namecard_hero',
  ];
  const { catalog } = await (await fetch(`${base}/api/items/catalog`)).json();
  const user = await register('wardrobe_free');
  assert.ok(user.token);
  const snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': user.token } })).json();
  for (const id of builtinIds) {
    const pub = catalog.find((c) => c.id === id);
    assert.ok(pub, `目录应包含内置 ${id}`);
    assert.strictEqual(pub.price, null, `${id} 应为免费`);
    const mine = snap.catalog.find((c) => c.id === id);
    assert.ok(mine, `我的装扮应包含内置 ${id}`);
    assert.strictEqual(mine.price, null, `${id} 应免费`);
    assert.strictEqual('locked' in mine, false, `${id} 不应标 locked`);
  }
  assert.strictEqual(snap.wallet.coin, 0);
});

test('后台覆盖内置棋盘时未带 skin 也沿用原键（避免 data-board-skin 退化导致 CSS 失配）', async () => {
  const adminToken = await adminLogin();
  const save = await fetch(`${base}/api/admin/items/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify({
      id: 'board_kaya', type: 'board', name: '榧木棋盘（改）', desc: '后台改价测试', rarity: 'N', price: 0,
      asset: { kind: 'glyph', value: 'kaya' },
    }),
  });
  assert.strictEqual(save.status, 200);
  let catalog = await (await fetch(`${base}/api/items/catalog`)).json();
  let kaya = catalog.catalog.find((c) => c.id === 'board_kaya');
  assert.strictEqual(kaya.skin, 'kaya');
  assert.strictEqual(kaya.price, null, '0 元覆盖仍归一为免费');

  // 删除外置覆盖后恢复内置定义（仍带 skin）
  const del = await fetch(`${base}/api/admin/items/catalog/${encodeURIComponent('board_kaya')}/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
  });
  assert.strictEqual(del.status, 200);
  catalog = await (await fetch(`${base}/api/items/catalog`)).json();
  kaya = catalog.catalog.find((c) => c.id === 'board_kaya');
  assert.strictEqual(kaya.skin, 'kaya');
  assert.strictEqual(kaya.name, '榧木棋盘');
});

test('免费棋盘/棋子可装备、保存、实时反映到 appearance，并可分别卸下', async () => {
  const user = await register('wardrobe_user');
  assert.ok(user.token);

  // 初始未装备：旧字段为 null，皮肤键为 null（前端据此移除 data-* 属性）
  assert.deepStrictEqual(await appearance(user.token), {
    atlas: null,
    pieceSkin: null,
    boardSkin: null,
    board: null,
    byoyomi: null,
    bgm: { menu: null, game: null, endgame: null },
  });

  // 装备：不需要先购买，免费项直接生效并落盘
  assert.strictEqual((await equip(user.token, 'board', 'board_kaya')).status, 200);
  assert.strictEqual((await equip(user.token, 'pieces', 'pieces_ryoko')).status, 200);
  let snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': user.token } })).json();
  assert.strictEqual(snap.equipped.board, 'board_kaya');
  assert.strictEqual(snap.equipped.pieces, 'pieces_ryoko');
  const ap1 = await appearance(user.token);
  assert.strictEqual(ap1.boardSkin, 'kaya');
  assert.strictEqual(ap1.pieceSkin, 'ryoko');
  assert.strictEqual(ap1.board, null, '内置 glyph 棋盘不输出图片 URL');
  assert.strictEqual(ap1.atlas, '/pieces/ryoko.png');

  // 换装：再次读取服务端（等价于刷新加载）应得到第二套皮肤键
  assert.strictEqual((await equip(user.token, 'board', 'board_sumi')).status, 200);
  assert.strictEqual((await equip(user.token, 'pieces', 'pieces_kinki')).status, 200);
  const ap2 = await appearance(user.token);
  assert.strictEqual(ap2.boardSkin, 'sumi');
  assert.strictEqual(ap2.pieceSkin, 'kinki');
  assert.strictEqual(ap2.atlas, '/pieces/kinki.png');

  // 卸下棋盘：只清棋盘键，棋子不受影响
  assert.strictEqual((await equip(user.token, 'board', null)).status, 200);
  const ap3 = await appearance(user.token);
  assert.strictEqual(ap3.boardSkin, null);
  assert.strictEqual(ap3.board, null);
  assert.strictEqual(ap3.pieceSkin, 'kinki');
  snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': user.token } })).json();
  assert.strictEqual(snap.equipped.board, null);
  assert.strictEqual(snap.equipped.pieces, 'pieces_kinki');

  // 卸下棋子：键与图集一并回到默认
  assert.strictEqual((await equip(user.token, 'pieces', null)).status, 200);
  const ap4 = await appearance(user.token);
  assert.strictEqual(ap4.pieceSkin, null);
  assert.strictEqual(ap4.atlas, null);
});

test('旧外置棋盘（image 素材、无 skin 字段）仍兼容：输出图片 URL 并按文件名推导键', async () => {
  const adminToken = await adminLogin();
  const addRes = await fetch(`${base}/api/admin/items/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify({
      id: 'legacy_board',
      type: 'board',
      name: '旧棋盘',
      desc: '旧版图片棋盘。',
      rarity: 'R',
      price: null,
      asset: { kind: 'image', value: '/img/kaya.webp' },
    }),
  });
  assert.strictEqual(addRes.status, 200);
  const user = await register('wardrobe_legacy');
  assert.strictEqual((await equip(user.token, 'board', 'legacy_board')).status, 200);
  const ap = await appearance(user.token);
  assert.strictEqual(ap.board, '/img/kaya.webp', '旧图片棋盘继续走 --board-skin URL');
  assert.strictEqual(ap.boardSkin, 'item-kaya', '缺 skin 字段时按素材文件名推导并加 item- 前缀，避免误命中内置 CSS');
});

test('normalizeItem 保留棋盘/棋子 skin、归一旧数据且不影响非视觉道具', () => {
  const skinned = normalizeItem({
    id: 'board_custom', type: 'board', price: null, skin: 'Kaya',
    asset: { kind: 'glyph', value: 'custom' },
  });
  assert.strictEqual(skinned.skin, 'kaya');

  const legacy = normalizeItem({
    id: 'board_old', type: 'board', price: 0,
    asset: { value: '/uploads/boards/old-wood.png' },
  });
  assert.strictEqual(legacy.price, null, '0 元旧数据仍归一为免费');
  assert.strictEqual(legacy.asset.kind, 'image');
  assert.strictEqual(legacy.skin, undefined, '缺 skin 不伪造，由服务端兜底推导');

  // 非视觉音频与旧 sprite 均不受 skin 逻辑影响
  const bgm = normalizeItem({
    id: 'bgm_old', type: 'bgm', price: null,
    asset: { kind: 'audio', value: '/music/old.mp3' },
  });
  assert.strictEqual(bgm.type, 'bgm');
  assert.strictEqual(bgm.role, 'game', '缺 role 的旧 BGM 仍兼容为开局曲');
  assert.strictEqual(bgm.skin, undefined);
  const byo = normalizeItem({
    id: 'byo_old', type: 'byoyomi', price: null,
    asset: { kind: 'audiopack', value: '/uploads/byoyomi/old.json' },
  });
  assert.strictEqual(byo.asset.kind, 'audiopack');
  const sprite = normalizeItem({
    id: 'sprite_old', type: 'sprite', price: null,
    asset: { kind: 'image', value: '/uploads/sprites/old.png' },
  });
  assert.strictEqual(sprite.type, 'sprite');
  assert.strictEqual(sprite.skin, undefined);
});

test('前端皮肤属性：写入合法键、卸下/非法值移除属性', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'profile-items.js'), 'utf8');
  const attrs = new Map();
  const root = {
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { attrs.delete(k); },
  };
  const headClasses = new Set();
  const headProps = new Map();
  const headAttrs = new Map();
  const head = {
    classList: {
      add: (c) => headClasses.add(c),
      remove: (c) => headClasses.delete(c),
      contains: (c) => headClasses.has(c),
    },
    style: {
      setProperty: (k, v) => headProps.set(k, v),
      removeProperty: (k) => headProps.delete(k),
    },
    setAttribute: (k, v) => headAttrs.set(k, v),
    removeAttribute: (k) => headAttrs.delete(k),
  };
  const win = {
    document: {
      documentElement: root,
      readyState: 'complete',
      getElementById: (id) => (id === 'profileHead' ? head : null),
    },
    localStorage: { getItem() { return null; } },
  };
  win.window = win;
  const context = vm.createContext({ window: win, document: win.document, JSON, console });
  vm.runInContext(source, context);
  const P = win.ProfileItems;
  assert.ok(P, 'profile-items.js 应导出 ProfileItems');

  P.applySkinAppearance({ boardSkin: 'kaya', board: null, pieceSkin: 'ryoko', atlas: '/pieces/ryoko.png' });
  assert.strictEqual(attrs.get('data-board-skin'), 'kaya');
  assert.strictEqual(attrs.get('data-piece-skin'), 'ryoko');

  // 换装：覆盖旧值
  P.applySkinAppearance({ boardSkin: 'SUMI', pieceSkin: 'kinki' });
  assert.strictEqual(attrs.get('data-board-skin'), 'sumi');
  assert.strictEqual(attrs.get('data-piece-skin'), 'kinki');

  // 卸下：null 必须移除属性（不留空串）
  P.applySkinAppearance({ boardSkin: null, pieceSkin: null });
  assert.strictEqual(attrs.has('data-board-skin'), false);
  assert.strictEqual(attrs.has('data-piece-skin'), false);

  // 非法键不写入，且会清掉之前的值
  P.applySkinAppearance({ boardSkin: 'kaya', pieceSkin: 'ryoko' });
  P.applySkinAppearance({ boardSkin: 'bad value!', pieceSkin: 'x'.repeat(40) });
  assert.strictEqual(attrs.has('data-board-skin'), false);
  assert.strictEqual(attrs.has('data-piece-skin'), false);

  // 快照目录项推导：优先 skin，旧数据按素材值兜底
  assert.strictEqual(P.itemSkinToken({ type: 'board', skin: 'sumi', asset: { kind: 'glyph', value: 'kaya' } }), 'sumi');
  assert.strictEqual(P.itemSkinToken({ type: 'pieces', asset: { kind: 'image', value: '/pieces/ryoko.png?v=2' } }), 'item-ryoko');
  assert.strictEqual(P.itemSkinToken({ type: 'board', asset: { kind: 'glyph', value: 'kaya' } }), 'item-kaya');
  assert.strictEqual(P.itemSkinToken({ type: 'avatar', asset: { kind: 'image', value: '/a.png' } }), '');
  assert.strictEqual(P.itemSkinToken(null), '');

  // 名片背景：站内 URL 写入 --namecard-bg + has-namecard；换装覆盖；卸下/非法 URL 清除
  P.writeNamecard('/img/evening.webp');
  assert.strictEqual(headClasses.has('has-namecard'), true);
  assert.strictEqual(headProps.get('--namecard-bg'), 'url("/img/evening.webp")');
  assert.strictEqual(headAttrs.get('data-namecard'), 'on');
  P.writeNamecard('/img/hero-shogi.jpg');
  assert.strictEqual(headProps.get('--namecard-bg'), 'url("/img/hero-shogi.jpg")');
  P.writeNamecard(null);
  assert.strictEqual(headClasses.has('has-namecard'), false);
  assert.strictEqual(headProps.has('--namecard-bg'), false);
  assert.strictEqual(headAttrs.has('data-namecard'), false);
  P.writeNamecard('/img/evening.webp');
  P.writeNamecard('//evil.example/x.png');
  assert.strictEqual(headClasses.has('has-namecard'), false, '协议相对外链不允许写入名片样式');
  assert.strictEqual(headProps.has('--namecard-bg'), false);
});

test('前端身份切换：登录后按新身份重新拉取皮肤，登出/换号清除旧皮肤', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'profile-items.js'), 'utf8');
  const attrs = new Map();
  const root = {
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { attrs.delete(k); },
  };
  let token = null;
  let seenToken = 'unset';
  const win = {
    document: {
      documentElement: root,
      readyState: 'complete',
      getElementById: () => null,
    },
    localStorage: {
      getItem(k) {
        if (k !== 'tdshogi_guest') return null;
        return token ? JSON.stringify({ id: token, name: 'tester' }) : null;
      },
    },
    fetch(url, opts) {
      seenToken = (opts && opts.headers && opts.headers['x-account-token']) || null;
      const appearance = token
        ? { atlas: '/pieces/kinki.png', pieceSkin: 'kinki', board: null, boardSkin: 'sumi', byoyomi: null }
        : { atlas: null, pieceSkin: null, board: null, boardSkin: null, byoyomi: null };
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, appearance }) });
    },
  };
  win.window = win;
  const context = vm.createContext({ window: win, document: win.document, JSON, console });
  vm.runInContext(source, context);
  const P = win.ProfileItems;
  const tick = () => new Promise((r) => { setTimeout(r, 0); });
  await tick();
  assert.strictEqual(seenToken, null, '游客启动时不带账号令牌');
  assert.strictEqual(attrs.has('data-board-skin'), false);

  // 同页登录（换号）：立即清旧值，再按新令牌拉取 appearance 写入
  token = 'acct123.token.sig';
  P.refreshSkinAppearance();
  assert.strictEqual(attrs.has('data-board-skin'), false, '换号瞬间先清空旧皮肤，避免跨账号残留');
  await tick();
  assert.strictEqual(seenToken, token, '带 x-account-token 拉取当前身份外观');
  assert.strictEqual(attrs.get('data-board-skin'), 'sumi');
  assert.strictEqual(attrs.get('data-piece-skin'), 'kinki');

  // 登出：令牌不存在 → 服务端返回 null → 属性被移除
  token = null;
  P.refreshSkinAppearance();
  await tick();
  assert.strictEqual(seenToken, null);
  assert.strictEqual(attrs.has('data-board-skin'), false);
  assert.strictEqual(attrs.has('data-piece-skin'), false);
});
