# 天锻将棋道场 · 设计目录

这里按用户旅程定位代码。路径以仓库根为准。提交前对照 [验收矩阵](acceptance.md)。

|用户看到的问题|先看|必须连带检查|
|---|---|---|
|练习、对战、终局演示、复盘不一致|[棋局界面](stage.md) · `public/js/stage.js`|四个模式、观战、移动端、浅色、导航离开保护、棋钟与持驹|
|棋谱手数、胜负、分享或回放不对|`src/records.js` → `src/http/routes/records.js` → `profile.js` / `records-console.js` / `gallery.js` → `review.js`|最近与全部棋谱一致；公开/私有、游客持有证明、正谱与推演分开、KIF/CSA 导出|
|角色、头像、背景、皮肤冲突|[装扮契约](appearance.md) · `src/items/`|商城、后台、身份切换、WS 状态、个人页、角色寮、大厅、棋局和旧数据|
|走子没反馈、声音重复、关不掉|`board.js` → `impact.css` / `sound.js`，`anime.js` → `anime.css`|仅权威新手发声；悔棋、翻转、重连、首帧、静音、低动态、终局|
|手机遮挡或点击错格|`style.css` / `board.css` / `dojo.css` / `stage.css` + `board.js`|尺寸计算、坐标、触摸拖动、自动滚动、横竖屏、底部安全区，不能只缩小格子|
|新增页面或功能开关|`src/features.js` → `features.js` → `router.js` / `nav.js` / `boot.js`|直达、返回、异步加载、卸载、未启用兜底、键盘和 `i18n.js`|
|改协议/房间状态|`src/messages.js` → `src/protocol.js` / `src/protocol/handlers/` → `src/rooms/` → `api.js`|玩家、对手、观战者和重连快照；不对客户端开放服务端权限判断|
|发布后仍是旧界面|`scripts/pack.js` → `public/app.html` → `public/sw.js`|新脚本注册、样式顺序、缓存版本、离线重试，检查返回资源而非只看版本号|

未带目录的前端 JS、CSS 分别位于 `public/js/`、`public/css/`。无框架 SPA：页面卸载不等于浏览器刷新，事件、计时器和异步回调都要考虑下一个页面。
