'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { once } = require('events');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');

let server;
let base;
const ADMIN_PASS = 'TestAdminPass123';

test.before(async () => {
  server = await startServer({ ADMIN_PASSWORD: ADMIN_PASS, FEATURE_ANIME: '1' });
  base = `http://127.0.0.1:${server.port}`;
});
test.after(() => server.close());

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

async function register(username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'Zx9-kkqqw1' }),
  });
  return res.json();
}

test('游客默认持有小春与雾岛凛，可查看角色列表', async () => {
  const res = await fetch(`${base}/api/characters`);
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.ok, true);
  assert.strictEqual(data.loggedIn, false);
  const ids = data.characters.map((c) => c.id);
  assert.ok(ids.includes('char_koharu'), '应包含小春');
  assert.ok(ids.includes('char_rin'), '应包含雾岛凛');
  for (const id of ['char_koharu', 'char_rin']) {
    const ch = data.characters.find((c) => c.id === id);
    assert.strictEqual(ch.owned, true, `${id} 应对游客默认持有`);
    assert.strictEqual(ch.price, null);
  }
  for (const id of ['char_shiratsuyu', 'char_kaede', 'char_suisen']) {
    const ch = data.characters.find((c) => c.id === id);
    assert.ok(ch, `应包含付费角色 ${id}`);
    assert.strictEqual(ch.owned, false, `${id} 应对游客默认未持有`);
    assert.strictEqual(ch.locked, true);
    assert.ok(ch.price > 0);
  }
  assert.strictEqual(data.equippedId, 'char_koharu');
});

test('管理员上架付费新角色：未买禁装备，充币购买后解锁并可装备', async () => {
  const adminToken = await adminLogin();
  const user = await register('char_buyer');
  assert.ok(user.token, '注册应返回 token');

  // 1. 登录用户可免费切换装备雾岛凛
  const eqFree = await fetch(`${base}/api/items/equip`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': user.token },
    body: JSON.stringify({ slot: 'character', itemId: 'char_rin' }),
  });
  assert.strictEqual(eqFree.status, 200);

  // 2. 管理员上架付费新角色「夜樱」(900 铜币)
  const addRes = await fetch(`${base}/api/admin/items/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify({
      id: 'char_yozakura',
      type: 'character',
      name: '夜樱',
      desc: '限定测试角色。',
      rarity: 'SR',
      price: 900,
      asset: { kind: 'image', value: '/img/anime/shiratsuyu.webp' },
      character: {
        title: '夜樱棋士',
        badge: '夜桜',
        accent: '#e88b84',
        greets: ['夜樱微落，请多指教。'],
        lines: { check: '王手。' },
      },
    }),
  });
  assert.strictEqual(addRes.status, 200);

  // 3. 游客看到夜樱为未持有(locked=true)
  const guestView = await (await fetch(`${base}/api/characters`)).json();
  const promoGuest = guestView.characters.find((c) => c.id === 'char_yozakura');
  assert.ok(promoGuest, '新角色应出现在公开角色列表');
  assert.strictEqual(promoGuest.owned, false);
  assert.strictEqual(promoGuest.locked, true);
  assert.strictEqual(promoGuest.price, 900);

  // 4. 未购买前装备应被拒绝（NOT_OWNED）
  const eqDenied = await fetch(`${base}/api/items/equip`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': user.token },
    body: JSON.stringify({ slot: 'character', itemId: 'char_yozakura' }),
  });
  assert.strictEqual(eqDenied.status, 400);
  assert.strictEqual((await eqDenied.json()).code, 'NOT_OWNED');

  // 5. 余额为 0 时购买应报 INSUFFICIENT_COIN
  const buyPoor = await fetch(`${base}/api/items/buy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': user.token },
    body: JSON.stringify({ itemId: 'char_yozakura' }),
  });
  assert.strictEqual(buyPoor.status, 400);
  assert.strictEqual((await buyPoor.json()).code, 'INSUFFICIENT_COIN');

  // 6. 管理员发放 1000 铜币 → 用户购买夜樱成功，余额剩 100
  const coinRes = await fetch(`${base}/api/admin/items/account/${encodeURIComponent(user.account.id)}/coin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify({ amount: 1000 }),
  });
  assert.strictEqual(coinRes.status, 200);

  const buyOk = await fetch(`${base}/api/items/buy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': user.token },
    body: JSON.stringify({ itemId: 'char_yozakura' }),
  });
  assert.strictEqual(buyOk.status, 200);
  const buyBody = await buyOk.json();
  assert.strictEqual(buyBody.wallet.coin, 100);
  assert.ok(buyBody.owned.includes('char_yozakura'));

  // 7. 购买后即可装备，且 /api/characters 反映已持有与当前出战
  const eqOk = await fetch(`${base}/api/items/equip`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': user.token },
    body: JSON.stringify({ slot: 'character', itemId: 'char_yozakura' }),
  });
  assert.strictEqual(eqOk.status, 200);

  const userView = await (await fetch(`${base}/api/characters`, {
    headers: { 'x-account-token': user.token },
  })).json();
  assert.strictEqual(userView.loggedIn, true);
  assert.strictEqual(userView.wallet.coin, 100);
  assert.strictEqual(userView.equippedId, 'char_yozakura');
  const ownedNew = userView.characters.find((c) => c.id === 'char_yozakura');
  assert.strictEqual(ownedNew.owned, true);
  assert.strictEqual(ownedNew.equipped, true);
});
