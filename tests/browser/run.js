'use strict';

/**
 * 对局页的浏览器测试：`npm run test:browser [名称片段]`（需要本机装有 Chrome）。
 * 不在 `npm test` 里：依赖浏览器，且断线判负要真的等 60 秒。
 */
const test = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const WebSocket = require('ws');
const { startServer, startProxy, startChrome, startGame, boardReady, move, moveCount, sleep } = require('./harness');

const only = process.argv[2] || '';
const connText = '(document.querySelector("#playConnState")?.textContent || "")';
const bannerText = '(document.querySelector("#banner.show") && document.querySelector("#bannerText").textContent)';
const opponentBar = 'document.querySelector("#topPlayerBar").innerText';

/** 把场景里注册的两个账号通过 WS 真实下几手后认输，返回生成棋谱 id（两人都可查看） */
async function playStudyRecord(wsBase, tokenA, tokenB, moves) {
  const connect = async (token) => {
    const ws = new WebSocket(`${wsBase}/ws`);
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(raw)));
    await once(ws, 'open');
    const send = (type, data = {}) => ws.send(JSON.stringify({ type, data }));
    const next = async (type, match = () => true) => {
      for (let i = 0; i < 500; i += 1) {
        const at = inbox.findIndex((m) => m.type === type && match(m.data));
        if (at >= 0) return inbox.splice(at, 1)[0].data;
        await sleep(15);
      }
      throw new Error(`没有收到 ${type}`);
    };
    send('auth', { guestId: token });
    await next('hello');
    return { send, next, close: () => ws.close() };
  };
  const a = await connect(tokenA);
  const b = await connect(tokenB);
  try {
    a.send('create_room', { timeControl: '10:00' });
    const created = await a.next('room_created');
    b.send('join_room', { code: created.code });
    const first = await a.next('state', (s) => s.seat && s.legalMoves && s.status === 'PLAYING');
    let mover = first.seat === 'b' ? a : b;
    let waiter = mover === a ? b : a;
    for (const usi of moves) {
      mover.send('move', { usi });
      await waiter.next('state', (s) => Array.isArray(s.moves) && s.moves[s.moves.length - 1] === usi);
      [mover, waiter] = [waiter, mover];
    }
    const black = first.seat === 'b' ? a : b;
    black.send('resign');
    const over = await black.next('game_over');
    assert.ok(over.recordId, 'game_over 未返回 recordId');
    return over.recordId;
  } finally {
    a.close();
    b.close();
  }
}

/** 每个场景独占服务、浏览器和两名玩家；a 走代理，可以单独断网 */
function scenario(name, opts, run) {
  test(name, { timeout: 120000, skip: !name.includes(only) }, async (t) => {
    const server = await startServer(opts.env);
    t.after(() => server.close());
    const net = await startProxy(server.port);
    t.after(() => net.close());
    const chrome = await startChrome();
    t.after(() => chrome.close());
    const a = await chrome.open(net.origin, opts.page);
    const b = await chrome.open(`http://127.0.0.1:${server.port}`, opts.page);
    const { black, white } = await startGame(a, b, opts.timeControl);
    await run({ a, b, black, white, net, server });
    assert.deepStrictEqual([...a.errors, ...b.errors], [], '页面报错');
  });
}

