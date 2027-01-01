'use strict';

/**
 * studies.test.js — 异步共享研究板回归测试（node:test + harness.startServer）。
 *
 * 覆盖：
 *  - FEATURE_STUDIES 关闭时 501；
 *  - 创建 / 详情 / owner 编辑；
 *  - 私有无权 403 不泄标题/条目/评论，owner 邀请码可读私有；
 *  - 持 invite 可评论/加条目，无 invite 不可；invite 不能改名/删除/轮换；
 *  - 轮换后旧码失效；
 *  - 公开研究任意登录可评论、非 owner 无 invite 禁编辑、公开研究只许公开棋谱；
 *  - 私有棋谱对受邀者/公开访客不返回标题、内容与摘要；
 *  - 旧研究（无新字段）惰性生成邀请码、旧条目 addedBy 归 owner；
 *  - 旧收藏接口与旧前端调用方式兼容；
 *  - schema v6 → v7 条件迁移保留旧数据。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');
const WebSocket = require('ws');
const { startServer, sleep } = require('./browser/harness');
const Database = require('better-sqlite3');

// 进程内旧数据 / 迁移用例使用隔离 DATA_DIR，绝不能落到仓库 data/。
const INPROC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-studies-unit-'));
process.env.DATA_DIR = INPROC_DATA_DIR;
const storage = require('../src/storage');
const studies = require('../src/studies');
const migrations = require('../src/migrations');
const recordStore = require('../src/records');

const ADMIN_PASS = 'TestAdminPass123';
const PASSWORD = 'Zx9-kkqqw1';

let server;
let base;
let wsBase;
let adminToken;
const users = {};
const records = {};

// ---------------- HTTP / WS 辅助 ----------------
async function register(username) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  const data = await res.json();
  assert.strictEqual(res.status, 200, `注册 ${username} 失败：${JSON.stringify(data)}`);
  return { token: data.token, account: data.account };
}

async function api(method, pathname, { user, body } = {}) {
  const headers = {};
  if (user) headers['x-account-token'] = user.token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function adminLogin() {
  const ws = new WebSocket(`${wsBase}/ws`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', data: {} }));
  ws.send(JSON.stringify({ type: 'admin_login', data: { password: ADMIN_PASS } }));
  for (let i = 0; i < 200; i += 1) {
    const m = inbox.find((x) => x.type === 'admin_logged_in');
    if (m) { ws.close(); return m.data.token; }
    await sleep(20);
  }
  ws.close();
  throw new Error('管理员登录超时');
}

async function connect(auth) {
  const ws = new WebSocket(`${wsBase}/ws`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
  await once(ws, 'open');
  const send = (type, data = {}) => ws.send(JSON.stringify({ type, data }));
  async function next(type, match = () => true) {
    for (let i = 0; i < 300; i += 1) {
      const at = inbox.findIndex((m) => m.type === type && match(m.data));
      if (at >= 0) return inbox.splice(at, 1)[0].data;
      await sleep(20);
    }
    throw new Error(`没有收到 ${type}`);
  }
  send('auth', { guestId: auth });
  const hello = await next('hello');
  return { playerId: hello.playerId, next, send, close: () => ws.close() };
}

/** 用两个账号真实开一局并认输，返回生成的棋谱 id（默认私有）。 */
async function playGame(tokenA, tokenB) {
  const a = await connect(tokenA);
  const b = await connect(tokenB);
  a.send('create_room', { timeControl: '10:00' });
  const created = await a.next('room_created');
  b.send('join_room', { code: created.code });
  await a.next('game_start');
  await b.next('game_start');
  a.send('resign');
  const over = await a.next('game_over');
  a.close();
  b.close();
  assert.ok(over.recordId, `game_over 未返回 recordId：${JSON.stringify(over)}`);
  return over.recordId;
}

async function setRecordVisibility(recordId, visibility) {
  const res = await fetch(`${base}/api/admin/records/${encodeURIComponent(recordId)}/visibility`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': adminToken },
    body: JSON.stringify({ visibility }),
  });
  const data = await res.json().catch(() => ({}));
  assert.strictEqual(res.status, 200, `设置棋谱可见性失败：${JSON.stringify(data)}`);
  return data;
}

async function createStudy(user, body) {
  const r = await api('POST', '/api/studies', { user, body });
  assert.strictEqual(r.status, 200, `创建研究失败：${JSON.stringify(r.data)}`);
  assert.ok(r.data.study && r.data.study.id);
  return r.data.study;
}

async function detail(user, id, invite) {
  const q = invite !== undefined ? `?invite=${encodeURIComponent(invite)}` : '';
  return api('GET', `/api/studies/${encodeURIComponent(id)}${q}`, { user });
}

// ---------------- 启动与共享夹具 ----------------
test.before(async () => {
  server = await startServer({
    FEATURE_STUDIES: '1',
    RATE_LIMIT_DISABLED: '1',
    ADMIN_PASSWORD: ADMIN_PASS,
  });
  base = `http://127.0.0.1:${server.port}`;
  wsBase = base.replace('http', 'ws');
  adminToken = await adminLogin();

  // 账号：owner 是研究作者；invitee 持邀请码协作；stranger 无邀请码；other 与 owner 对局生成私有/公开棋谱。
  users.owner = await register('study_owner');
  users.invitee = await register('study_invitee');
  users.stranger = await register('study_stranger');
  users.privOther = await register('secret_pine');
  users.pubOther = await register('public_rival');

  // 私有棋谱 owner vs secret_pine（对局者名字只应 owner 可见）；
  // 公开棋谱 owner vs public_rival（管理员公开，用于公开研究条目与公开研究协作）。
  records.priv = await playGame(users.owner.token, users.privOther.token);
  records.pub = await playGame(users.owner.token, users.pubOther.token);
  await setRecordVisibility(records.pub, 'public');
});

test.after(async () => {
  if (server) await server.close();
  try { storage._getDb().close(); } catch (_) { /* 已关闭 */ }
  try { fs.rmSync(INPROC_DATA_DIR, { recursive: true, force: true }); } catch (_) { /* Windows 锁文件忽略 */ }
});

