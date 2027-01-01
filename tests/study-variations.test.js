'use strict';

/**
 * study-variations.test.js — 共享研究板「变着记录」专项回归（schema v8）。
 *
 * 覆盖：
 *  - FEATURE_STUDIES 关闭时新增变着接口 501；
 *  - 合法变着（数组 / 空白分隔字符串）进入 detail：字段、作者、排序、canDelete；
 *  - 空/非法 USI/121 手/首手不分叉/无对应条目/越界 basePly/非法走法/原谱终局后续被拒；
 *  - 无 invite / 错 invite / 轮换后旧 invite 禁加；受邀可加、不能删别人的，作者可删自己，owner 可删任意；
 *  - 私有研究对其它账号/访客 403 且不泄标题/变着/备注；私密棋谱对受邀者不返回变着；
 *  - 公开研究只公开棋谱；公开访客可看公开棋谱变着但无权限添加；
 *  - 删条目级联、删研究级联、删后再加条目不复活旧变着（HTTP + 进程内隔离库）；
 *  - 每研究 200 条变着上限 → 413；
 *  - schema v7 → v8 迁移、重复启动/重复迁移幂等；
 *  - 前端 study.js 使用 esc 转义备注/走法、无 inline handler、界面称「变着记录」、含锚点复盘链接。
 *
 * 进程内旧数据 / 迁移 / 存储级联用例使用独立隔离 DATA_DIR，绝不落到仓库 data/。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');
const WebSocket = require('ws');
const Database = require('better-sqlite3');
const { startServer, sleep } = require('./browser/harness');

const INPROC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-study-var-unit-'));
process.env.DATA_DIR = INPROC_DATA_DIR;
const storage = require('../src/storage');
const studies = require('../src/studies');
const migrations = require('../src/migrations');
const records = require('../src/records');
const game = require('../src/game');

const ADMIN_PASS = 'TestAdminPass123';
const PASSWORD = 'Zx9-kkqqw1';
const MATE_SFEN = '3pkp3/5R3/4G4/9/9/9/9/9/K8 b - 1';
const ORIG_MOVES = ['7g7f', '3c3d', '8h2b+'];

let server;
let base;
let wsBase;
let adminToken;
const users = {};
const recs = {};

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
    for (let i = 0; i < 400; i += 1) {
      const at = inbox.findIndex((m) => m.type === type && match(m.data));
      if (at >= 0) return inbox.splice(at, 1)[0].data;
      await sleep(15);
    }
    throw new Error(`没有收到 ${type}`);
  }
  send('auth', { guestId: auth });
  const hello = await next('hello');
  return { playerId: hello.playerId, next, send, close: () => ws.close() };
}

/** 用两个账号真实走完 moves 后认输，返回生成的棋谱 id（默认私有）。 */
async function playGameWithMoves(tokenA, tokenB, moves) {
  const a = await connect(tokenA);
  const b = await connect(tokenB);
  try {
    a.send('create_room', { timeControl: '10:00' });
    const created = await a.next('room_created');
    b.send('join_room', { code: created.code });
    const first = await a.next('state', (s) => s.seat && s.legalMoves && s.status === 'PLAYING');
    const black = first.seat === 'b' ? a : b;
    const white = black === a ? b : a;
    let mover = black;
    let waiter = white;
    for (const usi of moves) {
      mover.send('move', { usi });
      await waiter.next('state', (s) => Array.isArray(s.moves) && s.moves[s.moves.length - 1] === usi);
      [mover, waiter] = [waiter, mover];
    }
    black.send('resign');
    const over = await black.next('game_over');
    assert.ok(over.recordId, `game_over 未返回 recordId：${JSON.stringify(over)}`);
    return over.recordId;
  } finally {
    a.close();
    b.close();
  }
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

async function addItem(user, studyId, body) {
  return api('POST', `/api/studies/${encodeURIComponent(studyId)}/items`, { user, body });
}

async function addVariation(user, studyId, body) {
  return api('POST', `/api/studies/${encodeURIComponent(studyId)}/variations`, { user, body });
}

async function delVariation(user, studyId, variationId) {
  return api('DELETE', `/api/studies/${encodeURIComponent(studyId)}/variations/${encodeURIComponent(variationId)}`, { user });
}

async function detail(user, id, invite) {
  const q = invite !== undefined ? `?invite=${encodeURIComponent(invite)}` : '';
  return api('GET', `/api/studies/${encodeURIComponent(id)}${q}`, { user });
}

function assertVariationShape(v) {
  for (const k of ['id', 'recordId', 'basePly', 'moves', 'note', 'authorId', 'authorName', 'createdAt', 'canDelete']) {
    assert.ok(Object.prototype.hasOwnProperty.call(v, k), `变着应包含 ${k}`);
  }
  assert.ok(Array.isArray(v.moves), 'moves 必须是数组');
  assert.strictEqual(typeof v.basePly, 'number');
  assert.strictEqual(typeof v.createdAt, 'number');
  assert.strictEqual(typeof v.canDelete, 'boolean');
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

  users.owner = await register('var_owner');
  users.invitee = await register('var_invitee');
  users.stranger = await register('var_stranger');
  users.privOther = await register('var_secret_pine');
  users.pubOther = await register('var_public_rival');

  // 两局都有 3 手：私有棋谱仅 owner 可见；公开棋谱管理员公开，任何人可看。
  recs.priv = await playGameWithMoves(users.owner.token, users.privOther.token, ORIG_MOVES);
  recs.pub = await playGameWithMoves(users.owner.token, users.pubOther.token, ORIG_MOVES);
  await setRecordVisibility(recs.pub, 'public');
});

test.after(async () => {
  if (server) await server.close();
  try { storage._getDb().close(); } catch (_) { /* 已关闭 */ }
  try { fs.rmSync(INPROC_DATA_DIR, { recursive: true, force: true }); } catch (_) { /* Windows 锁文件忽略 */ }
});

