'use strict';

/**
 * study.js 详情生命周期回归（无浏览器/无服务器）：
 * 用最小 DOM + 延迟 fetch 在 vm 中运行研究页，验证延迟详情、关闭、旧表单、
 * 过期写结果与前端手数校验不会覆盖当前研究。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STUDY_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'study.js'), 'utf8');
const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

function makeElement(id) {
  const attrs = new Map();
  const listeners = {};
  return {
    id,
    hidden: false,
    innerHTML: '',
    textContent: '',
    value: '',
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    removeEventListener(ev, fn) { const a = listeners[ev] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    dispatch(ev, event) { (listeners[ev] || []).slice().forEach((fn) => fn(event)); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    focus() {},
    select() {},
  };
}

const ELEMENT_IDS = [
  'studyList', 'studyStats', 'studyFilter', 'studyFilterCountAll', 'studyFilterCountMine', 'studyFilterCountPublic',
  'studyStudies', 'studyCreateRow', 'studyGuest', 'studyDetail', 'studyCollection',
  'studyTitle', 'studyDescription', 'studyVisibility', 'studyRecordId', 'studyPly', 'studyNote', 'studyAddItem',
  'studyCommentBody', 'studyInviteLink', 'studyEditTitle', 'studyEditDescription', 'studyEditVisibility',
];

function detailPayload(id, opts = {}) {
  const mine = opts.mine !== undefined ? opts.mine : true;
  const study = {
    id,
    ownerId: 'owner_a',
    title: opts.title || `研究${id}`,
    description: '',
    visibility: opts.visibility || 'private',
    inviteCode: mine ? `invite-${id}` : undefined,
  };
  if (!mine) delete study.inviteCode;
  return {
    ok: true,
    study,
    items: opts.items || [],
    variations: opts.variations || [],
    comments: opts.comments || [],
    mine,
    canEdit: opts.canEdit !== undefined ? opts.canEdit : mine,
    canComment: opts.canComment !== undefined ? opts.canComment : mine,
  };
}

const ITEM_SHARED = {
  studyId: 'st_A',
  recordId: 'rec_shared',
  ply: 0,
  note: '共享锚点',
  sort: 0,
  addedBy: 'owner_a',
  name: '甲',
  canDelete: true,
  record: { id: 'rec_shared', names: ['甲', '乙'], result: 'b', moveCount: 1 },
};

function createEnv(opts = {}) {
  const elements = new Map();
  for (const id of ELEMENT_IDS) elements.set(id, makeElement(id));
  const toasts = [];
  const urls = [];
  const fetchCalls = [];
  const env = {
    elements,
    toasts,
    urls,
    fetchCalls,
    studiesList: opts.studiesList || [
      { id: 'st_A', title: '研究st_A', visibility: 'private', mine: true, itemCount: 1 },
      { id: 'st_B', title: '研究st_B', visibility: 'private', mine: true, itemCount: 0 },
    ],
  };
  const fetch = (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'GET' && url.startsWith('/api/studies/openings')) {
      return Promise.resolve(response({ ok: true, total: 0, publicTotal: 0, untagged: 0, list: [] }));
    }
    if (method === 'GET' && url === '/api/studies') {
      return Promise.resolve(response({ ok: true, studies: env.studiesList }));
    }
    const d = deferred();
    const call = {
      url,
      method,
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined,
      d,
    };
    env.fetchCalls.push(call);
    return d.promise;
  };
  const doc = { getElementById(id) { return elements.get(id) || null; } };
  const win = {
    UI: {
      $: (id) => elements.get(id) || null,
      esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      toast: (m) => toasts.push(m),
    },
    NAV: { getGuest: () => ({ id: 'acctA.token.sig', name: '甲' }) },
    I18N: null,
    location: { search: '', origin: 'http://127.0.0.1' },
    history: { replaceState(state, title, url) { urls.push(url); } },
    document: doc,
    confirm: () => true,
    Views: {},
  };
  win.window = win;
  env.win = win;
  env.doc = doc;
  env.fetch = fetch;
  return env;
}

async function mountEnv(opts = {}) {
  const env = createEnv(opts);
  const sandbox = {
    window: env.win,
    document: env.doc,
    fetch: env.fetch,
    URLSearchParams,
    console,
    JSON,
    Number,
    String,
    Array,
    Object,
    Promise,
    Date,
    Math,
    Error,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(STUDY_SRC, context, { filename: 'study.js' });
  env.view = env.win.Views.study;
  env.view.mount(env.elements.get('studyCollection'), opts.params || {});
  await flush(10);
  return env;
}

function findCalls(env, method, predicate) {
  return env.fetchCalls.filter((c) => c.method === method && predicate(c));
}
function findCall(env, method, predicate) {
  return findCalls(env, method, predicate)[0];
}
function respond(call, body, status = 200) {
  call.d.resolve(response(body, status));
}
function attrEl(attrs) {
  return { getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null) };
}
function clickWith(env, closestMap) {
  const target = { closest: (sel) => (Object.prototype.hasOwnProperty.call(closestMap, sel) ? closestMap[sel] : null) };
  env.elements.get('studyCollection').dispatch('click', { target });
}
const detailCall = (env, id) => findCall(env, 'GET', (c) => c.url.startsWith(`/api/studies/${id}`));

test('延迟详情响应不覆盖后打开的研究（A→B 乱序，A 最后返回仍停留在 B）', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  const callA = detailCall(env, 'st_A');
  assert.ok(callA, '应由深链发起 A 详情请求');

  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_B' }) });
  await flush(2);
  const callB = detailCall(env, 'st_B');
  assert.ok(callB, '点击后应发起 B 详情请求');
  assert.ok(callA.d && callB);

  respond(callB, detailPayload('st_B'));
  await flush();
  const detailEl = env.elements.get('studyDetail');
  assert.ok(detailEl.innerHTML.includes('研究st_B'));
  assert.ok(!detailEl.innerHTML.includes('研究st_A'));
  assert.strictEqual(env.urls[env.urls.length - 1], '/study?study=st_B');

  // A 的旧响应晚到：不得重开 A、不得改写 URL
  respond(callA, detailPayload('st_A'));
  await flush();
  assert.ok(detailEl.innerHTML.includes('研究st_B'), '过期 A 响应不得覆盖 B');
  assert.ok(!detailEl.innerHTML.includes('研究st_A'));
  assert.strictEqual(env.urls[env.urls.length - 1], '/study?study=st_B');
  assert.strictEqual(env.view && env.elements.get('studyDetail').hidden, false);
});

test('关闭详情后延迟详情响应不得重开或改写 URL', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  const callA = detailCall(env, 'st_A');
  assert.ok(callA);

  clickWith(env, { '[data-study-close]': {} });
  await flush(2);
  assert.strictEqual(env.elements.get('studyDetail').hidden, true);

  respond(callA, detailPayload('st_A'));
  await flush();
  assert.strictEqual(env.elements.get('studyDetail').hidden, true, '关闭后延迟响应不得重新显示详情');
  assert.strictEqual(env.elements.get('studyDetail').innerHTML, '');
  assert.strictEqual(env.urls[env.urls.length - 1], '/study');
});

test('切换等待期间旧详情表单不可操作新研究（不发删除/新增写请求）', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  respond(detailCall(env, 'st_A'), detailPayload('st_A', { items: [ITEM_SHARED] }));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('data-study-item-del="rec_shared"'));

  // 打开 B（详情请求挂起），旧 DOM 仍是 A
  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_B' }) });
  await flush(2);
  const callB = detailCall(env, 'st_B');
  assert.ok(callB);

  // 旧 A 的“移除条目”与“添加条目”表单都不能借 openId=B 发往 B
  clickWith(env, { '[data-study-item-del]': attrEl({ 'data-study-item-del': 'rec_shared', 'data-ply': '0' }) });
  // 旧详情的“删除研究”按钮同样不能在切换等待期间生效
  clickWith(env, {
    '#studyDetail': {},
    '[data-study-del]': attrEl({ 'data-study-del': 'st_A' }),
  });
  env.elements.get('studyRecordId').value = 'rec_shared';
  env.elements.get('studyPly').value = '0';
  clickWith(env, { '#studyAddItem': {} });
  await flush(4);
  assert.strictEqual(findCalls(env, 'DELETE', () => true).length, 0, '切换等待期间旧表单不得发出删除请求');
  assert.strictEqual(findCalls(env, 'POST', (c) => c.url.endsWith('/items')).length, 0, '切换等待期间旧表单不得发出新增请求');
  assert.strictEqual(findCalls(env, 'POST', (c) => c.url.startsWith('/api/studies/st_B')).length, 0);

  respond(callB, detailPayload('st_B'));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_B'));
  assert.ok(!env.elements.get('studyDetail').innerHTML.includes('研究st_A'));
});

test('过期写结果不覆盖其他视图：A 写完成后已切到 B，不重载 B 详情、不显示 A 的成功提示', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  respond(detailCall(env, 'st_A'), detailPayload('st_A'));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_A'));

  env.elements.get('studyRecordId').value = 'rec_1';
  env.elements.get('studyPly').value = '0';
  clickWith(env, { '#studyAddItem': {} });
  await flush(2);
  const postA = findCall(env, 'POST', (c) => c.url === '/api/studies/st_A/items');
  assert.ok(postA, '应发起 A 的新增条目请求');
  assert.strictEqual(postA.body.ply, 0);

  // 写请求未完成时切到 B 并渲染完成
  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_B' }) });
  await flush(2);
  const callB = detailCall(env, 'st_B');
  respond(callB, detailPayload('st_B'));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_B'));
  const bDetailBefore = findCalls(env, 'GET', (c) => c.url.startsWith('/api/studies/st_B')).length;

  // A 的新增请求此刻才成功返回：不得刷新/覆盖当前 B 视图，也不得弹出 A 的成功提示
  respond(postA, { ok: true, addedBy: 'acctA' });
  await flush(12);
  const bDetailAfter = findCalls(env, 'GET', (c) => c.url.startsWith('/api/studies/st_B')).length;
  assert.strictEqual(bDetailAfter, bDetailBefore, '过期 A 写结果不得触发 B 详情重载');
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_B'));
  assert.ok(!env.elements.get('studyDetail').innerHTML.includes('研究st_A'));
  assert.strictEqual(env.urls[env.urls.length - 1], '/study?study=st_B');
  assert.ok(!env.toasts.includes('已收藏'), '过期 A 写结果的成功提示不应出现在 B 视图');
});

test('A→B→A 同 id 新请求：旧写失败不因 detailData 为空报错，旧写成功不覆盖新表单', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  respond(detailCall(env, 'st_A'), detailPayload('st_A'));
  await flush();
  env.elements.get('studyRecordId').value = 'rec_1';
  env.elements.get('studyPly').value = '0';
  env.elements.get('studyCommentBody').value = '旧评论';
  clickWith(env, { '#studyAddItem': {} });
  clickWith(env, { '#studyCommentSend': {} });
  await flush(4);
  const oldItemPost = findCall(env, 'POST', (c) => c.url === '/api/studies/st_A/items');
  const oldCommentPost = findCall(env, 'POST', (c) => c.url === '/api/studies/st_A/comments');
  assert.ok(oldItemPost && oldCommentPost, '应发起旧 A 的表单写请求');

  // A → B → A：回到 A 的新请求尚未返回，detailData 为 null
  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_B' }) });
  await flush(2);
  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_A' }) });
  await flush(2);
  const aCalls = findCalls(env, 'GET', (c) => c.url.startsWith('/api/studies/st_A'));
  const newACall = aCalls[aCalls.length - 1];
  assert.strictEqual(aCalls.length, 2, '应发起新的 A 详情请求');

  // 旧评论写此时以 403 返回：不得读取 null.mine 抛错，也不得把旧错误提示到新详情
  respond(oldCommentPost, { ok: false, code: 'FORBIDDEN', error: '无权评论该研究' }, 403);
  await flush(6);
  assert.ok(!env.toasts.some((m) => m.includes('无权评论')), '旧确认错误不得显示在新详情流程中');

  // 新 A 详情成功渲染新表单
  respond(newACall, detailPayload('st_A', { title: '新A表单' }));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('新A表单'));
  const aBefore = aCalls.length;

  // 旧条目写成功此刻才返回：不得重载/覆盖新 A 表单，也不得弹旧成功提示
  respond(oldItemPost, { ok: true, addedBy: 'acctA' });
  await flush(12);
  const aAfter = findCalls(env, 'GET', (c) => c.url.startsWith('/api/studies/st_A')).length;
  assert.strictEqual(aAfter, aBefore, '旧写成功不得触发同 id 新表单的详情重载');
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('新A表单'));
  assert.ok(!env.toasts.includes('已收藏'));
});

test('过期创建完成不抢占已打开的其他研究', async () => {
  const env = await mountEnv();
  env.elements.get('studyTitle').value = '新建研究';
  env.elements.get('studyVisibility').value = 'private';
  clickWith(env, { '#studyCreate': {} });
  await flush(2);
  const postCreate = findCall(env, 'POST', (c) => c.url === '/api/studies');
  assert.ok(postCreate, '应发起创建研究请求');

  // 创建未完成时用户打开 B 并看到 B
  clickWith(env, { '[data-study-open]': attrEl({ 'data-study-open': 'st_B' }) });
  await flush(2);
  respond(detailCall(env, 'st_B'), detailPayload('st_B'));
  await flush();
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_B'));

  // 创建此时才成功返回：只更新列表，不得自动打开新研究覆盖 B
  const created = detailPayload('st_NEW').study;
  respond(postCreate, { ok: true, study: created });
  await flush(12);
  assert.strictEqual(findCall(env, 'GET', (c) => c.url.startsWith('/api/studies/st_NEW')), undefined, '过期创建结果不得发起新研究详情请求');
  assert.ok(env.elements.get('studyDetail').innerHTML.includes('研究st_B'));
  assert.strictEqual(env.urls[env.urls.length - 1], '/study?study=st_B');
});

test('前端手数校验：负数/小数/非数字不发请求；空值按 0，数字字符串按数值发送', async () => {
  const env = await mountEnv({ params: { study: 'st_A' } });
  respond(detailCall(env, 'st_A'), detailPayload('st_A'));
  await flush();
  env.elements.get('studyRecordId').value = 'rec_1';
  const itemPosts = () => findCalls(env, 'POST', (c) => c.url.endsWith('/items'));

  for (const bad of ['-1', '1.5', 'abc', '2x', '9007199254740992']) {
    env.elements.get('studyPly').value = bad;
    clickWith(env, { '#studyAddItem': {} });
    await flush(4);
    assert.strictEqual(itemPosts().length, 0, `非法手数 ${bad} 不应发起新增条目请求`);
    assert.ok(env.toasts[env.toasts.length - 1].includes('非负整数'), `非法手数 ${bad} 应提示非负整数`);
  }

  env.elements.get('studyPly').value = '';
  clickWith(env, { '#studyAddItem': {} });
  await flush(4);
  assert.strictEqual(itemPosts().length, 1);
  assert.strictEqual(itemPosts()[0].body.ply, 0, '空手数按 0 发送');
  assert.strictEqual(itemPosts()[0].url, '/api/studies/st_A/items');

  env.elements.get('studyPly').value = ' 2 ';
  clickWith(env, { '#studyAddItem': {} });
  await flush(4);
  assert.strictEqual(itemPosts().length, 2);
  assert.strictEqual(itemPosts()[1].body.ply, 2, '数字字符串按数值发送');
});