test('FEATURE_STUDIES 关闭时研究接口全部 501', async () => {
  const off = await startServer({ FEATURE_STUDIES: '0', RATE_LIMIT_DISABLED: '1' });
  const offBase = `http://127.0.0.1:${off.port}`;
  try {
    const paths = [
      ['GET', '/api/studies/openings'],
      ['GET', '/api/studies'],
      ['POST', '/api/studies'],
      ['GET', '/api/studies/st_x'],
      ['PATCH', '/api/studies/st_x'],
      ['POST', '/api/studies/st_x/invite/rotate'],
      ['POST', '/api/studies/st_x/items'],
      ['DELETE', '/api/studies/st_x/items/r1'],
      ['POST', '/api/studies/st_x/comments'],
      ['DELETE', '/api/studies/st_x/comments/c1'],
      ['DELETE', '/api/studies/st_x'],
    ];
    for (const [method, p] of paths) {
      const res = await fetch(`${offBase}${p}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      const data = await res.json().catch(() => ({}));
      assert.strictEqual(res.status, 501, `${method} ${p} 应为 501`);
      assert.strictEqual(data.code, 'FEATURE_DISABLED', `${method} ${p} 应返回 FEATURE_DISABLED`);
    }
  } finally {
    await off.close();
  }
});

test('创建/详情：owner 可编辑标题、描述（≤300）、可见性，列表含我的与公开', async () => {
  const created = await createStudy(users.owner, {
    title: '  开局研究  ',
    description: '  关注矢仓与四间飞车  ',
    visibility: 'private',
  });
  assert.strictEqual(created.title, '开局研究');
  assert.strictEqual(created.description, '关注矢仓与四间飞车');
  assert.strictEqual(created.visibility, 'private');
  assert.ok(typeof created.inviteCode === 'string' && created.inviteCode.length >= 16, '创建时应生成随机邀请码');

  const d = await detail(users.owner, created.id);
  assert.strictEqual(d.status, 200);
  assert.strictEqual(d.data.ok, true);
  assert.strictEqual(d.data.mine, true);
  assert.strictEqual(d.data.canEdit, true);
  assert.strictEqual(d.data.canComment, true);
  assert.strictEqual(d.data.study.inviteCode, created.inviteCode, 'owner 详情返回邀请码');
  assert.deepStrictEqual(d.data.comments, []);
  assert.deepStrictEqual(d.data.items, []);
  for (const k of ['study', 'items', 'comments', 'mine', 'canEdit', 'canComment']) {
    assert.ok(Object.prototype.hasOwnProperty.call(d.data, k), `详情应包含 ${k}`);
  }

  // owner PATCH：trim + 描述限长 300
  const longDesc = `  ${'研'.repeat(400)}  `;
  const patch = await api('PATCH', `/api/studies/${created.id}`, {
    user: users.owner,
    body: { title: '  新标题  ', description: longDesc, visibility: 'public' },
  });
  assert.strictEqual(patch.status, 200, JSON.stringify(patch.data));
  assert.strictEqual(patch.data.study.title, '新标题');
  assert.strictEqual(patch.data.study.description.length, 300);
  assert.strictEqual(patch.data.study.description, '研'.repeat(300));
  assert.strictEqual(patch.data.study.visibility, 'public');

  const d2 = await detail(users.owner, created.id);
  assert.strictEqual(d2.data.study.title, '新标题');
  assert.strictEqual(d2.data.study.description.length, 300);
  assert.strictEqual(d2.data.study.visibility, 'public');
  assert.strictEqual(d2.data.study.inviteCode, created.inviteCode, 'PATCH 不应清空邀请码');

  // 空标题拒绝；非法可见性拒绝
  assert.strictEqual((await api('PATCH', `/api/studies/${created.id}`, { user: users.owner, body: { title: '   ' } })).status, 400);
  assert.strictEqual((await api('PATCH', `/api/studies/${created.id}`, { user: users.owner, body: { visibility: 'friends' } })).status, 400);

  // 列表：owner 看到 mine；stranger 只看到公开的（且不含别人的 inviteCode）
  const ownerList = await api('GET', '/api/studies', { user: users.owner });
  const ownRow = ownerList.data.studies.find((s) => s.id === created.id);
  assert.ok(ownRow && ownRow.mine === true && ownRow.itemCount === 0);
  const strangerList = await api('GET', '/api/studies', { user: users.stranger });
  const pubRow = strangerList.data.studies.find((s) => s.id === created.id);
  assert.ok(pubRow && pubRow.mine === false);
  assert.ok(!Object.prototype.hasOwnProperty.call(pubRow, 'inviteCode'), '列表不得向非 owner 泄漏邀请码');
});

test('私有研究：无权 403 不泄标题/条目/评论；owner 邀请码可读私有', async () => {
  const secretTitle = '私密标题SecretAlpha';
  const secretNote = '私密条目备注SecretNote';
  const secretComment = '私密评论SecretComment';
  const s = await createStudy(users.owner, { title: secretTitle, visibility: 'private' });
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.owner, body: { recordId: records.pub, note: secretNote } })).status, 200);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/comments`, { user: users.owner, body: { body: secretComment } })).status, 200);

  const assertNoLeak = (res) => {
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.data.ok, false);
    assert.strictEqual(res.data.code, 'FORBIDDEN');
    const raw = JSON.stringify(res.data);
    for (const frag of [secretTitle, secretNote, secretComment]) {
      assert.ok(!raw.includes(frag), `403 响应不应泄漏「${frag}」：${raw}`);
    }
    assert.ok(!('study' in res.data) && !('items' in res.data) && !('comments' in res.data), '403 不应返回研究数据字段');
  };

  assertNoLeak(await detail(users.stranger, s.id));
  assertNoLeak(await detail(undefined, s.id));
  assertNoLeak(await detail(users.stranger, s.id, 'wrong-invite-code'));
  // 大小写/前后空格不同的邀请码不匹配
  assertNoLeak(await detail(users.stranger, s.id, `${s.inviteCode} `));

  // 私有研究不应出现在 stranger 的列表
  const list = await api('GET', '/api/studies', { user: users.stranger });
  assert.ok(!list.data.studies.some((x) => x.id === s.id), '私有研究不得出现在他人列表');

  // owner 详情给出邀请码；凭该邀请码的登录成员可读私有研究（且拿不到 inviteCode 本身）
  const ownerDetail = await detail(users.owner, s.id);
  assert.strictEqual(ownerDetail.status, 200);
  assert.ok(ownerDetail.data.study.inviteCode);
  const invited = await detail(users.invitee, s.id, s.inviteCode);
  assert.strictEqual(invited.status, 200, JSON.stringify(invited.data));
  assert.strictEqual(invited.data.study.title, secretTitle);
  assert.strictEqual(invited.data.mine, false);
  assert.ok(!Object.prototype.hasOwnProperty.call(invited.data.study, 'inviteCode'), '非 owner 详情不应返回邀请码');
  assert.strictEqual(invited.data.items.length, 1);
  assert.strictEqual(invited.data.comments.length, 1);
});

