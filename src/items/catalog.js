/**
 * items/catalog.js — 道具目录（定义：id / 类型 / 稀有度 / 价格 / 素材）
 *
 * ⚠️ 2026-10-03 新功能：道具系统骨架 —— 本文件只负责「定义」，不管谁拥有
 * （拥有/钱包/装备在 store.js + index.js）。条目形状见 DESIGN §5：
 *   { id, type, name, desc, rarity:'N'|'R'|'SR', price:number|null,
 *     asset:{kind:'glyph'|'image'|'audio', value}, unlock?:{type:'level'|'games', value} }
 *
 * ⚠️ 2026-10-21 商城化起，目录 = 下方 `DEFAULT_ITEMS` 的内置项 + 管理员录入的外置商品。
 *   外置文件 `data/items-catalog.json`（后台「商城管理」写入）：
 *     [ {...}, {...} ]            或           { "items": [ {...} ] }
 *   - 外置项一律过 `normalizeItem` 校验，坏数据**跳过**而不是让整表崩掉。
 *   - 管理员可外置新增商品，也可用同 id 覆盖内置项；BGM / 读秒音等素材仍由管理员上传或录入。
 *
 * ⚠️ 2026-10-22 扩展包：商品多了三个管理字段：
 *   - `status`: 'draft' | 'published'（缺省视为 published，兼容旧数据）
 *   - `packId` / `packVersion`: 由 `.tdpack` 安装器写入，删除/改价时用于归属判断
 *   - `meta`: 展示用元信息（封面 / 作者 / 授权 / 包名），不含任何凭证
 *   草稿只在管理端可见，玩家目录/装备/购买一律过滤。
 *
 * - price===null ⇒ 免费，可直接装备，无需先获得（内置装扮全部如此）。
 * - 默认不装备任何装扮；玩家装备后才生效。
 */
'use strict';

const { readJson, writeJson } = require('../storage');

// ⚠️ 2026-10-03 新功能：道具系统骨架 —— 装备槽位（顺序即前端展示顺序）
// ⚠️ 2026-10-08：BGM 拆成三槽（菜单/开局/终盘），对应三轨 BGM。
// ⚠️ 2026-10-21：默认装备已清空；所有装扮由管理员上架、玩家自行装备。
// 2026-12-27：角色与出战立绘统一（不再单独装备 sprite）；新增独立「名片背景」槽 namecard。
const SLOTS = ['character', 'avatar', 'namecard', 'bgm-menu', 'bgm-game', 'bgm-endgame', 'pieces', 'board', 'byoyomi'];
/** 商品 type（BGM 商品统一 type='bgm'，装备到三个 bgm-* 任一槽） */
// sprite 仅保留给旧扩展包/旧外置目录解析（没有槽位、不会出现在玩家目录/装扮页），新商品不再提供立绘类型。
const ITEM_TYPES = ['character', 'avatar', 'namecard', 'bgm', 'sprite', 'pieces', 'board', 'byoyomi'];
const BGM_SLOTS = ['bgm-menu', 'bgm-game', 'bgm-endgame'];
const RARITIES = ['N', 'R', 'SR'];
/** synth = 程序合成音（仅为兼容旧外置数据保留；新商品请上传真实音频） */
const KINDS = ['glyph', 'image', 'audio', 'synth', 'audiopack']; // audiopack=读秒语音包 manifest（2026-10-12）
/** BGM 使用场景（role）：每首 BGM 有唯一场景，装备时自动落到对应槽位（2026-10-08） */
const BGM_ROLES = ['menu', 'game', 'endgame'];
const CATALOG_FILE = 'items-catalog.json';
/** 商品上架状态：草稿（仅管理端可见）/ 已发布（玩家可见） */
const STATUSES = ['draft', 'published'];

/** 是否对玩家可见（缺省=已发布，兼容扩展包之前的外置数据） */
function isPublished(item) {
  return !!item && item.status !== 'draft';
}

/** 安全 id：扩展包/手工录入共用同一口径 */
function safeId(v, max) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s)) return '';
  return s.slice(0, max || 64);
}

/**
 * ⚠️ 2026-10-21 商城化：**默认不装备任何装扮**。
 *
 * 目录中的内置项只是免费可装备，不会自动装到玩家身上。BGM / 读秒音由管理员在后台
 * 「商城管理」上传并上架，玩家装备后才生效；此前内置的三首 BGM、默认合成读秒音已移除，
 * 仓库不再自带音乐素材。
 *
 * 保留常量是为了兼容既有导入（`items/index.js` / 测试），值必须为空对象。
 */
