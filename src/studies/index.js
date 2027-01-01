'use strict';

/**
 * studies/ — 开局统计 + 异步共享研究板（1.9 / schema v8）。
 *
 * - 开局统计：只读公开棋谱的 meta.opening 标签聚合，保持原样。
 * - 研究板：私有/公开研究，owner 管理；持有 inviteCode 的登录成员可协作
 *   （查看私有研究、添加条目、删除自己的条目、评论）；公开研究任何登录账号可评论。
 * - 变着记录（schema v8）：条目下异步补充的变着（非实时变化树）；owner 或持有效
 *   invite 的登录成员可添加，owner 或作者本人可删除；棋谱可见性沿用 records.canView。
 * - 权限判断全部在此收敛，路由层只做身份解析与 HTTP 映射。
 */
const crypto = require('crypto');
const storage = require('../storage');
const records = require('../records');
const accounts = require('../accounts');
const { replayMoves, STARTING_SFEN } = require('../game');

const TITLE_MAX = 40;
const DESC_MAX = 300;
const NOTE_MAX = 200;
const COMMENT_MAX = 500;
const VARIATION_MAX_MOVES = 120;
const VARIATION_LIMIT = 200;
// 与 coords.parseUsiMove 一致的合法 USI：移动 "7g7f"/"8h2b+" 或打子 "P*5e"。
const USI_RE = /^(?:[1-9][a-i][1-9][a-i]\+?|[PLNSGBR]\*[1-9][a-i])$/;

// ---------------- 共用规则：输入规范化 ----------------

/** 缺登录身份的统一结果（路由层已先拦 401，这里保证直接调用同口径）。 */
function authRequired() {
  return { ok: false, code: 'AUTH', error: '需要登录账号' };
}

/**
 * 锚点手数入参统一解析（条目 ply / 评论 ply / 变着 basePly 共用）：
 *  - 接受非负安全整数或纯数字字符串（忽略首尾空白）；
 *  - 可选字段缺省（undefined / null / 空串 / 纯空白）按 0 处理，required 时拒绝；
 *  - 其余（小数、负数、非数字、布尔、数组等）一律拒绝，绝不静默改成别的锚点。
 * @returns {{ok:true, value:number}|{ok:false}}
 */
function normalizeAnchorPly(rawValue, { required = false } = {}) {
  const raw = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  if (raw == null || raw === '') {
    return required ? { ok: false } : { ok: true, value: 0 };
  }
  let n;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d+$/.test(raw)) n = Number(raw);
  else return { ok: false };
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false };
  return { ok: true, value: n === 0 ? 0 : n };
}

/** 棋谱 ID 入参统一裁剪首尾空白；写入时仍以 records 返回的规范 rec.id 为锚点。 */
function normalizeRecordId(value) {
  return String(value == null ? '' : value).trim();
}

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

