/**
 * server.js — TDShogi 服务端入口
 *
 * 单进程运行：Express（REST + 静态资源）+ ws（WebSocket）同端口。
 * 启动：npm start 或 node server.js（端口可用 PORT 环境变量覆盖，默认 3000）。
 *
 * ⚠️ **§M2 拆分（2026-09-12）**：本文件由 592 行拆到 ~120 行，只负责**组装**，不再定义业务路由。
 * 拆分原因：45 条路由 + 鉴权包装 + 通用工具混在一个文件里，改一处鉴权要在其中翻半天；
 * 更糟的是新增管理接口时**看不到**别人怎么写的校验，很容易又抄一份——
 * 那正是 §Q7-1「越权」这个错误类别的复现路径。
 *
 * | 文件 | 职责 |
 * |---|---|
 * | `src/http/context.js`    | `protocol` 单例、`VERSION`、通用工具（`resolvePlayer`/`sanitize`/`checkAdmin`） |
 * | `src/http/middleware.js` | `requestId`（§P4）/ 入口门禁（§J5）/ `adminOnly` / `adminWrite` / `tournamentAction` |
 * | `src/http/routes/public.js`   | 首页 / 大厅 / 个人 / 玩家卡 / 赛事列表 / 棋谱广场 |
 * | `src/http/routes/records.js`  | 棋谱导出 / 回放 / 复盘 / 检索 / 书签 / 评论 / 变着 |
 * | `src/http/routes/accounts.js` | 注册 / 登录 / 令牌校验 / 个人资料 |
 * | `src/http/routes/admin.js`    | 用户管理 / 审计 / 棋谱导入与元数据 / 赛事审核 |
 * | `src/http/routes/health.js`   | 存活/就绪探针（/healthz、/readyz）与管理诊断（/api/admin/ops/health） |
 *
 * ---- 2026-12 生产运维加固（task-5）----
 *  - **启动自检**：`REQUIRE_STRONG_SECRETS=1` 时密钥弱/缺或 PORT/HOST 非法 → 拒绝启动；
 *    默认（未开启）保持零配置启动，只对生产弱配置/非法调优项记 warning（见 `src/security-check.js`）。
 *  - **就绪与排水**：启动完成后才置 `ready`；收到停机信号后置 `draining`：
 *    `/readyz` → 503、拒绝新 WS 握手（503）、新业务 HTTP → 503 + `Retry-After: 5`；
 *    排水窗口（`SHUTDOWN_DRAIN_MS`，默认 1000ms）内保持监听，让 LB/探针看到 503。
 *  - **优雅停机**：SIGTERM / SIGINT /（以 IPC 子进程启动时的）`{type:'shutdown'}` 消息 →
 *    关闭全部 WS（1001 going away）→ 停止接收新连接 → 等在途 HTTP 完成 → 冻结房间/后台定时器 →
 *    刷新进行中/等待中对局快照 → `wal_checkpoint(TRUNCATE)` → 退出 0。
 *    超过 `SHUTDOWN_TIMEOUT_MS`（默认 10000ms）或再次收到信号/发生致命异常 → 尽力快照+checkpoint 后退出 1。
 *  - **运行可观测性**：启动/就绪/信号/收尾/心跳结构化日志；管理员诊断含 HTTP/WS/致命错误计数；
 *    JSON 日志带 pid（`src/logger.js`）；敏感字段脱敏。
 *  - **监听加固**：keepAliveTimeout 65s（> Nginx 默认 upstream keepalive 60s，避免复用连接偶发 502）、
 *    headersTimeout 66s、requestTimeout 5min；监听失败（如 EADDRINUSE）明确记日志并退出 1（不再"带病存活"）。
 */
'use strict';

// 启动期安全自检（fail-fast）：REQUIRE_STRONG_SECRETS=1 时缺配/弱配直接退出，绝不带弱配置对外服务。
// ⚠️ 放在**其余 require 之前**：宁可早退，也不要先初始化存储/协议再发现配置不达标。
const securityCheck = require('./src/security-check');
securityCheck.enforceOrExit();

const log = require('./src/logger');

// 运行配置预检（2026-12）：非法 PORT/HOST 拒绝启动；其余调优项/生产弱配置记 warning 后按默认继续。
const startupConfig = securityCheck.resolveRuntimeConfig(process.env);
for (const w of startupConfig.warnings) {
  log.warn('config', `配置提示：${w.key}：${w.reason}`);
}
if (startupConfig.errors.length > 0) {
  for (const e of startupConfig.errors) {
    log.error('config', `启动配置无效：${e.key}：${e.reason}`);
  }
  log.error('config', '启动配置自检未通过，拒绝启动');
  process.exit(1);
}
const {
  port: PORT,
  host: HOST,
  shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
  shutdownDrainMs: SHUTDOWN_DRAIN_MS,
  exitOnUncaught: EXIT_ON_UNCAUGHT,
  heartbeatIntervalMs: OPS_HEARTBEAT_MS,
} = startupConfig.settings;

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { ensureDataDirs } = require('./src/storage');
const netInfo = require('./src/net');
const audit = require('./src/audit');
const rateLimit = require('./src/ratelimit');
const { protocol, VERSION } = require('./src/http/context');
const { requestId, securityHeaders, adminEntryGate, ipBanGate, slowLog } = require('./src/http/middleware');
const { checkAdmin } = require('./src/http/context');
const registerPublic = require('./src/http/routes/public');
const registerRecords = require('./src/http/routes/records');
const registerAccounts = require('./src/http/routes/accounts');
const registerItems = require('./src/http/routes/items'); // ⚠️ 2026-10-03 新功能：道具系统骨架 —— REST 挂载
const registerPuzzles = require('./src/http/routes/puzzles'); // 1.6：每日诘将棋
const registerSocial = require('./src/http/routes/social'); // 1.7：好友 / 关注 / 约战
const registerNotifications = require('./src/http/routes/notifications'); // 1.7：站内通知中心
const registerMail = require('./src/http/routes/mail'); // 1.7：邮箱验证 / 密码找回
const registerCorrespondence = require('./src/http/routes/correspondence'); // 1.8：异步长局
const registerArenas = require('./src/http/routes/arenas'); // 1.8：Arena 竞技场
const registerSeasons = require('./src/http/routes/seasons'); // 1.8：赛季快照
const registerStudies = require('./src/http/routes/studies'); // 1.9：开局统计
const correspondence = require('./src/correspondence');
const arenas = require('./src/arenas');
const features = require('./src/features');
const registerTournaments = require('./src/http/routes/tournaments');
const registerAdmin = require('./src/http/routes/admin');
const registerHealth = require('./src/http/routes/health');
const registerFeatures = require('./src/http/routes/features');
const registerUpcoming = require('./src/http/routes/upcoming');

