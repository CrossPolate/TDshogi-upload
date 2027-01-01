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

scenario('装扮：账号换装、SPA 跨页保持、登出清理与重新登录恢复', { env: { FEATURE_ANIME: '1' }, page: { width: 1440, height: 900 } }, async ({ black, server }) => {
  const base = `http://127.0.0.1:${server.port}`;
  const username = 'wardrobe01';
  const password = 'Zx9-kkqqw1';
  const reg = await fetch(`${base}/api/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const account = await reg.json();
  assert.strictEqual(reg.status, 200, '注册账号失败');

  await black.eval(`localStorage.setItem('tdshogi_guest', ${JSON.stringify(JSON.stringify({ id: account.token, name: account.account.username, avatar: null }))})`);
  await black.goto('/profile#items');
  await black.wait('location.pathname === "/profile" && !!document.querySelector("#itemsCard") && !!document.querySelector("#itemsShopGrid .shop-card") && document.querySelector("#itemsBody").style.display !== "none"', '账号装扮页加载');

  // 账号逐槽换装（棋盘 / 棋子 / 名片）
  await black.click('#itemsShopGrid [data-equip="board_sumi"]');
  await black.wait('document.documentElement.getAttribute("data-board-skin") === "sumi" && document.querySelector("#itemsSlots").innerText.includes("墨染棋盘")', '账号换装棋盘');
  await black.click('#itemsShopGrid [data-equip="pieces_ryoko"]');
  await black.wait('document.documentElement.getAttribute("data-piece-skin") === "ryoko" && document.querySelector("#itemsSlots").innerText.includes("绫子棋子")', '账号换装棋子');
  await black.click('#itemsShopGrid [data-equip="namecard_hero"]');
  await black.wait('document.querySelector("#profileHead").getAttribute("data-namecard") === "on" && document.querySelector("#profileHead").style.getPropertyValue("--namecard-bg").includes("/img/hero-shogi.jpg") && document.querySelector("#itemsSlots").innerText.includes("金光落子")', '账号换装名片');

  // SPA 切到首页：不刷新文档（同文档标记保留），皮肤仍跨页生效
  await black.eval('window.__tdWardrobeSpaDoc = true');
  await black.click('.brand');
  await black.wait('window.__tdWardrobeSpaDoc === true && location.pathname === "/" && !!document.querySelector("#classicHero, #animeLobby")', 'SPA 切到首页（同一文档）');
  assert.strictEqual(await black.eval('document.documentElement.getAttribute("data-board-skin") === "sumi" && document.documentElement.getAttribute("data-piece-skin") === "ryoko"'), true, '离开个人页后皮肤仍跨页生效');

  // SPA 回个人页：重新加载快照后名片与装备栏保持账号装扮
  await black.click('.nav-user');
  await black.wait('window.__tdWardrobeSpaDoc === true && location.pathname === "/profile" && !!document.querySelector("#profileHead") && document.querySelector("#profileHead").getAttribute("data-namecard") === "on" && document.querySelector("#profileHead").style.getPropertyValue("--namecard-bg").includes("/img/hero-shogi.jpg")', 'SPA 回个人页恢复名片（同一文档）');
  await black.click('.tab[data-tab="items"]');
  await black.wait('document.querySelector("#itemsSlots").innerText.includes("墨染棋盘") && document.querySelector("#itemsSlots").innerText.includes("绫子棋子") && document.querySelector("#itemsSlots").innerText.includes("金光落子")', '装扮栏仍展示账号装备');

  // 登出：回到游客装扮引导，旧账号皮肤与名片全部清掉
  await black.click('.tab[data-tab="overview"]');
  await black.click('#btnLogout');
  await black.wait(`(() => {
    try {
      const g = JSON.parse(localStorage.getItem('tdshogi_guest') || 'null');
      return !!g && typeof g.id === 'string' && !g.id.includes('.')
        && document.documentElement.getAttribute('data-board-skin') === null
        && document.documentElement.getAttribute('data-piece-skin') === null
        && !!document.querySelector('#profileHead') && !document.querySelector('#profileHead').hasAttribute('data-namecard')
        && !document.querySelector('#profileHead').style.getPropertyValue('--namecard-bg')
        && document.querySelector('#itemsGuest').style.display === 'block'
        && document.querySelector('#itemsBody').style.display === 'none';
    } catch (_) { return false; }
  })()`, '登出后清理账号装扮并回游客引导', 15000);
  assert.strictEqual(await black.eval('document.querySelector("#accountNotLogged").style.display !== "none" && document.querySelector("#accountLogged").style.display === "none"'), true, '登出后账号区回到登录表单');

  // 重新登录：按服务端账号装备恢复皮肤、名片与装扮栏
  await black.type('#loginUsername', username);
  await black.type('#loginPassword', password);
  await black.click('#btnLogin');
  await black.wait(`(() => {
    try {
      const g = JSON.parse(localStorage.getItem('tdshogi_guest') || 'null');
      return !!g && typeof g.id === 'string' && g.id.includes('.')
        && document.documentElement.getAttribute('data-board-skin') === 'sumi'
        && document.documentElement.getAttribute('data-piece-skin') === 'ryoko'
        && !!document.querySelector('#profileHead') && document.querySelector('#profileHead').getAttribute('data-namecard') === 'on'
        && document.querySelector('#profileHead').style.getPropertyValue('--namecard-bg').includes('/img/hero-shogi.jpg');
    } catch (_) { return false; }
  })()`, '重新登录后恢复账号装备外观', 15000);
  await black.click('.tab[data-tab="items"]');
  await black.wait('document.querySelector("#itemsSlots").innerText.includes("墨染棋盘") && document.querySelector("#itemsSlots").innerText.includes("绫子棋子") && document.querySelector("#itemsSlots").innerText.includes("金光落子")', '重新登录后装扮栏恢复账号装备');

  // 五套棋子：商城预览各用本套图集，不随当前装备皮肤串图；五张图集实际解码为 1024×512
  const skins = { '金棋楷书': 'kinki', '绫子棋子': 'ryoko', '水无濑·双字': 'minase', '解星特明·单字': 'kaisei', '佑字肃·单字': 'yuji' };
  const checkPiecePreviews = async (equipped) => {
    const cards = await black.eval(`[...document.querySelectorAll('#itemsShopGrid .shop-card[data-kind="pieces"]')].map((card) => ({
        name: card.querySelector('.shop-card-name').textContent.trim(),
        bg: getComputedStyle(card.querySelector('.shop-piece-cell')).backgroundImage,
      }))`);
    assert.deepStrictEqual(cards.map((card) => card.name).sort(), Object.keys(skins).sort(), '商城应陈列五套不同的棋子图集');
    for (const { name, bg } of cards) {
      assert.ok(skins[name], `未知棋子商品：${name}`);
      assert.ok(bg.includes(`/pieces/${skins[name]}.png`), `已装备 ${equipped} 时「${name}」预览串图：${bg}`);
    }
  };
  await checkPiecePreviews('ryoko');
  const decoded = await black.eval(`Promise.all(${JSON.stringify(Object.values(skins))}.map((s) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(s + ':' + img.naturalWidth + 'x' + img.naturalHeight);
    img.onerror = () => reject(new Error('图集加载失败：' + s));
    img.src = '/pieces/' + s + '.png';
  })))`);
  assert.deepStrictEqual(decoded, ['kinki:1024x512', 'ryoko:1024x512', 'minase:1024x512', 'kaisei:1024x512', 'yuji:1024x512'], '五张图集都应按 1024×512 实际解码');
  await black.click('#itemsShopGrid [data-equip="pieces_yuji"]');
  await black.wait('document.documentElement.getAttribute("data-piece-skin") === "yuji" && document.querySelector("#itemsSlots").innerText.includes("佑字肃·单字")', '账号换装佑字肃棋子');
  await checkPiecePreviews('yuji');

  // 切到练习页：新字体图集样式与图片加载生效到真实棋盘
  await black.goto('/practice');
  const pieceBg = 'getComputedStyle(document.querySelector("#practiceBoard .cell .piece-img")).backgroundImage';
  await black.wait(`!!document.querySelector("#practiceBoard .cell .piece-img") && document.documentElement.getAttribute("data-piece-skin") === "yuji" && ${pieceBg}.includes("/pieces/yuji.png")`, '练习棋盘使用新字体图集');
  assert.strictEqual(await black.eval(`(async () => {
    const img = new Image();
    const ok = await new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); img.src = ${pieceBg}.replace(/^.*url\\(["']?/, '').replace(/["']?\\)$/, ''); });
    return ok ? img.naturalWidth + 'x' + img.naturalHeight : '';
  })()`), '1024x512', '练习棋盘图集应实际加载为 1024×512');
  assert.ok(await black.eval('[...document.querySelectorAll("#practiceBoard .piece-img")].every((el) => getComputedStyle(el).backgroundImage.includes("/pieces/yuji.png"))'), '练习棋盘全部棋子使用佑字肃图集');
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
  await black.eval('window.__tdCacheReload = true');
  await black.eval('location.reload()');
  await black.wait('typeof window.__tdCacheReload === "undefined" && !!document.querySelector("#rvGrowth") && document.querySelectorAll(".rv-growth-item").length === 2', '关键手列表出现（已切换新文档）');
  assert.ok(await black.eval(`(() => { const b = document.querySelector('#rvGrowthReport'); if (!b || b.hidden) return false; const t = b.textContent.replace(/\\s+/g, ' '); return t.includes('本机复盘摘要') && t.includes('近 2 局') && t.includes('有效 6 手') && t.includes('66.7') && t.includes('开局') && t.includes('样本不足') && t.includes('双方走子合计'); })()`), '本机复盘摘要展示样本、密度、阶段与样本不足提示');
  assert.ok(await black.eval(`!!document.querySelector('.rv-growth-item.rv-growth-mistake[data-ply="2"]') && !!document.querySelector('.rv-growth-item.rv-growth-blunder[data-ply="3"]') && document.querySelector('.rv-growth-item[data-ply="2"] .rv-growth-played').textContent.includes('３四歩') && document.querySelector('.rv-growth-item[data-ply="2"] .rv-growth-best').textContent.includes('３三角')`), '显示失误、恶手与实战/推荐着法');
  await black.click('.rv-growth-item[data-ply="3"]');
  await black.wait(`document.querySelector('.rv-growth-item[data-ply="3"]').classList.contains('is-active') && document.querySelector('#rvCursor').textContent.trim().startsWith('2') && !!document.querySelector('.rv-arrow-layer')`, '定位到走错前局面并显示箭头');
  assert.ok(await black.eval(`document.querySelector('.rv-arrow-layer svg').children.length >= 2`), '绘制实战与推荐箭头');
  await black.click('#btnNext');
  await black.wait(`!document.querySelector('.rv-arrow-layer') && !document.querySelector('.rv-growth-item.is-active')`, '离开问题手局面后自动收起');
});

scenario('复盘引擎：真实本地引擎分析三手短谱并写入缓存', { env: { FEATURE_ANALYSIS: '1' }, page: { width: 1440, height: 900 } }, async ({ black, white }) => {
  const both = [black, white];
  await move(black, '7g7f', both);
  await move(white, '3c3d', both);
  await move(black, '8h2b+', both);
  await white.click('#btnResign');
  await black.wait('!!document.querySelector("#demoBar") && document.querySelector("#demoBar").checkVisibility() && !!document.querySelector("#btnDemoClaim")', '终局并落谱');
  await black.goto('/profile#records');
  await black.wait('!!document.querySelector(".record-item[data-href]")', '棋谱列表');
  await black.click('.record-item[data-href]');
  await black.wait('!!new URLSearchParams(location.search).get("id") && !!document.querySelector("#btnAnalyze") && document.querySelector("#rvAnalysisCard").style.display !== "none" && !document.querySelector("#btnAnalyze").disabled', '进入复盘且本地引擎分析可用');
  const recordId = await black.eval('new URLSearchParams(location.search).get("id")');
  assert.strictEqual(await black.eval(`AnalysisEngine.loadCached(${JSON.stringify(recordId)}) === null`), true, '新棋谱无缓存，必须真实运行引擎');

  await black.click('#btnAnalyze');
  await black.wait('document.querySelector("#rvAnalysisState").textContent.trim() === "已完成" && !document.querySelector("#rvAnalysisState").classList.contains("err") && document.querySelector("#rvAnalysisBody").style.display !== "none" && document.querySelector("#btnAnalyze").textContent.trim() === "已完成"', '真实本地引擎完成短谱分析', 60000);

  const cached = await black.eval(`AnalysisEngine.loadCached(${JSON.stringify(recordId)})`);
  assert.ok(cached, '真实分析结果应写入本地缓存');
  assert.strictEqual(cached.recordId, recordId);
  assert.strictEqual(cached.engine, 'Fairy-Stockfish WASM');
  assert.strictEqual(cached.depth, 12);
  assert.strictEqual(cached.positions.length, 4, '三手棋谱应分析初始局面 + 3 手');
  assert.deepStrictEqual(cached.positions.map((p) => p.ply), [0, 1, 2, 3]);
  assert.ok(cached.positions.every((p) => Number.isFinite(p.cp) && typeof p.bestmove === 'string' && p.bestmove.length > 0), '每个局面都有评估与推荐着');
  assert.ok(cached.summary && typeof cached.summary === 'object', '真实分析应生成摘要');
  assert.ok(await black.eval(`(() => { const t = document.querySelector('#rvAnalysisSummary').textContent; return t.includes('共 3 手') && t.includes('深度 12') && !!document.querySelector('#rvAnalysisBody #rvGrowth'); })()`), '分析摘要与关键手区域已渲染');

  // 刷新后从缓存恢复界面，保留已完成状态与结果
  await black.eval('window.__tdAnalysisReload = true');
  await black.send('Page.reload');
  await black.wait('typeof window.__tdAnalysisReload === "undefined" && !!document.querySelector("#btnAnalyze") && document.querySelector("#btnAnalyze").textContent.trim() === "已完成" && document.querySelector("#rvAnalysisSummary").textContent.includes("共 3 手") && document.querySelector("#rvAnalysisBody").style.display !== "none"', '刷新后从缓存恢复分析结果（已切换新文档）');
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

scenario('打击风格：设置切换与刷新、复合手、轻量、关闭与不重播', { page: { width: 1440, height: 900 } }, async ({ black, white }) => {
  const both = [black, white], hits = () => black.eval('window.__imp.length');
  const animNames = (a) => String(a || '').split(',').map((x) => x.trim());
  const last = async (n) => { await black.wait(`window.__imp && window.__imp.length === ${n}`, `打击事件 #${n}`); return black.eval(`window.__imp[${n - 1}]`); };
  const open = async () => { await black.click('#settingsToggle'); await black.wait('!!document.querySelector("#settingsMask.show select[data-set-key=impactStyle]")', '设置面板'); };
  const close = async () => { await black.click('#settingsMask .settings-close'); await black.wait('!document.querySelector("#settingsMask.show")', '关闭设置'); };
  const field = (key, expr) => black.eval(`(() => { const el = document.querySelector('#settingsMask [data-set-key="${key}"]'); ${expr}; return { value: el.type === 'checkbox' ? el.checked : el.value, stored: Settings.get(${JSON.stringify(key)}) }; })()`);
  const pick = (key, value) => field(key, `el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  const check = (key, on) => field(key, `if (el.checked !== ${on}) el.click()`);
  // 在 shogi-impact 同步现场读取本手属性、动画与装饰层；首手内再触发同盘重绘检查不重播、不重建当前层
  const install = () => black.eval(`(() => {
    window.__imp = []; window.__replay = null;
    document.addEventListener('shogi-impact', (e) => {
      const b = e.target.closest('.shogi-board') || document.querySelector('.shogi-board');
      const enter = b.querySelector('.cell.anim-enter'), pa = enter && enter.querySelector('.piece-anim');
      const snap = { kind: e.detail.kind, capture: !!e.detail.capture, promote: !!e.detail.promote, drop: !!e.detail.drop, captureLevel: e.detail.captureLevel,
        style: b.dataset.impactStyle || null, quality: b.dataset.impactQuality || null, anim: pa ? getComputedStyle(pa).animationName : null, enterCls: enter ? enter.className : null,
        layers: [...b.querySelectorAll('.impact-layer')].map((n) => n.dataset.impact).sort(), shards: b.querySelectorAll('.impact-layer .impact-shard').length };
      window.__imp.push(snap);
      if (window.__imp.length === 1) {
        const layer = b.querySelector('.impact-layer'), count = b.querySelectorAll('.impact-layer').length, n = window.__imp.length;
        Settings.set('highlightLastMove', false); Settings.set('highlightLastMove', true);
        window.__replay = { extra: window.__imp.length - n, same: !!layer && layer.isConnected && b.querySelector('.impact-layer') === layer && b.querySelectorAll('.impact-layer').length === count };
      }
    });
  })()`);
  await install();
  // 默认 classic；切 cartoon 后实际下一手用卡通动画，切风格本身不发事件
  await open();
  const panel = await black.eval(`(() => { const s = document.querySelector('#settingsMask select[data-set-key=impactStyle]'); return { value: s.value, options: [...s.options].map((o) => o.value) }; })()`);
  assert.deepStrictEqual(panel, { value: 'classic', options: ['classic', 'cartoon', 'anime'] }, '打击风格三项且默认 classic');
  await close();
  await move(black, '7g7f', both); let s = await last(1);
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.layers], ['classic', 'full', 'move', ['move', 'vacate']], '经典风格默认 full 并保留 move/vacate 层');
  assert.ok(s.anim && !animNames(s.anim).some((n) => /^td-(pop|ray)/.test(n)), `经典风格沿用原有落子动画：${s.anim}`);
  assert.deepStrictEqual(await black.eval('window.__replay'), { extra: 0, same: true }, '同盘重绘不重播、不重建当前层');
  await open(); assert.deepStrictEqual(await pick('impactStyle', 'cartoon'), { value: 'cartoon', stored: 'cartoon' }); assert.strictEqual(await hits(), 1, '切换风格本身不发事件'); await close();
  await move(white, '3c3d', both); s = await last(2);
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.layers], ['cartoon', 'full', 'move', ['move', 'vacate']], '卡通风格属性与层');
  assert.ok(animNames(s.anim).includes('td-pop-land') && /anim-enter/.test(s.enterCls) && !/anim-(drop|promote)/.test(s.enterCls), `卡通普通走子应为 td-pop-land：${s.anim}`);
  // 切 anime 后刷新：设置保留；普通走子验 td-ray-land，再验吃子+升变复合手单事件
  await open(); assert.deepStrictEqual(await pick('impactStyle', 'anime'), { value: 'anime', stored: 'anime' }); assert.strictEqual(await hits(), 2, '切换风格本身不发事件'); await close();
  await black.eval('window.__tdImpactReload = true'); await black.send('Page.reload');
  await black.wait('typeof window.__tdImpactReload === "undefined" && !!document.querySelector(".cell[data-sq] *")', '刷新后回到对局', 15000);
  await boardReady(black, '刷新后回到对局'); await install(); await open();
  assert.strictEqual(await black.eval(`document.querySelector('#settingsMask select[data-set-key=impactStyle]').value`), 'anime', '刷新后打击风格仍为 anime');
  await close();
  await move(black, '2g2f', both); s = await last(1);
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.layers], ['anime', 'full', 'move', ['move', 'vacate']], '二次元普通走子属性与层');
  assert.ok(animNames(s.anim).includes('td-ray-land'), `二次元普通走子应为 td-ray-land：${s.anim}`);
  await move(white, '8c8d', both); await move(black, '8h2b+', both); s = await last(3);
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.capture, s.promote, !!s.anim, s.layers], ['anime', 'full', 'move', true, true, true, ['promote', 'vacate']], '升变+吃子单手单事件并保留 promote/vacate 层');
  // lite：吃子碎金减量，打入保留 drop 层；改质量本身不发事件
  await open(); assert.deepStrictEqual(await pick('fxQuality', 'lite'), { value: 'lite', stored: 'lite' }); assert.strictEqual(await hits(), 3, '改特效质量本身不发事件'); await close();
  await move(white, '3a2b', both); s = await last(4);
  const fullShards = s.captureLevel >= 3 ? 10 : s.captureLevel === 2 ? 8 : 6;
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.capture, s.shards, s.layers], ['anime', 'lite', 'move', true, Math.max(3, Math.ceil(fullShards / 2)), ['capture', 'vacate']], '轻量吃子保留层且碎金减量');
  await move(black, 'B*5e', both); s = await last(5);
  assert.deepStrictEqual([s.style, s.quality, s.kind, s.drop, s.layers, /anim-enter/.test(s.enterCls) && /anim-drop/.test(s.enterCls)], ['anime', 'lite', 'drop', true, ['drop'], true], '轻量打入单事件并保留 drop 层');
  // animateMoves 关闭与系统减少动态：跳过层/动画类，但每手仍恰好一次 shogi-impact
  await open(); assert.deepStrictEqual(await check('animateMoves', false), { value: false, stored: false }); await close();
  await move(white, '8d8e', both); s = await last(6);
  assert.deepStrictEqual([s.kind, s.layers, s.anim, s.enterCls], ['move', [], null, null], '关闭走子特效不建层不加动画类'); assert.strictEqual(await hits(), 6, '关闭时每手仍恰好一次事件');
  await open(); assert.deepStrictEqual(await check('animateMoves', true), { value: true, stored: true }); await close();
  await black.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }); await black.wait('matchMedia("(prefers-reduced-motion: reduce)").matches', '系统减少动态生效');
  await move(black, '5g5f', both); s = await last(7);
  assert.deepStrictEqual([s.kind, s.layers, s.anim, s.enterCls], ['move', [], null, null], '系统减少动态跳过层与动画'); assert.strictEqual(await hits(), 7, '减少动态时每手仍恰好一次事件');
  await black.send('Emulation.setEmulatedMedia', { features: [] }); await black.wait('!matchMedia("(prefers-reduced-motion: reduce)").matches', '恢复动态');
});
