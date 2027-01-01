/* TDShogi Service Worker：静态外壳离线缓存 + 断网整页导航离线提示。
 * 不缓存 API / 健康探针 / WS / 用户上传数据；activate 只清理本站 tdshogi- 前缀的旧 cache。 */
'use strict';

const CACHE = 'tdshogi-shell-stage-7';
const CACHE_PREFIX = 'tdshogi-';
const APP_SHELL_URL = '/app.html';
const OFFLINE_URL = '/offline.html';
const SHELL = [
  '/app.html',
  '/offline.html',
  '/offline.js',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/css/style.css',
  '/css/motion.css',
  '/css/theme-pro.css',
  '/css/layout-pro.css',
  '/css/board.css',
  '/css/review.css',
  '/css/review-growth.css',
  '/css/dojo.css',
  '/css/anime.css',
  '/css/wardrobe.css',
  '/css/stage.css',
  '/css/skins.css',
  '/css/impact.css',
  '/css/rank.css',
  '/css/practice-ai.css',
  '/css/study.css',
  // 同名高清图集随 CACHE 升级刷新；其余书体由 /pieces/ 白名单按需缓存。
  '/pieces/kinki.png',
  '/pieces/ryoko.png',
  '/img/evening.webp',
  '/img/kaya.webp',
  '/img/dojo.svg',
  '/img/impact/pop.svg',
  '/img/impact/ray.svg',
  '/js/app.bundle.js',
];

// 仅按需缓存公开静态资源（图标 / 棋子 / 音效 / 引擎 / 美术）；用户上传 /uploads/ 永不缓存。
const RUNTIME_CACHE_PREFIXES = ['/icons/', '/pieces/', '/sound/', '/engine/', '/img/'];

function isBypassedPath(pathname) {
  return pathname === '/ws' || pathname.startsWith('/ws/')
    || pathname === '/api' || pathname.startsWith('/api/')
    || pathname === '/healthz' || pathname === '/readyz'
    || pathname === '/uploads' || pathname.startsWith('/uploads/');
}

/** 带身份凭据的请求一律不缓存（也交给网络直通，避免 SW 把私有响应写进 cache）。 */
function hasPrivateRequestHeaders(req) {
  try {
    const headers = req && req.headers;
    if (!headers || typeof headers.get !== 'function') return false;
    return !!(headers.get('authorization') || headers.get('x-account-token') || headers.get('x-admin-token'));
  } catch (_) {
    return false;
  }
}

function isHtmlResponse(res) {
  if (!res || !res.headers || typeof res.headers.get !== 'function') return false;
  return String(res.headers.get('content-type') || '').toLowerCase().includes('text/html');
}