const PUBLIC_DIR = path.join(__dirname, 'public');

// ---- 进程运行态（仅用于就绪探针/管理员诊断/停机流程；不对外公开任何内部细节） ----
const ops = {
  startedAt: Date.now(),
  port: PORT,
  state: 'starting',      // starting | ready | draining（server 关闭后置 stopped）
  signal: null,           // 最近一次停机触发源：SIGTERM / SIGINT / ipc / ...
  exiting: false,         // 是否已进入最终退出（避免重复收尾/重复 exit）
  shutdownPromise: null,  // 正在进行的优雅停机 Promise（幂等）
  httpActive: 0,          // 在途 HTTP 请求数（排水时等它归零）
  httpTotal: 0,           // 进程启动以来的 HTTP 请求总数
  httpErrors5xx: 0,       // 业务 5xx 计数（不含 /healthz、/readyz 与排水期 503）
  fatalCount: 0,          // 未捕获异常/未处理拒绝次数（默认只计数，不改变存活策略）
  lastFatalAt: null,
};
let deadlineTimer = null;
let backupTimer = null;
let auditTimer = null;
let archiveTimer = null;
let heartbeatTimer = null;

try {
  ensureDataDirs();
} catch (err) {
  // 数据目录不可写/迁移失败：明确报错并退出（不要留下一个没有数据库的"半启动"服务）
  log.error('storage', '数据目录/数据库初始化失败，拒绝启动', { err });
  process.exit(1);
}

