'use strict';

/**
 * studies/ — 开局统计 + 异步共享研究板（1.9 / schema v7）。
 *
 * - 开局统计：只读公开棋谱的 meta.opening 标签聚合，保持原样。
 * - 研究板：私有/公开研究，owner 管理；持有 inviteCode 的登录成员可协作
 *   （查看私有研究、添加条目、删除自己的条目、评论）；公开研究任何登录账号可评论。
 * - 权限判断全部在此收敛，路由层只做身份解析与 HTTP 映射。
 */
const crypto = require('crypto');
const storage = require('../storage');
const records = require('../records');
const accounts = require('../accounts');

const TITLE_MAX = 40;
const DESC_MAX = 300;
const NOTE_MAX = 200;
const COMMENT_MAX = 500;

function openingStats({ limit = 12 } = {}) {
  const rows = storage.openingTagStats(1500)
    .map((r) => ({
      tag: String(r.openingTag || '').trim(),
      count: Number(r.n) || 0,
      blackWins: Number(r.blackWins) || 0,
      whiteWins: Number(r.whiteWins) || 0,
      draws: Number(r.draws) || 0,
    }))
    .filter((x) => x.tag && x.count > 0)
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  const total = rows.reduce((n, x) => n + x.count, 0);
  const list = rows
    .slice(0, Math.max(1, Math.min(50, Number(limit) || 12)))
    .map((x) => {
      const decisive = x.blackWins + x.whiteWins;
      return { ...x, blackRate: decisive ? Math.round((x.blackWins / decisive) * 100) : null };
    });
  const publicTotal = storage.countPublicRecords();
  return { total, publicTotal, untagged: Math.max(0, publicTotal - total), list };
}

// ---------------- 研究板：身份与权限 ----------------

/** 账号对外显示名（昵称优先）；已注销/找不到时给稳定占位，不回显 id。 */
function authorName(accountId) {
  if (!accountId) return '未知用户';
  try {
    const a = accounts.getAccount(String(accountId));
    if (a) return a.nickname || a.username || '用户';
  } catch (_) { /* 账号模块异常不应阻断研究读取 */ }
  return '用户';
}

function newInviteCode() {
  for (let i = 0; i < 6; i += 1) {
    const code = crypto.randomBytes(12).toString('hex');
    if (!storage.findStudyByInvite(code)) return code;
  }
  return crypto.randomBytes(18).toString('hex');
}

/** 旧研究（v7 以前）没有邀请码：owner 首次打开时惰性生成并落库。 */
function ensureInvite(st) {
  if (st && !st.inviteCode) {
    st.inviteCode = newInviteCode();
    st.updatedAt = Date.now();
    storage.putStudy(st);
  }
  return st;
}

/** 非 owner 视图：不暴露邀请码（否则任何公开查看者都能拿到协作凭据）。 */
function publicStudyView(st) {
  const view = { ...st };
  delete view.inviteCode;
  return view;
}

function isOwner(st, actorId) {
  return !!actorId && !!st && st.ownerId === actorId;
}

function inviteMatches(st, invite) {
  if (!st || !st.inviteCode || !invite) return false;
  const a = String(st.inviteCode);
  const b = String(invite);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (_) {
    return a === b;
  }
}

/** 能否查看研究：owner 永远可以；公开任何人可看；私有无 invite 一律 403。 */
function canView(st, actorId, invite) {
  if (!st) return false;
  if (isOwner(st, actorId)) return true;
  if (st.visibility === 'public') return true;
  return inviteMatches(st, invite);
}

/** 能否评论：可看且已登录；公开研究任何登录账号可评，私有仅 owner/持 invite 成员。 */
function canComment(st, actorId, invite) {
  if (!st || !actorId) return false;
  if (isOwner(st, actorId)) return true;
  if (st.visibility === 'public') return true;
  return inviteMatches(st, invite);
}

/**
 * 能否编辑条目：owner，或持有有效邀请码的登录成员。
 * 公开研究也不允许无 invite 的登录访客直接加/删条目（只能评论）。
 */
function canEditItems(st, actorId, invite) {
  if (!st || !actorId) return false;
  if (isOwner(st, actorId)) return true;
  return inviteMatches(st, invite);
}

