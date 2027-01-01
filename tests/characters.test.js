'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { once } = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');

let server;
let base;
const ADMIN_PASS = 'TestAdminPass123';
const BUILTIN_CHAR_IDS = ['char_koharu', 'char_rin', 'char_shiratsuyu', 'char_kaede', 'char_suisen'];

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

test('游客可直接使用全部内置角色，初始出战为小春', async () => {
  const res = await fetch(`${base}/api/characters`);
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.ok, true);
  assert.strictEqual(data.loggedIn, false);
  assert.deepStrictEqual(
    data.characters.map((c) => c.id).sort(),
    BUILTIN_CHAR_IDS.slice().sort(),
    '初始角色目录应恰为内置五名角色',
  );
  for (const id of BUILTIN_CHAR_IDS) {
    const ch = data.characters.find((c) => c.id === id);
    assert.strictEqual(ch.price, null, `${id} 应免费`);
    assert.strictEqual(ch.owned, true, `${id} 应对游客默认持有`);
    assert.strictEqual(ch.locked, false, `${id} 不应对游客上锁`);
  }
  assert.strictEqual(data.equippedId, 'char_koharu');
  assert.deepStrictEqual(data.wallet, { coin: 0 });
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

test('注册用户无需购买即可装备全部内置角色，钱包不扣费', async () => {
  const user = await register('char_free_all');
  assert.ok(user.token, '注册应返回 token');
  const headers = { 'content-type': 'application/json', 'x-account-token': user.token };
  const view = await (await fetch(`${base}/api/characters`, { headers: { 'x-account-token': user.token } })).json();
  assert.strictEqual(view.loggedIn, true);
  assert.strictEqual(view.wallet.coin, 0);
  for (const id of BUILTIN_CHAR_IDS) {
    const ch = view.characters.find((c) => c.id === id);
    assert.ok(ch, `应包含内置角色 ${id}`);
    assert.strictEqual(ch.price, null, `${id} 应免费`);
    assert.strictEqual(ch.owned, true, `${id} 应默认持有`);
    assert.strictEqual(ch.locked, false, `${id} 不应上锁`);
  }

  for (const id of BUILTIN_CHAR_IDS) {
    const eqRes = await fetch(`${base}/api/items/equip`, {
      method: 'POST', headers, body: JSON.stringify({ slot: 'character', itemId: id }),
    });
    const eqBody = await eqRes.json();
    assert.strictEqual(eqRes.status, 200, `免费装备 ${id}：${JSON.stringify(eqBody)}`);
    const snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': user.token } })).json();
    assert.strictEqual(snap.equipped.character, id);
    assert.strictEqual(snap.wallet.coin, 0, '装备免费角色不应扣铜币');
    const item = snap.catalog.find((c) => c.id === id);
    assert.strictEqual(item.price, null);
    assert.strictEqual('locked' in item, false, '免费角色在装扮商城不应标 locked');
    const after = await (await fetch(`${base}/api/characters`, { headers: { 'x-account-token': user.token } })).json();
    assert.strictEqual(after.equippedId, id);
    assert.strictEqual(after.wallet.coin, 0);
  }
});

test('旧账号已购角色与流水保留；外置付费、覆盖定价和草稿权限不受免费化影响', async () => {
  const adminToken = await adminLogin();
  const adminHeaders = { 'content-type': 'application/json', 'x-admin-token': adminToken };
  const post = async (path, body, headers) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    return { status: res.status, body: await res.json() };
  };

  // 1. 管理员用同 id 外置覆盖内置白露为 800 铜币，模拟旧付费上架期间的价格
  const override = await post('/api/admin/items/catalog', {
    id: 'char_shiratsuyu', type: 'character', name: '白露', desc: '覆盖定价测试。', rarity: 'SR', price: 800,
    asset: { kind: 'image', value: '/img/anime/shiratsuyu.webp' },
  }, adminHeaders);
  assert.strictEqual(override.status, 200, JSON.stringify(override.body));

  // 2. 旧买家充币后购买白露：扣 800 并留下拥有记录与购买流水
  const oldUser = await register('char_old_buyer');
  assert.ok(oldUser.token);
  const grant = await post(`/api/admin/items/account/${encodeURIComponent(oldUser.account.id)}/coin`, { amount: 1000 }, adminHeaders);
  assert.strictEqual(grant.status, 200);
  const bought = await post('/api/items/buy', { itemId: 'char_shiratsuyu' }, { 'content-type': 'application/json', 'x-account-token': oldUser.token });
  assert.strictEqual(bought.status, 200);
  assert.strictEqual(bought.body.wallet.coin, 200);
  assert.ok(bought.body.owned.includes('char_shiratsuyu'));

  // 3. 删除外置覆盖：回落内置免费定义
  const restored = await post('/api/admin/items/catalog/char_shiratsuyu/delete', {}, adminHeaders);
  assert.strictEqual(restored.status, 200);
  assert.strictEqual(restored.body.restoredBuiltin, true);

  // 4. 旧账号：钱包不退款、拥有与购买流水保留，已购角色仍可免费装备
  const oldHeaders = { 'content-type': 'application/json', 'x-account-token': oldUser.token };
  const eqOld = await post('/api/items/equip', { slot: 'character', itemId: 'char_shiratsuyu' }, oldHeaders);
  assert.strictEqual(eqOld.status, 200, JSON.stringify(eqOld.body));
  const oldView = await (await fetch(`${base}/api/characters`, { headers: { 'x-account-token': oldUser.token } })).json();
  assert.strictEqual(oldView.wallet.coin, 200, '旧账号余额不应被改写或退款');
  assert.strictEqual(oldView.equippedId, 'char_shiratsuyu');
  const oldBought = oldView.characters.find((c) => c.id === 'char_shiratsuyu');
  assert.strictEqual(oldBought.price, null);
  assert.strictEqual(oldBought.owned, true);
  assert.strictEqual(oldBought.locked, false);
  const logs = (await (await fetch(`${base}/api/admin/items/logs?n=100`, { headers: { 'x-admin-token': adminToken } })).json()).logs;
  assert.ok(logs.some((l) => l.kind === 'buy' && l.accountId === oldUser.account.id
    && l.itemId === 'char_shiratsuyu' && l.coinDelta === -800), '旧购买流水应保留');

  // 5. 管理员另行创建的付费角色仍按原价锁定；新账号可直接装备已恢复免费的白露
  const paid = await post('/api/admin/items/catalog', {
    id: 'char_paid_keep', type: 'character', name: '外置付费测试', desc: '管理员新建的付费角色。', rarity: 'SR', price: 650,
    asset: { kind: 'image', value: '/img/anime/kaede.webp' },
  }, adminHeaders);
  assert.strictEqual(paid.status, 200, JSON.stringify(paid.body));
  const newUser = await register('char_new_free');
  assert.ok(newUser.token);
  const newHeaders = { 'content-type': 'application/json', 'x-account-token': newUser.token };
  const newView = await (await fetch(`${base}/api/characters`, { headers: { 'x-account-token': newUser.token } })).json();
  assert.strictEqual(newView.wallet.coin, 0);
  const paidChar = newView.characters.find((c) => c.id === 'char_paid_keep');
  assert.ok(paidChar, '外置新角色应出现在角色寮');
  assert.strictEqual(paidChar.price, 650, '管理员新建商品定价不应被免费化');
  assert.strictEqual(paidChar.owned, false);
  assert.strictEqual(paidChar.locked, true);
  assert.strictEqual(newView.characters.find((c) => c.id === 'char_shiratsuyu').owned, true);
  const eqNew = await post('/api/items/equip', { slot: 'character', itemId: 'char_shiratsuyu' }, newHeaders);
  assert.strictEqual(eqNew.status, 200, JSON.stringify(eqNew.body));
  assert.strictEqual((await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': newUser.token } })).json()).wallet.coin, 0);

  // 6. 草稿权限保持：把内置枫覆盖为草稿后，角色寮/商城隐藏且不可装备；删覆盖即恢复免费
  const draft = await post('/api/admin/items/catalog', {
    id: 'char_kaede', type: 'character', name: '橘 枫', desc: '草稿覆盖测试。', rarity: 'SR', price: null, status: 'draft',
    asset: { kind: 'image', value: '/img/anime/kaede.webp' },
  }, adminHeaders);
  assert.strictEqual(draft.status, 200, JSON.stringify(draft.body));
  const guestView = await (await fetch(`${base}/api/characters`)).json();
  assert.strictEqual(guestView.characters.some((c) => c.id === 'char_kaede'), false, '草稿角色不应出现在角色寮');
  const snap = await (await fetch(`${base}/api/items`, { headers: { 'x-account-token': newUser.token } })).json();
  assert.strictEqual(snap.catalog.some((c) => c.id === 'char_kaede'), false, '草稿角色不应出现在商城');
  const eqDraft = await post('/api/items/equip', { slot: 'character', itemId: 'char_kaede' }, newHeaders);
  assert.strictEqual(eqDraft.status, 400);
  assert.strictEqual(eqDraft.body.code, 'NOT_PUBLISHED');
  const delDraft = await post('/api/admin/items/catalog/char_kaede/delete', {}, adminHeaders);
  assert.strictEqual(delDraft.status, 200);
  assert.strictEqual(delDraft.body.restoredBuiltin, true);
  const kaede = (await (await fetch(`${base}/api/characters`)).json()).characters.find((c) => c.id === 'char_kaede');
  assert.ok(kaede, '删除草稿覆盖后内置角色应恢复');
  assert.strictEqual(kaede.price, null);
  assert.strictEqual(kaede.owned, true);
});

test('角色寮前端：游客可本地切换全部内置角色，登录用户换角同步服务端', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'anime.js'), 'utf8');
  const roster = BUILTIN_CHAR_IDS.map((id, i) => ({
    id, name: id, desc: '', rarity: 'R', price: null, owned: true, locked: false, equipped: i === 0,
    asset: { kind: 'image', value: `/img/anime/${id.replace('char_', '')}.webp` },
  }));
  const boot = (guest) => {
    const settings = {};
    const calls = [];
    const win = {
      NAV: { getGuest: () => guest },
      Settings: { get: (k) => settings[k], set: (k, v) => { settings[k] = v; } },
      fetch: async (url, opts) => {
        calls.push({ url, opts });
        if (url === '/api/characters') {
          return {
            ok: true,
            json: async () => ({
              ok: true, loggedIn: !!(guest && guest.id.includes('.')), wallet: { coin: 0 },
              equippedId: 'char_koharu', characters: roster,
            }),
          };
        }
        if (url === '/api/items/equip') return { ok: true, json: async () => ({ ok: true, equipped: {} }) };
        return { ok: false, json: async () => ({}) };
      },
      CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; },
      dispatchEvent() {},
      console, setTimeout, clearTimeout,
    };
    win.window = win;
    vm.runInContext(source, vm.createContext(win));
    return { A: win.Anime, calls, settings };
  };
  const flush = () => new Promise((r) => setImmediate(r));

  // 游客：服务端下发五名角色均为免费/已持有；换角只写本地偏好，不发写请求
  const guest = boot({ id: '0123456789abcdef01234567', name: '游客' });
  await flush();
  assert.strictEqual(guest.A.getRoster().characters.length, BUILTIN_CHAR_IDS.length);
  assert.ok(guest.A.getRoster().characters.every((c) => c.owned && !c.locked && c.price === null));
  const eqGuest = await guest.A.equipChar('char_shiratsuyu');
  assert.strictEqual(eqGuest.ok, true, JSON.stringify(eqGuest));
  assert.strictEqual(guest.settings.animeChar, 'char_shiratsuyu', '游客偏好应留在本机');
  assert.strictEqual(guest.A.activeChar().id, 'char_shiratsuyu');
  assert.strictEqual(guest.calls.filter((c) => c.opts && c.opts.method === 'POST').length, 0, '游客换角不应发写请求');

  // 登录用户：直接装备原先付费的内置角色，仍以服务端 equip 确认为准
  const member = boot({ id: 'acct123.token.sig', name: '会员' });
  await flush();
  const eqMember = await member.A.equipChar('char_kaede');
  assert.strictEqual(eqMember.ok, true, JSON.stringify(eqMember));
  const write = member.calls.find((c) => c.opts && c.opts.method === 'POST');
  assert.ok(write, '登录用户换角应同步服务端');
  assert.strictEqual(write.url, '/api/items/equip');
  assert.strictEqual(write.opts.headers['x-account-token'], 'acct123.token.sig');
  assert.deepStrictEqual(JSON.parse(write.opts.body), { slot: 'character', itemId: 'char_kaede' });
  assert.strictEqual(member.A.activeChar().id, 'char_kaede');
});