const DEFAULT_EQUIP = {};
const DEFAULT_BGM_EQUIP = {};

/**
 * 目录 = 下方 `DEFAULT_ITEMS`（内置免费装扮）+ 管理员外置商品（`data/items-catalog.json`）。
 *
 * 内置项提供开箱即用的角色、头像、棋盘、棋驹与名片背景；外置文件可新增商品，
 * 也可用同 id 覆盖内置项（价格、名称、素材、上架状态）。不要为了实现“内置免费”
 * 在这里强制清空外置定价或草稿状态 —— 管理员的覆盖与玩家旧账都属于既有数据。
 *
 * 如需预置运营商品，请写 `data/items-catalog.json`（格式同 `normalizeItem`），
 * 不要改这里的业务口径。
 *
 * 内置装扮（`DEFAULT_ITEMS`）全部免费：所有游客与正式用户默认持有，price: null。
 * 2027-01-01 起五名内置角色小春 / 雾岛 凛 / 白露 / 橘 枫 / 浅葱 水仙均为免费，
 * 可直接装备，无需购买。管理员仍可在后台另行创建 type='character'、price>0 的外置付费角色
 * （写入 data/items-catalog.json），也可用同 id 覆盖内置角色定价/状态；外置覆盖优先，
 * 删除覆盖后回落本内置免费定义。玩家旧账号已购记录、钱包与购买流水不因免费化改写。
 *
 * 2026-12-27：角色立绘统一使用透明底 WebP（/img/anime/<name>.webp，不再另选 sprite 立绘）；
 * 同时内置免费头像两款、棋盘两款、棋子五套与名片背景两款，保证新账号开箱即可换装。
 * `skin` 是稳定的前端皮肤键（写入 html 的 data-board-skin / data-piece-skin），
 * 与商品 id 解耦，方便后台用同 id 覆盖素材而不改变 CSS 选择器。
 * 2027-01-01：五套内置棋子统一为 1024×512（8 列 × 4 行，每格 128px）图集，全部免费、
 * 成驹行均为朱红：kinki（锦旗）/ ryoko（菱湖）/ minase（水无濑）为高清双字，
 * kaisei（解星特明）/ yuji（佑字肃）为高清单字。kinki / ryoko 的名称、id、路径与 skin
 * 保持不变（旧用户已拥有/已装备的无需另购或重装）；新增三套为内置免费项，可直接装备。
 * 旧 512×256 上传图集仍按同一 8×4 布局等比缩放渲染。
 */
