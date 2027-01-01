# 共享研究板：异步协作与权限（2027-01，schema v7）

把原有「研究收藏夹」升级为异步共享研究板：保存的棋谱/局面条目可被棋友共同补充和讨论。仍受 `FEATURE_STUDIES` 控制（默认关闭，不改默认值），不引入实时 WebSocket 协同、不重写复盘棋盘。

## 数据模型（`src/migrations.js` v7、`src/storage.js`）

- `studies` 新增 `description`（≤300）、`inviteCode`（24 位随机 hex，可轮换）。旧研究无字段时在 owner 首次打开/轮换前惰性生成，不清旧数据。
- `study_items` 新增 `addedBy`；旧条目为空时视作归属 owner。条目仍为 `(studyId, recordId, ply)` 唯一，备注 ≤200。
- 新表 `study_comments`：`id, studyId, recordId(可空), ply, authorId, body(≤500), createdAt`，按研究/时间索引。文本存储前 trim/限长，显示时前端 `esc()`，无 inline handler。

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

## HTTP（`src/http/routes/studies.js`）

- 保留 `GET /api/studies/openings`、`GET/POST /api/studies`、`GET /api/studies/:id`、`POST/DELETE items`、`DELETE /api/studies/:id`；`GET detail` 增加 `invite` 查询与 `{ ok, study, items, comments, mine, canEdit, canComment }`。
- 新增 `PATCH /api/studies/:id`、`POST /api/studies/:id/invite/rotate`、`POST/DELETE /api/studies/:id/comments(/:commentId)`。
- 错误映射：AUTH 401、FORBIDDEN 403、NO_* 404、VALIDATION 400；仅 `FEATURE_STUDIES` 关闭时返回 501。`Cache-Control: no-store`。

## 界面（`public/js/study.js` + `study.css`）

- 保留开局统计；研究区支持「全部 / 我的 / 公开」筛选、新建（标题/可见性/描述）、打开详情、owner 编辑并保存、复制/轮换邀请链接、条目列表（作者、备注/手数、去复盘、移除）、添加条目（棋谱 ID+手数+备注）与评论区。
- mount 读取 URL `study` 与 `invite` 自动打开（深链/邀请链接）；只按服务端返回权限渲染按钮，服务端仍二次校验；游客/无权限友好提示。
- 旧收藏接口与旧前端调用方式兼容；手机 ≤640px 研究详情不横向溢出（浏览器场景验证 390×844）。

## 验收与边界

`tests/studies.test.js` 10 项（开关、CRUD、私有不可见、邀请/轮换、权限分离、私有棋谱脱敏、旧数据兼容、v6→v7 迁移）；浏览器场景 `共享研究：创建、邀请协作、评论转义与权限分离`。仍是异步研究（非实时），无邮件/推送提醒，新文案暂未加入 en/ja 词典。邀请链接本身不设过期，泄露后由 owner 轮换。
