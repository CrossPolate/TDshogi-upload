'use strict';

/**
 * routes/studies.js — 开局统计 + 异步共享研究板（1.9 / schema v8 变着记录，受 FEATURE_STUDIES 保护）。
 *
 * 权限口径全部在 src/studies/index.js；本文件只做账号身份解析、HTTP 状态映射
 * 与 detail 条目的棋谱摘要 enrichment（按查看者 canView 过滤私有棋谱）。
 */
const features = require('../../features');
const studies = require('../../studies');
const rateLimit = require('../../ratelimit');
const { resolveAccount } = require('../context');
const records = require('../../records');

module.exports = function registerStudies(app) {
  const gate = (res) => {
    if (!features.isOn('studies')) {
      res.status(501).json({ ok: false, code: 'FEATURE_DISABLED', error: '研究功能尚未开放' });
      return false;
    }
    return true;
  };

  /**
   * 邀请码来源：GET 用 query；POST 用 body（兼容 query / x-study-invite）。
   * 按 body → query → header 取第一个非空值；显式空串（常见表单默认值）继续回退，
   * 显式非空错误邀请码仍按原值参与校验，不静默改用其他来源。
   */
  const inviteOf = (req) => {
    const b = req.body || {};
    const q = req.query || {};
    const h = req.headers || {};
    for (const v of [b.invite, q.invite, h['x-study-invite']]) {
      if (v == null) continue;
      const s = String(v);
      if (s !== '') return s;
    }
    return '';
  };

  const fail = (res, r) => {
    const code = r && r.code;
    let status = 400;
    if (code === 'FORBIDDEN') status = 403;
    else if (code === 'AUTH') status = 401;
    else if (code === 'NO_STUDY' || code === 'NO_RECORD' || code === 'NO_ITEM' || code === 'NO_COMMENT'
      || code === 'NO_VARIATION') status = 404;
    else if (code === 'VARIATION_LIMIT') status = 413;
    return res.status(status).json({ ok: false, code: code || 'ERROR', error: (r && r.error) || '请求失败' });
  };

  // ---- 开局统计（只读，保留旧行为） ----
  app.get('/api/studies/openings', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const limit = Number(req.query.limit) || 12;
    res.json({ ok: true, ...studies.openingStats({ limit }) });
  });

  // ---- 研究列表：自己的 + 公开的（私有无邀请码不会出现在列表） ----
  app.get('/api/studies', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    res.json({ ok: true, studies: studies.list(actor) });
  });

  // ---- 新建研究 ----
  app.post('/api/studies', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const r = studies.create(actor, {
      title: body.title,
      description: body.description,
      visibility: body.visibility,
    });
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 详情：owner / 公开 / 持有效 invite 的查看者 ----
  app.get('/api/studies/:id', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    const r = studies.detail(req.params.id, actor, inviteOf(req));
    if (!r.ok) return fail(res, r);
    r.items = (r.items || []).map((it) => {
      const rec = records.getRecord(it.recordId);
      if (!rec) return { ...it, record: null };
      // 查看者无权访问的私有棋谱：只给不可用占位，绝不返回标题 / 内容 / 棋谱摘要。
      if (!records.canView(rec, { playerId: actor })) {
        return { ...it, record: null, recordHidden: true };
      }
      return {
        ...it,
        record: {
          id: rec.id,
          names: rec.names,
          result: rec.result,
          moveCount: (rec.moves || []).length,
        },
      };
    });
    res.json(r);
  });

  // ---- owner 编辑标题 / 描述 / 可见性 ----
  app.patch('/api/studies/:id', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const r = studies.update(actor, req.params.id, {
      title: body.title,
      description: body.description,
      visibility: body.visibility,
    });
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- owner 轮换邀请码（旧码立即失效） ----
  app.post('/api/studies/:id/invite/rotate', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const r = studies.rotateInvite(actor, req.params.id);
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 添加条目：owner 旧行为；受邀者需 invite + records.canView ----
  app.post('/api/studies/:id/items', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const r = studies.addItem(actor, req.params.id, {
      recordId: body.recordId,
      ply: body.ply,
      note: body.note,
      invite: inviteOf(req),
    });
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 删除条目：owner 任意；受邀者仅自己 addedBy ----
  app.delete('/api/studies/:id/items/:recordId', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const ply = req.query.ply != null ? req.query.ply : body.ply;
    const r = studies.removeItem(actor, req.params.id, req.params.recordId, ply);
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 评论：可看研究且已登录 ----
  app.post('/api/studies/:id/comments', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const r = studies.addComment(actor, req.params.id, {
      body: body.body,
      recordId: body.recordId,
      ply: body.ply,
      invite: inviteOf(req),
    });
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  app.delete('/api/studies/:id/comments/:commentId', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const r = studies.removeComment(actor, req.params.id, req.params.commentId);
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 变着记录：owner 或持有效 invite 的登录账号可加；校验全部在 studies/index.js ----
  app.post('/api/studies/:id/variations', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const body = req.body || {};
    const r = studies.addVariation(actor, req.params.id, {
      recordId: body.recordId,
      basePly: body.basePly,
      moves: body.moves,
      note: body.note,
      invite: inviteOf(req),
    });
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 删除变着记录：owner 任意；作者本人仅自己的 ----
  app.delete('/api/studies/:id/variations/:variationId', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const r = studies.removeVariation(actor, req.params.id, req.params.variationId);
    if (!r.ok) return fail(res, r);
    res.json(r);
  });

  // ---- 删除研究：仅 owner ----
  app.delete('/api/studies/:id', rateLimit.expressMiddleware(rateLimit.heavy), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!gate(res)) return;
    const actor = resolveAccount(req);
    if (!actor) return res.status(401).json({ ok: false, code: 'AUTH', error: '需要登录账号' });
    const r = studies.remove(actor, req.params.id);
    if (!r.ok) return fail(res, r);
    res.json(r);
  });
};