const DEFAULT_CHARACTER_ID = 'char_koharu';
const DEFAULT_ITEMS = [
  {
    id: 'char_koharu',
    type: 'character',
    name: '小春',
    desc: '天锻道场的见习少女，性格温柔元气，常伴棋士左右。',
    rarity: 'R',
    price: null,
    asset: { kind: 'image', value: '/img/anime/koharu.webp' },
    character: {
      title: '天锻道场见习生',
      subtitle: '温柔元气 · 道场向导',
      badge: '見習',
      accent: '#efc486',
      greets: [
        '欢迎回到天锻道场！今天也一起下一盘好棋吧。',
        '小提示：点击右侧「开始对局」就能立刻匹配对手，或者先去练习棋盘热热身哦。',
        '将棋的魅力就在于「打入」——哪怕陷入劣势，一枚持驹也可能逆转全局！',
        '如果觉得步调太急，深呼吸一下再落子，好棋往往藏在冷静的思考里。',
        '夕阳洒在榧木棋盘上的时候，道场里格外安静呢……随时准备开局吧！',
        '可以在「角色寮」自由切换喜欢的陪伴角色哦。',
      ],
      lines: {
        check: '王手！请小心应对哦！',
        promote: '成駒！气势如虹的一手！',
        win: '太棒了，精彩绝伦的胜利！',
        lose: '承让了……下一局一定会赢回来的！',
        draw: '势均力敌的精彩对局呢。',
      },
    },
  },
  {
    id: 'char_rin',
    type: 'character',
    name: '雾岛 凛',
    desc: '擅长居飞车速攻的冷峻棋士，落子干脆凌厉。',
    rarity: 'R',
    price: null,
    asset: { kind: 'image', value: '/img/anime/rin.webp' },
    character: {
      title: '苍穹居飞车棋士',
      subtitle: '冷峻凌厉 · 速攻派',
      badge: '居飛車',
      accent: '#e87461',
      greets: [
        '来了么。棋盘已经摆好，别让我等太久。',
        '飞车先手，步步紧逼——犹豫的那一瞬间，胜负就已经倾斜了。',
        '真正的高手不仅看眼前三手，更要算清对手持驹的每一条防线。',
        '复盘比盲目连战更有价值。输掉的棋谱，才是最好的老师。',
        '想要切磋的话，随时去「开始对局」。我会在这里看着你的表现。',
        '不需要多余的寒暄，用棋盘上的落子说话吧。',
      ],
      lines: {
        check: '王手。你已无路可退。',
        promote: '成！就此决出胜负。',
        win: '胜负已分，感谢指教。',
        lose: '……是我技不如人，下一次不会再输。',
        draw: '平局么。下次再分高下。',
      },
    },
  },
  {
    id: 'char_shiratsuyu',
    type: 'character',
    name: '白露',
    desc: '夕山神社的狐耳巫女，执子从容优雅，终盘读秒沉静如水。',
    rarity: 'SR',
    price: null,
    asset: { kind: 'image', value: '/img/anime/shiratsuyu.webp' },
    character: {
      title: '夕山神社巫女',
      subtitle: '典雅神秘 · 终盘沉稳',
      badge: '巫女',
      accent: '#e88b84',
      greets: [
        '棋如浮世，一子落定便见因果。今日可愿与我手谈一局？',
        '灯火微明，正是凝神静气的好时辰呢。',
        '看似微不足道的一步歩兵，有时恰是神明留下的伏笔哦。',
        '胜负之外，能与知音对弈便已是难得的缘分。',
      ],
      lines: {
        check: '王手。愿神明庇佑此局。',
        promote: '成駒——金光已现，局势豁然开朗。',
        win: '多谢款待，真是雅致的一局。',
        lose: '呵呵，这一步算计得真巧妙呢。',
        draw: '缘分未尽，改日再续前局吧。',
      },
    },
  },
  {
    id: 'char_kaede',
    type: 'character',
    name: '橘 枫',
    desc: '名门出身的振飞车天才大小姐，手执金扇，棋风华丽大胆。',
    rarity: 'SR',
    price: null,
    asset: { kind: 'image', value: '/img/anime/kaede.webp' },
    character: {
      title: '红叶振飞车大小姐',
      subtitle: '华丽张扬 · 振飞车派',
      badge: '振飛車',
      accent: '#e66c55',
      greets: [
        '哼哼，等本小姐很久了吧？今天也要用最华丽的振飞车碾压全场！',
        '守在阵中可赢不了漂亮仗——要打就打出如红叶漫天的反击！',
        '别小看我的美浓围玉，想攻破它可没那么容易哦。',
        '赢了的话，记得请我喝一壶上好的抹茶！',
      ],
      lines: {
        check: '王手！接得住本小姐这一招吗？',
        promote: '成駒！看这如红叶般的绝妙一击！',
        win: '当然是我的胜利！真是酣畅淋漓！',
        lose: '唔……刚才那手不算，再来一局！',
        draw: '竟然打成平手……你倒有两下子嘛。',
      },
    },
  },
  {
    id: 'char_suisen',
    type: 'character',
    name: '浅葱 水仙',
    desc: '以精准诘将棋闻名的终盘智将，温润儒雅却招招致命。',
    rarity: 'SR',
    price: null,
    asset: { kind: 'image', value: '/img/anime/suisen.webp' },
    character: {
      title: '月下终盘棋士',
      subtitle: '冷静缜密 · 终盘智将',
      badge: '終盤師',
      accent: '#75d6ae',
      greets: [
        '晚安。月色正好，不妨在棋盘上推演几手变化？',
        '开局决定方向，中盘考验构思，而真正的胜负，往往始于终盘的最后一秒。',
        '不必急于进攻，先看清对手王将四周的三条退路。',
        '每一局棋谱都是一篇未完的诗，复盘时总能读出新的伏笔。',
      ],
      lines: {
        check: '王手。接下来的五手，我已经算清了。',
        promote: '成駒。局面至此，尘埃落定。',
        win: '承让了。这是一盘值得收录进棋谱的好局。',
        lose: '精彩的反击，让我领教了。',
        draw: '彼此毫无破绽，真是令人愉快的和局。',
      },
    },
  },
  {
    id: 'avatar_crane', type: 'avatar', name: '月下鹤', desc: '月白纸鹤，松青底。', rarity: 'N', price: null,
    asset: { kind: 'image', value: '/img/avatar-crane.svg' },
  },
  {
    id: 'avatar_maple', type: 'avatar', name: '朱枫', desc: '秋山朱枫，金箔底。', rarity: 'N', price: null,
    asset: { kind: 'image', value: '/img/avatar-maple.svg' },
  },
  {
    id: 'board_kaya',
    type: 'board',
    name: '榧木棋盘',
    desc: '温润榧木纹理，经典道场配色。',
    rarity: 'N',
    price: null,
    skin: 'kaya',
    asset: { kind: 'glyph', value: 'kaya' },
  },
  {
    id: 'board_sumi',
    type: 'board',
    name: '墨染棋盘',
    desc: '深墨如夜，落子似星。',
    rarity: 'N',
    price: null,
    skin: 'sumi',
    asset: { kind: 'glyph', value: 'sumi' },
  },
  {
    id: 'pieces_kinki',
    type: 'pieces',
    name: '金棋楷书',
    desc: '锦旗 · 高清双字，成驹朱红。',
    rarity: 'N',
    price: null,
    skin: 'kinki',
    asset: { kind: 'image', value: '/pieces/kinki.png' },
  },
  {
    id: 'pieces_ryoko',
    type: 'pieces',
    name: '绫子棋子',
    desc: '菱湖 · 高清双字，成驹朱红。',
    rarity: 'N',
    price: null,
    skin: 'ryoko',
    asset: { kind: 'image', value: '/pieces/ryoko.png' },
  },
  {
    id: 'pieces_minase',
    type: 'pieces',
    name: '水无濑·双字',
    desc: '古雅厚重的双字驹，成驹朱红。',
    rarity: 'N',
    price: null,
    skin: 'minase',
    asset: { kind: 'image', value: '/pieces/minase.png' },
  },
  {
    id: 'pieces_kaisei',
    type: 'pieces',
    name: '解星特明·单字',
    desc: '明朝体大字，适合小屏。成驹朱红。',
    rarity: 'N',
    price: null,
    skin: 'kaisei',
    asset: { kind: 'image', value: '/pieces/kaisei.png' },
  },
  {
    id: 'pieces_yuji',
    type: 'pieces',
    name: '佑字肃·单字',
    desc: '手书大字，笔锋舒展。成驹朱红。',
    rarity: 'N',
    price: null,
    skin: 'yuji',
    asset: { kind: 'image', value: '/pieces/yuji.png' },
  },
  {
    id: 'namecard_evening',
    type: 'namecard',
    name: '暮色将棋',
    desc: '夕阳与王将的名片背景。',
    rarity: 'N',
    price: null,
    asset: { kind: 'image', value: '/img/evening.webp' },
  },
  {
    id: 'namecard_hero',
    type: 'namecard',
    name: '金光落子',
    desc: '光束中落下的金步，霸气名片背景。',
    rarity: 'N',
    price: null,
    asset: { kind: 'image', value: '/img/hero-shogi.jpg' },
  },
];

