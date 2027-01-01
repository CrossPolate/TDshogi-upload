# 竞技段位与升段演出（2027-01）

段位是**站内竞技身份**，不是第二套积分：ELO 仍是唯一计算/匹配/排序依据，付费装扮、经验等级、称号不参与定级或保护。规则唯一实现在 `src/ranks.js`，I/O 结算接入 `src/ratings.js`。

## 规则

- 只对计入 ELO 的完结对局结算（`room.rated && b && w && game.result`）；私人/让子/不计分练习或赛事不触发。
- 前 10 场有效对局为「定级中」；第 10 场评分更新后按总 ELO 定级。不按经验/等级或分时 ELO 推断。
- `五级 < 1200 | 四级 1200–1299 | 三级 1300–1399 | 二级 1400–1499 | 一级 1500–1599 | 初段 1600–1699 | 二段 1700–1799 | 三段 1800–1899 | 四段 1900–1999 | 五段 2000–2099 | 六段 ≥ 2100`（阈值在 `RANKS` 修改，界面由服务端下发）。
- 升段：结算后达到更高段位门槛立即晋升（可跨档）。`rankHighestKey` 只升不降。
- 降段保护：低于当前段位下限 30 分（`threshold = min - 30`）才累计保护计数；连续 3 场仍低于保护线才降一级；恢复到保护线以上计数清零；最低「五级」不降。存在保护后，段位必须持久化，不能仅由当前 ELO 即时推导。
- 评级记录新增 `rankKey / rankHighestKey / rankProtect / rankUpdatedAt`，未满 10 场 `rankKey` 为空；旧玩家没有字段时，已满 10 局按当前 ELO 只读推导，首次再结算以「本局前 ELO」为基准比较。
- 管理端直接改 ELO（`adminSetPlayer`）不会立刻重排已有段位，下一次计分对局再按规则结算；重置战绩/删除玩家会清空段位，属于预期的管理动作。

## 数据流

`ratings.applyGameResult()` 在更新总评/分时评与局数后调用 `ranks.settle()`，返回 `ranks: { b, w }`；`rooms/gameplay._finalize()` 保存到 `room.rankChanges`，`rooms/state._gameState()` 下发 `rankChanges` 与 `players.*.rank`。`ratings.profile()`、`protocol.playerCardData()` 带 `rank`；`leaderboard()` 的总榜条目带 `rankInfo`（分时制榜为 `null`，避免把总段位与分时排序混在一起）。

## 界面（`public/js/rank.js` + `public/css/rank.css`）

- 徽章：`RankUI.badgeHtml()`；个人页身份卡显示段位 + 定级进度/历史最高/距下一段位 ELO（`renderProfileRank`）；悬停信息卡、首页总榜、对局/练习玩家栏展示段位。
- 终局 `play.js` 在收到 `FINISHED` state 后调用 `RankUI.maybeCelebrate(state, mySeat)`：升段/定级完成显示约 1.5 秒的徽章演出（旧 → 新）；降段只弹轻 toast，不阻断对局结算/返回/再战。
- 去重：`localStorage` 键 `tdshogi_rank_seen_v1` 记录 `roomId:seat:rank.at:newKey:direction`（另有内存去重）；重连重复推送、刷新同一局不重播，重赛新 `at` 可再次播放。刷新不重新请求服务端。
- 可关闭（按钮/遮罩/Esc，6.5 秒自动关闭）；`prefers-reduced-motion` 下关闭动画。动画异常不影响对局结果。

## 段位历程与保护提示（2027-01 追加）

- `ranks.settle()` 只在真正发生 `placed / up / down` 时追加 `rankHistory` 事件：`{ at, direction, from, fromKey, to, toKey, elo }`；同段位结算、仅保护计数增减不写历史；`rankHistory` 封顶 20 条（保留最新）。旧账号无该字段时视图返回空数组，不伪造历史。
- `ranks.view()` 额外返回 `rating`（当前总 ELO，供提示比对）和最近 5 条 `history`；`protection` 增加 `atRisk`（服务端按真实规则计算：当前 rating < `threshold`，最低段位/定级中为不适用）。
- 个人页 `renderProfileRank(badgeEl, subEl, rank, historyEl)`：仅当 `protection.losses > 0 && protection.atRisk === true` 才在副标题显示“当前低于降段线 1570，已连续 1 场；若再连续 2 场低于该线，将降段”；`historyEl` 显示最近 3 条（本地日期 + 定级/晋升/降至）。服务端下发的字段是唯一计算来源，前端不重算保护规则。
- 回归：`tests/ranks.test.js` 新增历程写入/封顶/旧数据空历史、`atRisk` 边界；浏览器段位场景覆盖保护提示、历程渲染与升段演出一次播放。管理端直接改 ELO 后已有段位与保护提示可能暂时滞后，下一次计分结算校正。

## 验收

`tests/ranks.test.js`（映射、边界、定级、升段、三场降段保护、最低段位、旧数据、ELO 接入与排行榜隔离）；浏览器场景 `段位：个人页徽章与升段、定级演出只播一次`（含手机 390×844 不溢出）。仍待真实玩家分布校准段位阈值；动画为界面驱动，没有实机 iOS/Safari 验证。
