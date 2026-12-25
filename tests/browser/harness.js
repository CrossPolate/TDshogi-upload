'use strict';

/**
 * 浏览器测试工具：零依赖，用 CDP 驱动本机 Chrome。
 * 每个玩家是独立的浏览器上下文（身份互不共享），各走一个本地 TCP 代理，
 * 因此可以只让其中一方断网（cut）或“连着但收不到数据”（freeze）。
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const findChrome = () => CHROME_PATHS.find((p) => p && fs.existsSync(p)) || null;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等待超时：${what}`);
    await sleep(50);
  }
}

/** 停掉子进程并等它真正退出（无 signal 时优先走服务支持的 IPC 优雅停机，Windows 也能落快照） */
async function stop(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => { child.once('exit', r); });
  if (!signal && child.connected) {
    try { child.send({ type: 'shutdown' }); } catch (_) { child.kill(); }
    const force = setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (_) {} }, 15000);
    await exited;
    clearTimeout(force);
  } else {
    child.kill(signal);
    await exited;
  }
}

/** 隔离的服务进程：临时数据目录，可原地重启 */
async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-browser-'));
  const port = await freePort();
  let child;
  const up = async () => {
    child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dir, ...env },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    await until(() => fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false), '服务启动');
  };
  await up();
  return {
    port,
    down: () => stop(child),
    up,
    async close() { await stop(child); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/** TCP 代理：cut=断网；freeze=连接还在但双向不通（半开连接）；restore=恢复 */
async function startProxy(target) {
  const pairs = new Set();
  let mode = 'open';
  const server = net.createServer((a) => {
    if (mode === 'cut') { a.destroy(); return; }
    const b = net.connect(target, '127.0.0.1');
    const pair = { a, b, frozen: false };
    pairs.add(pair);
    const end = () => { a.destroy(); b.destroy(); pairs.delete(pair); };
    a.on('data', (d) => { if (!pair.frozen) b.write(d); });
    b.on('data', (d) => { if (!pair.frozen) a.write(d); });
    for (const s of [a, b]) { s.on('error', end); s.on('close', end); }
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const dropAll = () => { for (const p of [...pairs]) { p.a.destroy(); p.b.destroy(); } };
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    cut() { mode = 'cut'; dropAll(); },
    /** 只冻结现有连接，新连接正常：对应手机切换网络后的旧 socket */
    freeze() { for (const p of pairs) p.frozen = true; },
    restore() { mode = 'open'; },
    close() { dropAll(); server.close(); },
  };
}

async function startChrome() {
  const bin = findChrome();
  if (!bin) throw new Error('找不到 Chrome，请用 CHROME_PATH 指定');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tdshogi-chrome-'));
  const child = spawn(bin, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  const [port, wsPath] = await until(() => {
    try {
      const lines = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
      return lines.length > 1 ? lines : null;
    } catch (_) { return null; }
  }, 'Chrome 启动', 20000);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((r) => { ws.onopen = r; });

  let seq = 0;
  const waiting = new Map();
  const pages = new Map();
  const cdp = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    seq += 1;
    waiting.set(seq, { resolve, reject });
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
      return;
    }
    const page = pages.get(m.sessionId);
    if (page) page.onEvent(m.method, m.params);
  };

  /** 打开一个独立身份的页面。mobile：按触屏手机模拟，点击改发触摸事件 */
  async function open(origin, { width = 1300, height = 900, mobile = false } = {}) {
    const { browserContextId } = await cdp('Target.createBrowserContext');
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp(method, params, sessionId);
    const page = {
      origin,
      errors: [],       // 未捕获异常与 CSP 拦截；断网时的加载失败不算
      dialogs: [],
      send,
      onEvent(method, p) {
        if (method === 'Runtime.exceptionThrown') {
          const d = p.exceptionDetails;
          page.errors.push((d.exception && d.exception.description) || d.text);
        } else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
          page.errors.push(p.args.map((a) => a.value || a.description).join(' '));
        } else if (method === 'Log.entryAdded' && p.entry.source === 'security') {
          page.errors.push(p.entry.text);
        } else if (method === 'Page.javascriptDialogOpening') {
          page.dialogs.push(p.message);
          send('Page.handleJavaScriptDialog', { accept: true });
        }
      },
      async resize(w, h) {
        await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
        await sleep(300);
      },
      async eval(expression) {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n${expression}`);
        return r.result.value;
      },
      wait: (expression, what = expression, ms = 10000) => until(
        () => page.eval(expression).catch((err) => {
          // 导航途中执行上下文会短暂消失
          if (/context|navigated/i.test(err.message)) return false;
          throw err;
        }), what, ms),
      async goto(url) {
        await send('Page.bringToFront'); // 后台标签页的图片会被推迟加载
        await send('Page.navigate', { url: origin + url });
        await page.wait(`location.origin === ${JSON.stringify(origin)} && !!document.querySelector('#view > *')`, `打开 ${url}`);
      },
      /** 真实点击：元素必须可见、位置已稳定（进房会平滑滚动），且中心点没有被别的元素盖住 */
      async click(selector) {
        await send('Page.bringToFront'); // 后台标签页不跑动画帧
        const at = await page.wait(`(async () => {
          const e = document.querySelector(${JSON.stringify(selector)});
          if (!e || e.disabled) return null;
          e.scrollIntoView({ block: 'center', behavior: 'instant' });
          const before = e.getBoundingClientRect();
          await new Promise((r) => { setTimeout(r, 100); });
          const r = e.getBoundingClientRect();
          if (!r.width || r.x !== before.x || r.y !== before.y) return null;
          const x = r.x + r.width / 2, y = r.y + r.height / 2;
          return e.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
        })()`, `可点击 ${selector}`);
        if (mobile) {
          await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
          await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          for (const type of ['mousePressed', 'mouseReleased']) {
            await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
          }
        }
      },
      async type(selector, text) {
        await page.click(selector);
        await send('Input.insertText', { text });
      },
      async screenshot(file) {
        const r = await send('Page.captureScreenshot');
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      },
    };
    pages.set(sessionId, page);
    for (const d of ['Runtime', 'Log', 'Network', 'Page']) await send(`${d}.enable`);
    if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await page.resize(width, height);
    return page;
  }

  return {
    open,
    async close() {
      try { ws.close(); } catch (_) { /* 已断开 */ }
      await stop(child, 'SIGKILL');
      // Windows 上 Chrome 子进程可能比主进程晚一点释放 profile 锁：重试清理，
      // 且清理失败不应把已经通过的用例判为失败。
      for (let i = 0; i < 30; i += 1) {
        try { fs.rmSync(profile, { recursive: true, force: true }); return; } catch (_) { await sleep(250); }
      }
    },
  };
}

/** 等棋盘出现，且进房时的自动滚动已停下；滚动途中点击会落到相邻的格子上 */
async function boardReady(page, what = '进入对局') {
  await page.wait('!!document.querySelector(".cell[data-sq] *")', what, 15000);
  await page.wait(`(async () => {
    const y = scrollY;
    await new Promise((r) => { setTimeout(r, 400); });
    return scrollY === y;
  })()`, '自动滚动停下');
}

/** a 建房、b 加入，返回按先后手分好的两页 */
async function startGame(a, b, timeControl = '10:00') {
  for (const p of [a, b]) {
    await p.goto('/lobby.html');
    await p.wait('window.API && API.isConnected() && !!API.playerId', '大厅连上服务器');
  }
  await a.eval(`document.querySelector('#roomTimeControl').value = ${JSON.stringify(timeControl)}`);
  await a.click('#btnCreateRoom');
  const code = await a.wait('document.querySelector("#roomCode").textContent.trim()', '房间码');
  await b.type('#joinCode', code);
  await b.click('#btnJoinRoom');
  for (const p of [a, b]) await boardReady(p);
  // 棋盘左上角：先手视角是 9a，后手视角是 1i
  const corner = await a.eval('document.querySelector(".cell").dataset.sq');
  return corner === '9a' ? { black: a, white: b } : { black: b, white: a };
}

const DROP = { P: '歩', L: '香', N: '桂', S: '銀', G: '金', B: '角', R: '飛' };
const moveCount = '(document.querySelector("#moveList").innerText.match(/[▲△]/g) || []).length';

/** 点棋盘走一手，等到 pages 里每一页的走子记录都出现这一手 */
async function move(page, usi, pages = [page]) {
  await page.wait('API.isConnected() && !document.querySelector("#playConnState")?.textContent', '对局已连上');
  const before = await page.eval(moveCount);
  if (usi[1] === '*') await page.click(`#myHandPieces .hand-piece[data-piece="${DROP[usi[0]]}"]`);
  else await page.click(`.cell[data-sq="${usi.slice(0, 2)}"]`);
  await page.click(`.cell[data-sq="${usi.slice(2, 4)}"]`);
  if (usi.endsWith('+')) await page.click('#btnPromote');
  for (const p of pages) await p.wait(`${moveCount} === ${before + 1}`, `走子 ${usi}`);
}

module.exports = { findChrome, startServer, startProxy, startChrome, startGame, boardReady, move, moveCount, sleep };