/**
 * 内置头像已直接列在 `DEFAULT_ITEMS`，不再从 `auth.AVATARS` 派生免费头像。
 * 保留函数名是为了让 `buildCatalog` / `deleteItem` 的内置项判断保持简单。
 */
function freeAvatars() {
  return [];
}

/**
 * 按类型 / 素材值推断合法 asset.kind。
 * 管理员后台上传素材后会显式带 kind；外置数据常省略，这里按值兜底。
 *  - bgm → audio（不再允许 synth：默认合成曲已移除）
 *  - byoyomi → .json=audiopack / 音频=audio / 'default'|'synth'=兼容旧数据
 *  - 图片类 → 以 / 开头=image，否则 glyph
 */
function kindForType(type, value) {
  if (type === 'bgm' || (type && type.startsWith('bgm-'))) return 'audio';
  if (type === 'byoyomi') {
    const v = String(value || '');
    if (/\.json(\?|$)/i.test(v)) return 'audiopack';
    if (/\.(mp3|ogg|wav)(\?|$)/i.test(v) || v.startsWith('/')) return 'audio';
    if (v === 'default' || v === 'synth') return 'synth';
    return null;
  }
  return null; // 图片类：image | glyph 均可，由 normalizeItem 按值判断
}

/** 是否 BGM 商品 type（可装到 bgm-menu/game/endgame 任一槽） */
function isBgmType(type) {
  return type === 'bgm' || (typeof type === 'string' && type.startsWith('bgm-'));
}

