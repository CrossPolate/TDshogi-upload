/**
 * src/http/routes/public.js — 公开 REST（PLAN §M2 从 `server.js` 拆出）
 *
 * 面向所有访客的只读接口：首页 / 大厅 / 个人数据 / 玩家卡 / 赛事列表 / 棋谱广场。
 * 这些路由**不做鉴权**（棋谱广场是 §L 的公开广场），涉及私密数据的一律在 accounts/admin 里。
 */
'use strict';

const records = require('../../records');
const ratings = require('../../ratings');
const practice = require('../../practice');
const { protocol, VERSION, resolvePlayer, resolveAccount } = require('../context');

module.exports = function registerPublic(app) {
  // 首页数据（附版本号——排障时用 curl 即可确认进程跑的是哪份代码）
  app.get('/api/home', (req, res) => {
    res.json({ ...protocol.homeData(), version: VERSION });
  });

  // 大厅数据（进行中对局 / 公告 / 排行）
  app.get('/api/lobby', (req, res) => {
    // 带身份（账号令牌 / 游客 id）时附带「我可进行的赛事对局」，供快速匹配区渲染「开始赛事」按钮。
    // ⚠️ 解析身份只走 context 的唯一点：`resolveAccount`（令牌）优先，回退 `resolvePlayer`（游客 id）。
    const who = resolveAccount(req) || resolvePlayer(req.query.player);
    res.json(protocol.lobbyData(who));
  });

  // 分时制排行榜（公开只读；category=overall|standard|ultra）
  app.get('/api/leaderboard', (req, res) => {
    const raw = String(req.query.category || 'overall');
    const category = ['overall', 'standard', 'ultra'].includes(raw) ? raw : 'overall';
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 10));
    res.json({ ok: true, category, ...ratings.leaderboard(null, limit, category) });
  });

  // 个人数据
  app.get('/api/profile', (req, res) => {
    const playerId = resolvePlayer(req.query.player);
    if (!playerId) return res.status(400).json({ error: '缺少 player 参数' });
    res.json(protocol.profileData(playerId));
  });

  // 玩家信息卡（公开，悬停小窗数据源；绝不返回手机号）
  app.get('/api/player-card', (req, res) => {
    const card = protocol.playerCardData(String(req.query.id || ''));
    if (!card) return res.status(404).json({ error: '玩家不存在' });
    res.json(card);
  });

  // 赛事列表
  app.get('/api/tournaments', (req, res) => {
    res.json(protocol.tournamentsData());
  });

  // ---------- §L 公开棋谱广场 ----------

  // 广场列表（公开棋谱，无需登录）：?tag=&q=&page=&limit=
  app.get('/api/gallery', (req, res) => {
    res.json(records.listPublic({
      tag: req.query.tag || '',
      opening: req.query.opening || '',
      query: req.query.q || req.query.query || '',
      page: req.query.page || 1,
      limit: req.query.limit || 20,
    }));
  });

  // 同屏双人练习棋盘（无登录 / 无持久状态 / 不记战绩 / 不调用 AI）：
  // POST /api/practice/state 与 POST /api/practice/move 由 src/practice.js 自行挂载（含专属限流）。
  // register 内部按 app 幂等，无论这里还是 server.js 调用都不会重复注册。
  practice.register(app);
};