const app = express();
// 安全响应头（§Q7）：挂在**最前**，保证静态资源、API、错误响应都带上。
app.use(securityHeaders);
// ⚠️ body 解析**不在此处**（2026-10-02 审查 P2-1）：应排在「IP 封禁门」之后，
//    否则被封 / 超限 IP 的请求仍会先被解析 body（白耗 CPU / 内存）。见下方 ipBanGate 之后。
// 客户端信息（IP/UA）地基，PLAN §M3：供 §K 的登录记录与管理员审计使用。
// 未配置 TRUST_PROXY 时不信任任何代理头——否则伪造 X-Forwarded-For 即可伪装 IP。
app.set('trust proxy', netInfo.trustProxySetting());
app.use(netInfo.attachClientInfo);
// 请求标识（PLAN §P4）：每个请求分配短 id（响应头 `X-Request-Id` + `req.log`）。
// 线上报错时用户只要报这个 id，就能在日志里直接定位到那一次请求。
app.use(requestId);
// 运行计数 + 排水闸门（2026-12，task-5）：
//  - 必须在 body 解析 / ipBanGate / 路由之前：排水期新业务请求直接 503，不白耗解析与业务逻辑；
//  - 在 requestId 之后：503 也带 X-Request-Id，排障可对账；
//  - 只放行探针与只读的管理诊断：/healthz（liveness 200）、/readyz（readiness 503）、
//    GET/HEAD /api/admin/ops/health（仍需管理员 token，便于停机时排障）；
//  - 响应加 `Connection: close`，让连接在排水期结束后不滞留。
app.use((req, res, next) => {
  ops.httpActive += 1;
  ops.httpTotal += 1;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    ops.httpActive = Math.max(0, ops.httpActive - 1);
    const isProbe = req.path === '/healthz' || req.path === '/readyz';
    // 业务 5xx 才计入错误指标；探针的预期 503（就绪失败）与排水期统一 503 不计入
    if (res.statusCode >= 500 && !isProbe && ops.state !== 'draining') ops.httpErrors5xx += 1;
  };
  res.once('finish', finish);
  res.once('close', finish);
  if (ops.state === 'draining') {
    const p = req.path;
    const isProbe = p === '/healthz' || p === '/readyz';
    const isOpsHealth = p === '/api/admin/ops/health' && (req.method === 'GET' || req.method === 'HEAD');
    try { res.setHeader('Connection', 'close'); } catch (_) { /* 忽略 */ }
    if (!isProbe && !isOpsHealth) {
      try { res.setHeader('Retry-After', '5'); } catch (_) { /* 忽略 */ }
      return res.status(503).json({ error: '服务正在停机维护，请稍后重试', retryAfter: 5 });
    }
  }
  next();
});
// 慢请求日志（§7.2）：耗时 ≥ SLOW_LOG_MS（默认 300ms）的请求打一条 warn，便于定位变慢的接口。
app.use(slowLog);
// IP 封禁门（PLAN §X4 第一个生效点）。位置是刻意的：
//  - 在 `requestId` 之后 → 被封的请求也能带上 requestId，用户报障时可对账；
//  - 在**限流之前** → 被封的 IP 不该继续消耗限流计数，也不该污染限流统计。
// ⚠️ 这里只挡 HTTP；WS 那侧在同文件的 `verifyClient` 拦，两处都要有。
app.use(ipBanGate);
// body 解析排在封禁门之后（2026-10-02 审查 P2-1）；显式限制体积（默认 100kb 偏大）。
// ⚠️ 2026-10-07 商品管理：素材上传走 base64 JSON，单独放宽（其余接口仍 64kb）。
// ⚠️ 2026-10-21：BGM/读秒音上限 12MB，base64 约 16MB + JSON 开销，故放宽到 24mb。
// ⚠️ 2026-10-22 扩展包：ZIP 直接走原始字节（不再 base64 膨胀），上限 64MB；
//    仅这两个管理端点使用，普通接口仍 64kb。
const RAW_UPLOAD_PATHS = new Set([
  '/api/admin/items/packs/upload',
  '/api/admin/items/byoyomi/upload',
]);
// ⚠️ 大文件上传先鉴权再解析 body：否则未登录请求也能让进程分配 24–64MB 内存
// （限流在 body 解析之后才生效，挡不住单次大包）。真正的路由鉴权仍走 adminOnly。
const BULK_UPLOAD_PATHS = new Set([...RAW_UPLOAD_PATHS, '/api/admin/items/upload']);
app.use((req, res, next) => {
  if (req.method === 'POST' && BULK_UPLOAD_PATHS.has(req.path) && !checkAdmin(req)) {
    return res.status(403).json({ error: '无管理员权限' });
  }
  next();
});
app.use((req, res, next) => {
  if (RAW_UPLOAD_PATHS.has(req.path)) {
    return express.raw({ type: () => true, limit: '64mb' })(req, res, next);
  }
  const isUpload = req.path === '/api/admin/items/upload';
  return express.json({ limit: isUpload ? '24mb' : '64kb' })(req, res, next);
});
// 速率限制（PLAN §Q7）：/api 全局兜底（宽松，默认 600 次/分钟/IP），
// 登录与重查询在各自路由上再叠加更严的档位。
// ⚠️ 限流键为 clientIp（遵守 TRUST_PROXY）——反代部署若未配置 TRUST_PROXY，
//    所有请求会被视作同一个 IP，务必按 DEPLOY.md 配置。
app.use('/api', rateLimit.expressMiddleware(rateLimit.api));
// 管理后台入口门禁（PLAN §J5，见 middleware.adminEntryGate）
app.use(adminEntryGate);
// SPA 页面出口（2026-10-09 全量 SPA 迁移）：
// 单文档常驻，所有「页面路由」（`/`、`/play`、`/review?id=1`、老 `/play.html`…）都回 app.html，
// 由前端 router.js 解析 pathname 渲染对应 View。真实静态资源（js/css/图片/音频…）放行给 static。
// ⚠️ 放在 express.static 之前，保证老 .html 深链也被外壳接管（收藏夹 / 外部链接不 404）。
// ⚠️ 2026-12（task-5）修正：**真实存在的静态文件不能被 SPA 吞掉**——
//   - `/offline.html` 是 PWA 离线提示页（sw.js 会校验并缓存它），绝不能回 app 外壳；
//   - `/engine/AUTHORS` 是无扩展名的真实静态文件，旧规则"basename 不含点=页面"会把它误吞；
//   - 统一按"文件是否真实存在于 PUBLIC_DIR 内"判定并交还 express.static，未来新增静态页/无扩展名资源同样安全。
//   - 只有不存在的页面路径（`/play.html`、`/practice`、未知路由…）才回 app.html。
function isRealStaticFile(urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch (_) { return false; }
  if (!decoded || decoded.includes('\0')) return false;
  // 先规范化并限制在 PUBLIC_DIR 内，防 `%2e%2e` 之类越界探测出 PUBLIC_DIR 外的文件存在性
  const target = path.resolve(PUBLIC_DIR, '.' + decoded);
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) return false;
  try { return fs.statSync(target).isFile(); } catch (_) { return false; }
}
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const p = req.path;
  // API / WS / 健康探针不走 SPA 壳；/readyz 与 /healthz 同级排除
  if (p.startsWith('/api') || p === '/ws' || p === '/healthz' || p === '/readyz') return next();
  const base = p.split('/').pop() || '';
  const isPage = p.endsWith('.html') || base === '' || !base.includes('.');
  if (!isPage) return next(); // 静态资源（带扩展名的非 .html）
  // 真实静态文件交还后面的 express.static：/offline.html 离线页、/engine/AUTHORS 等无扩展名资源
  if (p === '/offline.html' || isRealStaticFile(p)) return next();
  res.setHeader('Cache-Control', 'no-cache');
  return res.sendFile(path.join(PUBLIC_DIR, 'app.html'));
});
// 静态资源禁用强缓存（协商缓存）：防止服务进程与磁盘文件版本错位时
// 浏览器还拿着旧脚本（实机『感想战瘫痪』类问题的环境性根因）
// 静态资源（2026-10-02 审查 P2-7）：保留 ETag / Last-Modified 校验器 + `no-cache`（强制回源校验），
// 浏览器每次带上 If-None-Match 可拿到 304：既不拿旧脚本，也不重复下载整包。
// ⚠️ 旧实现同时关掉 etag/lastModified 又设 no-cache → 无校验器 ⇒ 每次刷新都是 200 全量重下。
app.use(express.static(PUBLIC_DIR, {
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

// ==================================================================
// REST 路由装配（PLAN §M2 按域拆分）
// ==================================================================
// 顺序不影响 Express 的路径匹配（按 method + path 精确匹配），这里按
// 「公开 → 棋谱 → 账号 → 管理」排列，便于阅读与排查。
// 健康探针（公开最小化）：/healthz（liveness）、/readyz（readiness）、/api/admin/ops/health（管理员诊断）
registerHealth(app, {
  getState: () => ops.state,
  getRuntime: () => buildRuntimeInfo(),
});
registerFeatures(app); // 1.6–1.9：前端据此决定是否显示新功能入口
registerUpcoming(app); // 1.6–1.9：占位接口（开关关闭时返回 FEATURE_DISABLED）
registerPublic(app);
registerRecords(app);
registerAccounts(app);
registerItems(app); // ⚠️ 2026-10-03 新功能：道具系统骨架 —— 挂在 accounts 之后（§6 挂载约定）
registerPuzzles(app); // 1.6：每日诘将棋 / 下一手（受 FEATURE_PUZZLES 保护）
registerSocial(app); // 1.7：好友 / 关注 / 约战（受 FEATURE_SOCIAL 保护）
registerNotifications(app); // 1.7：站内通知中心（受 FEATURE_NOTIFICATIONS 保护）
registerMail(app); // 1.7：邮箱验证 / 密码找回（受 FEATURE_MAIL 保护）
registerCorrespondence(app); // 1.8：异步长局（受 FEATURE_CORRESPONDENCE 保护）
registerArenas(app); // 1.8：Arena 竞技场（受 FEATURE_ARENAS 保护）
registerSeasons(app); // 1.8：赛季快照（受 FEATURE_SEASONS 保护）
registerStudies(app); // 1.9：开局统计（受 FEATURE_STUDIES 保护）
registerTournaments(app); // T3/T6：赛事管理（报名审批 / 踢人 / 开赛 / 取消成绩 / 重赛裁决）
registerAdmin(app);

// 统一错误处理（2026-10-02 审查 P1-2）：所有未捕获的（同步）异常收敛到这里，
// 对外只回笼统文案 + requestId，**绝不**把 err.stack / 内部错误回显给客户端。
// ⚠️ 必须注册在**全部路由之后**（Express 仅识别 4 参签名 `(err, req, res, next)`）。
// 注册前若某 handler 抛错，会落到 Express 默认处理器（非 production 下回显堆栈）。
//
// 2026-12（task-5）：区分"客户端输入错误"与"服务端异常"——
//  - body-parser 抛出的 4xx（JSON 语法错误 400、超过 64kb/24mb/64mb 限额 413、不支持编码 415 等）
//    此前被一刀切回 500，既误导客户端（以为是服务故障），又把正常输入校验计入 5xx 告警；
//  - 现在保留 err.status/statusCode 的 4xx 码并回笼统 JSON（含 requestId），日志降到 warn，
//    且**不记录 err.message**（解析错误消息可能夹带请求体片段/凭证）；5xx 仍按原样记 error。
app.use((err, req, res, next) => {
  const rid = (req && req.id) || null;
  const rawStatus = Number(err && (err.status || err.statusCode));
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 500 ? rawStatus : 500;
  try {
    if (status === 500) {
      log.error('http', '未捕获的请求异常', { err, requestId: rid, path: req && req.path });
    } else {
      // 不记录 err.message：JSON 解析错误等可能包含客户端提交的原文片段（可能含令牌）
      log.warn('http', '客户端请求无效（已拒绝）', {
        requestId: rid,
        path: req && req.path,
        status,
        type: (err && (err.type || err.name)) || undefined,
        method: req && req.method,
      });
    }
  } catch (_) { /* 记日志本身出错也不能再抛 */ }
  if (res.headersSent) return next(err);
  if (status === 500) return res.status(500).json({ error: '服务器内部错误', requestId: rid });
  if (status === 413) return res.status(413).json({ error: '请求内容过大', requestId: rid });
  if (status === 400) return res.status(400).json({ error: '请求格式错误', requestId: rid });
  return res.status(status).json({ error: '请求无效', requestId: rid });
});

// ==================================================================
// WebSocket（与 HTTP 同端口）
// ==================================================================
const server = http.createServer(app);
// 监听加固（2026-12，task-5）：keepAliveTimeout 必须大于反向代理的 upstream keepalive（Nginx 默认 60s），
// 否则复用连接时 Node 先关、代理后发请求，会偶发 502（经典 Nginx + Node 问题）。
// headersTimeout 需略大于 keepAliveTimeout；requestTimeout 给大文件上传（最大 64MB）留足 5 分钟。
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 66 * 1000;
server.requestTimeout = 5 * 60 * 1000;
// 监听失败（EADDRINUSE/EACCES 等）：此前会落到 uncaughtException → 只记日志进程继续"存活"却不监听，
// 监控看到进程在、用户却连不上；现在明确退出 1，让 PM2/systemd 能感知并告警/重启。
server.on('error', (err) => {
  if (ops.exiting) return;
  if (ops.state === 'draining') {
    // 停机收尾期间不再把服务端错误升级为"监听失败退出"（退出码由停机流程决定）
    log.error('server', 'HTTP 服务异常（停机期间）', { err });
    return;
  }
  if (!server.listening) {
    log.error('server', 'HTTP 服务监听失败，进程退出', {
      err, port: PORT, host: HOST || undefined, pid: process.pid,
    });
    ops.exiting = true;
    void exitWithFlush(1);
    return;
  }
  log.error('server', 'HTTP 服务异常', { err });
});

const wss = new WebSocketServer({
  server,
  // 单条消息体积上限（2026-09-21 审查 P2-2）：ws 默认 100 MiB，而本项目最大的客户端消息
  // 也就几十字节（走法/聊天/建房参数），64 KB 已经宽得离谱。留着默认值等于给"发一个巨大帧
  // 把内存吃满"留门（限流只限制**频率**，不限制**单帧体积**）。
  maxPayload: 64 * 1024,
  // IP 封禁的**第二个生效点**（PLAN §X4）：在握手阶段就拒绝。
  //
  // ⚠️ 少了这里就是**假封禁**：WS 才是对局主通道，只挡 HTTP 的话，
  // 被封的 IP 照样能连上、照样能下棋——只是刷不出页面而已（看起来"封了"）。
  //
  // 2026-12（task-5）：改为回调形式以区分状态码——
  //  - 排水期 → 503 + Retry-After（客户端/重连逻辑可据此退避重试，而不是误以为登录失效）；
  //  - 封禁   → 保持原先的 401（`cb(false)` 即 ws 默认 401，兼容既有行为）。
  verifyClient: (info, cb) => {
    if (ops.state === 'draining' || ops.exiting) {
      try { log.warn('ws', '停机排水期间拒绝新的 WebSocket 握手', { ip: netInfo.clientIp(info.req) }); } catch (_) { /* 忽略 */ }
      try { cb(false, 503, 'Service Unavailable', { 'Retry-After': '5' }); } catch (_) { /* 忽略 */ }
      return;
    }
    if (!netInfo.originAllowed(info.req)) {
      log.warn('ws', '拒绝来自其他网站的 WebSocket 握手（反代需传 Host，或设置 WS_ALLOWED_ORIGINS）', {
        origin: info.req.headers.origin, host: info.req.headers.host,
      });
      cb(false, 403, 'Forbidden');
      return;
    }
    try {
      const ip = netInfo.clientIp(info.req);
      const r = require('./src/ipban').check(ip);
      if (r.banned) {
        log.warn('ipban', '拒绝已封禁 IP 的 WebSocket 握手', { ip, reason: r.record.reason });
        cb(false);
        return;
      }
    } catch (err) {
      // 判定本身出错时**放行**：宁可漏封，也不能因为一个异常把所有人挡在 WS 外面
      log.error('ipban', 'WS 握手封禁判定异常，已放行', { err });
    }
    cb(true);
  },
});

/**
 * 单 IP 并发 WS 连接上限（2026-09-21 审查 P2-6）。
 *
 * ⚠️ 现有两道防护都**不管这件事**：限流只管"消息频率"，IP 封禁只管"黑名单"。
 * 于是单个 IP 可以开上万个连接把内存/文件描述符吃光（连上不发消息就完全不触发限流）。
 * 上限给得宽松（正常浏览器最多几个标签页；多人共用出口 IP 的 NAT/公司网络也够用），
 * 目的是"存在一个天花板"，不是精确治理。可用 `WS_MAX_CONN_PER_IP` 调整。
 */
const WS_MAX_CONN_PER_IP = Math.max(1, Number(process.env.WS_MAX_CONN_PER_IP) || 60);
const wsConnsByIp = new Map();
/** 连上后多久内必须发出认证消息，超时关闭（防止只占连接不认证） */
const WS_AUTH_TIMEOUT_MS = 10000;

wss.on('connection', (ws, req) => {
  // ⚠️⚠️ 握手回调**必须整体兜住异常**（2026-09-21 安全审查 P0-1，已实测复现）：
  // 这里的任何抛出都没有人接 —— Node 视为 uncaughtException 直接**退出进程**，
  // 全部在线对局一起断线。而触发它只需要一条畸形消息或一个畸形请求头：
  //   ① `new URL(req.url, 'http://' + req.headers.host)`：畸形 Host（如 `a b`）抛 ERR_INVALID_URL；
  //   ② `handleConnection` 内部解析 guest 令牌时抛错（见 `accounts.verifyToken` 的字节长度坑）。
  let ip = 'unknown';
  try { ip = netInfo.clientIp(req) || 'unknown'; } catch (_) { /* 取不到就算 unknown */ }
  // 并发连接计数（同一 IP 复用出口时也该有个天花板）
  const used = (wsConnsByIp.get(ip) || 0) + 1;
  if (used > WS_MAX_CONN_PER_IP) {
    log.warn('ws', '同一 IP 并发连接超限，拒绝新连接', { ip, used, limit: WS_MAX_CONN_PER_IP });
    // ⚠️ 2026-10-02 审查 P2-9：先挂 error 监听再 close——否则该 socket 随后 emit 'error'
    // 且无监听器，会成为未处理的 EventEmitter error（仅靠进程级兜底），连接处于未受控状态。
    ws.on('error', () => { /* 超限连接：忽略后续错误 */ });
    try { ws.close(1013, 'too many connections'); } catch (_) { /* 忽略 */ }
    return; // ⚠️ 不计数、也不进入协议层
  }
  wsConnsByIp.set(ip, used);
  let released = false;
  const release = () => {
    if (released) return; // close 与 error 都会来，只能减一次
    released = true;
    const cur = (wsConnsByIp.get(ip) || 1) - 1;
    if (cur <= 0) wsConnsByIp.delete(ip); else wsConnsByIp.set(ip, cur);
  };
  ws.on('close', release);
  ws.on('error', release);

  // 身份由连接后的**第一条消息** `{type:'auth', data:{guestId, key}}` 提供：
  // 网址和握手请求头都可能被反向代理记进日志，凭证两处都不放。
  const reject = (reason) => { try { ws.close(1008, reason); } catch (_) { /* 忽略 */ } };
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const enter = (guestId, key) => {
    // 传入客户端 IP/UA（PLAN §K1：登录记录与管理员审计的数据来源）；
    // key 是游客持有证明（B1，非口令，仅作会话归属校验）
    protocol.handleConnection(ws, guestId, Object.assign(netInfo.clientInfo(req), { key }));
  };

  try {
    // 查询参数仅为兼容仍在运行旧脚本的页面。
    // ⚠️ **不信任 Host**：畸形 Host 会让 new URL 抛错，
    // 而 Host 在这里只用来凑基地址（req.url 本身是绝对路径），固定 localhost 即可。
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('guest')) {
      enter(url.searchParams.get('guest'), url.searchParams.get('key') || null);
      return;
    }
    const timer = setTimeout(() => reject('auth timeout'), WS_AUTH_TIMEOUT_MS);
    ws.once('close', () => clearTimeout(timer));
    ws.once('message', (raw) => {
      clearTimeout(timer);
      try {
        const msg = JSON.parse(raw);
        if (!msg || msg.type !== 'auth') { reject('auth required'); return; }
        const data = msg.data || {};
        enter(str(data.guestId), str(data.key));
      } catch (err) {
        log.warn('ws', 'WS 认证消息无法处理，关闭该连接', { err: err && err.message });
        reject('bad auth');
      }
    });
  } catch (err) {
    log.error('ws', 'WS 握手异常，仅拒绝该连接', { err: err && err.message });
    try { ws.close(); } catch (_) { /* 忽略 */ }
  }
});

// ---- 最后一道保险（2026-09-21 安全审查 P0-1）----
// 已知的两个崩溃向量已按"逐个入口兜住"修掉，但这类漏口永远是"下一个还在路上"。
// 对**单进程**游戏服来说，"单个请求把全站打崩"的代价远大于"这一个请求处理失败"，
// 所以再加一道进程级兜底：记日志、保持存活。
// ⚠️ 这是保险而**不是替代品**：新代码仍必须自己 try/catch（走到这里时状态可能已不一致）。
// 2026-12（task-5）：默认策略不变（继续存活），但新增可选的 `EXIT_ON_UNCAUGHT=1`：
// 进程状态已可能不一致时触发优雅停机并退出 1，交给 PM2/systemd 重启；同时始终计入诊断 fatal 计数。
function noteFatal(err, label) {
  ops.fatalCount += 1;
  ops.lastFatalAt = Date.now();
  log.error('process',
    EXIT_ON_UNCAUGHT ? `${label}：EXIT_ON_UNCAUGHT=1，触发优雅停机并退出 1` : `${label}（已兜住，进程继续运行）`,
    { err, pid: process.pid });
  if (EXIT_ON_UNCAUGHT) {
    try {
      if (!ops.shutdownPromise) void startShutdown(label, 1);
    } catch (e) {
      log.error('process', '触发优雅停机失败，立即退出', { err: e });
      ops.exiting = true;
      void exitWithFlush(1);
    }
  }
}
process.on('uncaughtException', (err) => noteFatal(err, '未捕获异常'));
process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  noteFatal(err, '未处理的 Promise 拒绝');
});