/** 校验并归一化一条外置道具；不合法返回 null（跳过该条，不拖垮整表） */
function normalizeItem(raw) {
  const it = raw && typeof raw === 'object' ? raw : null;
  if (!it) return null;
  const id = safeId(it.id, 64);
  if (!id) return null;
  // type 允许 ITEM_TYPES；兼容旧写法 bgm-menu 等（归一成 'bgm'）
  let type = typeof it.type === 'string' ? it.type.trim() : '';
  if (isBgmType(type)) type = 'bgm';
  if (!ITEM_TYPES.includes(type)) return null;
  const asset = it.asset && typeof it.asset === 'object' ? it.asset : null;
  if (!asset || typeof asset.value !== 'string' || !asset.value) return null;
  // kind 可省略：bgm 用 audio；byoyomi 按素材值推断；路径/URL 用 image；其余当 glyph
  let kind = KINDS.includes(asset.kind) ? asset.kind : kindForType(type, asset.value);
  if (!kind) {
    kind = asset.value.startsWith('/') ? 'image' : 'glyph';
  }
  if (!KINDS.includes(kind)) return null;
  const isVoice = kind === 'audio' || kind === 'synth' || kind === 'audiopack';
  if (isVoice && type !== 'bgm' && type !== 'byoyomi') return null;
  // BGM 只接受真实音频（2026-10-21：默认合成曲已移除，不再允许 synth BGM）
  if (type === 'bgm' && kind !== 'audio') return null;
  if (type === 'byoyomi' && !isVoice) return null;
  let price = it.price === null || it.price === undefined ? null : Number(it.price);
  if (price !== null && (!Number.isFinite(price) || price < 0)) return null;
  // 0 元即免费，统一归一到 null。否则 price=0 会陷入三不管死局：
  // buy 拒绝 <=0、equip 要求已拥有、前端却显示「购买 💰0」→ 永远拿不到。
  if (price === 0) price = null;
  const out = {
    id,
    type,
    name: typeof it.name === 'string' && it.name.trim() ? it.name.trim().slice(0, 40) : id,
    desc: typeof it.desc === 'string' ? it.desc.trim().slice(0, 120) : '',
    rarity: RARITIES.includes(it.rarity) ? it.rarity : 'N',
    price,
    asset: { kind, value: asset.value },
  };
  if (it.unlock && typeof it.unlock === 'object' && typeof it.unlock.value === 'number') {
    out.unlock = { type: String(it.unlock.type || 'level'), value: it.unlock.value };
  }
  // ⚠️ 2026-10-11（问题3）：**限定装扮** —— 不进商城、不可购买，只能通过兑换码/活动发放获得。
  // 拥有后与普通装扮一样可装备、可在「我的装扮」里看到（前端按 `limited` 从商城网格里过滤掉）。
  if (it.limited === true) out.limited = true;
  // ⚠️ 2026-10-08：BGM 角色（menu/game/endgame）——每首 BGM 有唯一使用场景
  // ⚠️ 2026-10-12（P1-④）：**BGM 必有 role**。历史/外置数据可能缺 role，这里归一到 'game'
  //    （开局曲，最常用场景）而不是丢弃条目——缺 role 的 BGM 会让装备请求的槽位退化成
  //    'bgm'（不在 SLOTS 里 → BAD_SLOT），结果是「发了也永远装不上」。归一后从源头杜绝。
  if (type === 'bgm') {
    out.role = BGM_ROLES.includes(it.role) ? it.role : 'game';
  }
  // ---- 2026-10-22 扩展包管理字段（玩家侧由 publicCatalog/snapshot 过滤草稿） ----
  if (it.status === 'draft' || it.status === 'published') out.status = it.status;
  const packId = safeId(it.packId, 40);
  if (packId) out.packId = packId;
  if (out.packId && typeof it.packVersion === 'string' && it.packVersion.trim()) {
    out.packVersion = it.packVersion.trim().slice(0, 40);
  }
  if (it.meta && typeof it.meta === 'object' && !Array.isArray(it.meta)) {
    const meta = {};
    const copy = (k, max) => {
      const v = it.meta[k];
      if (typeof v === 'string' && v.trim()) meta[k] = v.trim().slice(0, max);
    };
    copy('source', 16); copy('packName', 60); copy('author', 60); copy('license', 80);
    copy('cover', 300); copy('copyright', 200);
    if (Object.keys(meta).length) out.meta = meta;
  }
  // 立绘动画规格（2026-11-17 美术框架）：sprite 可选 art = { frames, fps, expressions }。
  // expressions 只接受站内 URL（扩展包安装器已把包内路径换成 /uploads/...）。
  if (type === 'sprite' && it.art && typeof it.art === 'object' && !Array.isArray(it.art)) {
    const art = {};
    const f = Number(it.art.frames);
    if (Number.isInteger(f) && f > 1 && f <= 64) art.frames = f;
    const fps = Number(it.art.fps);
    if (art.frames && Number.isFinite(fps) && fps >= 1 && fps <= 30) art.fps = fps;
    if (it.art.expressions && typeof it.art.expressions === 'object' && !Array.isArray(it.art.expressions)) {
      const ex = {};
      for (const k of ['idle', 'talk', 'win', 'lose']) {
        const u = it.art.expressions[k];
        if (typeof u === 'string' && u.startsWith('/')) ex[k] = u.slice(0, 300);
      }
      if (Object.keys(ex).length) art.expressions = ex;
    }
    if (Object.keys(art).length) out.art = art;
  }
  // 角色扩展元数据（type='character'）：称号 / 徽章 / 主题色 / 大厅台词 / 对局台词
  if (type === 'character' && it.character && typeof it.character === 'object' && !Array.isArray(it.character)) {
    const c = it.character;
    const ch = {};
    if (typeof c.title === 'string' && c.title.trim()) ch.title = c.title.trim().slice(0, 40);
    if (typeof c.subtitle === 'string' && c.subtitle.trim()) ch.subtitle = c.subtitle.trim().slice(0, 60);
    if (typeof c.badge === 'string' && c.badge.trim()) ch.badge = c.badge.trim().slice(0, 12);
    if (typeof c.accent === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c.accent.trim())) ch.accent = c.accent.trim();
    if (Array.isArray(c.greets)) {
      const greets = c.greets
        .filter((g) => typeof g === 'string' && g.trim())
        .slice(0, 12)
        .map((g) => g.trim().slice(0, 140));
      if (greets.length) ch.greets = greets;
    }
    if (c.lines && typeof c.lines === 'object' && !Array.isArray(c.lines)) {
      const lines = {};
      for (const k of ['check', 'promote', 'win', 'lose', 'draw']) {
        if (typeof c.lines[k] === 'string' && c.lines[k].trim()) {
          lines[k] = c.lines[k].trim().slice(0, 100);
        }
      }
      if (Object.keys(lines).length) ch.lines = lines;
    }
    if (Object.keys(ch).length) out.character = ch;
  }
  // 棋盘 / 棋子皮肤的稳定键（写入 html data-* 属性，CSS 按此选择器换肤）。
  // 内置项显式给出；外置旧数据缺省时由 items/index.js 按素材路径兜底推导。
  if (type === 'board' || type === 'pieces') {
    const skin = typeof it.skin === 'string' ? it.skin.trim().toLowerCase() : '';
    if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(skin)) out.skin = skin;
  }
  return out;
}