scenario('共用棋局：吃子升变、感想战、棋谱复盘与练习', { env: { FEATURE_ANIME: '1' }, page: { width: 1440, height: 900 } }, async ({ black, white }) => {
  const mode = (id) => black.wait(`!!document.querySelector('[data-stage-mode="${id}"] [data-stage-target="${id}"][aria-current="page"]')`, id);
  await mode('play');
  await black.wait('document.querySelectorAll(".stage-flank:not([hidden]) img").length === 2', '宽屏角色图已加载');
  await black.eval('Settings.set("animeMode", "classic")');
  await black.wait('!document.querySelector(".stage-flank:not([hidden])")', '传统道场隐藏角色');
  await black.eval('Settings.set("animeMode", "full")');
  await black.eval('window.hits = []; document.addEventListener("shogi-impact", e => hits.push(e.detail))');
  await move(black, '7g7f', [black, white]);
  await move(white, '3c3d', [black, white]);
  await move(black, '8h2b+', [black, white]);
  const hits = await black.eval('hits');
  assert.strictEqual(hits.length, 3);
  assert.ok(hits[2].capture && hits[2].promote);
  await white.click('#btnResign');
  await mode('demo');
  await black.click('#btnDemoClaim');
  await black.wait('document.querySelector("#btnDemoTransfer").checkVisibility() && !document.querySelector("#banner.show")', '领取演示后棋盘不被遮挡');
  await black.goto('/profile#records');
  await black.wait('document.querySelectorAll(".record-item[data-href]").length >= 2', '最近与全部棋谱');
  assert.ok(await black.eval('[...document.querySelectorAll(".record-item[data-href]")].every(e => /3\\s*手/.test(e.innerText))'));
  await black.click('.record-item[data-href]');
  await mode('review');
  await black.click('#btnNext');
  await black.wait('document.querySelector("#rvCursor").textContent.trim().startsWith("1")', '复盘前进一手');
  await black.click('#btnPrev');
  await black.click('[data-stage-target="practice"]');
  await mode('practice');
  await black.click('.cell[data-sq="7g"]');
  await black.click('.cell[data-sq="7f"]');
  await black.click('#practiceUndo');
  await black.wait('!!document.querySelector(".cell[data-sq=\\"7g\\"] .piece-img")', '练习悔棋');
});

