'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** 打开一条 WS 连接，按类型等待服务端消息 */
async function client(port, id, { legacy = false } = {}) {
  const base = `ws://127.0.0.1:${port}/ws`;
  // legacy：旧页面仍把身份放在查询参数里，保持兼容
  const ws = legacy ? new WebSocket(`${base}?guest=${id}`) : new WebSocket(base);
  if (!legacy) ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', data: { guestId: id } }));
  const inbox = [];
  let wake = () => {};
  ws.onmessage = (e) => { inbox.push(JSON.parse(e.data)); wake(); };
  async function next(type, match = () => true) {
    for (;;) {
      const i = inbox.findIndex((m) => m.type === type && match(m.data));
      if (i >= 0) return inbox.splice(i, 1)[0].data;
      await new Promise((r) => { wake = r; });
    }
  }
  const { playerId } = await next('hello');
  assert.strictEqual(playerId, id);
  return { next, send: (type, data) => ws.send(JSON.stringify({ type, data })), close: () => ws.close() };
}

test('两名游客可以建房、走子、认输；未认证的连接被拒', { timeout: 30000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-game-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dir },
    stdio: 'ignore',
  });
  const clients = [];
  t.after(async () => {
    clients.forEach((c) => c.close());
    if (child.exitCode === null) {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    ready = await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false);
    if (!ready) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, '服务未就绪');

  const a = await client(port, 'a'.repeat(24));
  const b = await client(port, 'b'.repeat(24), { legacy: true });
  clients.push(a, b);

  const stranger = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  stranger.onopen = () => stranger.send(JSON.stringify({ type: 'create_room', data: {} }));
  const closed = await new Promise((r) => { stranger.onclose = r; });
  assert.strictEqual(closed.code, 1008);

  a.send('create_room', { timeControl: '10:00' });
  const { code } = await a.next('room_created');
  b.send('join_room', { code });

  // 先后手由服务端决定，按下发的 seat 找出先手
  const first = await a.next('state', (s) => s.seat && s.legalMoves && s.status === 'PLAYING');
  const black = first.seat === 'b' ? a : b;
  let white = black === a ? b : a;

  white.send('move', { usi: '3c3d' });
  await white.next('error', (e) => e.message === '还没轮到你');
  black.send('move', { usi: '7g7f' });
  await white.next('state', (s) => JSON.stringify(s).includes('7g7f'));

  // 断线后重连：对手要立刻收到“已断线”和“已回来”，而不是等到下一手
  const id = white === a ? 'a'.repeat(24) : 'b'.repeat(24);
  white.close();
  await black.next('state', (s) => s.players.w.connected === false);
  white = await client(port, id);
  clients.push(white);
  white.send('request_state', {});
  const back = await white.next('state');
  assert.strictEqual(back.seat, 'w');
  assert.deepStrictEqual(back.moves, ['7g7f']);
  await black.next('state', (s) => s.players.w.connected === true);

  white.send('resign');
  const over = await black.next('game_over');

  const recordId = over.recordId || (over.record && over.record.id);
  assert.ok(recordId, `game_over 里没有棋谱 id：${Object.keys(over)}`);
  const url = `http://127.0.0.1:${port}/api/records/${recordId}/export?fmt=kif`;
  const status = async (headers) => (await fetch(url, { headers })).status;
  assert.strictEqual(await status({ 'x-guest-id': 'a'.repeat(24) }), 200);
  assert.strictEqual(await status({ 'x-guest-id': 'c'.repeat(24) }), 403);
  assert.strictEqual(await status({}), 403);
});
