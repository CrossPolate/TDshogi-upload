# 共享研究板：异步协作与权限（2027-01，schema v7）

把原有「研究收藏夹」升级为异步共享研究板：保存的棋谱/局面条目可被棋友共同补充和讨论。仍受 `FEATURE_STUDIES` 控制（默认关闭，不改默认值），不引入实时 WebSocket 协同、不重写复盘棋盘。

## 数据模型（`src/migrations.js` v7、`src/storage.js`）

- `studies` 新增 `description`（≤300）、`inviteCode`（24 位随机 hex，可轮换）。旧研究无字段时在 owner 首次打开/轮换前惰性生成，不清旧数据；惰性补邀请码属于补字段，不改写 `updatedAt`（不会把旧研究顶到列表最前）。
- `study_items` 新增 `addedBy`；旧条目为空或仅空白时视作归属 owner。条目仍为 `(studyId, recordId, ply)` 唯一，备注 ≤200。
- 新表 `study_comments`：`id, studyId, recordId(可空), ply, authorId, body(≤500), createdAt`，按研究/时间索引。文本存储前 trim/限长，显示时前端 `esc()`，无 inline handler。`recordId` 仍是可选的自由锚点（旧接口可只带棋谱 ID/手数），不新增“必须存在/必须可见”的写入限制；`ply` 参与统一手数规范化，非法值 400。

## 权限（唯一收敛在 `src/studies/index.js`）

| 操作 | owner | 持有有效 invite 的登录账号 | 其他登录账号 | 游客 |
|---|---|---|---|---|
| 查看私有研究 | ✅ | ✅ | ❌ 403（不含标题/条目/评论） | ❌ 403 |
| 查看公开研究 | ✅ | ✅ | ✅ | ✅ |
| 评论 | ✅ | ✅（含私有） | 仅公开研究 | ❌ 401 |
| 添加/修改自己的条目 | ✅ | ✅（私有/公开；对公开研究仅公开棋谱） | ❌ | ❌ |
| 删除条目 | 任意 | 仅自己 `addedBy` 的条目 | ❌ | ❌ |
| 编辑标题/描述/可见性、删除研究、轮换邀请码 | ✅ | ❌ | ❌ | ❌ |
| 删除评论 | 任意 | 自己的评论 | 自己的评论 | ❌ |

邀请码是协作凭据（`?invite=` / `X-Study-Invite`），owner 可见与复制链接 `/study?study=<id>&invite=<code>`，轮换后旧码立即失效；非 owner 的 detail/list 不含邀请码。查看不要求登录，评论/编辑要求账号。公开研究的条目只允许公开棋谱；私有棋谱对无权查看者返回 `record:null + recordHidden:true` 占位，绝不带标题/摘要/内容。受邀添加条目还需 `records.canView`。

## 锚点与输入规范化（`src/studies/index.js` 共用规则）

- 手数（条目/评论的 `ply`、变着的 `basePly`）共用 `normalizeAnchorPly`：只接受非负安全整数或去首尾空白后的纯数字字符串；条目/评论缺省（`undefined`/`null`/空串/纯空白）按 0，变着 `basePly` 必填且进一步限制在 `0..原谱手数`。小数、负数、非数字、布尔、数组等一律 `VALIDATION 400`，不再静默归零/取整到别的锚点；删除条目与新增条目使用同一解析，非法查询参数不会误删 0 手锚点。
- 棋谱 ID 入参（条目新增/删除、变着新增、评论锚点）统一 `normalizeRecordId` 裁剪首尾空白；条目/变着写入时仍使用 `records` 返回的规范 `rec.id`。条目的 `ply` 仍允许超过原谱手数（保留旧收藏/旧接口锚点行为，既有测试依赖），变着再按原谱手数严格校验并必须挂在对应条目下。
- 所有成功的内容变更（条目/变着/评论的增删、编辑研究、轮换邀请码）刷新研究 `updatedAt`；失败/被拒请求不落库、不改 `updatedAt`。
- 查看/编辑权限分别收敛到 `canView` / `canEditItems`（`detail`、`list` 脱敏、条目与变着新增共用）；登录校验仍由路由层在调用前统一返回 401，不改动各模块函数既有直接调用语义。

## HTTP（`src/http/routes/studies.js`）

- 保留 `GET /api/studies/openings`、`GET/POST /api/studies`、`GET /api/studies/:id`、`POST/DELETE items`、`DELETE /api/studies/:id`；`GET detail` 增加 `invite` 查询与 `{ ok, study, items, comments, mine, canEdit, canComment }`。
- 新增 `PATCH /api/studies/:id`、`POST /api/studies/:id/invite/rotate`、`POST/DELETE /api/studies/:id/comments(/:commentId)`。
- 邀请码来源按 `body.invite → query.invite → X-Study-Invite` 取第一个非空值：显式空串（常见表单默认值）继续回退，显式非空错误邀请码仍按原值校验并拒绝，不静默改用其他来源；`DELETE items` 的 `ply` 优先 query，其次 body，最终交给同一规范化解析。
- 错误映射：AUTH 401、FORBIDDEN 403、NO_* 404、VALIDATION 400；仅 `FEATURE_STUDIES` 关闭时返回 501。`Cache-Control: no-store`。