scenario('段位：个人页徽章与升段、定级演出只播一次', { page: { width: 1440, height: 900 } }, async ({ black }) => {
  await black.goto('/profile');
  await black.wait('document.querySelector("#pRank") && document.querySelector("#pRank").textContent.trim() === "定级中"', '新玩家显示定级中');
  await black.eval(`RankUI.renderProfileRank(document.querySelector('#pRank'), document.querySelector('#pRankSub'), ${JSON.stringify({
    key: 'dan1', label: '初段', tier: 'dan', provisional: false, rating: 1568,
    highest: { key: 'dan2', label: '二段' }, next: { key: 'dan2', label: '二段', min: 1700, need: 88 },
    protection: { threshold: 1570, losses: 1, remaining: 2, atRisk: true },
    history: [
      { at: Date.UTC(2026, 0, 1, 4), direction: 'placed', from: null, to: '一级', elo: 1601 },
      { at: Date.UTC(2026, 0, 2, 4), direction: 'up', from: '一级', to: '初段', elo: 1612 },
    ],
  })}, document.querySelector('#pRankHistory'))`);
  await black.wait('document.querySelector("#pRank").textContent === "初段" && document.querySelector("#pRank").classList.contains("rank-tier-dan") && document.querySelector("#pRankSub").textContent.includes("当前低于降段线 1570") && document.querySelector("#pRankSub").textContent.includes("已连续 1 场") && document.querySelector("#pRankSub").textContent.includes("再连续 2 场低于该线，将降段") && document.querySelector("#pRankSub").textContent.includes("最高 二段") && document.querySelector("#pRankSub").textContent.includes("距二段还需 88 ELO") && !document.querySelector("#pRankHistory").hidden && document.querySelector("#pRankHistory").textContent.includes("晋升 初段") && document.querySelector("#pRankHistory").textContent.includes("2026-01-02") && document.querySelector("#pRankHistory").textContent.includes("定级 一级")', '个人页段位徽章、保护提示与历程');

  const up = {
    status: 'FINISHED', rated: true, roomId: 'rank-test-up',
    rankChanges: {
      b: {
        direction: 'up', at: 101, elo: 1612, delta: 12,
        prev: { key: 'kyu1', label: '一级' }, current: { key: 'dan1', label: '初段' },
        rank: {
          key: 'dan1', label: '初段', tier: 'dan', provisional: false,
          next: { key: 'dan2', label: '二段', min: 1700, need: 88 },
          protection: { threshold: 1570, losses: 0, remaining: 3 },
        },
      },
    },
  };
  await black.eval(`RankUI.maybeCelebrate(${JSON.stringify(up)}, 'b')`);
  await black.wait('!!document.querySelector("#rankOverlay:not([hidden])") && document.querySelector("#rankTitle").textContent === "升段 · 初段" && document.querySelector("#rankCrest").textContent === "初" && /升段 \\/ RANK UP/.test(document.querySelector("#rankKicker").textContent)', '升段演出出现');
  assert.ok(await black.eval(`document.querySelector('#rankPath').textContent.includes('一级') && document.querySelector('#rankPath').textContent.includes('初段') && document.querySelector('#rankNote').textContent.includes('ELO 1612')`), '演出展示新旧段位与 ELO');
  await black.click('#rankClose');
  await black.wait('document.querySelector("#rankOverlay").hidden', '关闭演出');
  await black.eval(`RankUI.maybeCelebrate(${JSON.stringify(up)}, 'b')`);
  await sleep(150);
  assert.strictEqual(await black.eval('document.querySelector("#rankOverlay").hidden'), true, '同一局重复推送不重播');

  const placed = JSON.parse(JSON.stringify(up));
  placed.roomId = 'rank-test-placed';
  placed.rankChanges.b.direction = 'placed';
  placed.rankChanges.b.at = 202;
  placed.rankChanges.b.prev = null;
  placed.rankChanges.b.current = { key: 'kyu1', label: '一级' };
  placed.rankChanges.b.rank = {
    key: 'kyu1', label: '一级', tier: 'kyu', provisional: false,
    next: { key: 'dan1', label: '初段', min: 1600, need: 92 },
  };
  await black.eval(`RankUI.maybeCelebrate(${JSON.stringify(placed)}, 'b')`);
  await black.wait('document.querySelector("#rankTitle").textContent === "定级完成 · 一级" && /定级完成 \\/ PLACED/.test(document.querySelector("#rankKicker").textContent)', '定级完成演出');
  await black.resize(390, 844);
  const fits = await black.eval(`(() => { const r = document.querySelector('.rank-ceremony').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; })()`);
  assert.ok(fits, '手机尺寸下段位演出不溢出');
  await black.click('#rankClose');

  const down = JSON.parse(JSON.stringify(up));
  down.roomId = 'rank-test-down';
  down.rankChanges.b.direction = 'down';
  down.rankChanges.b.at = 303;
  await black.eval(`RankUI.maybeCelebrate(${JSON.stringify(down)}, 'b')`);
  await sleep(150);
  assert.strictEqual(await black.eval('document.querySelector("#rankOverlay").hidden'), true, '降段只轻提示，不弹出升段演出');
});

