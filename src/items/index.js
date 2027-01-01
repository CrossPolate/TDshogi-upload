/**
 * items/index.js — 道具系统统一入口（导出 DESIGN §5 契约 API）
 *
 * ⚠️ 2026-10-03 新功能：道具系统骨架 —— 业务逻辑层：目录(catalog) / 快照(snapshot) /
 * 装备(equip) / 购买(buy) / 兑换(redeem) / 发放(grant/addCoin) /
 * 头像白名单(avatarOptionsFor) / 对局皮肤(skinFor)。
 *
 * ⚠️ 2026-10-03 架构优化（三项）：
 *  1. **目录动态化**：不再在加载时静态解构 `CATALOG`，改为 `catalog.getCatalog()`，
 *     支持外置文件（`data/items-catalog.json`）改完后 `refreshCatalog()` 重载。
 *  2. **快照字段裁剪**：`snapshot()` 里只有「已拥有 或 免费」的条目才带 `asset`，
 *     其余只回元信息（标 `locked:true`）——避免将来付费素材地址随响应外泄。
 *     另提供 `publicCatalog()`（完全不含 `asset`）供公开接口使用。
 *  3. **原子写**：`buy`/`redeem` 改走 `store.buyItem` / `store.applyCode`（一次落盘），
 *     消除"扣币未得物 / 发了道具没计使用"的半完成态。
 *
 * ⚠️ 2026-10-04 架构优化（体检 #4）：**写失败可感知**——store 写函数改为返回
 * `{ok:true,...}` / `{ok:false, error, code:'PERSIST_FAILED'}`，本层据此把落盘失败
 * **冒泡**给调用方，绝不在落盘失败时回 `ok:true`（消除「接口回 200 但没落盘」的静默假成功）。
 *
 * 校验原则（从严）：
 *  - 槽位必须合法；道具类型必须与槽位一致；
 *  - 装备前必须「已拥有 或 免费(price===null)」；
 *  - 购买必须校验 price 存在且为货币价、余额充足，并原子扣币。
 */
'use strict';

const store = require('./store');
const catalogMod = require('./catalog');
const bgmRoles = require('./bgm-roles');
const assets = require('./assets');
const packsMod = require('./packs');
const {
  SLOTS, BGM_SLOTS, DEFAULT_BGM_EQUIP, DEFAULT_EQUIP, DEFAULT_CHARACTER_ID, isBgmType,
  getCatalog, reloadCatalog, isPublished,
} = catalogMod;

// ⚠️ 2026-10-03 架构优化：目录可重载 ⇒ id 索引用可变引用 + 重建函数（原先在加载时一次性建好）
let BY_ID = new Map();
function reindex() {
  BY_ID = new Map(getCatalog().map((it) => [it.id, it]));
}
reindex();

function getItem(itemId) {
  return (typeof itemId === 'string' && BY_ID.get(itemId)) || null;
}

/** 目录数组（浅拷贝，防外部改写内置定义）
 * ⚠️ 2026-10-12：附带 `equipSlot`（来自 slotForItem，槽位的**唯一真相源**）——
 * 前端展示"装备到 XX"与发请求都读它，不再自己推导（双真相源是 BAD_SLOT 类缺陷的温床）。 */
function catalog() {
  return getCatalog().map((it) => ({
    ...it,
    skin: skinTokenFor(it),
    equipSlot: slotForItem(it),
    equipSlots: equipSlotsFor(it),
  }));
}

/** 公开目录：仅已发布的商品（草稿只在管理端可见；素材可公开预览） */
function publicCatalog() {
  return getCatalog().filter(isPublished).filter((it) => !!slotForItem(it)).map((it) => ({
    ...it,
    skin: skinTokenFor(it),
    equipSlot: slotForItem(it),
    equipSlots: equipSlotsFor(it),
  }));
}

/**
 * 棋盘 / 棋子皮肤的稳定键（前端写入 `html[data-board-skin]` / `html[data-piece-skin]`）。
 *
 * 优先使用目录里显式声明的 `skin`（内置商品已声明 kaya / sumi / kinki / ryoko）；
 * 旧外置商品没有该字段时按素材值兜底：glyph 直接用值，图片取文件名（去扩展名），
 * 统一加 `item-` 前缀，避免自定义素材文件名（如 kaya/sumi）误命中内置皮肤 CSS。
 * 非棋盘/棋子或推不出来时返回 null（前端会移除属性，回退基础样式）。
 * @param {object|null} item
 * @returns {string|null}
 */