// ==================================================================
// 优雅停机 / 排水（2026-12，task-5）
// ==================================================================
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 等条件成立（轮询 20ms），超时返回 false；用于等在途 HTTP 请求归零 */
function waitFor(condition, timeoutMs) {
  return new Promise((resolve) => {
    if (condition()) { resolve(true); return; }
    const started = Date.now();
    const timer = setInterval(() => {
      if (condition()) { clearInterval(timer); clearTimeout(guard); resolve(true); return; }
      if (Date.now() - started >= timeoutMs) { clearInterval(timer); clearTimeout(guard); resolve(false); }
    }, 20);
    const guard = setTimeout(() => { clearInterval(timer); resolve(false); }, Math.max(0, timeoutMs) + 20);
    if (timer.unref) timer.unref();
    if (guard.unref) guard.unref();
  });
}

/** 把 stdout/stderr 已排队的写入刷完（Windows 管道写入是异步的，直接 process.exit 可能丢最后几条日志） */
function flushLogs(timeoutMs = 400) {
  return new Promise((resolve) => {
    let pending = 2;
    let settled = false;
    const done = () => {
      if (settled) return;
      pending -= 1;
      if (pending <= 0) { settled = true; clearTimeout(t); resolve(); }
    };
    const t = setTimeout(() => { if (!settled) { settled = true; resolve(); } }, timeoutMs);
    try { process.stdout.write('', done); } catch (_) { done(); }
    try { process.stderr.write('', done); } catch (_) { done(); }
  });
}