// ---------------- 1. 开关 ----------------
test('FEATURE_STUDIES 关闭时变着接口返回 501', async () => {
  const off = await startServer({ FEATURE_STUDIES: '0', RATE_LIMIT_DISABLED: '1' });
  const offBase = `http://127.0.0.1:${off.port}`;
  try {
    for (const [method, p] of [
      ['POST', '/api/studies/st_x/variations'],
      ['DELETE', '/api/studies/st_x/variations/sv_x'],
    ]) {
      const res = await fetch(`${offBase}${p}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      const data = await res.json().catch(() => ({}));
      assert.strictEqual(res.status, 501, `${method} ${p} 应为 501`);
      assert.strictEqual(data.code, 'FEATURE_DISABLED');
    }
  } finally {
    await off.close();
  }
});

// ---------------- 2. 合法变着进入 detail ----------------
test('合法变着进入 detail：数组/空白字符串、字段完整、createdAt ASC、权限标记与原始备注保存', async () => {
  const s = await createStudy(users.owner, { title: '变着合法研究', visibility: 'private' });
  const invite = s.inviteCode;
  for (const ply of [0, 1, 2, 3]) {
    const item = await addItem(users.owner, s.id, { recordId: recs.pub, ply, note: `条目${ply}` });
    assert.strictEqual(item.status, 200, JSON.stringify(item.data));
  }

  // owner：数组 moves + 头部尾部空白 note（trim）
  const a = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: '  第一变着  ',
  });
  assert.strictEqual(a.status, 200, JSON.stringify(a.data));
  assert.ok(a.data.variation && /^sv_[0-9a-f]+$/.test(a.data.variation.id));
  assertVariationShape(a.data.variation);
  assert.strictEqual(a.data.variation.recordId, recs.pub);
  assert.strictEqual(a.data.variation.basePly, 0);
  assert.deepStrictEqual(a.data.variation.moves, ['2g2f']);
  assert.strictEqual(a.data.variation.note, '第一变着');
  assert.strictEqual(a.data.variation.authorId, users.owner.account.id);
  assert.strictEqual(a.data.variation.authorName, 'var_owner');
  assert.strictEqual(a.data.variation.canDelete, true);

  // 受邀者：空白分隔字符串（换行/制表符/多余空格）
  const b = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 2, moves: '  2g2f\n 8c8d\t ', note: '受邀字符串变着', invite,
  });
  assert.strictEqual(b.status, 200, JSON.stringify(b.data));
  assert.deepStrictEqual(b.data.variation.moves, ['2g2f', '8c8d'], '字符串应拆成 USI 数组');
  assert.strictEqual(b.data.variation.basePly, 2);
  assert.strictEqual(b.data.variation.authorId, users.invitee.account.id);
  assert.strictEqual(b.data.variation.authorName, 'var_invitee');

  // owner：原谱末尾（basePly = 原谱手数）无需分叉，空格 note → 空串
  const c = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 3, moves: ['8c8d', '2g2f'], note: '   ',
  });
  assert.strictEqual(c.status, 200, JSON.stringify(c.data));
  assert.strictEqual(c.data.variation.note, '');
  assert.deepStrictEqual(c.data.variation.moves, ['8c8d', '2g2f']);

  // 备注原样保存（HTML 由前端 esc 转义，不在后端改写成实体）
  const xss = '<img src=x onerror="alert(1)">';
  const x = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], note: xss,
  });
  assert.strictEqual(x.status, 200, JSON.stringify(x.data));
  assert.strictEqual(x.data.variation.note, xss);

  // owner 视角：4 条按 createdAt ASC，全部 canDelete
  const od = await detail(users.owner, s.id);
  assert.strictEqual(od.status, 200);
  assert.ok(Array.isArray(od.data.variations), 'detail 必须含 variations 数组');
  assert.strictEqual(od.data.variations.length, 4);
  assert.deepStrictEqual(
    od.data.variations.map((v) => v.note),
    ['第一变着', '受邀字符串变着', '', xss],
    'v7 detail 应按 createdAt ASC 返回变着',
  );
  for (let i = 0; i < od.data.variations.length; i += 1) {
    assertVariationShape(od.data.variations[i]);
    assert.strictEqual(od.data.variations[i].canDelete, true, 'owner 可删任意变着');
    if (i > 0) assert.ok(od.data.variations[i].createdAt >= od.data.variations[i - 1].createdAt);
  }
  assert.deepStrictEqual(od.data.variations[1].moves, ['2g2f', '8c8d']);

  // invitee 视角：自己的可删，owner 的不可删（只是 canDelete=false，不泄漏其他）
  const id = await detail(users.invitee, s.id, invite);
  assert.strictEqual(id.status, 200);
  assert.strictEqual(id.data.canEdit, true);
  assert.strictEqual(id.data.variations.length, 4);
  assert.deepStrictEqual(
    id.data.variations.map((v) => v.canDelete),
    [false, true, false, false],
    '受邀者仅可删自己的变着',
  );
  assert.strictEqual(id.data.variations[1].authorName, 'var_invitee');

  // 未登录不能添加（401）
  const noAuth = await addVariation(undefined, s.id, { recordId: recs.pub, basePly: 0, moves: ['2g2f'] });
  assert.strictEqual(noAuth.status, 401);
  assert.strictEqual(noAuth.data.code, 'AUTH');
});

// ---------------- 3. 校验拒绝 ----------------
test('变着校验：空/非法 USI/121 手/首手不分叉/无对应条目/越界 basePly/非法走法被拒', async () => {
  const s = await createStudy(users.owner, { title: '变着校验研究', visibility: 'private' });
  // 0..4：含越界锚点 4（原谱只有 3 手），用于验证越界拒绝不依赖“条目不存在”
  for (const ply of [0, 1, 2, 3, 4]) {
    assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply })).status, 200);
  }
  const base = { recordId: recs.pub, basePly: 0, moves: ['2g2f'] };
  const expectRejected = async (body, what, { status = 400, code = 'VALIDATION', match, studyId = s.id } = {}) => {
    const r = await addVariation(users.owner, studyId, body);
    assert.strictEqual(r.status, status, `${what} 应返回 ${status}，实际 ${r.status}：${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data.ok, false, what);
    assert.strictEqual(r.data.code, code, `${what} code 应为 ${code}：${JSON.stringify(r.data)}`);
    if (match) assert.match(String(r.data.error || ''), match, `${what} 错误信息应清晰`);
    return r;
  };
  const rejectIn = (studyId, body, what, opts = {}) => expectRejected(body, what, { ...opts, studyId });

  // 空 moves
  await expectRejected({ ...base, moves: [] }, '空数组');
  await expectRejected({ ...base, moves: '' }, '空字符串');
  await expectRejected({ ...base, moves: '  \n\t  ' }, '纯空白字符串');
  await expectRejected({ recordId: recs.pub, basePly: 0 }, '缺少 moves');
  await expectRejected({ ...base, moves: null }, 'moves=null');
  await expectRejected({ ...base, moves: [123] }, '数组含非字符串');
  await expectRejected({ ...base, moves: ['2g2f', ''] }, '数组含空走法');
  await expectRejected({ ...base, moves: ['2g2f', null] }, '数组含 null');

  // 非法 USI（正则不匹配）
  await expectRejected({ ...base, moves: ['7g7'] }, '非法 USI 7g7');
  await expectRejected({ ...base, moves: ['foo'] }, '非法 USI foo');
  await expectRejected({ ...base, moves: ['7g7f', 'abc'] }, '第二手非法 USI');
  await expectRejected({ ...base, moves: ['2g2f', 'P*5'] }, '打子缺少段');
  await expectRejected({ ...base, moves: ['2g2f', '8h2b++'] }, '多余升变符号');
  await expectRejected({ ...base, moves: ['2g2f 8c8d'] }, '数组单项含空格');
  await expectRejected({ ...base, moves: '2g2f,8c8d' }, '逗号分隔并非空白分隔');

  // 121 手（先于回放按数量拒绝）
  const many = Array(121).fill('2g2f');
  await expectRejected({ ...base, moves: many }, '121 手数组', { match: /120|最多/ });
  await expectRejected({ ...base, moves: many.join(' ') }, '121 手字符串', { match: /120|最多/ });

  // 首手必须与原谱下一手不同（必须分叉）
  await expectRejected({ ...base, basePly: 0, moves: ['7g7f'] }, 'basePly=0 首手同原谱 7g7f', { match: /分叉|不同/ });
  await expectRejected({ ...base, basePly: 1, moves: ['3c3d'] }, 'basePly=1 首手同原谱 3c3d', { match: /分叉|不同/ });
  await expectRejected({ ...base, basePly: 2, moves: ['8h2b+', '8c8d'] }, 'basePly=2 首手同原谱 8h2b+', { match: /分叉|不同/ });

  // 合法 USI 但回放非法（含打子无持驹、终局后续等）
  await expectRejected({ ...base, basePly: 0, moves: ['7g7e'] }, '歩走两格 7g7e', { match: /不合法/ });
  await expectRejected({ ...base, basePly: 0, moves: ['P*5e'] }, '无持驹打子 P*5e', { match: /不合法/ });
  await expectRejected({ ...base, basePly: 2, moves: ['2g2g'] }, '原地走子 2g2g', { match: /不合法/ });
  await expectRejected({ ...base, basePly: 3, moves: ['3c3d'] }, '原谱末尾后重复已移动的歩', { match: /不合法/ });
  // 首手合法分叉、但第二手非法
  await expectRejected({ ...base, basePly: 0, moves: ['2g2f', '8c8c'] }, '第二手非法 8c8c', { match: /不合法/ });

  // 越界/非法 basePly
  await expectRejected({ ...base, basePly: -1 }, 'basePly=-1');
  await expectRejected({ ...base, basePly: 5 }, 'basePly=5 超过原谱手数');
  await expectRejected({ ...base, basePly: 4, moves: ['8c8d'] }, 'basePly=4 越界（即使存在 ply=4 条目）', { match: /basePly|原谱|0/ });
  await expectRejected({ ...base, basePly: 1.5 }, 'basePly 小数');
  await expectRejected({ ...base, basePly: '1.5' }, 'basePly 小数字符串');
  await expectRejected({ ...base, basePly: 'abc' }, 'basePly 非数字');
  await expectRejected({ ...base, basePly: '' }, 'basePly 空串');
  await expectRejected({ ...base, basePly: null }, 'basePly=null');
  await expectRejected({ ...base, basePly: true }, 'basePly=true');
  await expectRejected({ ...base, basePly: [1] }, 'basePly 数组');
  await expectRejected({ recordId: recs.pub, moves: ['2g2f'] }, '缺少 basePly');

  // 无对应条目（404 NO_ITEM）
  const s2 = await createStudy(users.owner, { title: '变着无条目研究', visibility: 'private' });
  assert.strictEqual((await addItem(users.owner, s2.id, { recordId: recs.pub, ply: 0 })).status, 200);
  await rejectIn(
    s2.id,
    { recordId: recs.pub, basePly: 1, moves: ['8c8d'] },
    '条目 (pub, 1) 不存在',
    { status: 404, code: 'NO_ITEM' },
  );
  // s2 只挂了 pub 的条目；用同一 owner 可看的私有棋谱 priv 配 basePly=0 → 条目不存在
  await rejectIn(
    s2.id,
    { recordId: recs.priv, basePly: 0, moves: ['2g2f'] },
    '研究内不存在 (priv, 0) 条目',
    { status: 404, code: 'NO_ITEM' },
  );

  // 棋谱不存在 / 缺少 recordId（404 NO_RECORD）
  await expectRejected({ ...base, recordId: 'no_such_record' }, '棋谱不存在', { status: 404, code: 'NO_RECORD' });
  await expectRejected({ basePly: 0, moves: ['2g2f'] }, '缺少 recordId', { status: 404, code: 'NO_RECORD' });

  // 以上被拒请求均未落库：先确认 0 条，再验证 note 限长
  let d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.variations.length, 0, '被拒变着不应入库');

  const longNote = `  ${'备'.repeat(250)}  `;
  const okLong = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: longNote,
  });
  assert.strictEqual(okLong.status, 200, JSON.stringify(okLong.data));
  assert.strictEqual(okLong.data.variation.note, '备'.repeat(200), '备注应 trim 且限长 200');
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.variations.length, 1);
  assert.ok(d.data.variations[0].note.length <= 200);
});

