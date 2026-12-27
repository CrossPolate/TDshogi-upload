'use strict';

/**
 * 对局页的浏览器测试：`npm run test:browser [名称片段]`（需要本机装有 Chrome）。
 * 不在 `npm test` 里：依赖浏览器，且断线判负要真的等 60 秒。
 */
const test = require('node:test');
const assert = require('node:assert');
const { startServer, startProxy, startChrome, startGame, boardReady, move, moveCount, sleep } = require('./harness');

const only = process.argv[2] || '';
const connText = '(document.querySelector("#playConnState")?.textContent || "")';
const bannerText = '(document.querySelector("#banner.show") && document.querySelector("#bannerText").textContent)';
const opponentBar = 'document.querySelector("#topPlayerBar").innerText';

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