/** 读外置目录（不存在/损坏 ⇒ 空数组，绝不影响内置目录） */
function loadExternalItems() {
  let raw;
  try {
    raw = readJson(CATALOG_FILE, null);
  } catch (_) { return []; }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
  return list.map(normalizeItem).filter(Boolean);
}

let cache = null;

/** 构建目录：内置免费项 + 外置（同 id 覆盖） */
function buildCatalog() {
  const byId = new Map();
  for (const it of freeAvatars()) byId.set(it.id, it);
  for (const it of DEFAULT_ITEMS) byId.set(it.id, it);
  for (const it of loadExternalItems()) byId.set(it.id, it); // 外置（后台录入）
  return [...byId.values()];
}

/** 目录（带缓存；首次访问时构建） */
function getCatalog() {
  if (!cache) cache = buildCatalog();
  return cache;
}

/** 重载目录（外置文件改完后调用；CLI/后台可用） */
function reloadCatalog() {
  cache = buildCatalog();
  return cache;
}

// ==================================================================
// 管理端 CRUD（2026-10-07 商品管理）：只写外置文件 data/items-catalog.json
// 内置项（免费头像 / DEFAULT_ITEMS）可被同 id 覆盖，删除仅对外置生效。
// ==================================================================

/** 读外置文件原始列表（未归一），用于就地改写 */
function loadRawExternal() {
  let raw;
  try { raw = readJson(CATALOG_FILE, null); } catch (_) { return []; }
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.items)) return raw.items;
  return [];
}

