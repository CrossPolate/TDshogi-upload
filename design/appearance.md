# 装扮：一个选择只改变一个职责

|槽位|用途|不能影响|
|---|---|---|
|`character`|角色寮、首页、宽屏棋局与关键手特写；内置图为带 alpha 的 WebP|聊天头像、名片背景、棋子|
|`avatar`|导航、个人身份、棋手栏、聊天|不能用角色截脸覆盖用户头像|
|`namecard`|仅个人名片 `#profileHead`，本人和他人读同一公开背景|不改网站全局背景|
|`board`|棋盘材质，内置 `kaya` / `sumi` 或旧站内纹理|不改格子几何与合法走法提示|
|`pieces`|[高清棋驹](#高清棋驹)：三套双字、两套单字，8 列 4 行|不改阵营、升变行、显示大小和商品缩略图的图源|

音频（菜单、开局、终盘、读秒）独立保留。`sprite` 仅兼容旧记录与旧客户端，不能再成为玩家单独装备的槽。旧记录不应直接删除。传统模式或功能关闭时不能靠角色素材传达必须信息。

## 高清棋驹

- 默认锦旗 `kinki`，原菱湖 `ryoko`，新增水无濑 `minase`、解星特明 `kaisei` 与佑字肃 `yuji`。前两套保留原商品名、ID 和路径。五套均在个人页装扮中免费装备，未装备时用锦旗。字形出处及再分发要求见[素材署名](../public/pieces/CREDITS.txt)。
- 内置 PNG 1024×512，每格 128×128。上两行为正立，首行玉、飛、角、金、銀、桂、香、歩；次行玉、龍、馬、金、成銀、成桂、成香、と，玉与金原样占位，六种成驹用朱字。后两行是逐格旋转 180° 的兼容副本，客户端按视角旋转前两行。旧版 512×256 图集依然按 8×4 比例定位。
- 同名替换预缓存图集须更新 `sw.js` 的 `CACHE`；新增三套按需缓存。`tests/wardrobe.test.js` 检查图集与免费装备，浏览器「装扮」场景检查解码、独立预览和练习实盘；走子场景检查吃子、持驹、成驹及翻转。

## 增改商品的全链路

1. `src/items/catalog.js` 声明类型、槽、默认值、上架状态与免费/拥有规则；`assets.js`、`packs.js`、`admin-items.js`、`admin.js` 检查素材来源、上传、编辑、下架与旧包兼容。
2. `src/items/index.js` 的 `snapshot`、`effectiveEquipped`、`appearanceFor`、`skinFor` 与 `charactersSnapshot` 是不同消费视图。角色目录、装备 API、公开名片、WS 玩家状态分别检查，不把钱包或私有字段塞入广播。
3. `profile-items.js` 提交并重拉快照；`profile.js` 切身份；`anime.js` 同步角色，游客偏好留在本机。`characters.js` 与 `home.js` 使用同一来源。账号装备以服务器为准；不能把本地猜测当作对手的实际选择。
4. `wardrobe.css` 管名片和预览，`skins.css` 管 `html[data-board-skin]` / `html[data-piece-skin]`，`sound.js` 还负责旧纹理和图集加载。装备、卸下、刷新、登出和另一个标签页换号都要验证。真实新图需检查 alpha、发丝边缘、明暗两种背景以及加载失败回退。

## 内置装扮免费与定价边界

- 内置装扮（`src/items/catalog.js` 的 `DEFAULT_ITEMS`：五名角色、两款头像、两款棋盘、五套棋驹、两款名片背景）全部 `price: null`，无需购买或扣铜币。个人页装扮仍需登录，游客可在角色寮切换内置角色。`charactersSnapshot` 将内置角色标为 `owned: true`、`locked: false`；装扮快照中免费项不带 `locked`，商城按 `price === null || owned` 给出装备按钮。
- 游客未登录时切换角色只写本地偏好（`Settings.animeChar`）；注册/登录后以服务端 `equip` / `charactersSnapshot` 为准，新旧账号开箱即持有全部内置角色，钱包初始仍为 0。购买免费项由 `/api/items/buy` 拒绝（`NOT_FOR_SALE`）。
- 管理员另行创建的外置商品（`data/items-catalog.json`）仍可定价 `price > 0`、`limited` 或 `status: 'draft'`。外置同 id 覆盖优先于内置定义：改价或改为草稿后，角色寮、商城、装备、购买与兑换都按覆盖后的状态生效；删除覆盖后回落内置免费项。免费化只改内置定义，不在 `normalizeItem` / `snapshot` / `effectiveEquipped` 强行清零外置价格或草稿状态。
- 旧账号已拥有的角色与已花费的铜币、钱包余额、购买/发放/兑换流水一律保留：已购的内置角色继续可装备，不退款、不重复扣费、不改写历史。
- 回归：`tests/characters.test.js` 覆盖游客与注册用户的免费持有/装备、旧账号已购与流水保留、外置付费/覆盖定价/草稿；`tests/wardrobe.test.js` 保留内置棋盘/棋子的免费装备与皮肤键约定。

## 异步生命周期与写入源（竞态契约）

- **请求上下文**：装扮页的加载与写操作（快照、装备/卸下、购买、兑换）发起时记录挂载代次、当前身份/令牌与外观代次；回调返回先校验，旧身份、旧挂载、旧快照或迟到确认一律不写界面、不弹旧提示，也不拿新身份继续发请求。`profile-items.js` 用挂载序号 + 模块级身份/外观代次，`profile.js` 用挂载代次 + 身份校验。
- **快照与确认**：同一时刻只应用最新发起的 `GET /api/items` 快照（后发起者胜）；写操作成功后重拉最新权威快照，购买/兑换可先用返回数据乐观刷新钱包/拥有态。旧确认不覆盖已应用的新快照；但已成功的角色换装仍必须 `Anime.syncRoster()`、BGM 换装仍必须 `Sound.initFromServer()`，不能因别的操作先完成而遗漏。
- **名片写入源**：本人视图的名片以装扮快照/换装为准；`profile.js` 的 `loadProfile` 只在发起后没有更新的权威装扮版本时兜底写入，且他人视图只读被查看者的公开资料。`bootSkinAttributes` 及兜底外观只写 `data-board-skin` / `data-piece-skin`，不写也不清他人名片。`writeNamecard` 只负责把给定 URL 应用到 `#profileHead`。
- **Sound 兜底**：`Sound.initFromServer` 用身份/请求序号丢弃跨账号或过期的整包响应；同账号旧响应可更新 BGM 三轨，但若发起后已有更新快照/换装（`ProfileItems.getAppearanceVersion()` 变化），不得回写旧图集、棋盘纹理或读秒音。`anime.js` 已有请求序号 + 身份校验，不改音效、音乐内容或美术。
- **回归**：`tests/profile-lifecycle.test.js` 用隔离 VM + 可控请求队列覆盖旧账号/旧挂载/乱序快照/迟到确认/游客回退/跨页皮肤刷新/他人名片与 Sound 兜底；`tests/wardrobe.test.js` 保留服务端装扮持久化与皮肤键约定。