async function exitWithFlush(code) {
  try { await flushLogs(400); } catch (_) { /* 忽略 */ }
  process.exit(code);
}

/** 关闭全部 WS：wss 停止接受升级 → 给现有连接发 1001（going away）→ 等关闭或超时后 terminate */
function closeWebSockets(maxWaitMs) {
  return new Promise((resolve) => {
    let closedCount = 0;
    let settled = false;
    const clients = Array.from(wss.clients);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(closedCount);
    };
    const timer = setTimeout(() => {
      for (const ws of clients) { try { ws.terminate(); } catch (_) { /* 忽略 */ } }
      finish();
    }, Math.max(50, maxWaitMs));
    try { wss.close(); } catch (_) { /* 已关闭/未启动 */ }
    if (clients.length === 0) { finish(); return; }
    let remaining = clients.length;
    for (const ws of clients) {
      const gone = () => {
        closedCount += 1;
        remaining -= 1;
        if (remaining <= 0) finish();
      };
      try { ws.once('close', gone); } catch (_) { /* 忽略 */ }
      if (ws.readyState === 3) { gone(); continue; } // 已经 CLOSED：不会再触发 close
      try {
        // 1001 = Going Away：客户端/重连逻辑可据此判定"服务端主动停机"，区别于 1006 异常断开
        ws.close(1001, 'server shutting down');
      } catch (_) {
        gone();
      }
    }
  });
}