function persistExternal(list) {
  return writeJson(CATALOG_FILE, { items: list });
}

/**
 * 新建 / 覆盖一条商品（写入外置目录并重载）。
 * @returns {{ok:true, item:object}|{ok:false, error:string, code:string}}
 */
function upsertItem(raw) {
  const input = raw && typeof raw === 'object' ? { ...raw } : raw;
  const list = loadRawExternal().slice();
  // 覆盖内置棋盘/棋子（或旧外置项）时，请求若没带 skin 键则沿用当前生效的键：
  // 后台编辑表单不暴露 skin，直接丢字段会让 data-board-skin / data-piece-skin 退化，CSS 失配。
  if (input && input.id && input.skin === undefined
    && (input.type === 'board' || input.type === 'pieces')) {
    const prev = getCatalog().find((x) => x && x.id === input.id);
    if (prev && prev.skin) input.skin = prev.skin;
  }
  const idx = input && input.id
    ? list.findIndex((x) => x && typeof x === 'object' && String(x.id) === String(input.id))
    : -1;
  // 扩展包商品可直接改价/改名，但不允许把归属改到别的包（会造成包删除时漏删/误删）
  if (idx >= 0) {
    const existing = normalizeItem(list[idx]);
    if (existing && existing.packId) {
      if (input.packId && safeId(input.packId, 40) !== existing.packId) {
        return { ok: false, error: '该商品属于扩展包，不能改归属；请通过扩展包管理操作', code: 'PACK_MANAGED' };
      }
      if (!input.packId) input.packId = existing.packId;
      if (input.packVersion === undefined) input.packVersion = existing.packVersion;
      if (input.meta === undefined) input.meta = existing.meta;
      // 包内商品的上下架只能走扩展包整体发布/下架，单条改写 status 会让包登记与目录脱节
      input.status = existing.status || 'published';
    } else if (input.packId) {
      // 手工商品不得自封为“包内商品”（否则包删除时找不到它，变成无主素材引用）
      return { ok: false, error: '扩展包商品只能通过安装扩展包创建', code: 'PACK_MANAGED' };
    }
  } else if (input && input.packId) {
    return { ok: false, error: '扩展包商品只能通过安装扩展包创建', code: 'PACK_MANAGED' };
  }
  const item = normalizeItem(input);
  if (!item) return { ok: false, error: '商品字段不合法（id/type/asset 必填且合法）', code: 'BAD_ITEM' };
  if (idx >= 0) list[idx] = item;
  else list.push(item);
  if (!persistExternal(list)) return { ok: false, error: '目录写入失败', code: 'PERSIST_FAILED' };
  reloadCatalog();
  return { ok: true, item };
}

/**
 * 删除商品。内置免费头像与 DEFAULT_ITEMS 不允许删（只能覆盖）——
 * 否则免费头像会消失、示例项被删后无法恢复。
 * @returns {{ok:true}|{ok:false, error:string, code:string}}
 */
function deleteItem(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return { ok: false, error: '缺少商品 id', code: 'BAD_ID' };
  const builtin = freeAvatars().some((it) => it.id === itemId)
    || DEFAULT_ITEMS.some((it) => it.id === itemId);
  // 内置项：仅当外置文件里存在覆盖时才允许「删覆盖」，回落到内置定义
  const list = loadRawExternal();
  const idx = list.findIndex((x) => x && typeof x === 'object' && String(x.id) === itemId);
  if (idx < 0) {
    return builtin
      ? { ok: false, error: '内置商品不可删除（可覆盖修改）', code: 'BUILTIN' }
      : { ok: false, error: '商品不存在', code: 'NO_ITEM' };
  }
  const existing = normalizeItem(list[idx]);
  if (existing && existing.packId) {
    return {
      ok: false,
      error: '该商品由扩展包管理，请到「扩展包」列表停用/删除整个包（避免包内商品残留）',
      code: 'PACK_MANAGED',
      packId: existing.packId,
    };
  }
  list.splice(idx, 1);
  if (!persistExternal(list)) return { ok: false, error: '目录写入失败', code: 'PERSIST_FAILED' };
  reloadCatalog();
  return { ok: true, restoredBuiltin: builtin };
}