## 界面（`public/js/study.js` + `study.css`）

- 切换、关闭或重新打开详情会使旧请求失效。只有与当前详情匹配的表单可以提交；迟到的写入结果可以刷新列表，但不能切回旧研究、覆盖新表单或改写当前链接。见 `tests/study-lifecycle.test.js`。
- 保留开局统计；研究区支持「全部 / 我的 / 公开」筛选、新建（标题/可见性/描述）、打开详情、owner 编辑并保存、复制/轮换邀请链接、条目列表（作者、备注/手数、去复盘、移除）、添加条目（棋谱 ID+手数+备注）与评论区。
- mount 读取 URL `study` 与 `invite` 自动打开（深链/邀请链接）；只按服务端返回权限渲染按钮，服务端仍二次校验；游客/无权限友好提示。
- 旧收藏接口与旧前端调用方式兼容；手机 ≤640px 研究详情不横向溢出（浏览器场景验证 390×844）。

## 验收与边界

`tests/studies.test.js` 14 项（开关、CRUD、私有不可见、邀请/轮换、权限分离、私有棋谱脱敏、旧数据兼容、v6→v8 连续迁移与幂等、锚点规范化与误删保护、邀请码来源回退、删评论刷新 `updatedAt`、旧研究补字段不改 `updatedAt` 与进程内锚点校验）；浏览器场景 `共享研究：创建、邀请协作、评论转义与权限分离`（已含条目与变着记录）。仍是异步研究（非实时变化树），无邮件/推送提醒，新文案暂未加入 en/ja 词典。邀请链接本身不设过期，泄露后由 owner 轮换。

## 变着记录（schema v8，2027-01 追加）

- 定位：在共享研究板的条目（锚点 `recordId + basePly`）下保存**异步变着记录**，不是实时协作树，也不能在复盘棋盘自动演示整条变着；界面提供「查看锚点局面」深链 `/review?id=…&ply=basePly` 供对照。条目的 `ply` 即变着从原谱第 `basePly` 手之后开始（0 = 初始局面）。
- 表 `study_variations(id PK, studyId, recordId, basePly, moves JSON 数组, note≤200, authorId, createdAt)`，索引 `(studyId, recordId, basePly, createdAt)`；`CURRENT_VERSION=8`，v7→v8 只新增表/索引，旧研究/条目/评论保留。删除研究或删除条目 `(studyId, recordId, ply)` 时级联删除对应变着；重新添加同一条目不会复活旧变着。
- 校验（`src/studies/index.js`）：添加需 owner 或有效 invite 的登录账号；必须存在对应条目；`records.canView`（公开研究只能公开棋谱）；`basePly` 为 `0..原谱手数` 的整数；moves 接受 USI 数组或空白分隔字符串，1–120 手且格式合法；若 `basePly < 原谱手数`，首手必须与原谱下一手不同（必须分叉）；用 `record.startSfen`/默认初始局面经 `game.replayMoves` 回放「原谱前 basePly 手 + 变着」，必须合法且不得终局后继续；每研究最多 200 条变着（第 201 条 413 `VARIATION_LIMIT`）。note 超长截断 200。
- 权限：查看沿用研究/棋谱可见性；`GET detail.variations` 只返回查看者可看棋谱且对应条目仍存在的记录（按 createdAt ASC，带 authorName/canDelete）；私密棋谱对无权查看者不返回其变着/moves/note。`POST /api/studies/:id/variations`（body `recordId, basePly, moves, note, invite?`）；`DELETE /api/studies/:id/variations/:variationId` 允许 owner 或作者本人（轮换邀请后原受邀作者仍可删自己的记录，与条目/评论一致）。仍由 `FEATURE_STUDIES` 控制、关闭返回 501。
- 界面（`study.js`/`study.css`）：每条目下展示变着列表（作者、第 N 手后、USI 序列等宽可折行、备注与删除）；`canEdit` 且记录可见时显示可折叠的「添加变着记录」表单（moves + note），失败保留输入并在表单内显示原因；无权限不渲染管理按钮/表单；纯文本 `esc`、无 inline handler、沿用委托解绑。
- 验收：`tests/study-variations.test.js`（13 项：开关、合法记录、非法/空/121 手/不分叉/缺条目/越界/终局后继续、邀请失效、作者/owner 删除、私有研究/私有棋谱不泄、删条目/删研究级联、200 条上限、v7→v8 幂等迁移、前端契约、与条目/评论共用的锚点规范化）；`tests/studies.test.js` 14 项全过；浏览器共享研究场景扩展为受邀者添加变着、XSS 转义、删除权限与 owner 可见。