test('持 invite 可评论/加条目；无 invite 不可；invite 不能改名/删除/轮换', async () => {
  const s = await createStudy(users.owner, { title: '受邀协作研究', visibility: 'private' });
  const invite = s.inviteCode;

  // invitee：无 invite 403，有 invite 200
  assert.strictEqual((await detail(users.invitee, s.id)).status, 403);
  const d = await detail(users.invitee, s.id, invite);
  assert.strictEqual(d.status, 200);
  assert.strictEqual(d.data.mine, false);
  assert.strictEqual(d.data.canEdit, true);
  assert.strictEqual(d.data.canComment, true);

  // 评论：无 invite 403；有 invite 成功，trim + 限长 500
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '没带邀请码' } })).status, 403);
  const c1 = await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '  第一条评论  ', invite } });
  assert.strictEqual(c1.status, 200, JSON.stringify(c1.data));
  assert.strictEqual(c1.data.comment.body, '第一条评论');
  assert.ok(c1.data.comment.recordId === null && c1.data.comment.ply === 0);
  assert.strictEqual(c1.data.comment.authorId, users.invitee.account.id);
  const cLong = await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '长'.repeat(650), invite } });
  assert.strictEqual(cLong.status, 200);
  assert.strictEqual(cLong.data.comment.body.length, 500);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '   ', invite } })).status, 400);

  // 条目：无 invite 403；有 invite 添加公开棋谱成功
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.invitee, body: { recordId: records.pub } })).status, 403);
  const add = await api('POST', `/api/studies/${s.id}/items`, {
    user: users.invitee,
    body: { recordId: records.pub, ply: 2, note: '  受邀者备注  ', invite },
  });
  assert.strictEqual(add.status, 200, JSON.stringify(add.data));

  const d2 = await detail(users.invitee, s.id, invite);
  assert.strictEqual(d2.data.items.length, 1);
  const it = d2.data.items[0];
  assert.strictEqual(it.addedBy, users.invitee.account.id);
  assert.strictEqual(it.name, 'study_invitee');
  assert.strictEqual(it.note, '受邀者备注');
  assert.strictEqual(it.ply, 2);
  assert.strictEqual(it.record.id, records.pub);
  assert.ok(Array.isArray(it.record.names));
  assert.strictEqual(it.canDelete, true);
  const myComment = d2.data.comments.find((c) => c.id === c1.data.comment.id);
  assert.strictEqual(myComment.authorName, 'study_invitee');
  assert.strictEqual(myComment.isMine, true);
  assert.strictEqual(myComment.canDelete, true);
  assert.ok(myComment.time && myComment.createdAt);

  // owner 视角：评论 isMine=false、canDelete=true；条目 canDelete=true
  const ownerD = await detail(users.owner, s.id);
  const oc = ownerD.data.comments.find((c) => c.id === c1.data.comment.id);
  assert.strictEqual(oc.isMine, false);
  assert.strictEqual(oc.canDelete, true);
  assert.ok(ownerD.data.items.every((x) => x.canDelete === true));
  assert.ok(ownerD.data.items.some((x) => x.addedBy === users.invitee.account.id));

  // invite 不能改名 / 删除 / 轮换
  assert.strictEqual((await api('PATCH', `/api/studies/${s.id}`, { user: users.invitee, body: { title: '被改名', invite } })).status, 403);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}`, { user: users.invitee })).status, 403);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/invite/rotate`, { user: users.invitee, body: { invite } })).status, 403);
  const still = await detail(users.owner, s.id);
  assert.strictEqual(still.data.study.title, '受邀协作研究');
  assert.strictEqual(still.data.study.inviteCode, invite, '非 owner 轮换不得改变邀请码');

  // 条目删除：邀请者不能删 owner 的条目；可删自己的；owner 可删任意
  const ownerAdd = await api('POST', `/api/studies/${s.id}/items`, { user: users.owner, body: { recordId: records.pub, ply: 0, note: 'owner 条目' } });
  assert.strictEqual(ownerAdd.status, 200);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/items/${records.pub}?ply=0`, { user: users.invitee })).status, 403, '邀请者不能删 owner 的条目');
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/items/${records.pub}?ply=2`, { user: users.invitee })).status, 200, '邀请者可删自己 addedBy 的条目');
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/items/${records.pub}?ply=0`, { user: users.owner })).status, 200, 'owner 可删任意条目');

  // 评论删除：作者可删自己；非作者非 owner 不可；owner 可删任意
  const c2 = await api('POST', `/api/studies/${s.id}/comments`, { user: users.owner, body: { body: 'owner 评论' } });
  assert.strictEqual(c2.status, 200);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/comments/${c2.data.comment.id}`, { user: users.invitee })).status, 403, '非作者/非 owner 不能删评论');
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/comments/${c1.data.comment.id}`, { user: users.invitee })).status, 200, '作者可删自己的评论');
  const c3 = await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '将被 owner 删除', invite } });
  assert.strictEqual(c3.status, 200);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/comments/${c3.data.comment.id}`, { user: users.owner })).status, 200, 'owner 可删任意评论');
});