// ---------------- 4. 邀请与删除权限 ----------------
test('邀请权限：无/错/轮换旧 invite 禁加；受邀可加不能删别人的；作者可删自己；owner 可删任意', async () => {
  const s = await createStudy(users.owner, { title: '变着权限研究', visibility: 'private' });
  const invite = s.inviteCode;
  for (const ply of [0, 1]) {
    assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply })).status, 200);
  }
  const body = { recordId: recs.pub, basePly: 0, moves: ['2g2f'] };

  // 未登录
  assert.strictEqual((await addVariation(undefined, s.id, body)).status, 401);

  // 无 invite / 错 invite：登录账号也不能加
  for (const user of [users.stranger, users.invitee]) {
    const noInv = await addVariation(user, s.id, body);
    assert.strictEqual(noInv.status, 403, '无 invite 应 403');
    assert.strictEqual(noInv.data.code, 'FORBIDDEN');
    const wrong = await addVariation(user, s.id, { ...body, invite: 'wrong-invite-code' });
    assert.strictEqual(wrong.status, 403, '错 invite 应 403');
    assert.strictEqual(wrong.data.code, 'FORBIDDEN');
  }

  // 受邀者持有效 invite 可加
  const iv = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], note: 'invitee 变着', invite,
  });
  assert.strictEqual(iv.status, 200, JSON.stringify(iv.data));
  const ivId = iv.data.variation.id;
  // owner 也可加
  const ov = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: 'owner 变着',
  });
  assert.strictEqual(ov.status, 200, JSON.stringify(ov.data));
  const ovId = ov.data.variation.id;

  // 其他账号 / 受邀者不能删别人的
  assert.strictEqual((await delVariation(users.stranger, s.id, ivId)).status, 403, '非成员不能删变着');
  assert.strictEqual((await delVariation(users.invitee, s.id, ovId)).status, 403, '受邀者不能删 owner 的变着');
  assert.strictEqual((await delVariation(users.stranger, s.id, ovId)).status, 403);

  // 作者可删自己的
  assert.strictEqual((await delVariation(users.invitee, s.id, ivId)).status, 200, '作者可删自己的变着');
  let d = await detail(users.owner, s.id);
  assert.deepStrictEqual(d.data.variations.map((v) => v.id), [ovId]);

  // owner 可删任意（含受邀者刚加的）
  const iv2 = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], note: 'invitee 第二变着', invite,
  });
  assert.strictEqual(iv2.status, 200);
  assert.strictEqual((await delVariation(users.owner, s.id, iv2.data.variation.id)).status, 200, 'owner 可删任意变着');
  d = await detail(users.owner, s.id);
  assert.deepStrictEqual(d.data.variations.map((v) => v.id), [ovId]);

  // 轮换 invite：旧码立即禁加；新码可用
  const rot = await api('POST', `/api/studies/${s.id}/invite/rotate`, { user: users.owner });
  assert.strictEqual(rot.status, 200, JSON.stringify(rot.data));
  const newCode = rot.data.inviteCode;
  assert.ok(newCode && newCode !== invite);
  const oldAdd = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], invite,
  });
  assert.strictEqual(oldAdd.status, 403, '轮换后旧 invite 禁加变着');
  assert.strictEqual(oldAdd.data.code, 'FORBIDDEN');
  assert.strictEqual((await detail(users.invitee, s.id, invite)).status, 403, '旧 invite 也不能查看');
  const newAdd = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], note: '新码变着', invite: newCode,
  });
  assert.strictEqual(newAdd.status, 200, JSON.stringify(newAdd.data));
  // 旧 invite 成员（作者本人）仍可删自己的变着；不要求当前 invite
  assert.strictEqual((await delVariation(users.invitee, s.id, newAdd.data.variation.id)).status, 200, '作者可删自己的变着');

  // 未登录 / 非作者删除
  assert.strictEqual((await delVariation(undefined, s.id, ovId)).status, 401);
  assert.strictEqual((await delVariation(users.invitee, s.id, ovId)).status, 403);
  // owner 可删任意，删完为空
  assert.strictEqual((await delVariation(users.owner, s.id, ovId)).status, 200);
  d = await detail(users.owner, s.id);
  assert.deepStrictEqual(d.data.variations, []);

  // 不存在 / 跨研究 variationId → 404 NO_VARIATION
  assert.strictEqual((await delVariation(users.owner, s.id, 'sv_not_exist')).status, 404);
  const s2 = await createStudy(users.owner, { title: '变着跨研究', visibility: 'private' });
  assert.strictEqual((await addItem(users.owner, s2.id, { recordId: recs.pub, ply: 0 })).status, 200);
  const vS2 = await addVariation(users.owner, s2.id, { recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: 's2 变着' });
  assert.strictEqual(vS2.status, 200);
  const cross = await delVariation(users.owner, s.id, vS2.data.variation.id);
  assert.strictEqual(cross.status, 404, '跨研究 variationId 应 404');
  assert.strictEqual(cross.data.code, 'NO_VARIATION');
  const still = await detail(users.owner, s2.id);
  assert.strictEqual(still.data.variations.length, 1, '跨研究删除不得误删原研究变着');
});