/**
 * 冻结房间层的全部计时器（棋钟 / 断线判负宽限 / WAITING 销毁 / 周期快照 / FINISHED 清扫 / 匹配扫描）。
 * 停机一开始就调用：避免进行中的对局在排水窗口里因断线宽限或棋钟 tick 被"顺便"判负/结算——
 * 停机期间的对局状态应原样保留在快照里（棋钟停机耗时由恢复时的 `clockAt` 补扣，见 rooms/snapshot.js）。
 */
function stopRoomTimers() {
  const rooms = protocol.rooms;
  for (const key of ['_snapshotTimer', '_finishedCleanupTimer', '_matchTimer']) {
    if (rooms[key]) { try { clearInterval(rooms[key]); } catch (_) {} rooms[key] = null; }
  }
  const clearMap = (map, clearOne) => {
    if (!map || typeof map.forEach !== 'function') return;
    try {
      for (const v of map.values()) { try { clearOne(v); } catch (_) { /* 忽略 */ } }
      map.clear();
    } catch (_) { /* 忽略 */ }
  };
  clearMap(rooms._clockTimers, (t) => clearInterval(t));
  clearMap(rooms._disconnectTimers, (inner) => {
    if (inner && typeof inner.forEach === 'function') {
      for (const t of inner.values()) clearTimeout(t);
      inner.clear();
    }
  });
  clearMap(rooms._waitingTimers, (t) => clearTimeout(t));
}

/** 冻结所有后台定时器（房间层 + 备份/清理/审计/赛事/心跳等）；停机收尾与强制退出共用 */
function stopBackgroundTimers() {
  if (backupTimer) { try { clearInterval(backupTimer); } catch (_) {} backupTimer = null; }
  if (auditTimer) { try { clearInterval(auditTimer); } catch (_) {} auditTimer = null; }
  if (archiveTimer) { try { clearInterval(archiveTimer); } catch (_) {} archiveTimer = null; }
  if (heartbeatTimer) { try { clearInterval(heartbeatTimer); } catch (_) {} heartbeatTimer = null; }
  try { require('./src/cleanup').stopAutoCleanup(); } catch (_) { /* 忽略 */ }
  try { arenas.stopScheduler(); } catch (_) { /* 忽略 */ }
  stopRoomTimers();
}

/**
 * 停机前同步落盘：刷新全部 PLAYING/WAITING 房间快照（重启后可续局）并 checkpoint WAL。
 * 失败只记日志不抛出——停机流程必须继续走到退出。
 */
function snapshotAndCheckpoint() {
  const rooms = protocol.rooms;
  let playing = 0;
  let waiting = 0;
  try {
    for (const room of rooms.rooms.values()) {
      if (room.status === 'PLAYING') playing += 1;
      else if (room.status === 'WAITING') waiting += 1;
    }
    if (playing + waiting > 0) rooms._snapshotAll();
  } catch (err) {
    log.error('rooms', '停机房间快照失败', { err });
  }
  let walOk = false;
  try {
    walOk = !!require('./src/storage').checkpointWal();
  } catch (err) {
    log.error('storage', '停机 WAL checkpoint 异常', { err });
  }
  return { playing, waiting, walOk };
}

/** 强制收尾：超时/二次信号/停机流程异常时尽力快照+checkpoint，关闭连接并退出 1 */
function forceExit(kind, reason) {
  if (ops.exiting) return Promise.resolve();
  ops.exiting = true;
  if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
  let wsCount = 0;
  try { wsCount = wss.clients.size; } catch (_) { /* 忽略 */ }
  try {
    log.error('server', `停机未在时限内完成或遇到异常，执行强制收尾（${reason}）`, {
      signal: kind, reason, exitCode: 1, activeHttp: ops.httpActive, wsConnections: wsCount, pid: process.pid,
    });
  } catch (_) { /* 忽略 */ }
  try { stopBackgroundTimers(); } catch (_) { /* 忽略 */ }
  let snap = { playing: 0, waiting: 0, walOk: false };
  try { snap = snapshotAndCheckpoint(); } catch (_) { /* 尽力而为 */ }
  try { for (const ws of wss.clients) { try { ws.terminate(); } catch (_) { /* 忽略 */ } } } catch (_) { /* 忽略 */ }
  try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) { /* 忽略 */ }
  try {
    log.error('server', '已强制收尾，退出码 1', {
      signal: kind, reason, snapshots: snap.playing + snap.waiting, walCheckpoint: snap.walOk, pid: process.pid,
    });
  } catch (_) { /* 忽略 */ }
  return exitWithFlush(1);
}

