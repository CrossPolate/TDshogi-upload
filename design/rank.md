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

### 结算事务与失败语义（2027-01 追加）

- **终局一次性强制提交**：`rooms/gameplay._finalize()` 把本局 ELO/段位、双方经验、双方积分放进同一个 `ratings.batch()`；批次末尾**一次同步写盘**。写盘失败（返回 `false` 或抛异常）或批次内未兜住的异常 → 整批原地回滚，`room.rankChanges` 置空，内存与磁盘都不留半结算；该批失败不阻断独立副作用（棋谱保存、赛事/Arena 回调、`game_over` 广播与终局 state 推送仍各自执行并独立兜错）。写失败后重赛的新局从原始记录重新结算，不会把失败局顺带落盘。
- **单边/单项隔离**：批次内 ELO 失败不阻断经验/积分；一方 `addExp` 或 `addPoints` 抛错只损失该方该项，另一方的经验、积分照常到账；同一方经验与积分也互相独立。
- **保留合并写**：非终局的高频小改动（每日登录经验、赛季奖励循环 `addPoints`、管理员编辑等）仍走 `persist()` 的「前沿写 + 1s 收尾写」去抖，不改为每次整表写。前沿写失败时回滚本次改动并返回失败；`flush()` 写失败不清空内存缓存，也不清掉此前 `pendingWrite` 的退出重试标记，恢复后下一次写/flush 会写全量。**改名扣分例外**：`accounts.setNickname()` 用专用 `ratings.deductPoints()`（强制同步落盘），并把账号昵称、会话显示名、扣 5 分放进同一个 SQLite 事务——成功才恰好扣 5 分，积分不足或任一写/COMMIT 失败都整体回滚（不扣分、不改昵称、恢复内存原积分），管理员改名（`setNicknameAdmin`）仍不扣分；`addPoints` 保持只加分语义（拒绝负值）。
- **引用与轻量快照**：常规改动与终局结算均**原地修改** `getCache()[playerId]` 同一记录对象（调用方持有的引用在结算前后仍实时有效；回滚也原地恢复）。快照只有**一张 Map、每人每事务/批次一份**（先拍到的那份生效）：ELO 结算（`applyGameResult` 半途异常/写失败/批次回滚）与 `resetPlayer/removePlayer` 用完整记录快照；批次内首次触及的纯标量改动（经验/积分/管理员编辑）用只含 `rating/exp/level/points` 的浅快照，常规单次标量改动仅用局部旧值回滚。`applyGameResult()` 对同一 ID 结算直接拒绝（`{ ok:false, code:'INVALID_PLAYER' }`，不写记录），成功结果对象只构造一次、批次内外共用。
- **公开 API 失败契约**（成功路径返回形状不变）：`flush() -> boolean`（`true`=已落盘，`false`=失败）；`applyGameResult()` 落盘失败返回 `{ ok:false, error, code:'PERSIST_FAILED' }` 并回滚双方，同 ID 返回 `INVALID_PLAYER`；`addExp/addPoints/adminSetPlayer/resetPlayer/removePlayer` 落盘失败返回 `{ ok:false, error, code:'PERSIST_FAILED' }`（`addExp/addPoints` 参数非法仍为既有错误文案）；`deductPoints()` 只接受正整数金额，余额不足返回 `{ ok:false, code:'INSUFFICIENT_POINTS' }`，写失败返回 `PERSIST_FAILED` 且不扣；`batch(fn)` 返回 `{ ok, value?, error?, code? }`。`ranks.settle()` 的规则与原地写入契约不变，快照/回滚由 `ratings.js` 负责。
- **游客升级/迁移的 flush 与事务**：`accounts.register()` 升级前先要求 `ratings.flush() === true`（失败则不建账号、不动游客数据、不 refreshCache）；随后账号写入、评级/棋谱/会话迁移、账号会话写入放进同一个 SQLite 同步事务，并保持 `auth.markAccountSession/saveSession/removeSession` 的落盘结果检查——任一写失败或 COMMIT 失败整批回滚（新账号不保留、游客会话/评级/棋谱原样、无半迁移），前端保留原游客凭证并可重试；凭据不符/目标已是账号等正常跳过迁移路径仍成功注册（`migrated:false` + `migrationSkipped`）。
- **重赛边界**：`rematch()` 仅在双方同意后重置新局（`_finalized=false`、`recordId/rankChanges/rematchVotes` 清空、先后手互换、按房间初始 `startSfen` 重建）；单方投票仍保持 `FINISHED`，重复 `_finalize/_checkGameOver` 被 `_finalized` 守卫挡住，不会二次结算。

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

`tests/ranks.test.js`（映射、边界、定级、升段、三场降段保护、最低段位、旧数据、ELO 接入与排行榜隔离）；`tests/settlement.test.js`（使用隔离临时 `DATA_DIR`、测试结束先关闭 SQLite 句柄再删目录：`_finalize/_checkGameOver` 幂等与棋谱只存一次、单方投票/双方同意重赛、单边 `addExp/addPoints` 异常隔离、段位结算中途异常无半结算、评级写失败整批回滚与重赛不串账、不计分对局、调用方记录引用保持、去抖合并写保留、`flush` 布尔值与失败重试、`applyGameResult/addExp/addPoints` 写失败回滚、同 ID 结算拒绝）；`tests/guest-migration.test.js`（隔离库注入写失败/COMMIT 失败，全部走唯一生产注册路径：正常注册与游客升级、账号表/迁移 flush/评级/棋谱/会话/最终会话失败整体回滚、不报成功不丢缓存不误删游客、正常跳过迁移、昵称恰好扣 5 分/不足不透支/失败不扣/管理员不扣、`deductPoints` 仅接受正整数）；浏览器场景 `段位：个人页徽章与升段、定级演出只播一次`（含手机 390×844 不溢出）。仍待真实玩家分布校准段位阈值；动画为界面驱动，没有实机 iOS/Safari 验证。