// ==================================================================
// 扩展包批量写入（2026-10-22）：一次落盘，避免逐条 upsert 的中间态
// ==================================================================

/** 包内商品（含草稿），管理端展示与发布状态切换用 */
function packItems(packId) {
  const id = safeId(packId, 40);
  if (!id) return [];
  return getCatalog().filter((it) => it.packId === id);
}

/**
 * 用新清单整体替换某个包的商品（安装/升级）。
 * 调用方负责先校验 id 冲突；这里只做形状归一与原子落盘。
 * @param {string} packId
 * @param {object[]} items normalizeItem 可接受的条目
 * @param {{status?:string, version?:string, meta?:object}} [opts]
 * @returns {{ok:true, items:object[]}|{ok:false,error:string,code:string}}
 */
function replacePackItems(packId, items, opts) {
  const id = safeId(packId, 40);
  if (!id) return { ok: false, error: '扩展包 id 不合法', code: 'BAD_PACK_ID' };
  const status = opts && opts.status === 'published' ? 'published' : 'draft';
  const list = loadRawExternal().filter((x) => !(x && typeof x === 'object'
    && safeId(x.packId, 40) === id));
  const added = [];
  for (const raw of items || []) {
    const it = normalizeItem({
      ...raw,
      packId: id,
      status,
      packVersion: opts && opts.version,
      meta: { ...(opts && opts.meta ? opts.meta : {}), ...(raw && raw.meta ? raw.meta : {}) },
    });
    if (!it) return { ok: false, error: `扩展包内商品不合法：${raw && raw.id ? raw.id : '(无 id)'}`, code: 'BAD_ITEM' };
    list.push(it);
    added.push(it);
  }
  if (!persistExternal(list)) return { ok: false, error: '目录写入失败', code: 'PERSIST_FAILED' };
  reloadCatalog();
  return { ok: true, items: added };
}

/** 切换某个包全部商品的上架状态（草稿 ⇄ 已发布） */
function setPackStatus(packId, status) {
  const id = safeId(packId, 40);
  if (!id) return { ok: false, error: '扩展包 id 不合法', code: 'BAD_PACK_ID' };
  if (!STATUSES.includes(status)) return { ok: false, error: '状态不合法', code: 'BAD_STATUS' };
  const list = loadRawExternal();
  let n = 0;
  for (const raw of list) {
    if (raw && typeof raw === 'object' && safeId(raw.packId, 40) === id) {
      raw.status = status;
      n += 1;
    }
  }
  if (!n) return { ok: false, error: '扩展包内没有商品', code: 'NO_ITEMS' };
  if (!persistExternal(list)) return { ok: false, error: '目录写入失败', code: 'PERSIST_FAILED' };
  reloadCatalog();
  return { ok: true, count: n };
}

/** 删除某个包的全部商品（删除扩展包时调用） */
function removePackItems(packId) {
  const id = safeId(packId, 40);
  if (!id) return { ok: false, error: '扩展包 id 不合法', code: 'BAD_PACK_ID' };
  const list = loadRawExternal();
  const kept = list.filter((x) => !(x && typeof x === 'object' && safeId(x.packId, 40) === id));
  const removed = list.length - kept.length;
  if (!removed) return { ok: true, removed: 0 };
  if (!persistExternal(kept)) return { ok: false, error: '目录写入失败', code: 'PERSIST_FAILED' };
  reloadCatalog();
  return { ok: true, removed };
}

module.exports = {
  SLOTS, RARITIES, KINDS, ITEM_TYPES, BGM_SLOTS, BGM_ROLES, DEFAULT_BGM_EQUIP, DEFAULT_EQUIP, DEFAULT_CHARACTER_ID, isBgmType,
  getCatalog, reloadCatalog, CATALOG_FILE, normalizeItem,
  upsertItem, deleteItem, kindForType,
  STATUSES, isPublished, safeId,
  packItems, replacePackItems, setPackStatus, removePackItems,
};