test('owner 轮换邀请码后旧码立即失效，新码可用', async () => {
  const s = await createStudy(users.owner, { title: '轮换测试', visibility: 'private' });
  const oldCode = s.inviteCode;
  assert.strictEqual((await detail(users.invitee, s.id, oldCode)).status, 200);

  const rot = await api('POST', `/api/studies/${s.id}/invite/rotate`, { user: users.owner });
  assert.strictEqual(rot.status, 200, JSON.stringify(rot.data));
  assert.ok(rot.data.inviteCode && rot.data.inviteCode !== oldCode);
  const newCode = rot.data.inviteCode;

  // 旧码：查看 / 评论 / 加条目全部失效，且 403 不泄标题
  const oldView = await detail(users.invitee, s.id, oldCode);
  assert.strictEqual(oldView.status, 403);
  assert.ok(!JSON.stringify(oldView.data).includes('轮换测试'));
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '旧码评论', invite: oldCode } })).status, 403);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.invitee, body: { recordId: records.pub, invite: oldCode } })).status, 403);

  // 新码可用
  assert.strictEqual((await detail(users.invitee, s.id, newCode)).status, 200);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/comments`, { user: users.invitee, body: { body: '新码评论', invite: newCode } })).status, 200);
  // 未经登录不能轮换/删除
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/invite/rotate`, { body: {} })).status, 401);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}`, { body: {} })).status, 401);
});

test('公开研究：任何人可看，任意登录可评论；非 owner 无 invite 禁编辑，仅公开棋谱可作条目', async () => {
  const s = await createStudy(users.owner, { title: '公开研究Gamma', visibility: 'public' });
  assert.strictEqual(s.inviteCode.length >= 16, true);

  // 游客可看公开研究，但不能评论/编辑
  const guestD = await detail(undefined, s.id);
  assert.strictEqual(guestD.status, 200);
  assert.strictEqual(guestD.data.mine, false);
  assert.strictEqual(guestD.data.canEdit, false);
  assert.strictEqual(guestD.data.canComment, false);
  assert.ok(!Object.prototype.hasOwnProperty.call(guestD.data.study, 'inviteCode'));

  // 任意登录账号（stranger，无 invite）可看、可评论
  const d = await detail(users.stranger, s.id);
  assert.strictEqual(d.status, 200);
  assert.strictEqual(d.data.canEdit, false, '非 owner 无 invite 禁编辑');
  assert.strictEqual(d.data.canComment, true);
  const c = await api('POST', `/api/studies/${s.id}/comments`, { user: users.stranger, body: { body: '公开研究游客评论' } });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  assert.strictEqual(c.data.comment.authorName, 'study_stranger');

  // stranger 无 invite：不能加条目 / 改名 / 删除 / 轮换
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.stranger, body: { recordId: records.pub } })).status, 403);
  assert.strictEqual((await api('PATCH', `/api/studies/${s.id}`, { user: users.stranger, body: { title: '篡改' } })).status, 403);
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}`, { user: users.stranger })).status, 403);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/invite/rotate`, { user: users.stranger })).status, 403);

  // 公开研究只能收藏公开棋谱：owner 加自己的私有棋谱被拒
  const addPriv = await api('POST', `/api/studies/${s.id}/items`, { user: users.owner, body: { recordId: records.priv } });
  assert.strictEqual(addPriv.status, 400);
  assert.strictEqual(addPriv.data.code, 'PRIVATE_RECORD');

  // 持 invite 的受邀者可加公开棋谱（canView 通过）；加自己的私有棋谱到公开研究仍被拒
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.invitee, body: { recordId: records.pub, invite: s.inviteCode } })).status, 200, '受邀者可向公开研究添加公开棋谱');
  // invitee 无权看 owner 的私有棋谱：即使持 invite 也不能添加（先放进私有研究再切公开验证脱敏）
  const addSecret = await api('POST', `/api/studies/${s.id}/items`, { user: users.invitee, body: { recordId: records.priv, invite: s.inviteCode } });
  assert.strictEqual(addSecret.status, 403, '受邀者不能添加自己无权查看的私有棋谱');

  // 私有棋谱先进入私有研究，随后 owner 把研究改为公开：查看者仍不得看到棋谱标题/摘要
  const sp = await createStudy(users.owner, { title: '转公开研究', visibility: 'private' });
  assert.strictEqual((await api('POST', `/api/studies/${sp.id}/items`, { user: users.owner, body: { recordId: records.priv, note: '私有棋谱条目' } })).status, 200);
  assert.strictEqual((await api('PATCH', `/api/studies/${sp.id}`, { user: users.owner, body: { visibility: 'public' } })).status, 200);
  const pubD = await detail(users.stranger, sp.id);
  assert.strictEqual(pubD.status, 200);
  assert.strictEqual(pubD.data.items.length, 1);
  assert.strictEqual(pubD.data.items[0].record, null, '无权查看的私有棋谱记录必须为空');
  assert.strictEqual(pubD.data.items[0].recordHidden, true);
  assert.ok(!JSON.stringify(pubD.data).includes('secret_pine'), '公开访问者不得在响应中看到私有棋谱对局者名字');
  const ownerSp = await detail(users.owner, sp.id);
  assert.ok(ownerSp.data.items[0].record && ownerSp.data.items[0].record.id === records.priv, 'owner 仍可看到自己的私有棋谱摘要');
});

test('私有棋谱对受邀者不泄漏；旧条目 addedBy 为空归 owner', async () => {
  const s = await createStudy(users.owner, { title: '私有棋谱脱敏研究', visibility: 'private' });
  const invite = s.inviteCode;
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.owner, body: { recordId: records.priv, note: 'owner 私有棋谱' } })).status, 200);
  assert.strictEqual((await api('POST', `/api/studies/${s.id}/items`, { user: users.owner, body: { recordId: records.pub, note: 'owner 公开棋谱' } })).status, 200);

  // owner：两条都可见
  const od = await detail(users.owner, s.id);
  const privOwner = od.data.items.find((x) => x.recordId === records.priv);
  assert.ok(privOwner.record && Array.isArray(privOwner.record.names) && privOwner.record.id === records.priv);
  assert.strictEqual(privOwner.addedBy, users.owner.account.id);
  assert.strictEqual(privOwner.name, 'study_owner');

  // 受邀者：私有棋谱只给不可用占位，绝不返回标题/对局者/摘要；公开棋谱照常
  const inv = await detail(users.invitee, s.id, invite);
  assert.strictEqual(inv.status, 200);
  const privInv = inv.data.items.find((x) => x.recordId === records.priv);
  assert.strictEqual(privInv.record, null);
  assert.strictEqual(privInv.recordHidden, true);
  const pubInv = inv.data.items.find((x) => x.recordId === records.pub);
  assert.ok(pubInv.record && pubInv.record.id === records.pub);
  assert.ok(Array.isArray(pubInv.record.names));
  const raw = JSON.stringify(inv.data);
  assert.ok(!raw.includes('secret_pine'), `受邀者响应不应出现私有棋谱对局者名字：${raw}`);
  // 下面用仅私有条目的研究再次确认：整个响应不含私有棋谱任何摘要字段
  const onlyPriv = await createStudy(users.owner, { title: '仅私有棋谱', visibility: 'private' });
  assert.strictEqual((await api('POST', `/api/studies/${onlyPriv.id}/items`, { user: users.owner, body: { recordId: records.priv } })).status, 200);
  const inv2 = await detail(users.invitee, onlyPriv.id, onlyPriv.inviteCode);
  assert.strictEqual(inv2.status, 200);
  assert.strictEqual(inv2.data.items[0].record, null);
  assert.strictEqual(inv2.data.items[0].recordHidden, true);
  assert.ok(!JSON.stringify(inv2.data).includes('secret_pine'));
  assert.ok(!JSON.stringify(inv2.data).includes('moveCount'));

  // 旧条目（addedBy 为空）归 owner：直接写入无 addedBy 的旧行后，详情按 owner 解析
  // 该用例在下方「旧研究无新字段」里用进程内隔离库覆盖；这里验证非 owner 不能删除 owner 的条目
  assert.strictEqual((await api('DELETE', `/api/studies/${s.id}/items/${records.pub}?ply=0`, { user: users.invitee })).status, 403);
});

test('旧收藏接口兼容：旧字段创建/旧方式收藏/旧详情/删除，开局统计保留', async () => {
  // 1) 开局统计保持旧响应
  const stats = await fetch(`${base}/api/studies/openings?limit=5`);
  const sd = await stats.json();
  assert.strictEqual(stats.status, 200);
  assert.strictEqual(sd.ok, true);
  assert.ok(Array.isArray(sd.list));
  assert.strictEqual(typeof sd.total, 'number');
  assert.strictEqual(typeof sd.publicTotal, 'number');

  // 2) 旧前端把 token 放请求体（study.js 1.9 旧写法）创建旧字段（无 description）
  const createdViaBodyToken = await fetch(`${base}/api/studies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: users.owner.token, title: '旧接口研究', visibility: 'private' }),
  });
  const oldCreated = await createdViaBodyToken.json();
  assert.strictEqual(createdViaBodyToken.status, 200, JSON.stringify(oldCreated));
  assert.strictEqual(oldCreated.study.title, '旧接口研究');
  assert.strictEqual(oldCreated.study.visibility, 'private');
  assert.strictEqual(oldCreated.study.description, '');
  assert.ok(oldCreated.study.inviteCode);
  const sid = oldCreated.study.id;

  // 3) review-share.js 旧方式：x-account-token 拉列表（mine/itemCount）
  const listRes = await fetch(`${base}/api/studies`, { headers: { 'x-account-token': users.owner.token } });
  const list = await listRes.json();
  assert.strictEqual(listRes.status, 200);
  const row = list.studies.find((x) => x.id === sid);
  assert.ok(row && row.mine === true && row.itemCount === 0);

  // 4) 旧方式收藏（无 invite、带 ply/note、owner 身份）
  const addRes = await fetch(`${base}/api/studies/${sid}/items`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': users.owner.token },
    body: JSON.stringify({ recordId: records.pub, ply: 0, note: '老备注' }),
  });
  assert.strictEqual(addRes.status, 200);

  // 5) 旧 GET 详情（无 invite）：owner 返回 enriched 形状
  const dRes = await fetch(`${base}/api/studies/${sid}`, { headers: { 'x-account-token': users.owner.token } });
  const d = await dRes.json();
  assert.strictEqual(dRes.status, 200);
  assert.strictEqual(d.mine, true);
  assert.strictEqual(d.items.length, 1);
  assert.strictEqual(d.items[0].recordId, records.pub);
  assert.strictEqual(d.items[0].ply, 0);
  assert.strictEqual(d.items[0].note, '老备注');
  const rec = d.items[0].record;
  assert.strictEqual(rec.id, records.pub);
  assert.ok(Array.isArray(rec.names) && rec.names.length === 2);
  assert.ok(typeof rec.moveCount === 'number');
  assert.ok('result' in rec);
  assert.strictEqual(d.items[0].addedBy, users.owner.account.id);
  assert.strictEqual(d.items[0].name, 'study_owner');

  // 6) 旧 DELETE 条目（query ply）与旧 DELETE 研究（body token）
  const delItem = await fetch(`${base}/api/studies/${sid}/items/${records.pub}?ply=0`, {
    method: 'DELETE',
    headers: { 'x-account-token': users.owner.token },
  });
  assert.strictEqual(delItem.status, 200);
  const delStudy = await fetch(`${base}/api/studies/${sid}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: users.owner.token }),
  });
  assert.strictEqual(delStudy.status, 200);
  assert.strictEqual((await detail(users.owner, sid)).status, 404);
  // 非 owner 删除研究 403；不存在 404
  const s2 = await createStudy(users.owner, { title: '权限状态码', visibility: 'private' });
  assert.strictEqual((await api('DELETE', `/api/studies/${s2.id}`, { user: users.stranger })).status, 403);
  assert.strictEqual((await api('DELETE', '/api/studies/st_not_exist', { user: users.owner })).status, 404);
});

test('旧研究无新字段：可打开并惰性生成邀请码，旧条目 addedBy 归 owner（进程内隔离库）', async () => {
  const db = storage._getDb();
  const legacyOwner = 'a'.repeat(24);
  const legacyOther = 'b'.repeat(24);
  const now = Date.now();
  // 模拟 v7 之前写入的记录：description / inviteCode / addedBy 均为 NULL
  db.prepare('INSERT OR REPLACE INTO studies (id, ownerId, title, visibility, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .run('st_legacy_1', legacyOwner, '旧版研究', 'private', now, now);
  db.prepare('INSERT OR REPLACE INTO study_items (studyId, recordId, ply, note, sort) VALUES (?, ?, ?, ?, ?)')
    .run('st_legacy_1', 'rec_old', 0, '旧版备注', 0);
  assert.strictEqual(storage.getStudy('st_legacy_1').inviteCode, null);
  assert.strictEqual(storage.listStudyItems('st_legacy_1')[0].addedBy, null);

  // 旧研究无新字段也能打开；owner 首次打开惰性生成邀请码并落库
  const serverView = await detail(users.owner, 'st_legacy_1'); // 服务端是独立库，看不到进程内旧行
  assert.strictEqual(serverView.status, 404);
  const d = studies.detail('st_legacy_1', legacyOwner, '');
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  assert.strictEqual(d.study.title, '旧版研究');
  assert.strictEqual(d.study.description, '');
  assert.ok(typeof d.study.inviteCode === 'string' && d.study.inviteCode.length >= 16, '旧研究应惰性生成邀请码');
  assert.strictEqual(storage.getStudy('st_legacy_1').inviteCode, d.study.inviteCode, '邀请码应持久化');
  assert.strictEqual(d.items.length, 1);
  assert.strictEqual(d.items[0].addedBy, legacyOwner, '旧条目 addedBy 为空应归 owner');
  assert.strictEqual(d.items[0].name, '用户');
  assert.strictEqual(d.items[0].canDelete, true);

  // 非 owner 凭惰性生成的邀请码可读私有旧研究，但不能看到 inviteCode、不能删 owner 的旧条目
  const inv = studies.detail('st_legacy_1', legacyOther, d.study.inviteCode);
  assert.strictEqual(inv.ok, true);
  assert.strictEqual(inv.mine, false);
  assert.ok(!Object.prototype.hasOwnProperty.call(inv.study, 'inviteCode'));
  assert.strictEqual(inv.items[0].addedBy, legacyOwner);
  assert.strictEqual(inv.items[0].canDelete, false);
  const del = studies.removeItem(legacyOther, 'st_legacy_1', 'rec_old', 0);
  assert.strictEqual(del.ok, false);
  assert.strictEqual(del.code, 'FORBIDDEN');
  // 旧码轮换后新码可用
  const rot = studies.rotateInvite(legacyOwner, 'st_legacy_1');
  assert.strictEqual(rot.ok, true);
  assert.notStrictEqual(rot.inviteCode, d.study.inviteCode);
  assert.strictEqual(studies.detail('st_legacy_1', legacyOther, d.study.inviteCode).code, 'FORBIDDEN');
  assert.strictEqual(studies.detail('st_legacy_1', legacyOther, rot.inviteCode).ok, true);
});

test('schema v6 → v8 连续迁移：补列、建评论/变着表/索引、保留旧研究，重复启动幂等', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-studies-mig-'));
  const file = path.join(dir, 'old.db');
  const old = new Database(file);
  try {
    old.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '6');
      CREATE TABLE studies (
        id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, title TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private', createdAt INTEGER, updatedAt INTEGER
      );
      CREATE INDEX idx_studies_owner ON studies(ownerId, updatedAt);
      CREATE TABLE study_items (
        studyId TEXT NOT NULL, recordId TEXT NOT NULL, ply INTEGER NOT NULL DEFAULT 0,
        note TEXT, sort INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (studyId, recordId, ply)
      );
      INSERT INTO studies (id, ownerId, title, visibility, createdAt, updatedAt)
        VALUES ('st_old', 'owner1', 'v6 旧研究', 'private', 100, 100);
      INSERT INTO study_items (studyId, recordId, ply, note, sort)
        VALUES ('st_old', 'rec1', 0, 'v6 旧条目', 0);
    `);
    const result = migrations.apply(old);
    assert.strictEqual(result.to, 8);
    assert.strictEqual(result.from, 6);
    assert.deepStrictEqual(result.applied.map((x) => x.version), [7, 8]);

    const studyCols = old.prepare('PRAGMA table_info(studies)').all().map((c) => c.name);
    assert.ok(studyCols.includes('description'));
    assert.ok(studyCols.includes('inviteCode'));
    const itemCols = old.prepare('PRAGMA table_info(study_items)').all().map((c) => c.name);
    assert.ok(itemCols.includes('addedBy'));
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(tables.includes('study_comments'));
    assert.ok(tables.includes('study_variations'));
    const indexes = old.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    assert.ok(indexes.includes('idx_study_comments_study'));
    assert.ok(indexes.includes('idx_studies_invite'));
    assert.ok(indexes.includes('idx_study_variations_lookup'));

    const row = old.prepare('SELECT * FROM studies WHERE id = ?').get('st_old');
    assert.strictEqual(row.title, 'v6 旧研究');
    assert.strictEqual(row.inviteCode, null);
    assert.strictEqual(old.prepare('SELECT addedBy FROM study_items WHERE studyId = ?').get('st_old').addedBy, null);

    // 重复 apply 幂等，不再执行 v7/v8
    const again = migrations.apply(old);
    assert.strictEqual(again.applied.length, 0);
    assert.strictEqual(again.to, 8);
  } finally {
    old.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('锚点规范化：条目/评论非法 ply 拒绝不误删 0 手锚点，recordId 首尾空白一致裁剪', async () => {
  const s = await createStudy(users.owner, { title: '锚点规范化研究', visibility: 'private' });
  const recId = records.pub;

  // 带首尾空白的 recordId 与数字字符串手数按规范锚点 (canonical id, 0) 落库
  const addTrim = await api('POST', `/api/studies/${s.id}/items`, {
    user: users.owner,
    body: { recordId: `  ${recId}  `, ply: ' 0 ', note: '零手锚点' },
  });
  assert.strictEqual(addTrim.status, 200, JSON.stringify(addTrim.data));
  let d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.items.length, 1);
  assert.strictEqual(d.data.items[0].recordId, recId, '写入应使用棋谱规范 id');
  assert.strictEqual(d.data.items[0].ply, 0);
  assert.strictEqual(d.data.items[0].note, '零手锚点');

  // 非法 ply：拒绝为 VALIDATION，绝不能静默归零覆盖既有 0 手锚点
  for (const bad of ['abc', '1.5', 1.5, -1, '2x', true, [2]]) {
    const r = await api('POST', `/api/studies/${s.id}/items`, {
      user: users.owner,
      body: { recordId: recId, ply: bad, note: '不应写入' },
    });
    assert.strictEqual(r.status, 400, `非法 ply=${JSON.stringify(bad)} 应 400：${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.code, 'VALIDATION');
  }
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.items.length, 1, '被拒的非法锚点不得入库');
  assert.strictEqual(d.data.items[0].note, '零手锚点', '被拒的非法锚点不得覆盖 0 手锚点');

  // 数字字符串 1 正常落为数值 1
  const addOne = await api('POST', `/api/studies/${s.id}/items`, {
    user: users.owner,
    body: { recordId: recId, ply: ' 1 ', note: '一手锚点' },
  });
  assert.strictEqual(addOne.status, 200, JSON.stringify(addOne.data));
  d = await detail(users.owner, s.id);
  const anchorOne = d.data.items.find((x) => x.ply === 1);
  assert.ok(anchorOne && anchorOne.note === '一手锚点');
  assert.ok(d.data.items.every((x) => typeof x.ply === 'number'));

  // 非法 ply 删除：400 且不误删 0 手锚点
  for (const bad of ['abc', '1.5', -1]) {
    const r = await api('DELETE', `/api/studies/${s.id}/items/${encodeURIComponent(recId)}?ply=${encodeURIComponent(bad)}`, {
      user: users.owner,
    });
    assert.strictEqual(r.status, 400, `DELETE 非法 ply=${JSON.stringify(bad)} 应 400：${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.code, 'VALIDATION');
  }
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.items.length, 2, '非法删除不得误删任何锚点');
  assert.ok(d.data.items.some((x) => x.recordId === recId && x.ply === 0 && x.note === '零手锚点'));

  // 删除也用同一规范化：路径 recordId 首尾空白裁剪、query 数字字符串匹配，并级联其变着
  const v = await api('POST', `/api/studies/${s.id}/variations`, {
    user: users.owner,
    body: { recordId: ` ${recId} `, basePly: '0', moves: ['2g2f'], note: '锚点零' },
  });
  assert.strictEqual(v.status, 200, JSON.stringify(v.data));
  const delTrim = await api(
    'DELETE',
    `/api/studies/${s.id}/items/${encodeURIComponent(`  ${recId}  `)}?ply=${encodeURIComponent(' 0 ')}`,
    { user: users.owner },
  );
  assert.strictEqual(delTrim.status, 200, JSON.stringify(delTrim.data));
  d = await detail(users.owner, s.id);
  assert.deepStrictEqual(d.data.items.map((x) => [x.recordId, x.ply]), [[recId, 1]], '仅删除 0 手锚点');
  assert.deepStrictEqual(d.data.variations, [], '删条目应级联其变着');

  // 评论锚点同一口径：recordId 裁剪、数字字符串手数落为数值；非法手数拒绝且不入库
  const c = await api('POST', `/api/studies/${s.id}/comments`, {
    user: users.owner,
    body: { body: '锚点评论', recordId: `  ${recId}  `, ply: ' 2 ' },
  });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  assert.strictEqual(c.data.comment.recordId, recId);
  assert.strictEqual(c.data.comment.ply, 2);
  for (const bad of ['abc', '1.5', 1.5, -1, true, [1]]) {
    const r = await api('POST', `/api/studies/${s.id}/comments`, {
      user: users.owner,
      body: { body: '非法锚点评论', ply: bad },
    });
    assert.strictEqual(r.status, 400, `评论非法 ply=${JSON.stringify(bad)} 应 400：${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.code, 'VALIDATION');
  }
  const cDefault = await api('POST', `/api/studies/${s.id}/comments`, {
    user: users.owner,
    body: { body: '默认零手评论' },
  });
  assert.strictEqual(cDefault.status, 200);
  assert.strictEqual(cDefault.data.comment.recordId, null);
  assert.strictEqual(cDefault.data.comment.ply, 0);
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.comments.length, 2, '被拒评论不得入库');
});

test('邀请码来源：body.invite 为空串时仍回退 query / X-Study-Invite 头', async () => {
  const s = await createStudy(users.owner, { title: '邀请码来源研究', visibility: 'private' });
  const invite = s.inviteCode;

  // 请求头带有效邀请码，但 JSON body 里 invite 为空串（常见表单默认值）→ 应视为未在 body 提供
  const addByHeader = await fetch(`${base}/api/studies/${s.id}/items`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-token': users.invitee.token,
      'x-study-invite': invite,
    },
    body: JSON.stringify({ recordId: records.pub, ply: 0, note: '头部邀请码', invite: '' }),
  });
  assert.strictEqual(addByHeader.status, 200, `头部邀请码应生效：${await addByHeader.clone().text()}`);

  const cByHeader = await fetch(`${base}/api/studies/${s.id}/comments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-token': users.invitee.token,
      'x-study-invite': invite,
    },
    body: JSON.stringify({ body: '头部邀请码评论', invite: '' }),
  });
  assert.strictEqual(cByHeader.status, 200, `评论头部邀请码应生效：${await cByHeader.clone().text()}`);

  const vByHeader = await fetch(`${base}/api/studies/${s.id}/variations`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-token': users.invitee.token,
      'x-study-invite': invite,
    },
    body: JSON.stringify({ recordId: records.pub, basePly: 0, moves: ['2g2f'], invite: '' }),
  });
  assert.strictEqual(vByHeader.status, 200, `变着头部邀请码应生效：${await vByHeader.clone().text()}`);

  // query 提供邀请码、body.invite 为空串同样回退生效
  const cByQuery = await fetch(`${base}/api/studies/${s.id}/comments?invite=${encodeURIComponent(invite)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-account-token': users.invitee.token },
    body: JSON.stringify({ body: 'query 邀请码评论', invite: '' }),
  });
  assert.strictEqual(cByQuery.status, 200, `query 邀请码应生效：${await cByQuery.clone().text()}`);

  // GET detail 仍支持 query；显式错误 invite 不因头部有效码被放行（来源按优先级取第一个非空值）
  const okGet = await detail(users.invitee, s.id, invite);
  assert.strictEqual(okGet.status, 200);
  const badBody = await fetch(`${base}/api/studies/${s.id}/comments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-account-token': users.stranger.token,
      'x-study-invite': invite,
    },
    body: JSON.stringify({ body: '错误显式邀请码', invite: 'wrong-invite-code' }),
  });
  assert.strictEqual(badBody.status, 403, '显式非空错误 invite 不应回退到请求头');
});