async function doGracefulShutdown(kind, exitCode) {
  const startedAt = Date.now();
  const deadline = startedAt + SHUTDOWN_TIMEOUT_MS;
  let rooms = { playing: 0, waiting: 0 };
  try {
    const s = protocol.rooms.stats();
    rooms = { playing: s.playing || 0, waiting: s.waiting || 0 };
  } catch (_) { /* 房间统计失败不影响停机 */ }
  let wsCountAtStart = 0;
  try { wsCountAtStart = wss.clients.size; } catch (_) { /* 忽略 */ }
  log.info('server', `收到停机信号（${kind}），开始优雅停机`, {
    signal: kind,
    pid: process.pid,
    drainMs: SHUTDOWN_DRAIN_MS,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    activeHttp: ops.httpActive,
    wsConnections: wsCountAtStart,
    roomsPlaying: rooms.playing,
    roomsWaiting: rooms.waiting,
  });

  // 先冻结房间计时器：排水/收尾期间不再让棋钟 tick、断线宽限、WAITING 超时等触发结算。
  // 注意：随后关闭 WS 时协议层 `_onClose` 可能重新排断线/等待计时器，所以 wsClosed 后会再清一次。
  stopRoomTimers();

  // 总预算硬截止：到点无论进行到哪一步都强制收尾并退出 1
  deadlineTimer = setTimeout(() => { void forceExit(kind, 'timeout'); }, SHUTDOWN_TIMEOUT_MS);

  // 1) 立即停止新 WS 握手（verifyClient 会按 draining 返回 503）并让现有连接以 1001 离开。
  //    与排水窗口并行，不空等；关闭事件里协议层 _onClose 会同步完成座位解绑。
  const wsWait = Math.min(2000, Math.max(100, deadline - Date.now() - 300));
  //    WS 关闭后立刻再清一次房间计时器（_onClose→_unbindClient 会重排断线宽限/等待销毁），
  //    避免 SHUTDOWN_DRAIN_MS 配置较大（>20s）时这些新计时器在排水窗口内触发。
  const wsPromise = closeWebSockets(wsWait).then((n) => { stopRoomTimers(); return n; });

  // 2) 排水窗口：保持 HTTP 监听，让负载均衡/探针看到 /readyz=503；业务请求一律 503。
  const drainMs = Math.min(SHUTDOWN_DRAIN_MS, Math.max(0, deadline - Date.now() - 300));
  if (drainMs > 0) await sleep(drainMs);

  // 3) 停止接收新 HTTP 连接，等在途请求自然完成（最多到预算前 300ms）。
  const httpClosed = new Promise((resolve) => {
    try { server.close(() => resolve('closed')); } catch (_) { resolve('error'); }
    try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); } catch (_) { /* 忽略 */ }
  });
  const wsClosed = await wsPromise;
  // WS 关闭回调（_unbindClient）可能重排断线宽限/等待销毁计时器：收尾前再冻结一次
  stopRoomTimers();
  if (Date.now() >= deadline) { return forceExit(kind, 'timeout'); }

  const drained = await waitFor(() => ops.httpActive === 0, Math.max(0, deadline - Date.now() - 300));
  if (!drained) {
    return forceExit(kind, 'http-timeout');
  }
  // 在途请求已清零：此时清理 keep-alive/空闲连接，让 server.close 回调尽快落地
  try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); } catch (_) { /* 忽略 */ }
  try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) { /* 忽略 */ }
  await Promise.race([httpClosed, sleep(300)]);

  // 4) 冻结后台任务 → 房间快照 → WAL checkpoint
  //    若等待期间已被超时/二次信号接管（ops.exiting=true），让强制收尾路径负责退出，避免重复日志/退出码打架
  if (ops.exiting) return;
  stopBackgroundTimers();
  const snap = snapshotAndCheckpoint();
  if (ops.exiting) return;
  if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
  const durationMs = Date.now() - startedAt;
  log.info('server', `优雅停机完成（退出码 ${exitCode}）`, {
    signal: kind,
    exitCode,
    durationMs,
    wsClosed,
    activeHttpAfter: ops.httpActive,
    roomsPlaying: snap.playing,
    roomsWaiting: snap.waiting,
    snapshots: snap.playing + snap.waiting,
    walCheckpoint: snap.walOk,
    pid: process.pid,
  });
  ops.state = 'stopped';
  ops.exiting = true;
  await exitWithFlush(exitCode);
}

function startShutdown(kind, exitCode = 0) {
  if (ops.shutdownPromise) return ops.shutdownPromise;
  ops.signal = kind;
  ops.state = 'draining';
  const p = doGracefulShutdown(kind, exitCode).catch((err) => {
    try { log.error('server', '优雅停机过程异常，转入强制收尾', { err, signal: kind }); } catch (_) { /* 忽略 */ }
    return forceExit(kind, 'shutdown-error');
  });
  ops.shutdownPromise = p;
  return p;
}

function onShutdownSignal(kind) {
  if (ops.exiting) return;
  if (ops.shutdownPromise) {
    // 二次信号：不再等收尾，尽力落盘后立即退出 1
    log.warn('server', `再次收到停机信号（${kind}），立即强制退出`, { signal: kind, pid: process.pid });
    void forceExit(kind, 'second-signal');
    return;
  }
  try {
    void startShutdown(kind, 0);
  } catch (err) {
    log.error('server', '启动优雅停机失败，立即强制退出', { err });
    void forceExit(kind, 'shutdown-start-error');
  }
}

function installSignalHandlers() {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    try { process.on(sig, () => onShutdownSignal(sig)); } catch (_) { /* 平台不支持则忽略 */ }
  }
  // 以 IPC 子进程方式启动时（PM2 cluster、测试 harness 等）：
  //  - 收到 'shutdown' 或 {type:'shutdown'} → 与 SIGTERM 同一优雅停机；
  //  - 父进程 IPC 断开 → 视为需要退出，避免成为孤儿进程。
  // 普通 `node server.js` 没有 IPC 通道，不注册、不影响任何行为。
  if (typeof process.send === 'function') {
    try {
      process.on('message', (msg) => {
        try {
          if (msg === 'shutdown' || (msg && typeof msg === 'object' && msg.type === 'shutdown')) {
            onShutdownSignal('ipc');
          }
        } catch (err) {
          log.error('server', '处理 IPC 停机消息异常', { err });
        }
      });
      process.on('disconnect', () => {
        if (!ops.exiting && !ops.shutdownPromise) onShutdownSignal('ipc-disconnect');
      });
    } catch (err) {
      log.warn('server', '安装 IPC 停机监听失败（忽略）', { err });
    }
  }
}

// 管理员诊断的附加运行态（供 /api/admin/ops/health 合并到响应里）
function buildRuntimeInfo() {
  const iso = (ts) => (ts ? new Date(ts).toISOString() : null);
  return {
    startedAt: iso(ops.startedAt),
    http: { active: ops.httpActive, total: ops.httpTotal, errors5xx: ops.httpErrors5xx },
    ws: { connections: wss.clients.size, maxPerIp: WS_MAX_CONN_PER_IP },
    fatal: { count: ops.fatalCount, lastAt: iso(ops.lastFatalAt) },
    shutdown: {
      inProgress: ops.state === 'draining',
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
      drainMs: SHUTDOWN_DRAIN_MS,
    },
  };
}