// ---------------- 5. 私有研究 / 私密棋谱脱敏 ----------------
test('私有研究：其他账号与访客 403 不泄变着；受邀者不返回私密棋谱变着', async () => {
  const secretTitle = '私密变着研究标题SecretZeta';
  const privNote = '私有棋谱变着备注SecretVarNote';
  const pubNote = '公开棋谱变着备注PublicVarNote';
  const s = await createStudy(users.owner, { title: secretTitle, visibility: 'private' });
  const invite = s.inviteCode;
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.priv, ply: 0, note: '私有棋谱条目' })).status, 200);
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 0, note: '公开棋谱条目' })).status, 200);

  // 私有棋谱变着（moves 用 2g2f 作特征；公开变着用 6i7h）
  const vPriv = await addVariation(users.owner, s.id, {
    recordId: recs.priv, basePly: 0, moves: ['2g2f'], note: privNote,
  });
  assert.strictEqual(vPriv.status, 200, JSON.stringify(vPriv.data));
  const vPub = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['6i7h'], note: pubNote,
  });
  assert.strictEqual(vPub.status, 200, JSON.stringify(vPub.data));

  // owner：两条都可见，私有棋谱变着也可见
  const od = await detail(users.owner, s.id);
  assert.strictEqual(od.status, 200);
  assert.strictEqual(od.data.variations.length, 2);
  assert.deepStrictEqual(od.data.variations.map((v) => v.recordId), [recs.priv, recs.pub]);
  assert.strictEqual(od.data.variations[0].note, privNote);

  // 无权限登录账号 / 公开访客：403 只带通用错误，不含标题、条目、评论、变着
  const assertNoLeak = (res, who) => {
    assert.strictEqual(res.status, 403, `${who} 应 403：${JSON.stringify(res.data)}`);
    assert.strictEqual(res.data.ok, false);
    assert.strictEqual(res.data.code, 'FORBIDDEN');
    assert.ok(!('study' in res.data) && !('items' in res.data) && !('comments' in res.data) && !('variations' in res.data),
      `${who} 403 不应返回研究数据字段`);
    const raw = JSON.stringify(res.data);
    for (const frag of [secretTitle, privNote, pubNote, '2g2f', '6i7h', 'secret_pine']) {
      assert.ok(!raw.includes(frag), `${who} 403 响应不应泄漏「${frag}」：${raw}`);
    }
  };
  assertNoLeak(await detail(users.stranger, s.id), '其他登录账号');
  assertNoLeak(await detail(undefined, s.id), '公开访客');
  assertNoLeak(await detail(users.stranger, s.id, 'wrong-invite'), '错误邀请码');
  assertNoLeak(await detail(users.stranger, s.id, `${invite} `), '带空格邀请码');

  // 私有研究不进入其他账号列表
  const list = await api('GET', '/api/studies', { user: users.stranger });
  assert.ok(!list.data.studies.some((x) => x.id === s.id), '私有研究不得出现在他人列表');

  // 受邀者凭 invite 可看研究，但私密棋谱条目不返回记录；其变着也不返回
  const inv = await detail(users.invitee, s.id, invite);
  assert.strictEqual(inv.status, 200, JSON.stringify(inv.data));
  assert.strictEqual(inv.data.canEdit, true);
  assert.strictEqual(inv.data.items.length, 2);
  const privItem = inv.data.items.find((x) => x.recordId === recs.priv);
  assert.strictEqual(privItem.record, null, '私密棋谱对受邀者必须为空');
  assert.strictEqual(privItem.recordHidden, true);
  const pubItem = inv.data.items.find((x) => x.recordId === recs.pub);
  assert.ok(pubItem.record && pubItem.record.id === recs.pub);
  assert.deepStrictEqual(inv.data.variations.map((v) => v.recordId), [recs.pub], '受邀者只能看到公开棋谱的变着');
  assert.strictEqual(inv.data.variations.length, 1);
  assert.strictEqual(inv.data.variations[0].note, pubNote);
  assert.strictEqual(inv.data.variations[0].canDelete, false);
  const invRaw = JSON.stringify(inv.data);
  for (const frag of [privNote, '2g2f', 'secret_pine', 'var_secret_pine']) {
    assert.ok(!invRaw.includes(frag), `受邀者响应不应出现「${frag}」：${invRaw}`);
  }
  assert.ok(invRaw.includes(pubNote), '公开棋谱变着应正常返回');
});

