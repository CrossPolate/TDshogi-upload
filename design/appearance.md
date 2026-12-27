# 装扮：一个选择只改变一个职责

|槽位|用途|不能影响|
|---|---|---|
|`character`|角色寮、首页、宽屏棋局与关键手特写；内置图为带 alpha 的 WebP|聊天头像、名片背景、棋子|
|`avatar`|导航、个人身份、棋手栏、聊天|不能用角色截脸覆盖用户头像|
|`namecard`|仅个人名片 `#profileHead`，本人和他人读同一公开背景|不改网站全局背景|
|`board`|棋盘材质，内置 `kaya` / `sumi` 或旧站内纹理|不改格子几何与合法走法提示|
|`pieces`|棋子字形图集 `kinki` / `ryoko`，8 列 4 行|不改阵营、升变行、大小和商品缩略图|

音频（菜单、开局、终盘、读秒）独立保留。`sprite` 仅兼容旧记录与旧客户端，不能再成为玩家单独装备的槽。旧记录不应直接删除。传统模式或功能关闭时不能靠角色素材传达必须信息。

## 增改商品的全链路

1. `src/items/catalog.js` 声明类型、槽、默认值、上架状态与免费/拥有规则；`assets.js`、`packs.js`、`admin-items.js`、`admin.js` 检查素材来源、上传、编辑、下架与旧包兼容。
2. `src/items/index.js` 的 `snapshot`、`effectiveEquipped`、`appearanceFor`、`skinFor` 与 `charactersSnapshot` 是不同消费视图。角色目录、装备 API、公开名片、WS 玩家状态分别检查，不把钱包或私有字段塞入广播。
3. `profile-items.js` 提交并重拉快照；`profile.js` 切身份；`anime.js` 同步角色，游客偏好留在本机。`characters.js` 与 `home.js` 使用同一来源。账号装备以服务器为准；不能把本地猜测当作对手的实际选择。
4. `wardrobe.css` 管名片和预览，`skins.css` 管 `html[data-board-skin]` / `html[data-piece-skin]`，`sound.js` 还负责旧纹理和图集加载。装备、卸下、刷新、登出和另一个标签页换号都要验证。真实新图需检查 alpha、发丝边缘、明暗两种背景以及加载失败回退。