/** 条目作者：v7 以前旧条目的 addedBy 为空 → 归属 owner（旧行为）。 */
function itemAuthor(st, item) {
  return (item && item.addedBy) || st.ownerId;
}

// ---------------- 研究列表 / 创建 / 详情 / 更新 / 删除 ----------------

function list(actorId) {
  return storage.listStudies({ ownerId: actorId, includePublic: true }).map((st) => {
    const items = storage.listStudyItems(st.id);
    const mine = st.ownerId === actorId;
    const view = { ...st, itemCount: items.length, mine };
    if (!mine) delete view.inviteCode;
    return view;
  });
}

function create(ownerId, { title, description, visibility } = {}) {
  const t = String(title == null ? '' : title).trim().slice(0, TITLE_MAX);
  if (!t) return { ok: false, code: 'VALIDATION', error: '请填写研究标题' };
  const now = Date.now();
  const st = {
    id: `st_${crypto.randomBytes(6).toString('hex')}`,
    ownerId,
    title: t,
    description: String(description == null ? '' : description).trim().slice(0, DESC_MAX),
    inviteCode: newInviteCode(),
    visibility: visibility === 'public' ? 'public' : 'private',
    createdAt: now,
    updatedAt: now,
  };
  storage.putStudy(st);
  return { ok: true, study: { ...st } };
}

function detail(id, actorId, invite = '') {
  const st = storage.getStudy(id);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  const owner = isOwner(st, actorId);
  if (!owner && st.visibility !== 'public' && !inviteMatches(st, invite)) {
    // 403 响应只带通用错误，绝不携带标题 / 条目 / 评论。
    return { ok: false, code: 'FORBIDDEN', error: '无权查看该研究' };
  }
  if (owner) ensureInvite(st);

  const items = storage.listStudyItems(id).map((it) => {
    const addedBy = itemAuthor(st, it);
    return {
      ...it,
      addedBy,
      name: authorName(addedBy),
      canDelete: !!actorId && (owner || addedBy === actorId),
    };
  });
  const comments = storage.listStudyComments(id).map((c) => ({
    id: c.id,
    studyId: c.studyId,
    recordId: c.recordId,
    ply: c.ply,
    authorId: c.authorId,
    authorName: authorName(c.authorId),
    body: c.body,
    createdAt: c.createdAt,
    time: c.createdAt,
    isMine: !!actorId && c.authorId === actorId,
    canDelete: !!actorId && (owner || c.authorId === actorId),
  }));

  const study = owner ? { ...st, inviteCode: st.inviteCode || null } : publicStudyView(st);
  return {
    ok: true,
    study,
    items,
    comments,
    mine: owner,
    canEdit: canEditItems(st, actorId, invite),
    canComment: canComment(st, actorId, invite),
  };
}

function update(actorId, studyId, { title, description, visibility } = {}) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!isOwner(st, actorId)) return { ok: false, code: 'FORBIDDEN', error: '只有作者能编辑研究' };
  if (title !== undefined) {
    const t = String(title == null ? '' : title).trim().slice(0, TITLE_MAX);
    if (!t) return { ok: false, code: 'VALIDATION', error: '标题不能为空' };
    st.title = t;
  }
  if (description !== undefined) {
    st.description = String(description == null ? '' : description).trim().slice(0, DESC_MAX);
  }
  if (visibility !== undefined) {
    if (visibility !== 'public' && visibility !== 'private') {
      return { ok: false, code: 'VALIDATION', error: '可见性只能是 public 或 private' };
    }
    st.visibility = visibility;
  }
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return { ok: true, study: { ...st } };
}

function remove(actorId, studyId) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!isOwner(st, actorId)) return { ok: false, code: 'FORBIDDEN', error: '只有作者能删除研究' };
  storage.deleteStudy(studyId);
  return { ok: true };
}

function rotateInvite(actorId, studyId) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!isOwner(st, actorId)) return { ok: false, code: 'FORBIDDEN', error: '只有作者能轮换邀请码' };
  st.inviteCode = newInviteCode();
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return { ok: true, inviteCode: st.inviteCode, study: { ...st } };
}

// ---------------- 条目 ----------------

