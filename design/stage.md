# 棋局界面：共用骨架，区分状态

四种体验不等于四种棋盘，也不是四个独立路由。`Stage` 管呈现、`ShogiBoard` 管盘面、页面控制器管业务；不要把规则或权限写进 CSS 或模式条。

|模式与入口|控制器 / 权威状态|专属行为与边界|
|---|---|---|
|练习 `/practice`|`practice.js`，练习返回的局面与本地快照|同屏轮换、悔棋、重开、翻转；不记战绩|
|对战 `/lobby` → `/play`|`play.js`、`play-views.js`、`play-clock.js`、`play-chat.js`，WS `state`|自己/对手、观战、棋钟、断线锁、认输；离开不能绕过确认|
|感想战 `/play` 内终局切换|`play-demo.js`、`src/rooms/demo.js`，演示权与光标|领取、转让、撤回、回到最新、重赛。演示走法不能写回正式棋谱；重赛恢复对战态|
|棋谱 `/profile#records` 或 `/gallery` → `/review?id=…`|`review.js`、`review-analysis.js`、`review-share.js`、`review-palette.js`|按手跳转、翻转、标注、导出、自由摆盘；浏览不等于实际落子|

## 不变量

- 顺序：模式与上下文 → 上方棋手 → 持驹、棋盘、持驹 → 下方棋手 → 常用操作。宽屏右侧走子记录优先，其他面板按模式出现。手机让角色先退场，不能遮住棋钟、升变或持驹。印章与暖金标当前项，红色只提醒风险、将军和破坏性操作。明暗颜色见 `stage.css` 的 `--st-*`。
- 视角只改变画面，不改变座位、走法坐标、头像归属或举报对象。棋盘、手中棋子、拖动代理用同一图集，比例由 `pieceScale` 控制。横屏高度 ≤520 时同时看 `board.js`、`stage.css` 和 `play-views.js` 的首屏定位。
- 反馈链路：相邻盘面差分 → 微任务合并同手多次渲染 → `shogi-impact` → 非阻塞装饰层与可选 `Sound.playImpact`。打入、吃子、升变、王手可同时发生，不要再额外按手数放第二次音。局面/棋钟不等待演出。`animateMoves`、系统减少动态、静音、角色演出档位是不同开关。
- 大厅、房间、复盘之间 SPA 切换必须回收订阅与弹层。复用 `Stage.bind` / `destroy`；终局用 `Stage.setMode` 而非再创建一份页面。
