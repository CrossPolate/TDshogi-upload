# TDShogi 在线将棋对战平台

轻量级在线将棋对战平台，参考 [81Dojo](https://81dojo.com) 与 [lishogi](https://lishogi.org) 的功能形态设计。
**Node.js + Express + ws 单进程**，数据落在单一 SQLite 库，棋子使用自定义木棋子图片素材（`public/pieces/`）。

## 特性

**对局**
- 游客免注册即可开局（`localStorage` 持久化），可在个人页注册账号保留数据（游客升级自动迁移对局/评级/棋谱）
- 账号系统：用户名 + 密码（scrypt 加盐哈希 + HMAC 会话令牌）
- 在线人人对战（**服务端权威规则判定**）+ 实时观战 + 随机观战
- 好友房间（6 位房间码）+ 快速匹配（同时制分队列、按 ELO 分数带放宽）+ 房间聊天
- 四种时制：`10:00`（10 分包干）/ `15+60` / `10+30` / `10sec`（0+10 每手读秒）
- **手合割（駒落ち让子）**：香落ち / 角落ち / 飛車落ち / 二枚落ち … 十枚落ち共 **11 种**，
  上手执先、下手让子；**不计 ELO**（私人房间同款），经验照常
- **玩家装扮 / 商城**：头像、立绘、棋子、棋盘、BGM、读秒音全部由管理员在后台「🛒 商城」
  上传素材并上架；**代码仓库不内置任何头像或 BGM**，未装备时默认无头像、BGM 静音。
  支持 **`.tdpack` 扩展包**（ZIP + manifest）：先校验 → 安装为草稿 → 预览 → 发布；
  管理端可一键下载**可直接上传的示例模板**；读秒语音包可单独导入一个含 1–10 报时 MP3 的 ZIP，
  棋盘装扮装备后立即换肤；默认落子音为仓库自带的**木棋子敲击声**（设置中可换合成音/关闭）
- **好友 / 关注 / 拉黑 / 约战**（`FEATURE_SOCIAL=1`）：好友申请/接受、单向关注、拉黑、选择时制发起约战；接受后双方直接进入对局
- **站内通知中心**（`FEATURE_NOTIFICATIONS=1`）：好友申请/通过、约战、异步长局轮次与结果落库；导航铃铛显示未读，离线回来可补看。Web Push / 邮件提醒已于 2026-10-31 决定暂缓
- **账号安全**：登录后可自助修改密码、退出所有设备；邮箱找回（`FEATURE_MAIL=1` + SMTP）作为忘记密码的兜底
- **PWA**（`FEATURE_PWA=1`）：manifest + Service Worker、离线兜底、安装入口
- **异步长局**（`FEATURE_CORRESPONDENCE=1`）：每步 1/3/7 天、落盘续局、超时判负、站内提醒；支持认输、提和/拒绝、两手内中止；不计 ELO
- **分时制评级**：总 ELO 之外增加标准/极速两档；循环赛赛制已加入
- **Arena 竞技场**（`FEATURE_ARENAS=1`）：时间窗口内自由加入/退出，按积分每 3/5/10/15 分钟配对；时制由主办人选择（10 分包干 / 10+30 / 15+60 / 10 秒）；胜 1 分、和 0.5 分、轮空轮换，不计 ELO
- **赛季快照**（`FEATURE_SEASONS=1`）：管理员创建/关闭赛季，快照总榜与标准/极速前 10；按名次发积分，总榜冠军获称号；不重置历史评级
- **开局统计 / 研究收藏**（`FEATURE_STUDIES=1`）：公开棋谱按战法 / 围玉标签聚合局数与先手胜率，点击标签可筛棋谱广场；复盘页可一键收藏到研究，`/study` 页面管理
- **每日诘将棋 / 下一手**（`FEATURE_PUZZLES=1`）：服务端校验走法、每日一题、连续打卡；题库由管理员导入，不内置版权素材
- 聊天快捷语（6 条通用礼貌语，点击即发，仍受 2 秒节流）+ 观众列表（带头像与等级）
- 终局自动进入**感想战**：按规则推演、分支变化、待った、演示权交接、自由摆棋
- 断线 60 秒重连宽限；中途退出/掉线判负并标记 `接続切断`
- **选手状态播报**：离开页面 / 掉线超时判负 / 主动退出 / 重新回到对局，
  都会在**聊天区**留痕（低头看棋盘的对手与观战者不会再错过）
- **举报**：入口在玩家卡片上（对局页从对手名字进入），类别 + 补充说明；
  同一目标 30 分钟去重 + 单人 10 条/小时，管理员在后台处理

**棋谱**
- 自动保存，支持**日本标准 KIF / CSA** 导出（含每手耗时；KIF 带手数评论）、KIF 批量导入
- 复盘器：日式/USI 切换、书签、评论、变着、自由摆放
- **可选浏览器本地引擎复盘**（`FEATURE_ANALYSIS=1` + `npm run sync-engine`）：Fairy-Stockfish WASM 在 Web Worker 中分析，评估曲线、逐手评分、恶手/失误/不精确标记；服务端不跑引擎，不占对局 CPU
- **棋谱广场**：管理员可将棋谱设为公开（赛事名局等），访客免登录浏览与复盘

**社区与运营**
- ELO 评级（起始 1500，K=32）+ 排行榜
- **等级系统**：每日登录 +2 经验、完成一局 +1；`L→L+1` 需 `2^(L+1)` 经验（0→1:2、1→2:4…），封顶 64 级
- **等级特权**：举办赛事需 **Lv.5**（门槛表只在 `src/ratings.js` 的 `LEVEL_PRIVILEGES` 一处；
  前端据服务端下发的 `{need, ok}` 置灰按钮，真正的拦截在服务端）
- 赛事：**单败淘汰 / 瑞士制**（4~32 人，瑞士制按积分逐轮配对、无淘汰）、报名审核、
  对阵表 / 名次表 / 重赛 / 变更记录（详见 `docs/TOURNAMENT.md`）
- **个人页**：可查看**他人**的个人页（只读视图保留等级/战绩/荣誉/走势/最近对局），
  并列出全部参赛过的赛事
- 选手信息悬停小窗、用户称号
- **管理后台**：用户管理（登录 IP/UA、封禁、改名、重置 ELO/密码、改等级、编辑资料、删除账号）、
  赛事审核、棋谱导入、对局干预、操作审计、IP 封禁、**举报处理**、**🛒 商城与素材库**
  （上传/预览/试听、引用保护删除、商品上下架、BGM 三轨、题库导入/上下架）
- 移动端适配（棋盘按宽高双向自适应、横屏短视口、安全区；对局页棋谱/聊天分段 + 底部操作条；复盘页棋谱/当前手分段 + 底部翻页；弹窗底部抽屉）

**多语言**
- 中文 / English / 日本語，导航右上角**一键轮换**（记住选择），日期也按当前语言格式化
- 词典以**中文原文为键**（`public/js/i18n.js`），JS 渲染出来的新内容由 `MutationObserver` 兜住
- `npm run i18n` 报告还有哪些界面文案没词条（`--locale=ja` 看日语，`--js` 连提示语一起）
- 既有玩家页面 en / ja 已基本全覆盖（`admin.html` 只有站长用，刻意不翻）；新增文案以 `npm run i18n` 报告为准

## 本版更新（v2.2.0）

> 完整历史见 `git log`；每条的设计取舍与踩过的坑记在 `docs/PLAN.md`。

- **发布与运维（本轮重点）**：
  - 新增**非破坏性发布打包** `npm run release:pack` → `release/tdshogi-2.2.0/`（带 `release-manifest.json` +
    `SHA256SUMS`）：只收运行时白名单，**绝不触碰** `github-upload/`、`TDshogi-upload/`、`data/`、
    `public/uploads/`、`public/js/` 或用户文件；已有旧上传区/数据原样保留；`.npmrc` 仅允许公共配置
    （含私有/认证配置时拒绝打包，不复制）；scripts/ 下**仅** `scripts/backup.js` 随包，
    部署机可直接 `npm run backup`（其余开发/发布脚本不进包）；
  - 新增只读发布预检 `npm run release:check`（版本/lock、运行时文件、静态资源引用、require 图、语法、
    bundle 逐字节可复现、引擎完整性）；`npm run release:verify` 校验发布包完整性；`npm run release:smoke`
    在系统临时目录做 `npm ci --omit=dev` + 起服 + `/healthz` `/readyz` `/api/home`/静态资源哈希 + 优雅停机；
  - 健康探针拆分为 **`GET /healthz`（存活，始终 200 `{ok:true}`）** 与 **`GET /readyz`（就绪；排水/启动中/降级返回 503）**，
    新增管理员详情 `GET /api/admin/ops/health`（需管理员令牌）；
  - 新增**优雅停机**（SIGTERM/SIGINT/Windows IPC `{type:"shutdown"}`）：置 draining 并**立即**冻结房间计时器、
    关闭现有 WS(1001)（与排水并行）→ 等在途请求 → 落盘 PLAYING/WAITING 快照 → WAL checkpoint → exit 0；
    **停机本身不把进行中对局判负**（重启恢复按 `clockAt` 补扣停机耗时，已超时则在恢复时结算）；新增 `HOST`、
    `SHUTDOWN_DRAIN_MS`、`SHUTDOWN_TIMEOUT_MS`、`EXIT_ON_UNCAUGHT`、`OPS_HEARTBEAT_MS`、`REQUIRE_STRONG_SECRETS`
    与日志敏感字段脱敏；
  - CI 新增 `release` job：预检 → 临时目录打包 → 包校验 + 生产冒烟。
- **夕山主题**：全新「夕山」视觉主题（`public/css/dojo.css`、`img/evening.webp`、`img/kaya.webp`、`img/dojo.svg` 等静态资源随发布包一起分发）。
- **首页三时制榜**：首页 ELO 排行榜可切换 **总榜 / 标准 / 极速** 三档（按分时制评级）。
- **同屏练习**：新增 `/practice`「练习棋盘」（联网双人同屏练习；**无 AI、不计战绩/ELO**）。
- **复盘增强**：复盘支持按手数跳转、复制当前局面 SFEN，以及带 `?ply=N` 的复盘深链分享。
- **断线恢复**：对局页断线/重连状态更清晰，重连后可恢复对局；房间生命周期、棋钟与快照恢复的一致性同步增强。
- **其他**：规则判定/棋谱与数据可靠性补强（详见 `git log` 与 `tests/` 新增回归）。

## 历史更新（v1.4.4）

> 完整历史见 `git log`；每条的设计取舍与踩过的坑记在 `docs/PLAN.md`。

- **修复：反复切换语言会卡死浏览器**。真根因是译文**首尾带空白**时 `translateNode` 的写入不幂等，
  被 `MutationObserver` 反复触发 → 无限微任务循环（主线程占满、文本无限膨胀）。
  现改为 `nodeContent(原文, 译文)` **只依赖原文**（结构上不可能自激），
  并加**熔断**（观察器内写入 >5000 次/秒即停用自动翻译，宁可退回中文也不卡死）+ 回归测试
  （"翻译必须收敛"，并反向自检"老实现确实会挂在这条断言上"）。
  ⚠️ 副产物：`setLocale` 不再重建导航（重建会换掉用户正在点的按钮 → 连点丢点击）。
- **新增日语**：`中文 → English → 日本語` 轮换；en / ja 玩家页面均 100% 覆盖。
- **手合割（駒落ち）**：11 种让子，不计 ELO，建房 → 对局状态 → 棋谱记录全链路打通。
- **玩家侧五项**：头像、聊天快捷语、选手状态播报、举报、等级特权（建赛需 Lv.5）。
- **个人页**：支持查看他人（只读视图）；举报入口从对局页移到玩家卡片（对局页只留退出）。
- **规则修复**：**已成子**（と金 / 成香 / 成桂）走底线曾被误判为「必须升变」而拒绝 ——
  前端高亮可点、服务端却报错；终盘常见着法。已加"候选列表里的着法 `applyMove` 必须全部接受"的不变量测试。

## 目录结构

```
tdshogi/
├── package.json / package-lock.json / .npmrc   # 版本 2.2.0；依赖锁定与 ignore-scripts=true
├── server.js                  # 入口：Express(REST/静态) + ws 同端口 + 健康探针 + 优雅停机
├── src/                       # 服务端模块（CommonJS，按域拆分）
│   ├── storage.js accounts.js auth.js admin.js ratings.js records.js game.js ...  # 存储/账号/规则/数据
│   ├── rooms/                 # 对局状态机：lifecycle/gameplay/clock/snapshot/binding/cleanup/state/config/demo
│   ├── protocol/              # WS 消息路由与 handlers
│   ├── http/                  # context / middleware / routes（health 等）
│   ├── items/                 # 商城与素材（.tdpack、BGM、装扮、题库）
│   ├── tournaments/ arenas/ correspondence/ studies/ puzzles/ seasons/ ...  # 赛事/竞技场/长局/研究/诘将棋
│   └── backup.js logger.js security-check.js ...  # 备份/日志/启动安全自检
├── public/                    # 前端静态资源（SPA，无构建步骤）
│   ├── app.html               # 唯一页面外壳（路由由 public/js/router.js 接管）
│   ├── offline.html sw.js analysis-worker.js manifest.webmanifest favicon.svg
│   ├── css/                   # style / motion / theme-pro / layout-pro / board / review / dojo
│   ├── js/                    # 页面 View 与共享内核（scripts/pack.js 按清单拼成 app.bundle.js）
│   ├── img/ icons/ pieces/ sound/ music/
│   └── engine/                # 可选：Fairy-Stockfish WASM（npm run sync-engine 生成，gitignore）
├── scripts/                   # 开发/运维脚本（仅 backup.js 随发布包）
│   ├── pack.js                # 重建 app.bundle.js；旧 github-upload 同步（非正式发布入口）
│   ├── release.js release-check.js release-pack.js release-verify.js lib/release*.js  # 发布流程
│   ├── backup.js              # 随发布包：部署机 npm run backup / -- --list / -- --keep=N
│   └── sync-engine.js e2e-*.js ...  # 仅开发仓库
├── tests/                     # 单元测试（node --test，纯函数、不起服）
├── docs/                      # 设计/架构/发布/运维文档（不随发布包分发）
├── release/                   # 发布产物（npm run release:pack 生成；不进 git）
└── data/                      # 运行时数据（gitignore）：tdshogi.db、sessions、backups…
```

## 快速开始

```bash
npm install
npm start          # 默认 http://localhost:3000
npm run dev        # --watch 自动重启
npm test           # 单元测试（纯函数，无需起服）
npm run e2e        # 端到端：自动起隔离实例 → 跑全部 e2e → 汇总 → 停服
npm run lint       # eslint 静态检查

# 发布（详见 docs/RELEASE.md 与 DEPLOY.md）
npm run pack -- app      # 改了 public/js 源脚本后重建 app.bundle.js（只写 bundle）
npm run release:check    # 发布预检（只读）
npm run release:pack     # 非破坏性发布包 → release/tdshogi-<version>/
npm run release:smoke    # 包校验 + 临时目录生产冒烟（npm ci --omit=dev + 起服 + 探针 + 优雅停机）
npm run backup           # 升级前备份真实数据（SQLite）
```

环境要求：**Node.js 22+**（better-sqlite3 v13 硬性要求）。无需 C++ 编译工具链——
仓库根 `.npmrc` 的 `ignore-scripts=true` 阻止 npm 对自带预编译二进制的包做无谓的 `node-gyp rebuild`。

若 `npm install` 报 node-gyp / gyp ERR，检查 `.npmrc` 是否被改坏；验证依赖健康：

```bash
node -e "const db=require('better-sqlite3')(':memory:');db.exec('create table t(a)');console.log('sqlite OK')"
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 3000 | 监听端口 |
| `DATA_DIR` | `./data` | 数据目录（部署请指向持久目录） |
| `ADMIN_PASSWORD` | 首启随机生成 | 管理密码；生成值写入 `data/admin.json` 并在启动日志**打印一次**，请立即保存（生产建议显式配置） |
| `ADMIN_SECRET` | 首启随机生成 | 管理员令牌签名密钥（持久化到 `data/admin-secret.json`，不再从密码派生） |
| `SESSION_SECRET` | 首启随机生成 | 账号会话令牌签名密钥（持久化到 `data/secret.json`） |
| `SNAPSHOT_INTERVAL_MS` | 30000 | 对局快照间隔 |
| `TRUST_PROXY` | `0` | 反代层数（`1`=一层 Nginx，`true`=全信任）。**走反代必须配，否则 IP 全是 127.0.0.1** |
| `ADMIN_ENTRY_KEY` | 空 | 设置后 `/admin.html` 需带 `?k=<key>`，否则 404（隐藏后台入口） |
| `AUDIT_MAX_EVENTS` | 5000 | 事件日志容量上限 |
| `AUDIT_RETENTION_DAYS` | 90 | 事件日志保留天数 |
| `FEATURE_*` | 全部关闭 | 1.6–1.9 升级功能开关（如 `FEATURE_ANALYSIS=1`）；详见 `docs/UPGRADE-PLAN.md`。关闭时旧流程完全不受影响 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | 空 | 邮箱验证与找回的 SMTP 配置；未配置时相关接口返回 `MAIL_UNAVAILABLE`，管理员重置密码仍可兜底 |
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | 邮件内链接的站点根地址，生产必须填公网地址 |
| `WS_ALLOWED_ORIGINS` | 不设 | 额外允许连接 WebSocket 的网站（逗号分隔的完整地址）；默认只允许与请求 `Host` 或 `PUBLIC_BASE_URL` 同主机名的页面 |
| `HOST` | 不设（全部网卡） | 监听地址；配合 Nginx 可设 `127.0.0.1` |
| `REQUIRE_STRONG_SECRETS` | 不设 | 设 `1` 时启动校验 `SESSION_SECRET`/`ADMIN_SECRET`（≥32 字符）、`ADMIN_PASSWORD`（≥12 字符）及 PORT/HOST，不达标拒绝启动 |
| `SHUTDOWN_DRAIN_MS` | `1000` | 优雅停机排水等待（0–60000；非法回退 1000；收敛到 ≤ `SHUTDOWN_TIMEOUT_MS`-500，至少留 500ms 收尾） |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | 优雅停机总超时（50–300000；非法回退 10000）；超时/二次信号/`EXIT_ON_UNCAUGHT` 触发退出码 1 |
| `EXIT_ON_UNCAUGHT` | `0` | 默认 0：未捕获异常记日志并存活；设 `1`：触发优雅停机并退出 1 |
| `OPS_HEARTBEAT_MS` | `0` | 0 关闭；设为 1000–3600000 毫秒后周期性输出 info 心跳日志（内存/房间/WS/HTTP 计数）；非法回退 0 |
| `ITEMS_UPLOAD_DIR` | `public/uploads/items` | 道具/头像/BGM 上传素材目录（运行时数据，不在发布包内；容器/多实例请用持久卷） |
| `ITEMS_PACK_DIR` | `public/uploads/packs` | `.tdpack` 扩展包安装目录（运行时数据，不在发布包内；容器/多实例请用持久卷） |

## 部署

支持 PM2 / systemd / Docker / Nginx 反代，详见 `DEPLOY.md`。要点：

- **正式发布用新流程**（`docs/RELEASE.md` 有完整步骤）：
  ```bash
  npm run release:check    # 只读预检：版本/lock、运行时文件、静态资源引用、require 图、语法、bundle 可复现、引擎
  npm run release:pack     # 生成 release/tdshogi-2.2.0/（非破坏性；默认产物目录明确）
  npm run release:smoke    # 包哈希/清单/禁止内容校验 + 临时目录 npm ci --omit=dev 起服 + 探针 + 优雅停机 + 备份脚本 --list/备份
  ```
  产物带 `release-manifest.json`（逐文件 SHA-256、排除清单、引擎标记）与 `SHA256SUMS`。只包含运行时白名单
  （`package*.json` / `.npmrc` / `server.js` / `src/` / `public/` / `README.md` / `DEPLOY.md` /
  **`scripts/backup.js`**）。`scripts/backup.js` 是唯一随包的 scripts/ 文件：部署机 `npm ci --omit=dev`
  后可直接 `npm run backup` / `npm run backup -- --list`；其余开发/发布脚本不随包。
  **不含** `data/`、`public/uploads/`、`node_modules/`、`.env*`、`tests/`、`docs/`、其余 `scripts/`、`github-upload/` 等；
  打包/校验**绝不删除或覆盖** `github-upload/`、`TDshogi-upload/`、`data/`、`public/uploads/` 或用户文件。
  旧 `npm run pack` 只是历史 `github-upload/` 同步入口（会先清空上传区），**不要**再作为部署包来源。
- **单文件备份**：复制 `data/tdshogi.db` 即可还原全部数据（WAL 模式请用 `npm run backup` 的 `VACUUM INTO` 快照；
  `public/uploads/` 素材不在 SQLite 里，需连同 `data/` 一起备份）
- **WebSocket 需反代放行**：Nginx 要带 `Upgrade` / `Connection` 头
- **走反代必配 `TRUST_PROXY=1`**，并加 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
- **服务端任何改动都必须重启进程**，前端静态资源已设 `no-cache` 协商缓存
- **浏览器引擎资源**：`npm run sync-engine` 把 Fairy-Stockfish WASM 复制到 `public/engine/`（GPL-3.0；该目录已 gitignore）；
  `release:pack` 会把已有的 `public/engine/` 一并纳入（缺失时预检 warning，`--require-engine` 可升级为 error）；
  不使用引擎复盘时可不执行
- **健康探针**：`GET /healthz`（存活，始终 200 `{ok:true}`）与 `GET /readyz`（就绪，排水/启动中/降级 503）无鉴权、
  不受 `/api` 限流；管理员详情 `GET /api/admin/ops/health`（`x-admin-token`）。Nginx/LB 用 `/readyz` 判断是否接流量。
- **优雅停机**：SIGTERM/SIGINT（Windows 测试可用 IPC `{type:"shutdown"}`）→ 置 draining 并**立即**冻结计时器/关现有 WS(1001)
  （与排水并行）→ 在途请求收尾 → 落盘快照 → WAL checkpoint → exit 0；`SHUTDOWN_DRAIN_MS`/`SHUTDOWN_TIMEOUT_MS` 可调。
  systemd 的 `TimeoutStopSec` / Docker `docker stop -t` / PM2 `kill_timeout` 需大于 `SHUTDOWN_TIMEOUT_MS`（默认 10s）。

## REST API（主要）

| 路径 | 方法 | 说明 |
|---|---|---|
| `/healthz` | GET | 存活探针：始终 200 `{ok:true}`（无鉴权、`Cache-Control: no-store`；starting/draining 也为 200） |
| `/readyz` | GET | 就绪探针：就绪 200 `{ok:true,ready:true,state:"ready"}`；启动中/排水/降级 503 `{ok:false,ready:false,state:...}` + `Retry-After: 5` |
| `/api/admin/ops/health` | GET | 管理员运维详情（`x-admin-token` 或既有 `token`/`adminToken` 参数；无权限 403）：db/rooms/queue/mem/http/ws/fatal/logs/shutdown/version/pid/node/uptime/startedAt/state，不含密钥/路径/令牌 |
| `/api/home` `/api/lobby` | GET | 首页 / 大厅数据（含 version，排障可查进程版本） |
| `/api/features` | GET | 1.6–1.9 功能开关（公开；仅用于前端入口显隐，不代替鉴权） |
| `/api/puzzles/daily` `/api/puzzles/me` | GET | 每日诘将棋 / 连续打卡（`FEATURE_PUZZLES=1`） |
| `/api/puzzles/:id/attempt` | POST | 提交作答（服务端校验，不提前下发解法） |
| `/api/social/overview` | GET | 好友/关注/拉黑/约战总览（`FEATURE_SOCIAL=1`） |
| `/api/account/email` `/api/account/email/verify` | POST | 绑定邮箱 / 验证邮箱（`FEATURE_MAIL=1`） |
| `/api/account/password/{forgot,reset}` | POST | 忘记密码 / 重置密码（邮件令牌；重置后旧会话失效） |
| `/api/account/password/change` | POST | 登录态自助修改密码（旧令牌全部失效，返回新令牌） |
| `/api/account/logout-all` | POST | 退出所有设备（撤销该账号全部令牌） |
| `/api/social/friends/*` `/api/social/challenges*` | POST | 好友申请/处理、关注、拉黑、约战创建与响应 |
| `/api/notifications` | GET | 站内通知列表与未读数（`FEATURE_NOTIFICATIONS=1`，需账号令牌） |
| `/api/notifications/{read,read-all}` | POST | 标记单条 / 全部通知已读 |
| `/api/correspondence` | GET/POST | 异步长局列表 / 发起对局（`FEATURE_CORRESPONDENCE=1`） |
| `/api/correspondence/:id/{move,resign,draw-offer,abort}` | POST | 长局走子 / 认输 / 提和 / 两手内中止 |
| `/api/correspondence/:id/draw-respond` | POST | 同意或拒绝和棋 |
| `/api/leaderboard?category=` | GET | 分时制排行榜（overall / standard / ultra） |
| `/api/seasons` `/api/seasons/:id` | GET | 赛季列表 / 快照详情（`FEATURE_SEASONS=1`） |
| `/api/admin/seasons*` | GET/POST | 管理员创建/关闭赛季（关闭时发奖励） |
| `/api/admin/arenas` `/api/admin/arenas/:id/cancel` | GET/POST | 管理员查看/取消竞技场 |
| `/api/arenas` | GET/POST | 竞技场列表 / 创建（`FEATURE_ARENAS=1`；创建需 Lv.5） |
| `/api/arenas/:id` | GET | 竞技场详情（积分榜、最近轮次、我的排名） |
| `/api/arenas/:id/{join,leave,cancel}` | POST | 加入 / 退出 / 取消竞技场 |
| `/api/studies/openings?limit=` | GET | 开局统计（公开棋谱按战法 / 围玉标签聚合；`FEATURE_STUDIES=1`） |
| `/api/history?adminToken=` | GET | 全库棋谱（**仅管理员**，§Q7-1 收权；玩家查自己的棋谱走 `/api/profile?player=` 或 WS 检索） |
| `/api/gallery?q=&tag=&opening=&page=` | GET | 棋谱广场（公开棋谱列表；可按战法 / 围玉 `opening` 筛选） |
| `/api/records/:id/playback` `/review` | GET | 回放 / 完整复盘数据（公开谱免登录） |
| `/api/records/:id/export?fmt=kif\|csa` | GET | 导出（KIF 含手数评论） |
| `/api/records/:id/{bookmark,comment,variation}` | POST | 写标注（评论支持编辑/删除，公开谱仅管理员） |
| `/api/records/search` | GET | 棋谱检索（按手数/结果/开局）。⚠️ 非管理员必须带**自己的**账号令牌，否则 403（§Q7-1） |
| `/api/tournaments` | GET | 赛事列表（已过滤未审核/已拒/已取消） |
| `/api/profile?player=` | GET | 个人战绩与等级 |
| `/api/register` `/api/login` `/api/me` | POST/GET | 账号体系 |
| `/api/account/profile` | GET/POST | 本人资料（手机号私密/棋风） |
| `/api/player-card?id=` | GET | 选手信息卡（公开，不含手机号/IP） |
| `/api/admin/users[/:id]` | GET | 用户列表 / 详情（含登录 IP、封禁状态、登录记录） |
| `/api/admin/users/:id/{ban,unban,rename,reset-rating,reset-password,profile,elo}` | POST | 用户管理（全部写审计） |
| `/api/admin/users/:id` | DELETE | 删除账号（需确认） |
| `/api/admin/records/:id/{visibility,meta}` | POST | 棋谱公开设置与对局信息编辑 |
| `/api/admin/{overview,users,tournaments,audit,rooms,announcements,ipbans,reports}` | GET | 管理后台各 tab 的数据源（总览 / 用户 / 赛事 / 审计 / 在线对局 / 公告 / IP 封禁 / 举报） |
| `/api/admin/{announcements,ipbans}` `/api/admin/reports/:id` | POST | 公告增改下线、IP 封禁与解除、**举报处理（一次性）** |
| `/api/admin/{rooms/:id/close,kick}` | POST | 对局干预：强制结束 / 踢人 |
| `/api/admin/records/import` | POST | 导入 KIF |

## WebSocket 协议

连接：`ws://<host>/ws`，连接后的第一条消息发送 `{"type":"auth","data":{"guestId":"<游客 ID 或账号 token>","key":"<游客持有证明，可省略>"}}`；10 秒内未认证即断开。旧的 `?guest=&key=` 查询参数仍兼容；不要把凭证放进网址或子协议。

客户端消息：`create_room {timeControl?,isPrivate?,password?,handicap?}` `join_room {code}` `quick_match`
`cancel_match` `move {usi}` `resign`
`rematch` `leave` `chat {text}` `rename {name}` `set_avatar {avatar}` `report {targetId,category,detail?}`
`spectate {roomId}` `random_spectate`
`join_tournament_match` `create_tournament` `join_tournament` `admin_login {password}`
`request_state {roomId?}`；终局后 `demo_move {usi,index}` `demo_undo` `demo_claim` `demo_transfer`
`demo_reset` `demo_legal {index}` `demo_enter`。

⚠️ 新增客户端消息**必须同步 `src/messages.js` 的 `C2S`**：`tests/messages.test.js` 会比对
`protocol.js` 的 `case` 列表与 `C2S` 是否一致（这次加 `set_avatar` / `report` 就靠它拦住过一次）。

服务端消息：`hello` `matched` `room_created` `room_joined` `game_start` `state` `clock` `move_invalid`
`game_over` `spectator_update` `chat` `renamed` `avatar_updated`
`reported` `spectating`
`demo_state` `demo_init` `admin_logged_in` `error`。

⚠️ `hello` 里所有"**可选值清单**"一律由服务端下发，前端**不抄第二份**：
`avatars`（当前可用的头像字形：免费头像商品 ∪ 已拥有头像道具）、`reportCategories`（举报类别）、
`handicaps`（手合割）、`privileges`（等级特权门槛 `{need, ok}`），另带本人 `avatar` / `level`。
`avatar` 默认是 `null`（前端回退名字首字）；头像素材与商品都在后台「商城」维护。
源头各一处：`src/items/index.js`（头像选项）/ `src/reports.js` / `src/handicap.js` / `src/ratings.js`。
—— 新增一个举报类别或一种手合割，只改服务端那张表，前端自动跟上。

## 棋谱格式

严格遵循日本标准（KIF 2.0 / CSA V2.2），每手记录耗时，KIF 额外导出手数评论（`*` 注释行）：

```
#KIF version=2.0 encoding=UTF-8
開始日時：2026/09/07 19:20
場所：天锻将棋道场
持ち時間：10分
手合割：平手
先手：Sente
後手：Gote
手数----指手---------消費時間--
1   ７六歩(77)   (0:3/0:0:3)
*opening note
2   ３四歩(33)   (0:5/0:0:8)
まで2手でSenteの勝ち
```

## 数据存储

单一 SQLite 库 `data/tdshogi.db`（WAL 模式，`storage.js` 提供 kv 兼容层）：

- `kv`：评级 / 账号 / 赛事 / 公告 / 会话（`sessions/<id>.json`，含头像）/ 举报（`reports.json`）/
  管理配置 / 事件日志（`events/<ts>-<rand>`）
- `records`：每局棋谱。`data` 列存完整 JSON（局面、走法、耗时、书签/评论/变着、可见性与展示 meta），
  另有**标量摘要列**（playerB/playerW/nameB/nameW/result/moveCount/opening/pub/…）+ 索引——
  列表与检索只读摘要列、不解析整谱（老库首次启动自动补列与回填）
- `gamesnapshots`：进行中对局快照，重启自动恢复未完成对局

首次启动会把旧版 JSON 迁移入库并改名 `.bak`。

## 开发与测试

> ⚠️ **本节这些命令只在「开发仓库」里可用**：正式发布包（`release/tdshogi-<version>/`）与旧上传区
> 都按**运行时白名单**打包，**不含** `tests/`、`docs/`、eslint 配置与 devDependencies；scripts/ 下
> 只带部署机备份用的 `scripts/backup.js`（因此发布包内 `npm run backup` 可用，但 `npm run release:*`、
> `npm run pack`、`npm run e2e` 等开发/发布命令不可用）。
> 在发布包里跑 `npm test` 会得到 **"0 个测试通过"的假绿**（没有测试文件也算成功）、`npm run lint` 直接报错。
> 要跑这些请回到开发仓库（2026-09-21 审查 P2-5）。

- **单元测试**：`npm test`（`tests/*.test.js`，Node 内置 `node --test`，纯函数不需起服）。
  覆盖棋种映射、FreeBoard 模型变换与视角切换、坐标换算、初始盘面（含駒落ち各手合割 SFEN）、
  `game.js` 规则引擎（含"候选着法必被接受"不变量）、对局房间/棋钟/重连/快照、赛事状态机与权限、
  瑞士制/循环赛、等级与评级、举报/隐私/限流、多语言词典自检（含"翻译必须收敛"回归）、
  i18n 提取器、设置/音效/BGM 音频链路、棋谱与复盘、发布质量门禁（`tests/release-pro.test.js`：
  临时副本验证预检/非破坏打包/校验/拒绝覆盖）等。以 `npm test` 实际输出为准。
- **静态检查**：`npm run lint`（eslint；`no-undef` 正是"路由层漏 require 导致接口 500"那类事故的克星）
  与 `npm run typecheck`（`tsc -p jsconfig.json --noEmit`）
- **多语言**：`npm run i18n` 报告**还有哪些界面文案没有词条**（`--locale=ja` 看日语，
  `--js` 连提示语一起报）。词典在 `public/js/i18n.js`，**以中文原文为键**；
  导航右上角的 `中/EN/JA` 按钮点一下轮换一种语言。
  既有 en / ja 玩家页面覆盖情况见 `npm run i18n` 报告与 `docs/PLAN.md` §Z5 / §Z7（`admin.html` 刻意不翻）
- **CI**：`.github/workflows/ci.yml` —— `static-and-unit`（全量 JS 语法检查 + lint + typecheck + 单测）、
  `e2e`（隔离实例跑完整套）、`release`（`sync-engine` → 只读预检 `release:check` → 临时目录
  `release:pack` → `release:verify --smoke` 包校验 + 生产冒烟）
- **e2e 回归**：`npm run e2e` —— **自动起隔离实例**（临时 `DATA_DIR` + `ADMIN_PASSWORD=admin123`）
  后跑完整套，末尾汇总并停服（脚本/断言数量以实际输出为准）。
  ⚠️ 其中 2 个脚本**自带服务器**（`e2e-snapshot.js` 重启进程验快照、`e2e-freeboard.js` 起 demo 服），
  会与本实例抢端口，需单独跑。
  ⚠️ 别手搓"先起服再 `node scripts/e2e-xxx.js`"：**漏掉 `ADMIN_PASSWORD` 就会卡在
  "Admin 等待 admin_logged_in 超时"**，看起来像代码坏了——这正是把前提固化成一键入口的原因。
- **文档**：`docs/RELEASE.md`（**发布流程：预检/打包/校验/生产冒烟/回滚**）/ `docs/UPGRADE-PLAN.md`
  （2026-10 升级改造计划）/ `docs/PLAN.md`（历史设计与踩坑）/
  `docs/ARCHITECTURE.md`（架构）/ `docs/UI-PAGES.md`（页面地图）/
  `docs/HANDOFF.md`（**尚未完成、需外部协助的困难任务清单**，含验收标准、已知坑与分工建议）

## 限制与扩展方向

限制：无 AI 对战、赛事暂无联赛/团体赛（单败淘汰 / 瑞士制 / 循环赛 / Arena-lite 已有）、游客 id 无密码保护
（拿到 id 即可顶替该身份，所以别把自己的链接外传）。

多语言的已知残留：切换语言后，**已经渲染出来的日期文本**会保留切换前的格式 ——
它们是普通字符串、不在词典里，要等该列表下次刷新（多数列表有轮询，会自愈）或刷新页面。

方向：接入 USI 引擎（人机对战）、联赛 / 团体赛、内容运营（棋谱广场栏目化）、赛事自动化。
（棋谱越权治理与接口速率限制已于 2026-09 完成，见 `docs/PLAN.md` §Q7；
駒落ち让子与多语言已于 2026-09-20 完成，见 §Z）

## License

MIT（见 `LICENSE`）。`public/engine/` 内的 Fairy-Stockfish 单独按 GPL-3.0 授权，见 `public/engine/README.md`。