/** app 外壳的稳定特征：路由出口 #view + 唯一 bundle；普通页面 / 离线页不应同时命中。 */
function looksLikeAppShellHtml(html) {
  return typeof html === 'string'
    && /id\s*=\s*["']view["']/.test(html)
    && /app\.bundle\.js/.test(html);
}

/** 与 server.js 的页面路由口径一致，但排除 /offline.html（它不能被当作 app 外壳缓存）。 */
function isPageLikePath(pathname) {
  if (pathname === OFFLINE_URL) return false;
  const base = pathname.split('/').pop() || '';
  return pathname.endsWith('.html') || base === '' || !base.includes('.');
}

function isCacheableResponse(res) {
  if (!res || !res.ok || res.status === 206 || res.redirected) return false;
  const headers = res.headers;
  if (!headers || typeof headers.get !== 'function') return true;
  const cc = String(headers.get('cache-control') || '').toLowerCase();
  // 服务端声明 private / no-store 的响应（常见于用户数据）绝不入缓存
  return !(cc.includes('no-store') || cc.includes('private'));
}

function shouldRuntimeCache(pathname) {
  return RUNTIME_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function offlineTextResponse() {
  return new Response('离线', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function matchShell(key) {
  try {
    const cache = await caches.open(CACHE);
    return (await cache.match(key)) || null;
  } catch (_) {
    return null;
  }
}

async function putShell(key, response) {
  try {
    const cache = await caches.open(CACHE);
    await cache.put(key, response);
  } catch (_) {
    /* 配额 / 序列化失败不应阻断网络响应 */
  }
}

/** 判断响应是不是可用的离线提示页；app 外壳不能冒充 offline.html。 */
async function isOfflineDocument(res) {
  if (!res || !res.ok) return false;
  const ct = res.headers && typeof res.headers.get === 'function'
    ? String(res.headers.get('content-type') || '').toLowerCase()
    : '';
  if (ct && !ct.includes('text/html')) return false;
  let html;
  try { html = await res.clone().text(); } catch (_) { return false; }
  if (!html.trim()) return false;
  return !looksLikeAppShellHtml(html);
}

/**
 * 离线页必须来自真正的 offline.html；若 /offline.html 被 SPA 兜底成 app 外壳
 * （或安装期网络不可用），不写入损坏的离线页；断网导航会退回简短离线文本。
 */
async function cacheOfflinePage(cache) {
  try {
    const res = await fetch(OFFLINE_URL, { cache: 'reload' });
    if (await isOfflineDocument(res)) await cache.put(OFFLINE_URL, res.clone());
  } catch (_) {
    /* 安装期离线：离线页未缓存，断网导航退回简短文本 */
  }
}

/** 断网整页导航：以真正的 offline.html 为主；缓存不可用时只返回简短离线文本。 */
async function offlineNavigationFallback() {
  const offline = await matchShell(OFFLINE_URL);
  if (offline && await isOfflineDocument(offline)) return offline;
  return offlineTextResponse();
}

/**
 * 只有「页面路由 + 可缓存 200 响应 + HTML + 内容确实是 app 外壳」的导航响应
 * 才允许刷新 /app.html；任意导航（离线页 / 用户页 / 非页面资源）都不能覆盖它。
 */
async function refreshAppShellFromNavigation(url, res) {
  if (!isPageLikePath(url.pathname) || !isCacheableResponse(res) || !isHtmlResponse(res)) return;
  let html;
  try { html = await res.clone().text(); } catch (_) { return; }
  if (!looksLikeAppShellHtml(html)) return;
  await putShell(APP_SHELL_URL, res.clone());
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const shellURLs = SHELL.filter((u) => u !== OFFLINE_URL);
    await Promise.allSettled(shellURLs.map((u) => cache.add(u)));
    await cacheOfflinePage(cache);
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    // 只清理本站 tdshogi- 前缀的旧缓存，绝不删除同源其他应用的 cache
    const stale = keys.filter((k) => k !== CACHE && k.startsWith(CACHE_PREFIX));
    await Promise.allSettled(stale.map((k) => caches.delete(k)));
    if (self.clients && typeof self.clients.claim === 'function') await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  // API / 探针 / WS / 用户上传不拦截、不缓存；带身份请求头的请求直接放行
  if (isBypassedPath(url.pathname) || hasPrivateRequestHeaders(req)) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        // 缓存刷新失败绝不能把已成功的网络响应变成离线提示
        try { await refreshAppShellFromNavigation(url, res); } catch (_) { /* 保持网络响应 */ }
        return res;
      } catch (_) {
        return offlineNavigationFallback();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const isShell = url.pathname === APP_SHELL_URL || url.pathname.startsWith('/css/') || url.pathname.startsWith('/js/');
    // 样式 / 脚本 / 外壳必须 network-first：升级后不能一直拿旧 bundle。
    if (isShell) {
      try {
        const res = await fetch(req);
        if (isCacheableResponse(res)) await putShell(req, res.clone());
        return res;
      } catch (_) {
        return (await matchShell(req)) || offlineTextResponse();
      }
    }

    const cached = await matchShell(req);
    if (cached) return cached;
    try {
      const res = await fetch(req);
      // 只按白名单按需缓存公开静态资源；未知路径、用户上传都不缓存
      if (isCacheableResponse(res) && shouldRuntimeCache(url.pathname)) await putShell(req, res.clone());
      return res;
    } catch (_) {
      return offlineTextResponse();
    }
  })());
});