scenario('复盘成长：关键手定位走错前局面并画出实战与推荐箭头', { env: { FEATURE_ANALYSIS: '1' }, page: { width: 1440, height: 900 } }, async ({ black, white }) => {
  const both = [black, white];
  await move(black, '7g7f', both);
  await move(white, '3c3d', both);
  await move(black, '8h2b+', both);
  await white.click('#btnResign');
  await black.wait('!!document.querySelector("#demoBar") && document.querySelector("#demoBar").checkVisibility() && !!document.querySelector("#btnDemoClaim")', '终局并落谱');
  await black.goto('/profile#records');
  await black.wait('!!document.querySelector(".record-item[data-href]")', '棋谱列表');
  await black.click('.record-item[data-href]');
  await black.wait('!!new URLSearchParams(location.search).get("id") && !!document.querySelector("#btnAnalyze")', '进入复盘');
  const recordId = await black.eval('new URLSearchParams(location.search).get("id")');
  const data = {
    recordId, engine: 'Fairy-Stockfish WASM', depth: 12, movetime: 250, createdAt: Date.now(),
    positions: [
      { ply: 0, cp: 0, bestmove: '7g7f', pv: ['7g7f'] },
      { ply: 1, cp: 0, bestmove: '2b3c', pv: ['2b3c'] },
      { ply: 2, cp: 200, bestmove: '2g2f', pv: ['2g2f'] },
      { ply: 3, cp: -200, bestmove: '2b3c', pv: ['2b3c'] },
    ],
    summary: { blunders: 1, mistakes: 1, inaccuracies: 0, moves: [] },
  };
  await black.eval(`AnalysisEngine.saveCached(${JSON.stringify(recordId)}, ${JSON.stringify(data)})`);
  const older = { ...data, recordId: 'growth-other-record', createdAt: data.createdAt - 86400000 };
  await black.eval(`AnalysisEngine.saveCached(${JSON.stringify(older.recordId)}, ${JSON.stringify(older)})`);
  await black.eval('location.reload()');
  await black.wait('!!document.querySelector("#rvGrowth") && document.querySelectorAll(".rv-growth-item").length === 2', '关键手列表出现');
  assert.ok(await black.eval(`(() => { const b = document.querySelector('#rvGrowthReport'); if (!b || b.hidden) return false; const t = b.textContent.replace(/\\s+/g, ' '); return t.includes('本机复盘摘要') && t.includes('近 2 局') && t.includes('有效 6 手') && t.includes('66.7') && t.includes('开局') && t.includes('样本不足') && t.includes('双方走子合计'); })()`), '本机复盘摘要展示样本、密度、阶段与样本不足提示');
  assert.ok(await black.eval(`!!document.querySelector('.rv-growth-item.rv-growth-mistake[data-ply="2"]') && !!document.querySelector('.rv-growth-item.rv-growth-blunder[data-ply="3"]') && document.querySelector('.rv-growth-item[data-ply="2"] .rv-growth-played').textContent.includes('３四歩') && document.querySelector('.rv-growth-item[data-ply="2"] .rv-growth-best').textContent.includes('３三角')`), '显示失误、恶手与实战/推荐着法');
  await black.click('.rv-growth-item[data-ply="3"]');
  await black.wait(`document.querySelector('.rv-growth-item[data-ply="3"]').classList.contains('is-active') && document.querySelector('#rvCursor').textContent.trim().startsWith('2') && !!document.querySelector('.rv-arrow-layer')`, '定位到走错前局面并显示箭头');
  assert.ok(await black.eval(`document.querySelector('.rv-arrow-layer svg').children.length >= 2`), '绘制实战与推荐箭头');
  await black.click('#btnNext');
  await black.wait(`!document.querySelector('.rv-arrow-layer') && !document.querySelector('.rv-growth-item.is-active')`, '离开问题手局面后自动收起');
});