test('删除评论刷新研究 updatedAt，研究列表按最新状态返回', async () => {
  const s = await createStudy(users.owner, { title: '评论删除更新时间', visibility: 'private' });
  const c = await api('POST', `/api/studies/${s.id}/comments`, {
    user: users.owner,
    body: { body: '待删除评论' },
  });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  const commentAt = c.data.comment.createdAt;
  await sleep(25);
  const beforeDelete = Date.now();
  const del = await api('DELETE', `/api/studies/${s.id}/comments/${c.data.comment.id}`, { user: users.owner });
  assert.strictEqual(del.status, 200, JSON.stringify(del.data));
  const list = await api('GET', '/api/studies', { user: users.owner });
  const row = list.data.studies.find((x) => x.id === s.id);
  assert.ok(row, '列表应包含该研究');
  assert.ok(row.updatedAt >= beforeDelete && row.updatedAt > commentAt,
    `删除评论后 updatedAt 应刷新：commentAt=${commentAt} updatedAt=${row.updatedAt}`);
});

test('旧研究补字段不改 updatedAt、旧空白 addedBy 归 owner；进程内锚点校验与 HTTP 一致（隔离库）', () => {
  const db = storage._getDb();
  const legacyOwner = 'c'.repeat(24);
  db.prepare('INSERT OR REPLACE INTO studies (id, ownerId, title, visibility, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
    .run('st_legacy_ts', legacyOwner, '旧时间研究', 'private', 100, 123456789);
  db.prepare('INSERT OR REPLACE INTO study_items (studyId, recordId, ply, note, sort, addedBy) VALUES (?, ?, ?, ?, ?, ?)')
    .run('st_legacy_ts', 'rec_old', 0, '旧备注', 0, '   ');

  // 惰性生成邀请码是补字段，不应把旧研究的 updatedAt 改成当前时间
  const d = studies.detail('st_legacy_ts', legacyOwner, '');
  assert.strictEqual(d.ok, true, JSON.stringify(d));
  assert.ok(d.study.inviteCode && d.study.inviteCode.length >= 16);
  assert.strictEqual(storage.getStudy('st_legacy_ts').updatedAt, 123456789, '补邀请码不应改写 updatedAt');
  // 仅空白的旧 addedBy 视作缺失，归 owner（与 NULL 旧条目一致）
  assert.strictEqual(d.items[0].addedBy, legacyOwner);

  // 进程内权限/锚点口径与 HTTP 一致
  const rec = recordStore.saveRecord({
    moves: ['7g7f', '3c3d'],
    names: ['先手', '后手'],
    playerIds: { b: legacyOwner, w: 'd'.repeat(24) },
    visibility: 'public',
  });
  const st = studies.create(legacyOwner, { title: '进程内锚点', visibility: 'private' }).study;
  const add = studies.addItem(legacyOwner, st.id, { recordId: `  ${rec.id}  `, ply: ' 0 ', note: '零手' });
  assert.strictEqual(add.ok, true, JSON.stringify(add));
  assert.deepStrictEqual(
    studies.detail(st.id, legacyOwner, '').items.map((x) => [x.recordId, x.ply]),
    [[rec.id, 0]],
  );
  const badAdd = studies.addItem(legacyOwner, st.id, { recordId: rec.id, ply: 'abc' });
  assert.strictEqual(badAdd.ok, false);
  assert.strictEqual(badAdd.code, 'VALIDATION');
  const badDel = studies.removeItem(legacyOwner, st.id, rec.id, 'abc');
  assert.strictEqual(badDel.ok, false);
  assert.strictEqual(badDel.code, 'VALIDATION');
  assert.ok(storage.getStudyItem(st.id, rec.id, 0), '非法删除不得误删 0 手锚点');
  const badComment = studies.addComment(legacyOwner, st.id, { body: '坏手数', ply: '1.5' });
  assert.strictEqual(badComment.ok, false);
  assert.strictEqual(badComment.code, 'VALIDATION');

  // 删除评论：非作者非 owner 仍 403；成功删除刷新 updatedAt
  const cm = studies.addComment(legacyOwner, st.id, { body: '待删评论' });
  assert.strictEqual(cm.ok, true, JSON.stringify(cm));
  assert.strictEqual(studies.removeComment('other-member', st.id, cm.comment.id).code, 'FORBIDDEN');
  const old = storage.getStudy(st.id);
  storage.putStudy({ ...old, updatedAt: 1000 });
  const del = studies.removeComment(legacyOwner, st.id, cm.comment.id);
  assert.strictEqual(del.ok, true, JSON.stringify(del));
  assert.ok(storage.getStudy(st.id).updatedAt > 1000, '删除评论应刷新研究 updatedAt');
});