// ---------------- 6. 公开研究 ----------------
test('公开研究：访客可看公开棋谱变着但无权限添加；仅公开棋谱可加；私密棋谱变着仍脱敏', async () => {
  const s = await createStudy(users.owner, { title: '公开变着研究', visibility: 'public' });
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 0 })).status, 200);
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 1 })).status, 200);
  const ownerVar = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['6i7h'], note: '公开棋谱变着',
  });
  assert.strictEqual(ownerVar.status, 200, JSON.stringify(ownerVar.data));

  // 公开访客：可看公开棋谱变着；无 invite 不渲染/不允许添加、不能删、不返回邀请码
  const gd = await detail(undefined, s.id);
  assert.strictEqual(gd.status, 200);
  assert.strictEqual(gd.data.canEdit, false);
  assert.strictEqual(gd.data.canComment, false);
  assert.strictEqual(gd.data.mine, false);
  assert.ok(!Object.prototype.hasOwnProperty.call(gd.data.study, 'inviteCode'));
  assert.deepStrictEqual(gd.data.variations.map((v) => v.id), [ownerVar.data.variation.id]);
  assert.strictEqual(gd.data.variations[0].canDelete, false, '访客不能删变着');
  const guestAdd = await addVariation(undefined, s.id, { recordId: recs.pub, basePly: 0, moves: ['2g2f'] });
  assert.strictEqual(guestAdd.status, 401, '游客添加变着需登录 401');

  // 任意登录账号无 invite：可看可评论，但不可加/删变着
  const sd = await detail(users.stranger, s.id);
  assert.strictEqual(sd.status, 200);
  assert.strictEqual(sd.data.canEdit, false);
  assert.strictEqual(sd.data.canComment, true);
  assert.strictEqual(sd.data.variations.length, 1);
  assert.strictEqual(sd.data.variations[0].canDelete, false);
  const strangerAdd = await addVariation(users.stranger, s.id, { recordId: recs.pub, basePly: 1, moves: ['8c8d'] });
  assert.strictEqual(strangerAdd.status, 403, '公开研究无 invite 也不能加变着');
  assert.strictEqual((await delVariation(users.stranger, s.id, ownerVar.data.variation.id)).status, 403);

  // 受邀者：可给公开棋谱加变着；detail 中自己的可删、owner 的不可删
  const invitedVar = await addVariation(users.invitee, s.id, {
    recordId: recs.pub, basePly: 1, moves: ['8c8d'], note: '受邀公开变着', invite: s.inviteCode,
  });
  assert.strictEqual(invitedVar.status, 200, JSON.stringify(invitedVar.data));
  const id = await detail(users.invitee, s.id, s.inviteCode);
  assert.strictEqual(id.status, 200);
  assert.strictEqual(id.data.canEdit, true);
  assert.deepStrictEqual(id.data.variations.map((v) => v.canDelete), [false, true]);

  // 公开研究仅公开棋谱：先把私密棋谱条目放进私有研究，再转公开
  const sp = await createStudy(users.owner, {
    title: '公开仅公开棋谱', visibility: 'private', description: '转公开脱敏验证',
  });
  assert.strictEqual((await addItem(users.owner, sp.id, { recordId: recs.priv, ply: 0 })).status, 200);
  const privVar = await addVariation(users.owner, sp.id, {
    recordId: recs.priv, basePly: 0, moves: ['2g2f'], note: '私密棋谱变着SecretTrans',
  });
  assert.strictEqual(privVar.status, 200, JSON.stringify(privVar.data));
  const patch = await api('PATCH', `/api/studies/${sp.id}`, { user: users.owner, body: { visibility: 'public' } });
  assert.strictEqual(patch.status, 200, JSON.stringify(patch.data));

  // 转公开后 owner 也不能再给私密棋谱加变着（400 PRIVATE_RECORD，与条目口径一致）
  const badAdd = await addVariation(users.owner, sp.id, {
    recordId: recs.priv, basePly: 0, moves: ['6i7h'], note: '不应写入',
  });
  assert.strictEqual(badAdd.status, 400, JSON.stringify(badAdd.data));
  assert.strictEqual(badAdd.data.code, 'PRIVATE_RECORD');

  // 公开访客 / 其他账号 / 受邀者看公开研究：私密棋谱及其变着全部脱敏
  for (const [who, user, inv] of [['访客', undefined, undefined], ['其他登录账号', users.stranger, undefined], ['受邀者', users.invitee, sp.inviteCode]]) {
    const d = await detail(user, sp.id, inv);
    assert.strictEqual(d.status, 200, `${who} 应可看公开研究`);
    assert.strictEqual(d.data.items.length, 1);
    assert.strictEqual(d.data.items[0].record, null);
    assert.strictEqual(d.data.items[0].recordHidden, true);
    assert.deepStrictEqual(d.data.variations, [], `${who} 不应看到私密棋谱变着`);
    const raw = JSON.stringify(d.data);
    for (const frag of ['私密棋谱变着SecretTrans', '2g2f', 'secret_pine', 'var_secret_pine']) {
      assert.ok(!raw.includes(frag), `${who} 响应不应泄漏「${frag}」：${raw}`);
    }
  }
  // owner 自己仍可看到自己有权查看的私密棋谱变着（沿用 records.canView）
  const ownSp = await detail(users.owner, sp.id);
  assert.strictEqual(ownSp.status, 200);
  assert.strictEqual(ownSp.data.variations.length, 1);
  assert.strictEqual(ownSp.data.variations[0].note, '私密棋谱变着SecretTrans');
});

// ---------------- 7. 级联删除（HTTP） ----------------
test('删条目级联删变着且重新加条目不复活；删研究级联删变着', async () => {
  const s = await createStudy(users.owner, { title: '变着级联研究', visibility: 'private' });
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 0, note: '待级联条目' })).status, 200);
  const v1 = await addVariation(users.owner, s.id, { recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: '级联变着A' });
  const v2 = await addVariation(users.owner, s.id, { recordId: recs.pub, basePly: 0, moves: ['6i7h'], note: '级联变着B' });
  assert.strictEqual(v1.status, 200);
  assert.strictEqual(v2.status, 200);
  let d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.variations.length, 2);

  // 删条目 → 变着一并消失
  const delItem = await api('DELETE', `/api/studies/${s.id}/items/${encodeURIComponent(recs.pub)}?ply=0`, { user: users.owner });
  assert.strictEqual(delItem.status, 200, JSON.stringify(delItem.data));
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.items.length, 0);
  assert.deepStrictEqual(d.data.variations, [], '删条目应级联删对应变着');

  // 再加回同 (recordId, ply) 条目：旧变着不得复活
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 0, note: '重新加回' })).status, 200);
  d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.items.length, 1);
  assert.deepStrictEqual(d.data.variations, [], '重新加条目不得复活旧变着');

  // 新加变着正常，删研究后级联清理（接口 404）
  const v3 = await addVariation(users.owner, s.id, { recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: '新变着' });
  assert.strictEqual(v3.status, 200);
  d = await detail(users.owner, s.id);
  assert.deepStrictEqual(d.data.variations.map((v) => v.note), ['新变着']);
  const delStudy = await api('DELETE', `/api/studies/${s.id}`, { user: users.owner });
  assert.strictEqual(delStudy.status, 200, JSON.stringify(delStudy.data));
  assert.strictEqual((await detail(users.owner, s.id)).status, 404);
  // 删除后的 variationId 也不可再删（研究已不存在 404）
  const afterDel = await delVariation(users.owner, s.id, v3.data.variation.id);
  assert.strictEqual(afterDel.status, 404);
});