/** 可选运行心跳（OPS_HEARTBEAT_MS>0 时启用；默认关闭，避免刷日志） */
function startHeartbeat() {
  if (!(OPS_HEARTBEAT_MS > 0) || heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    try {
      const m = process.memoryUsage();
      let s = { playing: 0, waiting: 0, matching: 0 };
      try {
        const st = protocol.rooms.stats();
        s = { playing: st.playing || 0, waiting: st.waiting || 0, matching: st.matching || 0 };
      } catch (_) { /* 房间统计失败时仍输出其余指标 */ }
      log.info('ops', '运行心跳', {
        uptime: Math.round(process.uptime()),
        rssMB: Math.round(m.rss / 1048576),
        heapUsedMB: Math.round(m.heapUsed / 1048576),
        roomsPlaying: s.playing,
        roomsWaiting: s.waiting,
        matching: s.matching,
        wsConnections: wss.clients.size,
        httpActive: ops.httpActive,
        httpTotal: ops.httpTotal,
        errors5xx: ops.httpErrors5xx,
      });
    } catch (err) {
      try { log.error('ops', '运行心跳日志失败', { err }); } catch (_) { /* 忽略 */ }
    }
  }, OPS_HEARTBEAT_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref(); // 后台心跳不阻止进程退出
}

/** 启动完成后的初始化与就绪标记（原 listen 回调内容；只有全部跑完才把 state 置 ready） */
function onListening() {
  // 极端竞态：监听完成前就收到了停机信号（信号处理器在 listen 前安装）。
  // 此时不能把 state 改回 ready，也不能启动备份/清理等定时器；直接关监听交给停机流程收尾。
  if (ops.state !== 'starting') {
    try { server.close(); } catch (_) { /* 忽略 */ }
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) { /* 忽略 */ }
    return;
  }
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  ops.port = actualPort;
  // 启动横幅（PLAN §P4）：走 logger 后与其余日志同一格式（带时间戳与级别，LOG_FORMAT=json 时为 JSON 行）
  log.info('server', `TDShogi server v${VERSION} running at http://localhost:${actualPort}`, {
    port: actualPort, host: HOST || '0.0.0.0', pid: process.pid,
  });
  log.info('server', `WebSocket listening on ws://localhost:${actualPort}/ws`);
  // 注：棋谱摘要列回填已在 storage 初始化时完成（PLAN §Q7-2，见 src/storage.js initDb）
  // 数据库每日自动备份（PLAN §Q7-4）：全部资产在一个 SQLite 里，没有备份等于没保险。
  // 启动时补一次（今天没备过才备）+ 每 6 小时检查；失败只记日志，绝不影响对局服务。
  try {
    backupTimer = require('./src/backup').startAutoBackup();
  } catch (err) {
    log.error('backup', '自动备份启动失败', { err });
  }
  // 游客数据清理（PLAN §U5）：超期未登录的游客会话，及其"双方皆为游客"的棋谱。
  // ⚠️ 删除不可逆——首次上线建议先用 `CLEANUP_DRY_RUN=1` 启动一次，看清清单再放开。
  try {
    require('./src/cleanup').startAutoCleanup();
  } catch (err) {
    log.error('cleanup', '游客清理启动失败', { err });
  }
  // 清理过期的登录/审计日志（保留期与容量上限见 src/audit.js）
  try {
    // 扩展包安装中断留下的 .tmp-* / .bak-*（超过 1 小时）在启动时清掉
    require('./src/items').packs.sweepPackRoot();
  } catch (err) {
    log.error('items', '扩展包临时目录清理失败', { err });
  }
  try {
    const pruned = audit.prune();
    if (pruned.expired || pruned.overflow) {
      log.info('audit', `清理日志：过期 ${pruned.expired} 条，超出容量 ${pruned.overflow} 条，保留 ${pruned.kept} 条`);
    }
    // ⚠️ 2026-10-02 审查 P2-11：prune 不能只在启动跑一次——长跑进程里保留期/容量上限会形同虚设。
    auditTimer = setInterval(() => {
      try { audit.prune(); } catch (err) { log.error('audit', '定时日志清理失败', { err }); }
    }, 6 * 60 * 60 * 1000);
    if (auditTimer.unref) auditTimer.unref();
  } catch (err) {
    log.error('audit', '日志清理失败', { err });
  }
  // 赛事赛后自动存档（T6/需求 11）：启动补一次（进程重启期间可能已过窗口）+ 每小时检查。
  // ⚠️ 放在 listen 回调里、与其他定时器同处——放模块顶层会在 **require 时**就跑，
  // 那时数据库/缓存还没初始化，也违背"服务真正起来后再开定时器"的语义。
  try {
    const tournaments = require('./src/tournaments');
    tournaments.autoArchiveDue();
    archiveTimer = setInterval(() => {
      try { tournaments.autoArchiveDue(); } catch (err) { log.error('tournament', '自动存档失败', { err }); }
    }, 3600 * 1000);
    if (archiveTimer.unref) archiveTimer.unref(); // 不阻止进程退出
  } catch (err) {
    log.error('tournament', '自动存档定时器启动失败', { err });
  }
  // 恢复上次运行未结束的对局（快照重启恢复）。失败不阻断就绪（服务仍可开局/下棋），但必须显式记错。
  let restored = 0;
  try {
    restored = protocol.rooms.restoreSnapshots();
    if (restored > 0) log.info('rooms', `已恢复 ${restored} 场未完成对局`);
  } catch (err) {
    log.error('rooms', '启动恢复快照失败（继续启动）', { err });
  }
  if (OPS_HEARTBEAT_MS > 0) startHeartbeat();
  // 所有启动任务完成（含快照恢复/定时器就位）后才对外宣称就绪
  ops.state = 'ready';
  log.info('server', '服务已就绪', {
    port: actualPort,
    host: HOST || '0.0.0.0',
    bootMs: Date.now() - ops.startedAt,
    restored,
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    shutdownDrainMs: SHUTDOWN_DRAIN_MS,
    heartbeatIntervalMs: OPS_HEARTBEAT_MS,
    exitOnUncaught: EXIT_ON_UNCAUGHT,
    pid: process.pid,
  });
}

correspondence.startSweep((playerId, payload) => protocol.notifyPlayer(playerId, payload));

// Arena-lite 调度：只在开关开启时跑，避免关闭功能后仍有后台配对。
if (features.isOn('arenas')) {
  arenas.startScheduler({
    notify: (playerId, payload) => protocol.notifyPlayer(playerId, payload),
    isOnline: (playerId) => protocol.playerToClients.has(playerId),
  });
}

installSignalHandlers();

if (HOST) server.listen(PORT, HOST, onListening);
else server.listen(PORT, onListening);
