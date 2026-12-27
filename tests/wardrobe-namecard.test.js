'use strict';

/**
 * 装扮（独立头像 / 名片背景 / 统一角色）：公开下发、换下兼容与 slot 约束。
 * 与 wardrobe.test.js 分文件：各自独立服务进程，避免触发 auth 限流（20 次/5 分钟）。
 */
const test = require('node:test');
const assert = require('node:assert');
const { once } = require('events');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');
const { SLOTS } = require('../src/items/catalog');

let server;
let base;
const ADMIN_PASS = 'TestAdminPass123';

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

async function adminUpsert(adminToken, item) {
  const res = await fetch(`${base}/api/admin/items/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify(item),
  });
  return { status: res.status, body: await res.json() };
}

test('名片背景是独立装备槽：可装备/保存/卸下，并由 /api/profile 公开下发供个人页实际显示', async () => {
  const user = await register('card_user');
  const { catalog } = await (await fetch(`${base}/api/items/catalog`)).json();
  for (const id of ['namecard_evening', 'namecard_hero']) {
    const it = catalog.find((c) => c.id === id);
    assert.ok(it, `应包含内置免费名片 ${id}`);
    assert.strictEqual(it.type, 'namecard');
    assert.strictEqual(it.equipSlot, 'namecard');
    assert.strictEqual(it.price, null);
    assert.strictEqual(it.asset.kind, 'image');
  }
  const playerId = user.account.id;
  assert.strictEqual((await equip(user.token, 'namecard', 'namecard_evening')).status, 200);
  let prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.namecard, '/img/evening.webp', '他人/本人个人页都应拿到名片背景 URL');
  assert.strictEqual(prof.profile.rating > 0, true);

  // 换一张名片：刷新加载（重新 GET）读到新 URL
  assert.strictEqual((await equip(user.token, 'namecard', 'namecard_hero')).status, 200);
  prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.namecard, '/img/hero-shogi.jpg');

  // 卸下：profile.namecard 回到 null，个人页回退普通名片
  assert.strictEqual((await equip(user.token, 'namecard', null)).status, 200);
  prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.namecard, null);
});

test('头像、名片背景与角色彼此独立：切换角色不会改头像/名片', async () => {
  const adminToken = await adminLogin();
  const add = await adminUpsert(adminToken, {
    id: 'avatar_test_face',
    type: 'avatar',
    name: '测试头像',
    desc: '独立头像测试。',
    rarity: 'N',
    price: null,
    asset: { kind: 'image', value: '/img/anime/koharu.webp' },
  });
  assert.strictEqual(add.status, 200);

  const user = await register('indep_user');
  const playerId = user.account.id;
  assert.strictEqual((await equip(user.token, 'character', 'char_rin')).status, 200);
  assert.strictEqual((await equip(user.token, 'avatar', 'avatar_test_face')).status, 200);
  assert.strictEqual((await equip(user.token, 'namecard', 'namecard_evening')).status, 200);

  let prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.avatar, '/img/anime/koharu.webp', '头像走独立 avatar 槽');
  assert.strictEqual(prof.namecard, '/img/evening.webp', '名片走独立 namecard 槽');

  // 切换角色：头像与名片保持不变
  assert.strictEqual((await equip(user.token, 'character', 'char_koharu')).status, 200);
  prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.avatar, '/img/anime/koharu.webp');
  assert.strictEqual(prof.namecard, '/img/evening.webp');
  const chars = await (await fetch(`${base}/api/characters`, { headers: { 'x-account-token': user.token } })).json();
  assert.strictEqual(chars.equippedId, 'char_koharu');

  // 卸下头像不动名片
  assert.strictEqual((await equip(user.token, 'avatar', null)).status, 200);
  prof = await (await fetch(`${base}/api/profile?player=${encodeURIComponent(playerId)}`)).json();
  assert.strictEqual(prof.avatar, null);
  assert.strictEqual(prof.namecard, '/img/evening.webp', '头像卸下不影响名片');
});

test('统一角色立绘：不再有 sprite 槽；旧 sprite 商品仍可解析但不进玩家目录、不可单独装备', async () => {
  assert.strictEqual(SLOTS.includes('character'), true);
  assert.strictEqual(SLOTS.includes('namecard'), true);
  assert.strictEqual(SLOTS.includes('sprite'), false, 'sprite 不再作为独立装备槽');

  const adminToken = await adminLogin();
  const add = await adminUpsert(adminToken, {
    id: 'sprite_legacy_test',
    type: 'sprite',
    name: '旧立绘',
    desc: '旧数据兼容测试。',
    rarity: 'R',
    price: null,
    asset: { kind: 'image', value: '/img/anime/rin.webp' },
  });
  assert.strictEqual(add.status, 200, '旧 sprite 商品仍能写入目录（不被整表拒绝）');
  const adminCatalog = await (await fetch(`${base}/api/admin/items/catalog`, {
    headers: { 'x-admin-token': adminToken },
  })).json();
  const legacy = adminCatalog.catalog.find((c) => c.id === 'sprite_legacy_test');
  assert.ok(legacy, '管理端仍能看到旧 sprite 商品以便清理');
  assert.strictEqual(legacy.equipSlot, null);

  const playerCatalog = await (await fetch(`${base}/api/items/catalog`)).json();
  assert.strictEqual(playerCatalog.catalog.some((c) => c.id === 'sprite_legacy_test'), false, '玩家目录不展示旧立绘商品');

  const user = await register('sprite_legacy');
  const r = await equip(user.token, 'sprite', 'sprite_legacy_test');
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.code, 'BAD_SLOT', '不能再单独装备立绘');
});