// ---------------- 8. 进程内隔离库：级联、终局校验 ----------------
test('进程内存储级联：删条目只清同 (recordId, ply) 变着、重加不复活、删研究清空', () => {
  const ownerId = 'a'.repeat(24);
  const otherId = 'b'.repeat(24);
  const rec = records.saveRecord({
    moves: ORIG_MOVES,
    names: ['先手', '后手'],
    playerIds: { b: ownerId, w: otherId },
    visibility: 'private',
  });
  const st = studies.create(ownerId, { title: '进程内级联', visibility: 'private' });
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 0 }).ok, true);
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 1 }).ok, true);
  const v0 = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 0, moves: ['2g2f'], note: 'v0' });
  const v1 = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 1, moves: ['8c8d'], note: 'v1' });
  assert.strictEqual(v0.ok, true, JSON.stringify(v0));
  assert.strictEqual(v1.ok, true, JSON.stringify(v1));
  assert.strictEqual(storage.countStudyVariations(st.study.id), 2);

  // 删 (rec, 0) 条目：只清 basePly=0 的变着，basePly=1 的保留
  assert.strictEqual(studies.removeItem(ownerId, st.study.id, rec.id, 0).ok, true);
  assert.strictEqual(storage.getStudyVariation(v0.variation.id), null);
  assert.ok(storage.getStudyVariation(v1.variation.id), '其它锚点的变着不应被误删');
  assert.strictEqual(storage.countStudyVariations(st.study.id), 1);

  // 重新加回 (rec, 0) 条目：旧 v0 不复活，detail 只剩 v1
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 0 }).ok, true);
  let d = studies.detail(st.study.id, ownerId, '');
  assert.strictEqual(d.ok, true);
  assert.deepStrictEqual(d.variations.map((v) => v.id), [v1.variation.id], '重新加条目不得复活旧变着');
  // 新加变着可以，删 (rec, 1) 只清 v1，保留新 v0b
  const v0b = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 0, moves: ['6i7h'], note: 'v0b' });
  assert.strictEqual(v0b.ok, true, JSON.stringify(v0b));
  assert.strictEqual(studies.removeItem(ownerId, st.study.id, rec.id, 1).ok, true);
  assert.strictEqual(storage.getStudyVariation(v1.variation.id), null);
  assert.ok(storage.getStudyVariation(v0b.variation.id));
  d = studies.detail(st.study.id, ownerId, '');
  assert.deepStrictEqual(d.variations.map((v) => v.note), ['v0b']);

  // 删研究：所有变着清空（含孤儿/其它条目）
  assert.strictEqual(studies.remove(ownerId, st.study.id).ok, true);
  assert.strictEqual(storage.getStudyVariation(v0b.variation.id), null);
  assert.strictEqual(storage.countStudyVariations(st.study.id), 0);
});

test('进程内校验：原谱终局后继续被拒、合法分叉可加、越界 basePly 被拒', () => {
  const ownerId = 'c'.repeat(24);
  const otherId = 'd'.repeat(24);
  const rec = records.saveRecord({
    startSfen: MATE_SFEN,
    moves: ['4b5b'],
    names: ['先手', '后手'],
    playerIds: { b: ownerId, w: otherId },
    visibility: 'private',
  });
  const mateReplay = game.replayMoves(['4b5b'], MATE_SFEN);
  assert.strictEqual(mateReplay.ok, true);
  assert.strictEqual(mateReplay.game.isGameOver(), true, '夹具原谱应以詰み终局');

  const st = studies.create(ownerId, { title: '终局变着', visibility: 'private' });
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 0 }).ok, true);
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 1 }).ok, true);
  assert.strictEqual(studies.addItem(ownerId, st.study.id, { recordId: rec.id, ply: 2 }).ok, true); // 越界锚点

  // 首手与原谱下一手相同：必须分叉
  const same = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 0, moves: ['4b5b'] });
  assert.strictEqual(same.ok, false);
  assert.strictEqual(same.code, 'VALIDATION');
  assert.match(same.error, /分叉|不同/);
  // 首手不同且合法：可以添加（原谱起点 + 4b4c）
  const alt = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 0, moves: ['4b4c'], note: '不将死' });
  assert.strictEqual(alt.ok, true, JSON.stringify(alt));
  assert.strictEqual(alt.variation.basePly, 0);
  // 原谱终局后继续：basePly=1 后走 6a6b 必须被拒
  const afterMate = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 1, moves: ['6a6b'] });
  assert.strictEqual(afterMate.ok, false);
  assert.strictEqual(afterMate.code, 'VALIDATION');
  assert.match(afterMate.error, /不合法|结束|终局|非法/);
  // 原谱只有 1 手：即使存在 ply=2 条目，basePly=2 也越界
  const beyond = studies.addVariation(ownerId, st.study.id, { recordId: rec.id, basePly: 2, moves: ['6a6b'] });
  assert.strictEqual(beyond.ok, false);
  assert.strictEqual(beyond.code, 'VALIDATION');
  assert.match(beyond.error, /basePly|原谱/);
  // 只有合法的 alt 入库
  const d = studies.detail(st.study.id, ownerId, '');
  assert.strictEqual(d.variations.length, 1);
  assert.strictEqual(d.variations[0].note, '不将死');
});

// ---------------- 9. 每研究上限 200 → 413 ----------------
test('每研究变着上限 200：第 201 条返回 413，已有 200 条保留', { timeout: 60000 }, async () => {
  const s = await createStudy(users.owner, { title: '变着上限研究', visibility: 'private' });
  assert.strictEqual((await addItem(users.owner, s.id, { recordId: recs.pub, ply: 0 })).status, 200);
  for (let i = 0; i < 200; i += 1) {
    const r = await addVariation(users.owner, s.id, {
      recordId: recs.pub, basePly: 0, moves: ['2g2f'], note: `变着${i}`,
    });
    assert.strictEqual(r.status, 200, `第 ${i + 1} 条应成功：${JSON.stringify(r.data)}`);
  }
  const over = await addVariation(users.owner, s.id, {
    recordId: recs.pub, basePly: 0, moves: ['6i7h'], note: '第201条',
  });
  assert.strictEqual(over.status, 413, `第 201 条应 413：${JSON.stringify(over.data)}`);
  assert.strictEqual(over.data.ok, false);
  assert.strictEqual(over.data.code, 'VARIATION_LIMIT');
  assert.ok(over.data.error);
  const d = await detail(users.owner, s.id);
  assert.strictEqual(d.data.variations.length, 200, '上限拒绝后仍保留前 200 条');
  assert.ok(!d.data.variations.some((v) => v.note === '第201条'));
});