function skinTokenFor(item) {
  if (!item || (item.type !== 'board' && item.type !== 'pieces')) return null;
  const clean = (v) => {
    const s = String(v || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : null;
  };
  const explicit = clean(item.skin);
  if (explicit) return explicit;
  const asset = item.asset && typeof item.asset === 'object' ? item.asset : null;
  if (!asset || typeof asset.value !== 'string') return null;
  if (asset.kind === 'glyph') return clean('item-' + asset.value);
  const file = asset.value.split(/[?#]/)[0].split('/').pop() || '';
  const base = file.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean('item-' + base);
}

/** 该道具可装备的全部槽位：BGM 可装到任意 BGM 栏（菜单/开局/终盘），其余只有各自类型槽 */
function equipSlotsFor(item) {
  if (!item) return [];
  if (isBgmType(item.type)) return BGM_SLOTS.slice();
  const slot = slotForItem(item);
  return slot ? [slot] : [];
}

/** 重载目录（外置 `data/items-catalog.json` 改完后调用；CLI/后台可用），返回条目数 */
function refreshCatalog() {
  const list = reloadCatalog();
  reindex();
  return list.length;
}

/**
 * 校验道具的 `unlock` 门槛（catalog 里的声明式条件）。
 *
 * ⚠️ 2026-10-05 修复：catalog 的 `pieces-01`/`board-01` 声明了 `unlock:{type:'level',value:N}`，
 * 但 `buy`/`equip` 此前**完全不校验** —— 门槛只是"写在目录里的一句空话"。
 * 惰性 `require('../ratings')`（避免顶层循环依赖）后按 `profile()` 取 level / games。
 * type：`'level'`（value=所需等级）/ `'games'`（value=所需对局数）。
 *
 * @returns {null|{ok:false, error:string, code:string}} 满足门槛返回 null
 */
function checkUnlock(accountId, item) {
  const u = item && item.unlock;
  if (!u || typeof u !== 'object' || typeof u.value !== 'number') return null;
  const id = accountId ? String(accountId) : '';
  let prof;
  try { prof = require('../ratings').profile(id); } catch (_) { return null; } // 评级不可用 ⇒ 不阻断
  const have = u.type === 'games' ? (prof.games || 0) : (prof.level || 0);
  if (have >= u.value) return null;
  const error = u.type === 'games'
    ? `对局数不足，需要 ${u.value} 局`
    : `等级不足，需要 Lv.${u.value}`;
  return { ok: false, error, code: 'LOCKED' };
}

/**
 * ⚠️ 2026-10-12（P1-④）：道具 → 装备槽位的**唯一真相源**。
 *
 * 此前槽位推导有两份：服务端 `equip` 一份、前端 `itemCard` 又自己算一遍（`it.type` 或
 * `bgm-<role>`）。两份一不同步就出「BGM 缺 role → 槽位退化成 'bgm' → 永远 BAD_SLOT」
 * 这种"发了也用不了"的缺陷。现在统一在这里推导：
 *  - BGM：玩家可自由装配到任意 BGM 栏（menu/game/endgame）——调用方传入合法 hint 时优先采用；
 *    hint 缺省（如目录默认展示/旧调用）才退回曲目 role 或兜底 `bgm-game`
 *    （**绝不返回 'bgm' 这类非法槽**）；
 *  - 其余：类型即槽位。
 * 目录响应（`catalog()`）给每条带 `equipSlot`（默认槽）与 `equipSlots`（全部可选槽），
 * 前端直接读，不再自算。
 *
 * @param {object} item 目录条目
 * @param {string} [hint] 调用方指定的槽位（BGM 传三个 BGM 槽之一即可装到对应栏）
 * @returns {string|null} SLOTS 中的槽位名
 */
function slotForItem(item, hint) {
  if (!item) return null;
  if (isBgmType(item.type)) {
    if (hint && BGM_SLOTS.includes(hint)) return hint;
    if (item.role && BGM_SLOTS.includes('bgm-' + item.role)) return 'bgm-' + item.role;
    return 'bgm-game';
  }
  return SLOTS.includes(item.type) ? item.type : null;
}

// ---------------- 快照 ----------------

/**
 * 生效装备：只认玩家显式装备（2026-10-21 商城化后**没有默认装扮**）。
 * 装备项若因目录变更失效（已下架、已不再拥有、槽位与类型对不上），
 * 一律视为"没装"——避免"显示已装备、实际已失效"的死装备。
 */
function effectiveEquipped(accountId) {
  const id = accountId ? String(accountId) : '';
  const eq = { ...store.equipped(id) };
  const owned = new Set(store.owned(id));
  for (const slot of SLOTS) {
    const cur = eq[slot];
    if (cur === undefined || cur === null) continue;
    const it = getItem(cur);
    const valid = !!it
      && isPublished(it)
      && (it.price === null || owned.has(it.id))
      && slotForItem(it, slot) === slot;
    if (!valid) delete eq[slot];
  }
  return eq;
}

/** 我的装扮快照：{ wallet, owned, equipped, catalog }（equipped 含 BGM 默认装备） */
function snapshot(accountId) {
  const id = accountId ? String(accountId) : '';
  const own = new Set(store.owned(id));
  // 只展示可装备到槽位的已发布商品；旧 sprite（统一角色后无槽位）不再进入玩家目录/装扮页
  const list = getCatalog().filter(isPublished).filter((it) => !!slotForItem(it)).map((it) => {
    const unlocked = it.price === null || own.has(it.id);
    const withSlot = {
      ...it,
      skin: skinTokenFor(it),
      equipSlot: slotForItem(it),
      equipSlots: equipSlotsFor(it),
    };
    return unlocked ? withSlot : { ...withSlot, locked: true };
  });
  return {
    wallet: store.wallet(id),
    owned: store.owned(id),
    equipped: effectiveEquipped(id),
    catalog: list,
  };
}

// ---------------- 装备 ----------------

/**
 * 把新头像推给该身份的所有活跃连接，并刷新对局内头像缓存。
 *
 * ⚠️ 2026-10-04 修复（小洞）：REST 装备路径此前**只改了会话文件**——前端要刷新页面才看到
 * 新头像，进行中的对局也不会即刻更新。这里复用 WS 那条路径的同款动作
 * （`avatar_updated` 推送 + `rooms.refreshAvatar`），两端行为保持一致。
 * 整段 try/catch：没有在线连接 / protocol 未就绪时静默（下次进页面会由 hello 下发）。
 */
function pushAvatar(accountId, glyph) {
  const avatar = glyph || null;
  try {
    const protocol = require('../http/context').protocol;
    if (typeof protocol.notifyPlayer === 'function') {
      // null 也要推送：卸下头像后前端必须立刻回退到名字首字
      protocol.notifyPlayer(accountId, { type: 'avatar_updated', data: { avatar } });
    }
    if (protocol.rooms && typeof protocol.rooms.refreshAvatar === 'function') {
      protocol.rooms.refreshAvatar(accountId);
    }
  } catch (_) { /* 离线 / 未就绪：无需推送 */ }
}

/**
 * 装备/卸下。itemId=null 表示卸下该槽位。
 * @returns {{ok:true, equipped:object}|{ok:false, error:string, code?:string}}
 */
function equip(accountId, slot, itemId) {
  const id = accountId ? String(accountId) : '';
  // ⚠️ 2026-10-12（P1-④）：槽位**归一**必须发生在校验之前。旧实现先按裸 slot 拒绝、
  // 后才做 BGM 映射，于是"槽位退化成 'bgm'"的请求连兜底都来不及生效 → 永远 BAD_SLOT。
  const bgmAlias = slot === 'bgm';
  const requestedSlot = slot;
  const rawSlot = SLOTS.includes(slot) ? slot : (bgmAlias ? 'bgm-game' : slot);

  // 卸下
  if (itemId === null || itemId === undefined) {
    if (!SLOTS.includes(rawSlot)) return { ok: false, error: '槽位不合法', code: 'BAD_SLOT' };
    // ⚠️ 2026-10-04 架构优化：写失败可感知 —— 落盘失败绝不能回 ok:true，直接冒泡
    const r = store.setEquipped(id, rawSlot, null);
    if (!r.ok) return { ok: false, error: r.error, code: r.code };
    // 卸下头像：会话里的头像同步清空（默认无头像），并推送 null 让前端回退名字首字。
    // 2026-10-21 商城化后没有"免费默认头像"可回落，因此不再找 price===null 的头像。
    if (rawSlot === 'avatar') {
      try { require('../auth').setAvatar(id, null, null, []); } catch (_) { /* 会话同步失败不阻断 */ }
      pushAvatar(id, null);
    } else {
      // 卸下皮肤/立绘同样要清房间缓存并重推，否则对局里仍显示旧装扮（"卸不掉/看不到默认"）
      try { require('../http/context').protocol.rooms.refreshItems(id); } catch (_) { /* 房间未就绪（如 CLI/离线） */ }
    }
    return { ok: true, equipped: r.equipped };
  }

  const item = getItem(itemId);
  if (!item) return { ok: false, error: '道具不存在', code: 'NO_ITEM' };
  // 扩展包草稿：管理员预览用，玩家不可装备（id 可猜，必须在业务层挡）
  if (!isPublished(item)) return { ok: false, error: '道具尚未上架', code: 'NOT_PUBLISHED' };
  // 显式传入的槽位先做白名单校验：不能因为 slotForItem 会按 item.type 回落，
  // 就把 'garbage' / 'pieces' 这类非法或错配槽位悄悄改写成别的槽位后返回成功。
  if (!bgmAlias && !SLOTS.includes(requestedSlot)) {
    return { ok: false, error: '槽位不合法', code: 'BAD_SLOT' };
  }
  // 槽位确定：统一走 slotForItem（唯一真相源）——BGM 优先用调用方选择的任一 BGM 栏，
  // 旧别名 'bgm' / 未传 hint 时才按 role 或兜底 bgm-game，**绝不产生 'bgm' 这类非法槽**
  let effectiveSlot;
  if (isBgmType(item.type)) {
    if (bgmAlias) effectiveSlot = slotForItem(item, undefined);
    else if (BGM_SLOTS.includes(requestedSlot)) effectiveSlot = requestedSlot;
    else return { ok: false, error: '道具类型与槽位不匹配', code: 'TYPE_MISMATCH' };
  } else {
    if (bgmAlias || requestedSlot !== item.type) {
      return { ok: false, error: '道具类型与槽位不匹配', code: 'TYPE_MISMATCH' };
    }
    effectiveSlot = slotForItem(item, undefined);
  }
  if (!effectiveSlot || !SLOTS.includes(effectiveSlot)) {
    return { ok: false, error: '槽位不合法', code: 'BAD_SLOT' };
  }
  // 类型必须与槽位一致（BGM 恒与 bgm-* 一致；这里主要拦"拿头像装到棋子槽"）
  const slotOk = isBgmType(item.type)
    ? BGM_SLOTS.includes(effectiveSlot)
    : item.type === effectiveSlot;
  if (!slotOk) return { ok: false, error: '道具类型与槽位不匹配', code: 'TYPE_MISMATCH' };

  // ⚠️ 2026-10-05 修复：先校验解锁门槛（等级/对局数），不满足直接拒绝
  const locked = checkUnlock(id, item);
  if (locked) return locked;

  // 必须已拥有，或该道具免费（price===null，如全部内置装扮）
  if (item.price !== null && !store.has(id, itemId)) {
    return { ok: false, error: '尚未拥有该道具', code: 'NOT_OWNED' };
  }
  // ⚠️ 2026-10-04 架构优化：写失败可感知 —— 先确认落盘成功，再触发下面的外部副作用
  const r = store.setEquipped(id, effectiveSlot, itemId);
  if (!r.ok) return { ok: false, error: r.error, code: r.code };
  const equipped = r.equipped;

  // ⚠️ 2026-10-03 道具系统骨架 —— 装备有两处**外部副作用**，必须在这里一并触发，
  // 否则会出现"装扮页显示已装备、实际没生效"：
  //  ① 头像槽位：真正的头像存在**会话文件**（`auth.setAvatar`），items 只记"装了哪件"——
  //     这里把字形同步写回会话并**推送 `avatar_updated`**（2026-10-04 补推送），
  //     否则换装只在装扮页可见，对局/悬停卡仍是旧头像；
  //  ② 对局皮肤（sprite/pieces/board）：随房间 state 下发且有 30s 缓存——这里通知房间
  //     清缓存并重推，装备后对手/观战者才能立刻看到（而不是等缓存过期）。
  // 两处都惰性 require + try/catch：任一侧不可用都不应让"装备"本身失败。
  if (effectiveSlot === 'avatar') {
    try { require('../auth').setAvatar(id, item.asset.value, null, avatarOptionsFor(id)); } catch (_) { /* 会话同步失败不阻断装备 */ }
    pushAvatar(id, item.asset.value);
  } else {
    try { require('../http/context').protocol.rooms.refreshItems(id); } catch (_) { /* 房间未就绪（如 CLI/离线） */ }
  }
  return { ok: true, equipped };
}

// ---------------- 购买 ----------------

/**
 * 用货币购买。仅对 price 为数字的道具生效（免费/不可售道具拒绝）。
 * ⚠️ 2026-10-03 架构优化：扣币与入库走 `store.buyItem`，**只落盘一次**（原先两次）。
 * ⚠️ 2026-10-04 架构优化：写失败可感知 —— 落盘失败冒泡 PERSIST_FAILED，绝不假成功。
 * @returns {{ok:true, wallet:object, owned:string[]}|{ok:false, error:string, code?:string}}
 */
function buy(accountId, itemId) {
  const id = accountId ? String(accountId) : '';
  const item = getItem(itemId);
  if (!item) return { ok: false, error: '道具不存在', code: 'NO_ITEM' };
  if (!isPublished(item)) return { ok: false, error: '道具尚未上架', code: 'NOT_PUBLISHED' };
  // ⚠️ 2026-10-11（问题3）：限定装扮不可购买（只能发放/兑换获得）
  if (item.limited) return { ok: false, error: '限定装扮无法购买', code: 'NOT_FOR_SALE' };
  // ⚠️ 2026-10-05 修复：先校验解锁门槛（等级/对局数），不满足直接拒绝
  const locked = checkUnlock(id, item);
  if (locked) return locked;
  if (typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price <= 0) {
    return { ok: false, error: '该道具不可购买', code: 'NOT_FOR_SALE' };
  }
  if (store.has(id, itemId)) return { ok: false, error: '已拥有该道具', code: 'ALREADY_OWNED' };

  const { coin } = store.wallet(id);
  if (coin < item.price) return { ok: false, error: '余额不足', code: 'INSUFFICIENT_COIN' };

  const r = store.buyItem(id, itemId, item.price); // 原子：扣币 + 入库，一次落盘
  if (!r.ok) return { ok: false, error: r.error, code: r.code }; // ⚠️ 2026-10-04：落盘失败 ⇒ 冒泡
  return { ok: true, wallet: r.wallet, owned: r.owned };
}

// ---------------- 兑换码 ----------------

/**
 * 兑换码：校验存在与 maxUses，成功后发放道具/加币并记一次使用。
 * ⚠️ 2026-10-03 架构优化：发放 + 计数走 `store.applyCode`，**只落盘一次**（原先三次）。
 * ⚠️ 2026-10-04 架构优化：写失败可感知 —— 落盘失败冒泡 PERSIST_FAILED（store 侧已回滚 codes.used）。
 * @returns {{ok:true, owned:string[], wallet:object}|{ok:false, error:string, code?:string}}
 */
function redeem(accountId, code) {
  const id = accountId ? String(accountId) : '';
  const key = String(code || '').trim();
  if (!key) return { ok: false, error: '兑换码不能为空', code: 'BAD_CODE' };
  // ⚠️ 2026-10-05 安全修复：兑换码白名单 —— 挡掉 `__proto__` 等原型链键与超长/异常输入
  // （store 侧另有 hasOwnProperty 守卫兜底，这里早失败更清晰）
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(key)) return { ok: false, error: '兑换码格式无效', code: 'BAD_CODE' };

  const entry = store.getCode(key);
  if (!entry) return { ok: false, error: '兑换码无效', code: 'NO_CODE' };
  const used = entry.used || 0;
  const maxUses = Number.isFinite(entry.maxUses) ? entry.maxUses : 1;
  if (used >= maxUses) return { ok: false, error: '兑换码已达使用上限', code: 'CODE_EXHAUSTED' };
  // ⚠️ 2026-10-05 修复：每账号一次 —— 该账号已兑换过则拒绝
  if (Array.isArray(entry.redeemedBy) && entry.redeemedBy.includes(id)) {
    return { ok: false, error: '该账号已兑换过此码', code: 'ALREADY_REDEEMED' };
  }
  if (entry.itemId) {
    const it = getItem(entry.itemId);
    if (!it || !isPublished(it)) {
      return { ok: false, error: '兑换码对应道具已下架', code: 'NO_ITEM' };
    }
  }

  const r = store.applyCode(id, entry.itemId || null, entry.coin || 0, key);
  if (!r.ok) return { ok: false, error: r.error, code: r.code }; // ⚠️ 2026-10-04：落盘失败 ⇒ 冒泡
  return { ok: true, owned: r.owned, wallet: r.wallet };
}

// ---------------- 发放（管理员/活动用） ----------------

/**
 * ⚠️ 2026-10-12 内联护栏：发放类写操作的**收件人必须是注册账号**。
 *
 * 此前收件人校验只在 HTTP/CLI 入口（`items/targets.js`）做一层，`items.grant` 自身不设防 ——
 * 于是任何新调用者（脚本、二期功能）都可能再造出「孤儿键 / 游客键」，即"发放不出去"的根因。
 * 现在把护栏下沉到业务层，**结构上**杜绝：
 *   - 孤儿键：id 对不上任何账号 → 拒绝（绝不写进无人认领的键）；
 *   - 游客键：游客没有装扮背包入口，且升级为账号时不迁 items（`accounts.migrateGuestData`
 *     只迁 评级/棋谱/会话）→ 发给游客等于发了就丢，故一律拒绝。
 *
 * @returns {null|{ok:false, error:string, code:string}} 合法返回 null
 */
function assertRecipient(accountId) {
  const id = accountId ? String(accountId) : '';
  if (!id) return { ok: false, error: '收件人不能为空', code: 'NO_TARGET' };
  let acct;
  try { acct = require('../accounts').getAccount(id); } catch (_) { acct = null; }
  if (acct) return null;
  let isGuest;
  try { isGuest = !!(require('../auth').getSessionRaw(id)); } catch (_) { isGuest = false; }
  return isGuest
    ? { ok: false, error: '对方是游客，道具只发给注册账号（游客升级为账号后才能持有装扮）', code: 'GUEST' }
    : { ok: false, error: '账号不存在，拒绝发放（避免写进无人认领的键）', code: 'NOT_FOUND' };
}

/**
 * 直接发放道具（不校验价格）
 * ⚠️ 2026-10-04：落盘失败冒泡 PERSIST_FAILED
 * ⚠️ 2026-10-12：内联校验收件人（见 assertRecipient）；`actor` 随流水落盘供对账
 */
function grant(accountId, itemId, source, actor) {
  const id = accountId ? String(accountId) : '';
  const bad = assertRecipient(id);
  if (bad) return bad;
  if (!getItem(itemId)) return { ok: false, error: '道具不存在', code: 'NO_ITEM' };
  const r = store.addItem(id, itemId, source || 'grant', actor);
  if (!r.ok) return { ok: false, error: r.error, code: r.code };
  return { ok: true, owned: r.owned };
}

/**
 * 直接加/减币（管理员/活动用），n 必须为整数
 * ⚠️ 2026-10-04：落盘失败冒泡 PERSIST_FAILED
 * ⚠️ 2026-10-12：内联校验收件人；`actor` 随流水落盘供对账
 */
function addCoin(accountId, n, actor) {
  const id = accountId ? String(accountId) : '';
  const bad = assertRecipient(id);
  if (bad) return bad;
  if (!Number.isInteger(n) || n === 0) return { ok: false, error: '数量必须为非零整数', code: 'BAD_AMOUNT' };
  const r = store.addCoin(id, n, actor);
  if (!r.ok) return { ok: false, error: r.error, code: r.code };
  return { ok: true, wallet: { coin: r.coin } };
}

// ---------------- 头像 / 皮肤 ----------------

/**
 * 头像可选字形：免费字形（price===null）∪ 已拥有 avatar 道具的字形。
 * 供 `auth.setAvatar` 的 extraAllowed 使用；游客 id 查不到 → 只返回免费字形（行为与旧版一致）。
 * @returns {string[]}
 */
function avatarOptionsFor(accountId) {
  const id = accountId ? String(accountId) : '';
  const set = new Set();
  for (const it of getCatalog()) {
    if (it.type === 'avatar' && it.price === null && isPublished(it)) set.add(it.asset.value);
  }
  for (const itemId of store.owned(id)) {
    const it = getItem(itemId);
    if (it && it.type === 'avatar' && isPublished(it)) set.add(it.asset.value);
  }
  return [...set];
}

/**
 * 对局皮肤：一次读取棋子/棋盘 + 开局 BGM（未装备或游客 → null）。
 * 供房间把 sprite/pieces/board/bgm 下发到 state.players.*（DESIGN §7）。
 * 2026-12-27：角色与出战立绘统一 —— `sprite` 永远取当前角色立绘（character.asset），
 * 旧数据里单独装备的 sprite 槽不再参与（保留解析兼容，不删旧记录）。
 * ⚠️ 2026-10-08：附带 `bgm`（该玩家开局曲 URL），对局中可与对手 BGM 交替播放。
 * @returns {{sprite:object|null, pieces:object|null, board:object|null, bgm:string|null}}
 */
function skinFor(accountId) {
  const id = accountId ? String(accountId) : '';
  const eq = effectiveEquipped(id);
  const out = { sprite: null, pieces: null, board: null, bgm: null, character: null };
  for (const slot of ['pieces', 'board']) {
    const it = eq[slot] ? getItem(eq[slot]) : null;
    // sprite 附带 art（帧条/表情差分规格，2026-11-17 美术框架），前端 Portrait 消费
    out[slot] = it ? { ...it.asset, ...(it.art ? { art: it.art } : {}) } : null;
  }
  // 装备了角色（character）时，下发角色信息，并以角色立绘作为唯一对局立绘
  // 没有显式装备角色时回落到默认免费角色（内置小春；若被后台下架/定价则取首个
  // 可用免费或已拥有角色，与角色寮/图鉴的默认出战口径一致），保证每个玩家
  // （含游客）都有统一的透明角色立绘下发到对局 state。
  let charIt = eq.character ? getItem(eq.character) : null;
  if (!charIt) {
    const own = new Set(store.owned(id));
    const usable = (it) => !!it && it.type === 'character' && isPublished(it)
      && (it.price === null || own.has(it.id));
    const preferred = getItem(DEFAULT_CHARACTER_ID);
    charIt = usable(preferred)
      ? preferred
      : getCatalog().find(usable) || null;
  }
  if (charIt && charIt.type === 'character') {
    out.character = {
      id: charIt.id,
      name: charIt.name,
      ...(charIt.character || {}),
      portrait: charIt.asset && charIt.asset.value ? charIt.asset.value : null,
    };
    if (charIt.asset && charIt.asset.value) {
      out.sprite = { ...charIt.asset };
    }
  }
  const tracks = bgmTracksFor(id);
  out.bgm = tracks.game || null;
  return out;
}

/**
 * 角色图鉴与持有快照（面向游客与正式用户统一口径）：
 *  - 游客（accountId 为空）：全部内置免费角色默认 owned=true、locked=false，可直接装备；
 *    管理员外置付费角色 locked=true 可预览；
 *  - 正式用户：返回真实铜币余额、已购买/免费持有状态与服务端已装备角色 id；内置免费角色无需购买。
 */
function charactersSnapshot(accountId) {
  const id = accountId ? String(accountId) : '';
  const loggedIn = !!id;
  const own = loggedIn ? new Set(store.owned(id)) : new Set();
  const eq = loggedIn ? effectiveEquipped(id) : {};
  const list = getCatalog()
    .filter((it) => it && it.type === 'character' && isPublished(it))
    .map((it) => {
      const isFree = it.price === null;
      const owned = isFree || own.has(it.id);
      return {
        id: it.id,
        name: it.name,
        desc: it.desc || '',
        rarity: it.rarity || 'R',
        price: it.price,
        limited: !!it.limited,
        unlock: it.unlock || null,
        owned,
        locked: !owned,
        asset: it.asset,
        character: it.character || {},
      };
    });
  const defaultId = list.find((c) => c.owned)?.id || null;
  const equippedId = (eq.character && list.some((c) => c.id === eq.character && c.owned))
    ? eq.character
    : defaultId;
  return {
    loggedIn,
    wallet: loggedIn ? store.wallet(id) : { coin: 0 },
    equippedId,
    characters: list.map((c) => ({ ...c, equipped: c.id === equippedId })),
  };
}

/**
 * ⚠️ 2026-10-08：三轨 BGM（菜单/开局/终盘）当前应播的 URL。
 * 取「玩家装备的 BGM」→ 没有则用系统 `bgm-roles` 配置（管理员可改）。
 * 游客只走系统轨。返回 `{ menu, game, endgame }`，每项 URL 或 null。
 */
function bgmTracksFor(accountId) {
  const sys = bgmRoles.getRoles();
  const out = { menu: sys.menu, game: sys.game, endgame: sys.endgame };
  if (!accountId) return out;
  const id = String(accountId);
  const eq = effectiveEquipped(id);
  for (const slot of BGM_SLOTS) {
    const phase = slot.slice(4); // 'menu' | 'game' | 'endgame'
    const it = eq[slot] ? getItem(eq[slot]) : null;
    if (it && it.asset && it.asset.value) out[phase] = it.asset.value;
  }
  return out;
}

/**
 * 玩家当前应用的外观/音效（前端启动时拉一次）：
 * `{ atlas, board, byoyomi, bgm: {menu,game,endgame} }`
 * - atlas：棋子图集 URL（装扮 pieces 槽）；未装备 → null（前端用游戏基础图集）
 * - board：棋盘纹理 URL（装扮 board 槽）；未装备 → null（前端用基础木纹）
 * - byoyomi：读秒音文件/语音包 URL；未装备 → null（**不合成**、静音）
 * - bgm：三轨（装备优先，其次管理员配置的系统轨；默认为 null）
 */
function appearanceFor(accountId) {
  const id = accountId ? String(accountId) : '';
  const eq = effectiveEquipped(id);
  const piecesIt = eq.pieces ? getItem(eq.pieces) : null;
  const boardIt = eq.board ? getItem(eq.board) : null;
  const byoIt = eq.byoyomi ? getItem(eq.byoyomi) : null;
  const byoKind = byoIt && byoIt.asset ? byoIt.asset.kind : null;
  return {
    atlas: (piecesIt && piecesIt.asset && piecesIt.asset.value) || null,
    // 皮肤键：前端实时写入 html 的 data-piece-skin / data-board-skin（未装备为 null）
    pieceSkin: skinTokenFor(piecesIt),
    boardSkin: skinTokenFor(boardIt),
    // board 仅为「图片纹理 URL」兼容旧外置棋盘；内置 glyph 皮肤交给 data-board-skin + CSS
    board: (boardIt && boardIt.asset && boardIt.asset.kind === 'image' && boardIt.asset.value) || null,
    // synth 只为兼容旧外置数据；新目录不接受，且前端不再用它发声
    byoyomi: (byoIt && byoIt.asset && byoKind !== 'synth' && byoIt.asset.value) || null,
    bgm: bgmTracksFor(id),
  };
}

/**
 * 玩家当前装备的个人名片背景 URL（供 `/api/profile` 公开返回，本人/他人视图都能实际显示）。
 * 未登录 / 未装备 / 素材不是站内图片 → null（前端回退普通名片）。
 * @param {string} accountId
 * @returns {string|null}
 */
function namecardFor(accountId) {
  const id = accountId ? String(accountId) : '';
  if (!id) return null;
  const eq = effectiveEquipped(id);
  const it = eq.namecard ? getItem(eq.namecard) : null;
  if (!it || !it.asset || it.asset.kind !== 'image') return null;
  const v = typeof it.asset.value === 'string' ? it.asset.value : '';
  // 只下发站内绝对路径，避免把外链/协议相对 URL 带进 CSS
  return (v.charAt(0) === '/' && v.charAt(1) !== '/' && v.length > 1) ? v : null;
}

/**
 * 扩展包操作包装：安装/发布/下架/删除都会改目录，必须同步重建本模块的 id 索引。
 * ⚠️ 2026-10-22：`packs.js` 直接写 catalog 时不会经过 `upsertItem` 的 reindex，
 * 曾出现「包已发布但 equip 仍报 NOT_PUBLISHED」——索引停留在安装时的草稿快照。
 */
const packsApi = {
  ...packsMod,
  installParsed: async (...args) => {
    const r = await packsMod.installParsed(...args);
    if (r && r.ok) reindex();
    return r;
  },
  installStaged: async (...args) => {
    const r = await packsMod.installStaged(...args);
    if (r && r.ok) reindex();
    return r;
  },
  installByoyomiZip: async (...args) => {
    const r = await packsMod.installByoyomiZip(...args);
    if (r && r.ok) reindex();
    return r;
  },
  publish: (id) => { const r = packsMod.publish(id); if (r && r.ok) reindex(); return r; },
  unpublish: (id) => { const r = packsMod.unpublish(id); if (r && r.ok) reindex(); return r; },
  remove: (id) => { const r = packsMod.remove(id); if (r && r.ok) reindex(); return r; },
};

module.exports = {
  SLOTS, BGM_SLOTS, DEFAULT_BGM_EQUIP, DEFAULT_EQUIP,
  catalog, publicCatalog, snapshot, charactersSnapshot, equip, buy, redeem, grant, addCoin,
  avatarOptionsFor, skinFor, bgmTracksFor, effectiveEquipped, appearanceFor, namecardFor, refreshCatalog,
  // ⚠️ 2026-10-12（P1-④）：槽位推导的唯一真相源（导出供测试/后台复用，前端经 catalog.equipSlot 用）
  slotForItem,
  skinTokenFor,
  // ⚠️ 2026-10-12（P2-⑥）：发放/货币流水（append-only），后台对账与排查滥发用
  recentLogs: (n) => store.recentLogs(n),
  // ⚠️ 2026-10-03 新功能：道具系统骨架 —— 定义兑换码（管理员/活动用；CLI 与后台都走这里）。
  // 直通 store.defineCode，避免 CLI 绕过业务层直接 require store。
  // ⚠️ 2026-10-04 架构优化：写失败可感知 —— store 已返回 {ok:true, ...定义字段}/{ok:false, error, code}，
  // 落盘失败（PERSIST_FAILED）原样冒泡；成功时定义字段仍在顶层，兼容 admin/CLI 读 def.itemId/coin/maxUses。
  defineCode: (code, def) => store.defineCode(code, def),
  // ⚠️ 2026-10-07 商品管理：目录 CRUD / 素材上传 / BGM 三轨
  // ⚠️ 2026-10-11 修复：CRUD 后必须**重建 BY_ID 索引**（reindex）。catalogMod 只刷了自己的
  // 目录缓存，若不重建本模块的 id 索引，新建的商品会「写进去了但查不到」（getItem 返回 null
  // → 购买/装备报「道具不存在」）。删同理。
  upsertItem: (raw) => { const r = catalogMod.upsertItem(raw); if (r && r.ok) reindex(); return r; },
  deleteItem: (id) => { const r = catalogMod.deleteItem(id); if (r && r.ok) reindex(); return r; },
  assets,
  packs: packsApi,
  bgmRoles,
  getBgmRoles: () => bgmRoles.getRoles(),
  setBgmRoles: (patch) => bgmRoles.setRoles(patch),
};