/** 旧研究（v7 以前）没有邀请码：owner 首次打开时惰性生成并落库（纯补字段，不改 updatedAt）。 */
function ensureInvite(st) {
  if (st && !st.inviteCode) {
    st.inviteCode = newInviteCode();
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
  const by = item && item.addedBy ? String(item.addedBy).trim() : '';
  return by || st.ownerId;
}

/** 条目/变着编辑权限统一入口：无编辑权按研究可见性返回 FORBIDDEN。 */
function editDenied(st, actorId, invite) {
  if (canEditItems(st, actorId, invite)) return null;
  return {
    ok: false,
    code: 'FORBIDDEN',
    error: st.visibility === 'public' ? '需要邀请码才能编辑研究' : '只有作者或受邀成员能编辑研究',
  };
}

// ---------------- 研究列表 / 创建 / 详情 / 更新 / 删除 ----------------

function list(actorId) {
  return storage.listStudies({ ownerId: actorId, includePublic: true }).map((st) => {
    const items = storage.listStudyItems(st.id);
    const mine = st.ownerId === actorId;
    const view = { ...st, itemCount: items.length, mine };
    return mine ? view : publicStudyView(view);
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
  if (!canView(st, actorId, invite)) {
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

  // 变着记录：只返回查看者 records.canView 且对应条目 (recordId, ply) 仍存在的行；
  // 私密棋谱对无权查看者整条过滤，绝不泄漏 moves / note。
  const itemKeys = new Set(storage.listStudyItems(id).map((it) => `${it.recordId}\u0000${Number(it.ply) || 0}`));
  const variations = storage.listStudyVariations(id)
    .filter((v) => itemKeys.has(`${v.recordId}\u0000${v.basePly}`))
    .filter((v) => {
      const rec = records.getRecord(v.recordId);
      if (!rec) return false;
      return records.canView(rec, { playerId: actorId });
    })
    .map((v) => ({
      id: v.id,
      recordId: v.recordId,
      basePly: v.basePly,
      moves: Array.isArray(v.moves) ? v.moves.slice() : [],
      note: v.note,
      authorId: v.authorId,
      authorName: authorName(v.authorId),
      createdAt: v.createdAt,
      canDelete: !!actorId && (owner || v.authorId === actorId),
    }));

  const study = owner ? { ...st, inviteCode: st.inviteCode || null } : publicStudyView(st);
  return {
    ok: true,
    study,
    items,
    comments,
    variations,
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
  const denied = editDenied(st, actorId, invite);
  if (denied) return denied;
  const owner = isOwner(st, actorId);
  const rec = records.getRecord(normalizeRecordId(recordId));
  if (!rec) return { ok: false, code: 'NO_RECORD', error: '棋谱不存在' };
  // 受邀者只能添加自己有权查看的棋谱；owner 旧行为同样要求可看。
  if (!records.canView(rec, { playerId: actorId })) {
    return { ok: false, code: 'FORBIDDEN', error: '无权收藏该棋谱' };
  }
  // 公开研究里的条目对所有人展示：只允许公开棋谱（owner 亦同）。
  if (st.visibility === 'public' && rec.visibility !== 'public') {
    return { ok: false, code: 'PRIVATE_RECORD', error: '公开研究只能收藏公开棋谱' };
  }
  const parsedPly = normalizeAnchorPly(ply);
  if (!parsedPly.ok) return { ok: false, code: 'VALIDATION', error: '手数（ply）必须是非负整数' };
  const p = parsedPly.value;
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
  const parsedPly = normalizeAnchorPly(ply);
  if (!parsedPly.ok) return { ok: false, code: 'VALIDATION', error: '手数（ply）必须是非负整数' };
  const p = parsedPly.value;
  const item = storage.getStudyItem(studyId, normalizeRecordId(recordId), p);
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
  if (!actorId) return authRequired();
  if (!canComment(st, actorId, invite)) {
    return { ok: false, code: 'FORBIDDEN', error: '无权评论该研究' };
  }
  const text = String(body == null ? '' : body).trim().slice(0, COMMENT_MAX);
  if (!text) return { ok: false, code: 'VALIDATION', error: '评论内容不能为空' };
  const parsedPly = normalizeAnchorPly(ply);
  if (!parsedPly.ok) return { ok: false, code: 'VALIDATION', error: '手数（ply）必须是非负整数' };
  const rid = normalizeRecordId(recordId).slice(0, 80);
  const c = {
    id: `sc_${crypto.randomBytes(8).toString('hex')}`,
    studyId,
    recordId: rid || null,
    ply: parsedPly.value,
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
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return { ok: true };
}

// ---------------- 变着记录 ----------------

/**
 * 解析并校验变着着法：接受数组或空白分隔字符串。
 * @returns {{ok:true, moves:string[]}|{ok:false, code:string, error:string}}
 */
function normalizeVariationMoves(moves) {
  let arr;
  if (Array.isArray(moves)) {
    for (const m of moves) {
      if (typeof m !== 'string') {
        return { ok: false, code: 'VALIDATION', error: '着法记录必须是合法的 USI 字符串' };
      }
    }
    arr = moves.map((m) => m.trim());
    if (arr.some((m) => !m)) {
      return { ok: false, code: 'VALIDATION', error: '着法记录不能包含空走法' };
    }
  } else if (typeof moves === 'string') {
    const s = moves.trim();
    arr = s ? s.split(/\s+/) : [];
  } else {
    return { ok: false, code: 'VALIDATION', error: '着法记录必须是非空的 USI 数组或空白分隔字符串' };
  }
  if (arr.length < 1) {
    return { ok: false, code: 'VALIDATION', error: '变着记录至少需要 1 手' };
  }
  if (arr.length > VARIATION_MAX_MOVES) {
    return { ok: false, code: 'VALIDATION', error: `变着记录最多 ${VARIATION_MAX_MOVES} 手` };
  }
  for (let i = 0; i < arr.length; i += 1) {
    if (!USI_RE.test(arr[i])) {
      return { ok: false, code: 'VALIDATION', error: `第 ${i + 1} 个走法不是合法 USI：${arr[i]}` };
    }
  }
  return { ok: true, moves: arr };
}

/**
 * 添加变着记录：需 owner 或持有效 invite 的登录账号；对应条目必须存在；
 * 首手必须与原谱下一手不同（除非锚点已在原谱末尾）；用原谱起点完整回放校验，
 * 不能非法走法，也不能在终局后继续；每研究上限 200 条。
 */
function addVariation(actorId, studyId, { recordId, basePly, moves, note = '', invite = '' } = {}) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!actorId) return authRequired();
  const denied = editDenied(st, actorId, invite);
  if (denied) return denied;
  const rec = records.getRecord(normalizeRecordId(recordId));
  if (!rec) return { ok: false, code: 'NO_RECORD', error: '棋谱不存在' };
  if (!records.canView(rec, { playerId: actorId })) {
    return { ok: false, code: 'FORBIDDEN', error: '无权查看该棋谱' };
  }
  // 公开研究里的变着对所有人可见：只允许公开棋谱（owner 亦同）。
  if (st.visibility === 'public' && rec.visibility !== 'public') {
    return { ok: false, code: 'PRIVATE_RECORD', error: '公开研究只能添加公开棋谱的变着' };
  }

  const origMoves = Array.isArray(rec.moves) ? rec.moves.filter((m) => typeof m === 'string') : [];
  const parsedBase = normalizeAnchorPly(basePly, { required: true });
  if (!parsedBase.ok) {
    return { ok: false, code: 'VALIDATION', error: 'basePly 必须是 0 到原谱手数之间的整数' };
  }
  const base = parsedBase.value;
  if (base > origMoves.length) {
    return { ok: false, code: 'VALIDATION', error: `basePly 必须在 0 到原谱手数（${origMoves.length}）之间` };
  }
  // 变着必须挂在已存在的条目 (studyId, recordId, basePly) 下。
  const item = storage.getStudyItem(studyId, rec.id, base);
  if (!item) return { ok: false, code: 'NO_ITEM', error: '对应条目不存在' };

  const normalized = normalizeVariationMoves(moves);
  if (!normalized.ok) return normalized;
  const mv = normalized.moves;
  if (base < origMoves.length && mv[0] === origMoves[base]) {
    return { ok: false, code: 'VALIDATION', error: '变着首手必须与原谱下一手不同（必须分叉）' };
  }
  const startSfen = (typeof rec.startSfen === 'string' && rec.startSfen.trim())
    ? rec.startSfen
    : STARTING_SFEN;
  const replay = replayMoves([...origMoves.slice(0, base), ...mv], startSfen);
  if (!replay.ok) {
    return { ok: false, code: 'VALIDATION', error: `变着不合法：${replay.error || '回放失败'}` };
  }

  if (storage.countStudyVariations(studyId) >= VARIATION_LIMIT) {
    return { ok: false, code: 'VARIATION_LIMIT', error: `每个研究最多 ${VARIATION_LIMIT} 条变着记录` };
  }

  const v = {
    id: `sv_${crypto.randomBytes(8).toString('hex')}`,
    studyId,
    recordId: rec.id,
    basePly: base,
    moves: mv,
    note: String(note == null ? '' : note).trim().slice(0, NOTE_MAX),
    authorId: actorId,
    createdAt: Date.now(),
  };
  storage.putStudyVariation(v);
  st.updatedAt = Date.now();
  storage.putStudy(st);
  return {
    ok: true,
    id: v.id,
    variation: {
      id: v.id,
      recordId: v.recordId,
      basePly: v.basePly,
      moves: v.moves.slice(),
      note: v.note,
      authorId: v.authorId,
      authorName: authorName(actorId),
      createdAt: v.createdAt,
      canDelete: true,
    },
  };
}

/** 删除变着记录：owner 可删任意；受邀成员只能删自己的（不要求当前仍持 invite）。 */
function removeVariation(actorId, studyId, variationId) {
  const st = storage.getStudy(studyId);
  if (!st) return { ok: false, code: 'NO_STUDY', error: '研究不存在' };
  if (!actorId) return authRequired();
  const v = storage.getStudyVariation(String(variationId == null ? '' : variationId));
  if (!v || v.studyId !== studyId) {
    return { ok: false, code: 'NO_VARIATION', error: '变着记录不存在' };
  }
  if (!isOwner(st, actorId) && v.authorId !== actorId) {
    return { ok: false, code: 'FORBIDDEN', error: '只能删除自己的变着记录' };
  }
  storage.deleteStudyVariation(v.id);
  st.updatedAt = Date.now();
  storage.putStudy(st);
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
  addVariation,
  removeVariation,
  // 供路由 / 测试复用的纯权限判断
  isOwner,
  canView,
  canComment,
  canEditItems,
};