// ---------------- 10. 迁移 v7 → v8 与幂等 ----------------
test('schema v7 → v8 迁移：建变着表/索引、保留旧数据，重复迁移与重复启动幂等', () => {
  assert.strictEqual(migrations.CURRENT_VERSION, 8);
  const v8 = migrations.MIGRATIONS.find((m) => m.version === 8);
  assert.ok(v8 && v8.name === 'study-variations');

  // 进程内库已完成迁移；再次 apply 必须无操作（重复启动幂等）
  const inprocAgain = migrations.apply(storage._getDb());
  assert.strictEqual(inprocAgain.to, 8);
  assert.strictEqual(inprocAgain.applied.length, 0);

  // 独立旧库：完整 v7 schema + 旧数据
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-study-var-mig-'));
  const file = path.join(dir, 'v7.db');
  const old = new Database(file);
  try {
    old.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7');
      CREATE TABLE studies (
        id TEXT PRIMARY KEY, ownerId TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT, inviteCode TEXT,
        visibility TEXT NOT NULL DEFAULT 'private', createdAt INTEGER, updatedAt INTEGER
      );
      CREATE INDEX idx_studies_owner ON studies(ownerId, updatedAt);
      CREATE UNIQUE INDEX idx_studies_invite ON studies(inviteCode) WHERE inviteCode IS NOT NULL AND inviteCode <> '';
      CREATE TABLE study_items (
        studyId TEXT NOT NULL, recordId TEXT NOT NULL, ply INTEGER NOT NULL DEFAULT 0,
        note TEXT, sort INTEGER NOT NULL DEFAULT 0, addedBy TEXT,
        PRIMARY KEY (studyId, recordId, ply)
      );
      CREATE INDEX idx_study_items_study ON study_items(studyId, sort);
      CREATE TABLE study_comments (
        id TEXT PRIMARY KEY, studyId TEXT NOT NULL, recordId TEXT,
        ply INTEGER NOT NULL DEFAULT 0, authorId TEXT NOT NULL, body TEXT NOT NULL, createdAt INTEGER NOT NULL
      );
      CREATE INDEX idx_study_comments_study ON study_comments(studyId, createdAt);
      INSERT INTO studies (id, ownerId, title, description, inviteCode, visibility, createdAt, updatedAt)
        VALUES ('st_v7', 'owner_v7', 'v7 旧研究', 'v7 描述', '0123456789abcdef01234567', 'private', 100, 100);
      INSERT INTO study_items (studyId, recordId, ply, note, sort, addedBy)
        VALUES ('st_v7', 'rec_v7', 0, 'v7 旧条目', 0, 'owner_v7');
      INSERT INTO study_comments (id, studyId, recordId, ply, authorId, body, createdAt)
        VALUES ('sc_v7', 'st_v7', 'rec_v7', 0, 'owner_v7', 'v7 旧评论', 101);
    `);
    const result = migrations.apply(old);
    assert.strictEqual(result.from, 7);
    assert.strictEqual(result.to, 8);
    assert.deepStrictEqual(result.applied.map((x) => x.version), [8]);

    const cols = old.prepare('PRAGMA table_info(study_variations)').all();
    assert.deepStrictEqual(
      cols.map((c) => c.name),
      ['id', 'studyId', 'recordId', 'basePly', 'moves', 'note', 'authorId', 'createdAt'],
      'study_variations 列应与契约一致',
    );
    assert.deepStrictEqual(cols.filter((c) => c.pk).map((c) => c.name), ['id'], 'id 为主键');
    for (const name of ['studyId', 'recordId', 'basePly', 'moves', 'authorId', 'createdAt']) {
      assert.strictEqual(cols.find((c) => c.name === name).notnull, 1, `${name} 应为 NOT NULL`);
    }
    const idxName = 'idx_study_variations_lookup';
    const indexes = old.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    assert.ok(indexes.includes(idxName));
    const idxCols = old.prepare(`PRAGMA index_info('${idxName}')`).all().map((c) => c.name);
    assert.deepStrictEqual(idxCols, ['studyId', 'recordId', 'basePly', 'createdAt'], '索引列顺序应为 (studyId, recordId, basePly, createdAt)');

    // 旧 v7 数据完整保留
    const st = old.prepare('SELECT * FROM studies WHERE id = ?').get('st_v7');
    assert.strictEqual(st.title, 'v7 旧研究');
    assert.strictEqual(st.description, 'v7 描述');
    assert.strictEqual(st.inviteCode, '0123456789abcdef01234567');
    assert.strictEqual(old.prepare('SELECT note FROM study_items WHERE studyId = ?').get('st_v7').note, 'v7 旧条目');
    assert.strictEqual(old.prepare('SELECT body FROM study_comments WHERE id = ?').get('sc_v7').body, 'v7 旧评论');

    // 新表可正常写入变着，旧数据不受影响
    old.prepare(`INSERT INTO study_variations (id, studyId, recordId, basePly, moves, note, authorId, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('sv_v7', 'st_v7', 'rec_v7', 0, JSON.stringify(['2g2f']), '迁移后变着', 'owner_v7', 102);
    const vr = old.prepare('SELECT * FROM study_variations WHERE id = ?').get('sv_v7');
    assert.strictEqual(vr.moves, JSON.stringify(['2g2f']));
    assert.strictEqual(vr.note, '迁移后变着');

    // 重复 apply（重复启动）：不再执行任何迁移，数据保留
    const again = migrations.apply(old);
    assert.strictEqual(again.from, 8);
    assert.strictEqual(again.to, 8);
    assert.strictEqual(again.applied.length, 0);
    assert.strictEqual(old.prepare('SELECT COUNT(*) AS n FROM study_variations').get().n, 1);
    // 直接重跑 v8.up 也幂等（IF NOT EXISTS）
    assert.doesNotThrow(() => v8.up(old));
    assert.strictEqual(old.prepare('SELECT COUNT(*) AS n FROM study_variations').get().n, 1);
    // 迁移后的旧库可继续正常打开研究（换到 storage 语义层面：表结构已具备）
    assert.strictEqual(old.prepare('SELECT COUNT(*) AS n FROM studies').get().n, 1);
  } finally {
    old.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------- 11. 前端契约（静态） ----------------
test('前端 study.js/study.css 契约：变着记录文案、esc 转义、无 inline handler、锚点链接与折叠表单', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'study.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'study.css'), 'utf8');

  // 明确称「变着记录」并含添加/删除/空态文案
  for (const label of ['变着记录', '添加变着记录', '还没有变着记录。', '查看锚点局面', '第 {n} 手后', '变着走法（USI']) {
    assert.ok(js.includes(label), `study.js 应包含文案「${label}」`);
  }
  // 邀请提示更新：可加条目/变着/评论
  const hintLine = js.split('\n').find((l) => l.includes('持链接的登录成员可查看此研究')) || '';
  assert.ok(hintLine.includes('变着'), '邀请提示应说明可加变着');
  assert.ok(hintLine.includes('条目') && hintLine.includes('评论'), '邀请提示应保留条目/评论');
  // 锚点复盘链接：/review?id=...&ply=basePly
  assert.ok(js.includes('href="/review?id=${encodeURIComponent(r.id)}&ply=${encodeURIComponent(Number(it.ply) || 0)}"'), '条目应含查看锚点局面链接');
  // 折叠添加表单：details/summary + canEdit 条件 + 失败保留输入（失败分支不重渲染）
  assert.ok(js.includes('<details class="study-var-add">'), '添加表单应可折叠（details）');
  assert.ok(js.includes('detailData.canEdit'), '添加表单/按钮应以服务端 canEdit 为准');
  assert.ok(js.includes("const varSubmit = t.closest('[data-study-var-submit]');"), '事件委托应处理添加');
  assert.ok(js.includes("const varDel = t.closest('[data-study-var-del]');"), '事件委托应处理删除');
  assert.ok(js.includes('const msg = (e.status === 403'), '添加失败应保留输入并提示错误');
  assert.ok(js.includes('errEl.textContent = msg'), '失败提示应写入表单内联区域');
  // 无 inline handler（不出现 onclick=/onchange= 等属性）
  assert.ok(!/\son(?:click|change|input|submit|error|load)\s*=/.test(js), 'study.js 不得含 inline handler');
  // esc 转义：变着备注/走法/作者/时间，以及条目备注/评论
  for (const expr of [
    '${esc(v.note)',
    '${esc(moves)}',
    '${esc(v.authorName',
    '${esc(formatTime(v.createdAt))}',
    '${esc(it.note)}',
    '${esc(c.body)}',
  ]) {
    assert.ok(js.includes(expr), `study.js 应对变着/备注字段使用 esc：缺少 ${expr}`);
  }
  assert.ok(!js.includes('innerHTML = `${v.note') && !js.includes('innerHTML = `${moves'), '变着备注/走法不得未经 esc 直出');
  // 删除按钮是否渲染只由服务端 canDelete 决定
  assert.ok(js.includes('v.canDelete ?'), '变着删除按钮应按 canDelete 渲染');
  // 无权限时（canEdit=false）不渲染添加表单由 variationsHtml 的 canAdd 条件控制
  assert.ok(js.includes('const canAdd = !!(detailData && detailData.canEdit)'), '添加表单应仅在 canEdit 时渲染');
  // 折叠/锚点/等宽折行样式
  assert.ok(css.includes('.study-var-add'));
  assert.ok(css.includes('.study-var-moves'));
  const movesRule = css.slice(css.indexOf('.study-var-moves {'), css.indexOf('.study-var-note {'));
  assert.ok(movesRule.includes('font-family') && movesRule.includes('monospace'), 'USI 序列应为等宽字体');
  assert.ok(movesRule.includes('white-space: pre-wrap') && movesRule.includes('overflow-wrap: anywhere'), 'USI 序列应可折行');
  assert.ok(css.includes('.study-var-note') && css.includes('overflow-wrap: anywhere'), '备注应可断行');
  assert.ok(css.includes('@media (max-width: 640px)'), '应保留手机断点');
  // SPA 卸载：事件监听通过 teardown 解绑
  assert.ok(js.includes('collection.addEventListener(\'click\', onClick)') && js.includes('collection.removeEventListener(\'click\', onClick)'), '点击事件应可随 SPA 卸载解绑');
});

test('锚点规范化统一：条目与变着一致裁剪 recordId、接受同一数字字符串，非法 ply 均拒绝', () => {
  const ownerId = 'e'.repeat(24);
  const otherId = 'f'.repeat(24);
  const rec = records.saveRecord({
    moves: ORIG_MOVES,
    names: ['先手', '后手'],
    playerIds: { b: ownerId, w: otherId },
    visibility: 'private',
  });
  const st = studies.create(ownerId, { title: '锚点规范化统一', visibility: 'private' }).study;

  // 同一种输入写法（首尾空白 recordId + 带空白数字字符串 ply），条目与变着都应解析到 (rec.id, 1)
  const add = studies.addItem(ownerId, st.id, { recordId: `  ${rec.id}  `, ply: ' 1 ', note: '一手锚点' });
  assert.strictEqual(add.ok, true, JSON.stringify(add));
  const v = studies.addVariation(ownerId, st.id, {
    recordId: `  ${rec.id}  `, basePly: ' 1 ', moves: ['8c8d'], note: '同锚点变着',
  });
  assert.strictEqual(v.ok, true, JSON.stringify(v));
  assert.strictEqual(v.variation.basePly, 1);
  assert.strictEqual(v.variation.recordId, rec.id);
  assert.deepStrictEqual(
    studies.detail(st.id, ownerId, '').items.map((it) => [it.recordId, it.ply]),
    [[rec.id, 1]],
  );

  // 非法手数在条目新增/删除与变着上同一口径拒绝，且不误删已有锚点及其变着
  for (const bad of ['abc', '1.5', 1.5, -1, '2x', true, [1]]) {
    const item = studies.addItem(ownerId, st.id, { recordId: rec.id, ply: bad, note: '坏锚点' });
    assert.strictEqual(item.ok, false, `非法条目 ply=${JSON.stringify(bad)} 应被拒`);
    assert.strictEqual(item.code, 'VALIDATION');
    const del = studies.removeItem(ownerId, st.id, rec.id, bad);
    assert.strictEqual(del.ok, false, `非法删除 ply=${JSON.stringify(bad)} 应被拒`);
    assert.strictEqual(del.code, 'VALIDATION');
  }
  assert.ok(storage.getStudyItem(st.id, rec.id, 1), '非法输入不得删除已有锚点');
  assert.ok(storage.getStudyVariation(v.variation.id), '非法输入不得级联删除已有变着');
  assert.strictEqual(studies.detail(st.id, ownerId, '').items[0].note, '一手锚点', '非法输入不得覆盖已有备注');

  // 删除同样裁剪 recordId 并接受数字字符串手数；条目与其变着一并清理
  const del = studies.removeItem(ownerId, st.id, `  ${rec.id}  `, ' 1 ');
  assert.strictEqual(del.ok, true, JSON.stringify(del));
  assert.strictEqual(storage.getStudyItem(st.id, rec.id, 1), null);
  assert.strictEqual(storage.getStudyVariation(v.variation.id), null);
  assert.strictEqual(storage.countStudyVariations(st.id), 0);
});
