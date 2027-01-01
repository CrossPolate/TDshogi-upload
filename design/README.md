# 天锻将棋道场 · 设计目录

这里按用户旅程定位代码。路径以仓库根为准。提交前对照 [验收矩阵](acceptance.md)。

|用户看到的问题|先看|必须连带检查|
|---|---|---|
|游客注册后战绩丢失、改名扣分不对|`src/http/routes/accounts.js` → `src/accounts.js` → `src/auth.js` / `src/ratings.js` / `src/storage.js`|账号与游客会话、棋谱归属、评级缓存和 SQLite 必须一致；区分凭据不足与写入故障，按[故障验收](acceptance.md#故障与并发回归)检查|
|终局或再战漏结算、重复加分|`src/rooms/gameplay.js` → `src/ratings.js` → [竞技段位](rank.md)|同一局只结算一次；双方同意重赛才复位；分清评级批次与棋谱、赛事回调、终局广播的失败边界|
|练习、对战、终局演示、复盘不一致|[棋局界面](stage.md) · `public/js/stage.js`|四个模式、观战、移动端、浅色、导航离开保护、棋钟与持驹|
|棋谱手数、胜负、分享或回放不对|`src/records.js` → `src/http/routes/records.js` → `profile.js` / `records-console.js` / `gallery.js` → `review.js`|最近与全部棋谱一致；公开/私有、游客持有证明、正谱与推演分开、KIF/CSA 导出|
|复盘只有曲线和计数，不知道哪几手错了、想回到错误发生前|[复盘成长](review-growth.md) · `analysis.js` → `review-analysis.js` → `review.js`|行棋方视角损失、推荐着只能取走前局面、将死/旧缓存/缺数据降级、游标与箭头同步；`FEATURE_ANALYSIS`|
|没有真人对手或想练一步 / 检查练习不改变战绩|[棋局界面](stage.md) → `practice.js` → `practice-ai.js`|本地 WASM 只在浏览器运行；走法仍由 `/api/practice/*` 校验；悔棋退回到玩家上一次落子前；提示不自动落子；不写库不计分|
|段位、升段演出或降段保护不对|[竞技段位](rank.md) · `src/ranks.js` → `ratings.js` → `rooms/state.js` / `public/js/rank.js`|ELO/匹配/等级不变；10 场定级；连续 3 场低于保护线才降；只升不降的历史最高；重复推送/刷新不重播、减少动态|
|想和研究同一盘的棋友共享局面、补充条目和讨论|[共享研究](study.md) · `src/studies/` → `routes/studies.js` → `study.js`|owner/持邀请码编辑/公开评论者分离；邀请码轮换；私有棋谱脱敏；旧研究惰性补字段；XSS 转义与手机布局|
|角色、头像、背景、皮肤冲突|[装扮契约](appearance.md) · `src/items/`|商城、后台、身份切换、WS 状态、个人页、角色寮、大厅、棋局和旧数据|
|棋驹模糊、错字或预览串图|[高清棋驹](appearance.md#高清棋驹) · `pieces.js` → `board.js` / `skins.css`|正反向、持驹、成驹、拖拽与预览隔离；同名替图刷新缓存并核对素材署名|
|切换打击风格、走子没反馈、声音重复|[行棋打击](stage.md#行棋打击) · `settings.js` → `board.js` → `impact.css` / `sound.js`|默认经典、卡通与二次元；仅权威新手发声；悔棋、翻转、重连、首帧、静音、低动态、终局|
|手机遮挡或点击错格|`style.css` / `board.css` / `dojo.css` / `stage.css` + `board.js`|尺寸计算、坐标、触摸拖动、自动滚动、横竖屏、底部安全区，不能只缩小格子|
|新增页面或功能开关|`src/features.js` → `features.js` → `router.js` / `nav.js` / `boot.js`|直达、返回、异步加载、卸载、未启用兜底、键盘和 `i18n.js`|
|改协议/房间状态|`src/messages.js` → `src/protocol.js` / `src/protocol/handlers/` → `src/rooms/` → `api.js`|玩家、对手、观战者和重连快照；不对客户端开放服务端权限判断|
|发布后仍是旧界面|`scripts/pack.js` → `public/app.html` → `public/sw.js`|新脚本注册、样式顺序、缓存版本、离线重试，检查返回资源而非只看版本号|

未带目录的前端 JS、CSS 分别位于 `public/js/`、`public/css/`。无框架 SPA：页面卸载不等于浏览器刷新，事件、计时器和异步回调都要考虑下一个页面。
