'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { once } = require('events');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');

const newGuest = () => ({ guestId: crypto.randomBytes(12).toString('hex'), key: crypto.randomBytes(32).toString('hex') });

let server;
let base;
test.before(async () => {
  server = await startServer();
  base = `http://127.0.0.1:${server.port}`;
});
test.after(() => server.close());

async function connect(auth) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
  await once(ws, 'open');
  const c = {
    inbox,
    send: (type, data = {}) => ws.send(JSON.stringify({ type, data })),
    async next(type) {
      for (let i = 0; i < 250; i += 1) {
        const at = inbox.findIndex((m) => m.type === type);
        if (at >= 0) return inbox.splice(at, 1)[0].data;
        await sleep(20);
      }
      throw new Error(`没有收到 ${type}`);
    },
    close: () => ws.close(),
  };
  c.send('auth', auth);
  await c.next('hello');
  return c;
}

async function register(username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'Zx9-kkqqw1' }),
  });
  return res.json();
}

test('游客的私有棋谱：只知道公开的游客 id 读不到', async () => {
  const me = newGuest();
  const [a, b] = [await connect(me), await connect(newGuest())];
  a.send('create_room', { timeControl: '10:00' });
  b.send('join_room', { code: (await a.next('room_created')).code });
  await b.next('room_joined');
  a.send('resign');
  let record;
  for (let i = 0; i < 100 && !record; i += 1) {
    [record] = (await (await fetch(`${base}/api/home`)).json()).recentBattles;
    if (!record) await sleep(20);
  }
  assert.ok(Object.values(record.playerIds).includes(me.guestId), '前提：游客 id 是公开的');

  for (const path of ['review', 'playback', 'export']) {
    const status = async (key) => (await fetch(`${base}/api/records/${record.id}/${path}`, {
      headers: { 'x-guest-id': me.guestId, ...(key && { 'x-guest-key': key }) },
    })).status;
    assert.strictEqual(await status(), 403, path);
    assert.strictEqual(await status(newGuest().key), 403, path);
    assert.strictEqual(await status(me.key), 200, path);
  }
  a.close();
  b.close();
});

test('账号不能用游客改名绕过积分与昵称规则', async () => {
  const { token, account } = await register('renamer');
  const c = await connect({ guestId: token });
  c.send('rename', { name: '管理员' });
  assert.match((await c.next('error')).message, /个人页/);
  const card = await (await fetch(`${base}/api/player-card?id=${account.id}`)).json();
  assert.strictEqual(card.name, 'renamer');
  c.close();
});

test('私人房间密码不能反复猜；输对的人不受影响', async () => {
  const [host, thief] = [await connect(newGuest()), await connect(newGuest())];
  host.send('create_room', { timeControl: '10:00', isPrivate: true, password: '9876' });
  const { code } = await host.next('room_created');
  thief.send('join_room', { code, password: '0000' });
  assert.match((await thief.next('error')).message, /密码错误$/);
  // 大小写与空格不同也算同一个房间
  for (let i = 1; i < 10; i += 1) thief.send(i % 2 ? 'join_room' : 'spectate', { code: ` ${code.toLowerCase()}`, password: `000${i}` });
  for (let i = 1; i < 10; i += 1) assert.match((await thief.next('error')).message, /密码错误$/);
  thief.send('join_room', { code, password: '9876' });
  assert.match((await thief.next('error')).message, /次数过多/);

  host.send('create_room', { timeControl: '10:00', isPrivate: true, password: '9876' });
  thief.send('join_room', { code: (await host.next('room_created')).code, password: '9876' });
  const { roomId } = await thief.next('room_joined');

  // 终局后的感想战也不能凭房间 id 绕过密码
  host.send('resign');
  await thief.next('game_start');
  await sleep(200);
  const outsider = await connect(newGuest());
  outsider.send('demo_enter', { roomId });
  assert.match((await outsider.next('error')).message, /私人房间/);
  thief.send('demo_enter', { roomId });
  await thief.next('demo_init');
  for (const c of [host, thief, outsider]) c.close();
});

test('WebSocket 拒绝其他网站的页面，允许本站和非浏览器客户端', async () => {
  const outcome = (origin) => new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { origin });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.on('error', () => {});
  });
  assert.strictEqual(await outcome('https://evil.example'), 403);
  assert.strictEqual(await outcome('null'), 403);
  assert.strictEqual(await outcome(base), 'open');
  assert.strictEqual(await outcome('http://127.0.0.1'), 'open', '反代转发的 Host 可能不带端口');
  assert.strictEqual(await outcome(undefined), 'open');
});

test('把内建属性名当 id 传入，按不存在处理', async () => {
  const { token } = await register('prober');
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.strictEqual((await fetch(`${base}/api/tournaments/${id}`)).status, 404, id);
    const profile = await fetch(`${base}/api/profile?player=${id}`);
    assert.strictEqual(profile.status, 200, id);
    assert.strictEqual((await profile.json()).profile.games, 0, id);
  }
  const c = await connect({ guestId: token });
  c.send('join_tournament', { id: '__proto__' });
  assert.match((await c.next('error')).message, /不存在/);
  c.close();
});