scenario('本地 AI 陪练：自动应手、提示、悔棋与执后手切换', { env: { FEATURE_ANALYSIS: '1' }, page: { width: 1440, height: 900 } }, async ({ black }) => {
  await black.goto('/practice');
  await black.wait('!!document.querySelector("#practiceRestart") && !document.querySelector("#practiceRestart").disabled && !document.querySelector("#practiceUndo").disabled === false', '练习页加载');
  assert.strictEqual(await black.eval('document.querySelector("#practiceAiBar").hidden'), true, '默认保持同屏双人模式');
  await black.click('[data-practice-mode="ai"]');
  await black.wait('!document.querySelector("#practiceAiBar").hidden && document.querySelector("#practiceBottomLabel").textContent.includes("你") && document.querySelector("#practiceTopLabel").textContent.includes("本地 AI")', '切到 AI 模式');
  assert.strictEqual(await black.eval('document.querySelector("#practiceUndo").disabled'), true, '开局尚未走子时不能悔棋');
  await black.click('.cell[data-sq="7g"]');
  await black.click('.cell[data-sq="7f"]');
  await black.wait('document.querySelectorAll("#practiceMoves .practice-move").length === 2 && document.querySelector("#practiceTurn").textContent.includes("先手行棋") && !document.querySelector("#practiceUndo").disabled', '本地 AI 自动应手', 30000);
  const movesAfterAi = await black.eval('Array.from(document.querySelectorAll("#practiceMoves .practice-move-usi")).map((e) => e.textContent.trim())');
  assert.strictEqual(movesAfterAi.length, 2);
  assert.strictEqual(movesAfterAi[0], '7g7f');
  assert.match(movesAfterAi[1], /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\\*[1-9][a-i])$/);

  await black.click('#practiceHint');
  await black.wait('/提示：推荐着法\\s+(?:[1-9][a-i][1-9][a-i]\\+?|[PLNSGBR]\\*[1-9][a-i])/.test(document.querySelector("#practiceStatus").textContent)', '提示返回推荐着法', 30000);
  assert.strictEqual(await black.eval('document.querySelectorAll("#practiceMoves .practice-move").length'), 2, '提示只给建议，不替玩家落子');

  await black.click('#practiceUndo');
  await black.wait('document.querySelectorAll("#practiceMoves .practice-move").length === 0 && document.querySelector("#practiceStatus").textContent.includes("悔棋")', '悔棋一次退回玩家上一手之前');

  await black.eval(`(() => { const s = document.querySelector('#practiceAiSide'); s.value = 'w'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await black.wait('document.querySelectorAll("#practiceMoves .practice-move").length === 1 && document.querySelector("#practiceTurn").textContent.includes("后手行棋") && document.querySelector("#practiceBottomLabel").textContent.includes("你") && document.querySelector("#practiceBottomLabel").textContent.includes("后手")', '切到执后手后 AI 先手一步并轮到玩家', 30000);
  assert.strictEqual(await black.eval('document.querySelectorAll("#practiceMoves .practice-move").length'), 1);
  await black.click('.cell[data-sq="3c"]');
  await black.click('.cell[data-sq="3d"]');
  await black.wait('document.querySelectorAll("#practiceMoves .practice-move").length === 3 && document.querySelector("#practiceTurn").textContent.includes("后手行棋")', '玩家后手落子后 AI 再应一手', 30000);
  await black.resize(390, 844);
  await sleep(400);
  assert.ok(await black.eval(`document.documentElement.scrollWidth <= innerWidth && (() => { const r = document.querySelector('#practiceAiBar').getBoundingClientRect(); return !document.querySelector('#practiceAiBar').hidden && r.left >= -1 && r.right <= innerWidth + 1; })()`), '手机尺寸下 AI 控件不横向溢出');
});

scenario('共享研究：创建、邀请协作、评论转义与权限分离', { env: { FEATURE_STUDIES: '1' }, page: { width: 1280, height: 900 } }, async ({ black, white, server }) => {
  const base = `http://127.0.0.1:${server.port}`;
  const register = async (username) => {
    const res = await fetch(`${base}/api/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'Zx9-kkqqw1' }),
    });
    const data = await res.json();
    assert.strictEqual(res.status, 200, `注册 ${username}：${JSON.stringify(data)}`);
    return data;
  };
  const owner = await register('studyowner01');
  const mate = await register('studymate01');
  // 两个账号真实走 7g7f → 3c3d 后认输：生成双方都可查看的私有棋谱，用于条目与分叉变着
  const recId = await playStudyRecord(base.replace('http', 'ws'), owner.token, mate.token, ['7g7f', '3c3d']);
  const setGuest = (page, data) => page.eval(`localStorage.setItem('tdshogi_guest', ${JSON.stringify(JSON.stringify({ id: data.token, name: data.account.username, avatar: null }))})`);
  await setGuest(black, owner);
  await black.goto('/study');
  await black.wait('!!document.querySelector("#studyCreate") && !!document.querySelector("#studyTitle")', '研究页加载');
  await black.eval(`(() => {
    document.querySelector('#studyTitle').value = '共同研究·角换';
    document.querySelector('#studyDescription').value = '私密研究：一起拆角换与银交换。';
    document.querySelector('#studyVisibility').value = 'private';
  })()`);
  await black.click('#studyCreate');
  await black.wait('!!document.querySelector("#studyDetail:not([hidden])") && !!document.querySelector("#studyInviteLink")', '创建后打开研究详情并出现邀请链接');
  const link = await black.eval('document.querySelector("#studyInviteLink").value');
  assert.match(link, /\/study\?study=st_[0-9a-f]+&invite=[0-9a-f]+/);
  const invitePath = new URL(link).pathname + new URL(link).search;

  await black.eval(`(() => {
    document.querySelector('#studyRecordId').value = ${JSON.stringify(recId)};
    document.querySelector('#studyPly').value = '1';
    document.querySelector('#studyNote').value = '从七六步后的白方应手研究';
  })()`);
  await black.click('#studyAddItem');
  await black.wait('!!document.querySelector(".study-item") && !!document.querySelector(".study-vars") && !!document.querySelector("details.study-var-add")', 'owner 添加锚点条目后出现变着记录区');

  await black.eval(`(() => {
    document.querySelector('#studyEditTitle').value = '共同研究·角换与银交换';
    document.querySelector('#studyEditDescription').value = '更新后的研究说明';
  })()`);
  await black.click('[data-study-save]');
  await black.wait('document.querySelector(".study-detail-title").textContent === "共同研究·角换与银交换" && document.querySelector(".study-detail-desc").textContent.includes("更新后的研究说明")', 'owner 保存标题与说明');

  await setGuest(white, mate);
  await white.goto(invitePath);
  await white.wait('!!document.querySelector("#studyDetail:not([hidden])") && document.querySelector(".study-detail-title").textContent === "共同研究·角换与银交换" && document.querySelector(".study-badge.is-role").textContent.includes("受邀协作")', '受邀成员凭邀请链接打开私有研究');
  assert.strictEqual(await white.eval('!!document.querySelector("[data-study-save]") || !!document.querySelector("[data-study-rotate]") || !!document.querySelector("#studyInviteLink")'), false, '受邀成员看不到管理按钮与邀请码');
  await white.wait('!!document.querySelector(".study-item .study-vars") && !!document.querySelector("details.study-var-add [data-study-var-submit]")', '受邀成员看到条目与添加变着表单');
  await white.eval(`(() => {
    document.querySelector('details.study-var-add').open = true;
    document.querySelector('.study-var-moves-input').value = '3c3d 2g2f';
    document.querySelector('.study-var-note-input').value = '不能沿用原谱同手';
  })()`);
  await white.click('[data-study-var-submit]');
  await white.wait('!!document.querySelector(".study-var-error:not([hidden])") && document.querySelector(".study-var-moves-input").value === "3c3d 2g2f"', '未分叉变着被拒且保留输入');
  assert.ok((await white.eval('document.querySelector(".study-var-error").textContent')).includes('不同'), '变着错误提示说明须与原谱不同');
  await white.eval(`(() => {
    document.querySelector('.study-var-moves-input').value = '8c8d 2g2f';
    document.querySelector('.study-var-note-input').value = '<b>换一步</b>';
  })()`);
  await white.click('[data-study-var-submit]');
  await white.wait('document.querySelectorAll(".study-var").length === 1 && document.querySelector(".study-var-moves").textContent === "8c8d 2g2f" && document.querySelector(".study-var-note").textContent.includes("<b>换一步</b>")', '受邀成员添加合法变着并转义显示');
  assert.strictEqual(await white.eval('!document.querySelector(".study-var-note b") && !!document.querySelector(".study-var [data-study-var-del]") && window.__studyXss === undefined'), true, '变着备注不会执行 HTML，作者可删除自己的变着');
  await white.eval(`document.querySelector('#studyCommentBody').value = '<img src=x onerror="window.__studyXss=1"> 这里先补银交换，再看角换';`);
  await white.click('#studyCommentSend');
  await white.wait('document.querySelectorAll(".study-comment-body").length === 1 && document.querySelector(".study-comment-body").textContent.includes("<img src=x")', '评论已提交并按文本显示');
  assert.strictEqual(await white.eval('window.__studyXss === undefined && !document.querySelector(".study-comment-body img")'), true, '评论中的 HTML 不会执行');
  assert.strictEqual(await white.eval('document.querySelectorAll(".study-comment [data-comment-del]").length === 1'), true, '评论作者可以删除自己的评论');

  await black.goto(invitePath);
  await black.wait('!!document.querySelector(".study-comment-body") && document.querySelector(".study-comment-body").textContent.includes("<img src=x") && !!document.querySelector("#studyInviteLink") && document.querySelector(".study-var-moves").textContent === "8c8d 2g2f" && !!document.querySelector(".study-var [data-study-var-del]")', 'owner 找回研究并看到变着与评论');
  assert.strictEqual(await black.eval('window.__studyXss === undefined && !document.querySelector(".study-var-note b") && !!document.querySelector(".study-comment [data-comment-del]")'), true, 'owner 可管理变着与评论且 XSS 未执行');
  await black.resize(390, 844);
  assert.ok(await black.eval(`document.documentElement.scrollWidth <= innerWidth && (() => { const r = document.querySelector('#studyDetail').getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1; })()`), '手机尺寸下研究详情不横向溢出');
});

scenario('超时：读秒用尽判负，升变选择框一并收起', { timeControl: '10sec' }, async ({ black, white }) => {
  const both = [black, white];
  await move(black, '7g7f', both);
  await move(white, '3c3d', both);
  await black.click('.cell[data-sq="8h"]');
  await black.click('.cell[data-sq="2b"]');
  await black.wait('document.querySelector("#btnPromote").checkVisibility()', '升变框');
  for (const p of both) assert.match(await p.wait(bannerText, '胜负横幅', 20000), /对手超时/);
  assert.strictEqual(await black.eval('document.querySelector("#btnPromote").checkVisibility()'), false);
});

scenario('断线重连：双方提示正确，错过的走子会补上', {}, async ({ a, b, black, white, net }) => {
  const both = [black, white];
  if (black === a) await move(black, '7g7f', both); // 轮到 b 走
  net.cut();
  await a.wait(`${connText}.includes('正在重连')`, '断线方提示');
  await b.wait(`${opponentBar}.includes('断线')`, '对手看到断线');
  await move(b, b === black ? '7g7f' : '3c3d');
  const count = await b.eval(moveCount);
  net.restore();
  await a.wait(`${connText} === '' && ${moveCount} === ${count}`, '补上错过的走子', 15000);
  // 回归：此前对手要等到下一手才会撤掉“断线 · 将判你获胜”
  await b.wait(`!${opponentBar}.includes('断线')`, '对手看到已重连', 3000);
  await move(a, a === black ? '2g2f' : '3c3d', both);
});

scenario('半开连接：收不到数据时自动换连接，未送达的走子可以重走', {}, async ({ a, black, white, net }) => {
  const both = [black, white];
  if (black !== a) await move(black, '7g7f', both);
  const usi = black === a ? '7g7f' : '3c3d';
  await a.eval('window.__closed = []; API.on("close", (e) => __closed.push(e.reason))');
  net.freeze();
  await a.click(`.cell[data-sq="${usi.slice(0, 2)}"]`);
  await a.click(`.cell[data-sq="${usi.slice(2, 4)}"]`);
  await a.wait(`${connText}.includes('等待服务器确认')`, '在途提示');
  await a.wait(`__closed.length > 0 && ${connText} === ''`, '自动恢复', 25000);
  await move(a, usi, both);
});

scenario('刷新与服务重启：对局都能继续', {}, async ({ black, white, server }) => {
  const both = [black, white];
  await move(black, '7g7f', both);
  await white.send('Page.reload');
  await sleep(300);
  await boardReady(white, '刷新后回到对局');
  await move(white, '3c3d', both);
  await server.down();
  for (const p of both) await p.wait(`${connText}.includes('正在重连')`, '断线提示');
  await server.up();
  for (const p of both) await p.wait(`${connText} === '' && ${moveCount} === 2`, '重启后恢复', 20000);
  await move(black, '2g2f', both);
});

scenario('断线超过 60 秒判负', {}, async ({ a, b, net }) => {
  net.cut();
  assert.match(await b.wait(bannerText, '判负', 75000), /掉线/);
  net.restore();
  assert.match(await a.wait(bannerText, '回来后看到结果', 20000), /掉线/);
});

scenario('手机布局：一屏内能看到棋盘和双方棋钟，且不横向溢出', { page: { width: 390, height: 844, mobile: true } }, async ({ black, white }) => {
  await move(black, '7g7f', [black, white]); // 触摸走子
  for (const [w, h, minCell] of [[360, 640, 36], [375, 667, 36], [390, 844, 40], [568, 320, 26], [667, 375, 32], [844, 390, 34]]) {
    await white.resize(w, h);
    await white.send('Page.reload'); // 重新触发进房时的自动滚动
    await sleep(300);
    await boardReady(white, '对局页');
    const r = await white.eval(`(() => {
      const box = (id) => document.getElementById(id).getBoundingClientRect();
      const bar = box('stageDock');
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        cell: document.querySelector('.cell').offsetWidth,
        top: document.querySelector('header.nav').getBoundingClientRect().bottom,
        bottom: bar.height && bar.left < box('boardContainer').right ? Math.min(innerHeight, bar.top) : innerHeight,
        parts: ['topClock', 'boardContainer', 'bottomClock'].map((id) => [id, box(id).top, box(id).bottom]),
      };
    })()`);
    const at = `${w}x${h}`;
    assert.ok(r.overflow <= 0, `${at} 横向溢出 ${r.overflow}px`);
    assert.ok(r.cell >= minCell, `${at} 格子只有 ${r.cell}px`);
    for (const [id, top, bottom] of r.parts) {
      assert.ok(top >= r.top && bottom <= r.bottom, `${at} ${id} 被遮挡：${top}~${bottom}，可见 ${r.top}~${r.bottom}`);
    }
  }
  await white.resize(390, 844);
  await move(white, '3c3d', [black, white]);
});

scenario('离线页：保留对局网址，重试或网络恢复后回到对局', { env: { FEATURE_PWA: '1' }, page: { width: 390, height: 844, mobile: true } }, async ({ a, black, white, net }) => {
  const both = [black, white];
  const href = 'location.pathname + location.search';
  const offline = 'document.title.includes("离线")';
  await a.wait('caches.keys().then(async (k) => !!navigator.serviceWorker.controller && !!(await caches.match("/offline.html")) && !!(await caches.match("/offline.js")))', '离线缓存就绪', 15000);
  await move(black, '7g7f', both);
  const url = await a.eval(href);

  net.cut();
  await a.send('Page.reload');
  await a.wait(offline, '离线页');
  assert.strictEqual(await a.eval(href), url);
  net.restore();
  await a.click('a');
  await boardReady(a, '手动重连回到对局');
  await move(white, '3c3d', both);

  const network = (off) => a.send('Network.emulateNetworkConditions', { offline: off, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await network(true);
  net.cut();
  await a.send('Page.reload');
  await a.wait(offline, '离线页');
  net.restore();
  await network(false);
  await boardReady(a, '网络恢复后自动回到对局');
  await move(black, '2g2f', both);
});