function addItem(actorId, studyId, { recordId, ply = 0, note = '', invite = '' } = {}) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  const owner = isOwner(st, actorId);
  const invited = !owner && inviteMatches(st, invite);
  if (!owner && !invited) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: st.visibility === 'public' ? '需要邀请码才能编辑研究' : '只有作者或受邀成员能编辑研究',
    };
  }
  const rec = records.getRecord(String(recordId || ''));
  if (!rec) return { ok: false, code: 'NO_RECORD', error: '棋谱不存在' };
  // 受邀者只能添加自己有权查看的棋谱；owner 旧行为同样要求可看。
  if (!records.canView(rec, { playerId: actorId })) {
    return { ok: false, code: 'FORBIDDEN', error: '无权收藏该棋谱' };
  }
  // 公开研究里的条目对所有人展示：只允许公开棋谱（owner 亦同）。
  if (st.visibility === 'public' && rec.visibility !== 'public') {
    return { ok: false, code: 'PRIVATE_RECORD', error: '公开研究只能收藏公开棋谱' };
  }
  const p = Math.max(0, Math.floor(Number(ply) || 0));
  const prev = storage.getStudyItem(studyId, rec.id, p);
  // 防止受邀成员用相同 (recordId, ply) 覆盖 owner/其他成员已有的条目。
  if (prev && !owner && itemAuthor(st, prev) !== actorId) {
    return { ok: false, code: 'FORBIDDEN', error: '该条目属于其他成员' };
  }
  storage.putStudyItem({
    studyId,
    recordId: rec.id,
    ply: p,
    note: String(note == null ? '' : note).trim().slice(0, NOTE_MAX),
    addedBy: actorId,
  });
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return { ok: true, addedBy: actorId };
}

function removeItem(actorId, studyId, recordId, ply = 0) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  const p = Math.max(0, Math.floor(Number(ply) || 0));
  const item = storage.getStudyItem(studyId, String(recordId || ''), p);
  if (!item) return { ok: false, code: 'NO_ITEM', error: '条目不存在' };
  const owner = isOwner(st, actorId);
  // owner 可删任意条目；受邀成员只能删自己 addedBy 的条目（旧空 addedBy 归 owner）。
  if (!owner && itemAuthor(st, item) !== actorId) {
    return { ok: false, code: 'FORBIDDEN', error: '只能删除自己添加的条目' };
  }
  const n = storage.deleteStudyItem(studyId, item.recordId, p);
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return { ok: n > 0 };
}

// ---------------- 评论 ----------------

function addComment(actorId, studyId, { body, recordId, ply = 0, invite = '' } = {}) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!actorId) return { ok: false, code: 'AUTH', error: '需要登录账号' };
  if (!canComment(st, actorId, invite)) {
    return { ok: false, code: 'FORBIDDEN', error: '无权评论该研究' };
  }
  const text = String(body == null ? '' : body).trim().slice(0, COMMENT_MAX);
  if (!text) return { ok: false, code: 'VALIDATION', error: '评论内容不能为空' };
  const rid = recordId == null ? '' : String(recordId).trim().slice(0, 80);
  const c = {
    id: `sc_${crypto.randomBytes(8).toString('hex')}`,
    studyId,
    recordId: rid || null,
    ply: Math.max(0, Math.floor(Number(ply) || 0)),
    authorId: actorId,
    body: text,
    createdAt: Date.now(),
  };
  storage.putStudyComment(c);
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return {
    ok: true,
    comment: {
      ...c,
      authorName: authorName(actorId),
      time: c.createdAt,
      isMine: true,
      canDelete: true,
    },
  };
}

function removeComment(actorId, studyId, commentId) {
  const c = storage.getStudyComment(String(commentId || ''));
  if (!c || c.studyId !== studyId) return { ok: false, code: 'NO_COMMENT', error: '评论不存在' };
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  // 评论作者或研究 owner 可删。
  if (!isOwner(st, actorId) && c.authorId !== actorId) {
    return { ok: false, code: 'FORBIDDEN', error: '只能删除自己的评论' };
  }
  storage.deleteStudyComment(c.id);
  return { ok: true };
}

module.exports = {
  openingStats,
  list,
  create,
  detail,
  update,
  remove,
  rotateInvite,
  addItem,
  removeItem,
  addComment,
  removeComment,
  // 供路由 / 测试复用的纯权限判断
  isOwner,
  canView,
  canComment,
  canEditItems,
};
