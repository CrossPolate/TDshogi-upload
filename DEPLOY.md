# TDShogi 部署说明

> 本轮版本：**v2.2.0**（示例产物目录 `release/tdshogi-2.2.0/`；版本以 `package.json` 为准）。
> 发布流程总览见 `docs/RELEASE.md`。

本平台是**单进程 Node.js 常驻服务**（Express REST + ws WebSocket 同端口），依赖：
- 常驻进程（对局状态、WebSocket 长连接、棋钟 tick）
- 可写文件系统（`data/` 目录落盘棋谱、会话、评级；`public/uploads/` 落盘管理员上传素材）
- Node.js 22.12+ 运行时（better-sqlite3 v13 硬性要求，npm install 会因 engines 不符直接报错）

> ⚠️ 因此它**不是纯静态站**，部署目标必须是能运行 Node.js 常驻进程的服务器（云主机 / VPS / Docker / PaaS）。

---

## 一、发布与部署包（推荐流程）

> 正式发布统一使用 **`npm run release:pack`**：在独立产物目录生成可部署包，**非破坏性**。
> 不要再用旧的 `npm run pack` 作为部署包来源——它会**先清空再重写** `github-upload/`（旧上传区），
> 而且不会生成 `release/tdshogi-<version>/` 与发布清单。`github-upload/` 仅作为历史上传区保留。

### 1.1 生成发布包（开发仓库 / CI）

```bash
# 0) 首次或改了 public/js 源脚本后：只重建 SPA bundle（只写 public/js/app.bundle.js，不动上传区/数据）
npm run pack -- app

# 1) 发布预检（只读，不写任何文件；不写 public/js、不写 release/、不触碰 github-upload/ 与 data/）
npm run release:check
#    需要本地分析引擎时先同步引擎（只写 public/engine/，gitignore 生成物）：
#    npm run sync-engine
#    可选：npm run release:check -- --require-engine   （引擎不完整直接失败）

# 2) 生成发布包（默认 release/tdshogi-2.2.0/；可 --out 指定目录）
npm run release:pack

# 3) 校验 + 本地生产冒烟（系统临时目录内 npm ci --omit=dev → 起服 → 探针 → 优雅停机 →
#    对临时库执行 scripts/backup.js --list / 备份 / 再 --list；不动真实数据）
npm run release:smoke
#    仅做包完整性校验（不装依赖不起服）：npm run release:verify
```

`release:pack` 的保证：
- 只收**白名单运行时文件**，`data/`、`public/uploads/`、`node_modules/`、`.env*`、密钥、数据库/日志、
  `tests/`/`docs/`/`tools/`、`github-upload/`、`TDshogi-upload/`、`release/` 等一律不进包；
- **`scripts/` 下仅 `scripts/backup.js` 随包**（部署机 `npm run backup` 用），其余开发/发布脚本不进包；
- **绝不删除/覆盖** `github-upload/`、`TDshogi-upload/`、`data/`、`public/uploads/`、`public/js/` 或 `release/` 下用户文件；
- `.npmrc` 只复制公共配置（`ignore-scripts=true` 等）；若含 `_authToken`/`_auth`/`password`/`token`/私有 `registry`
  等认证或私有配置，`release:check`/`release:pack` 直接拒绝、不生成产物（`release:verify` 也会拒绝被塞入凭据的 `.npmrc`）；
- 先完整预检 → 隐藏 stage 生成并自检 → 原子换入；预检不过不产生任何产物；
- 目标目录已存在时，仅允许替换本工具生成且带合法 `release-manifest.json` 的旧产物（或空目录），否则拒绝覆盖；
- 根内只允许写到 `release/<发布包名>/`；拒绝根目录、祖先目录、受保护目录、仓库兄弟上传区。

**产物目录（默认 `release/tdshogi-2.2.0/`）**：

```
release/tdshogi-2.2.0/
├── package.json          # 依赖声明与 npm start 脚本（版本 2.2.0）
├── package-lock.json     # 锁定依赖版本（npm ci 可复现）
├── .npmrc                # ignore-scripts=true（better-sqlite3 走预编译，无需 C++ 工具链）
├── server.js             # 服务端入口
├── scripts/backup.js     # 唯一随包的 scripts/：部署机 npm run backup / -- --list / -- --keep=N
├── src/                  # 全部服务端模块（含 http/routes、rooms/、protocol/、items/、tournaments/ 等子目录）
├── public/               # 全部前端静态资源
│   ├── app.html / offline.html / sw.js / analysis-worker.js / manifest.webmanifest / favicon.svg
│   ├── css/              # style.css、motion.css、theme-pro.css、layout-pro.css、board.css、review.css、dojo.css
│   ├── js/               # SPA 源脚本 + app.bundle.js（入口唯一 script）
│   ├── img/              # dojo.svg、evening.webp、kaya.webp 等
│   ├── icons/ pieces/ sound/ music/
│   └── engine/           # 可选：Fairy-Stockfish WASM（npm run sync-engine 后才会包含）
├── README.md / DEPLOY.md
├── release-manifest.json # 版本、构建时间、git 提交/脏状态、逐文件 SHA-256、排除清单、引擎标记
└── SHA256SUMS            # 可用 sha256sum -c 校验（含 manifest）
```

**不进发布包**：`data/`（数据库/会话/备份）、`public/uploads/`（管理员上传素材）、`node_modules/`、`.env*`、
`*.pem`、`*.key`、`*.db`、`*.sqlite*`、`*.log`、`tests/`、`docs/`、`tools/`、`agents/`、`.github/`、
`github-upload/`、`TDshogi-upload/`、`release/`、`dist/`，以及**除 `scripts/backup.js` 外的全部 `scripts/`**
（`pack.js`、`release*.js`、`e2e-*.js`、`sync-engine.js`、`lib/` 等）。详见 `release-manifest.json` 的 `excluded`。

> **部署机可用的 npm 命令**：发布包内含 `package.json`、`package-lock.json`、`.npmrc`、`server.js`、`src/`、
> `public/` 与 `scripts/backup.js`。在部署目录 `npm ci --omit=dev` 后：
> `npm start`（起服）、`npm run backup` / `npm run backup -- --list` / `npm run backup -- --keep=30`（备份）可用；
> `npm run release:*`、`npm run pack`、`npm run e2e`、`npm test`、`npm run lint` 等发布/开发命令**不可用**（脚本不随包）。

**校验发布包（二选一或都做）**：

```bash
# 只读校验：哈希/清单/版本/静态资源引用/包内 bundle 自洽/禁止内容/引擎标记
npm run release:verify
#    指定目录（如 CI 临时目录）：npm run release:verify -- --dir <目录>

# 本地生产冒烟：系统临时目录 npm ci --omit=dev → 随机端口 + 临时 DATA_DIR + 强密钥起服 →
#   /healthz、/readyz、/api/home、SPA 外壳、bundle/静态资源/引擎哈希 → 优雅停机 →
#   在临时 DATA_DIR 上执行 scripts/backup.js --list / 实际备份 / 再 --list（不碰真实数据）→ 清理
npm run release:smoke
```

也可以手工校验哈希：

```bash
cd release/tdshogi-2.2.0
sha256sum -c SHA256SUMS          # Linux
# Windows PowerShell：逐个比对 SHA256SUMS 中的哈希（Get-FileHash -Algorithm SHA256）
```

### 1.2 部署前备份（已有环境**务必**执行）

```bash
# 在部署机（或真实数据所在环境）执行，备份 <DATA_DIR>/tdshogi.db（VACUUM INTO 一致性快照）
# 发布包已包含 scripts/backup.js；部署机 npm ci --omit=dev 后即可直接运行（见 1.3）
npm run backup
npm run backup -- --list
```

> `public/uploads/`（或 `ITEMS_UPLOAD_DIR` 指向的目录）与 `ITEMS_PACK_DIR` 不在 SQLite 里，
> 升级/迁移时请连同 `<DATA_DIR>` 一起另行备份（见「四、备份与恢复」）。

### 1.3 上传并部署到服务器（Linux 示例）

```bash
# 1) 上传发布包内容到部署目录（如 /opt/tdshogi）
#    ⚠️ 不要用 rsync --delete：会删掉服务器上的 data/ 与 public/uploads/（它们不在发布包里）
rsync -av release/tdshogi-2.2.0/ user@server:/opt/tdshogi/

# 2) 服务器上安装生产依赖（.npmrc 的 ignore-scripts=true 避免 node-gyp 编译）
cd /opt/tdshogi
npm ci --omit=dev

# 2.5 验证依赖健康（应输出 sqlite OK）
node -e "const db=require('better-sqlite3')(':memory:');db.exec('create table t(a)');console.log('sqlite OK')"

# 3) 配置环境变量（生产建议用 systemd EnvironmentFile / PM2 ecosystem，不要把密钥写进仓库）
export PORT=3000
export HOST=127.0.0.1                  # 走 Nginx 反代时只监听本机；不设=全部网卡
export DATA_DIR=/var/lib/tdshogi        # 持久数据目录（默认 ./data）
export REQUIRE_STRONG_SECRETS=1         # 推荐：缺失/过弱密钥直接拒绝启动（见下）
export ADMIN_PASSWORD='至少12位的强密码'
export ADMIN_SECRET='至少32字符随机长串'
export SESSION_SECRET='至少32字符随机长串'
export TRUST_PROXY=1                    # 走 Nginx 反代时必配（1 层），否则记录到的 IP 是 127.0.0.1
export PUBLIC_BASE_URL=https://shogi.example.com   # 邮件内链接的站点根地址
# export ADMIN_ENTRY_KEY='随机长串'      # 可选：隐藏管理后台入口（/admin.html?k=<key>）
export LOG_LEVEL=info                   # debug|info|warn|error（默认 info）
export LOG_FORMAT=text                  # text|json（默认 text；接入日志系统时可设 json）

# 4) 启动（systemd/PM2/Docker 见下）
npm start
```

**生产强配置（`REQUIRE_STRONG_SECRETS=1`）**：
- 校验 `SESSION_SECRET`、`ADMIN_SECRET`（≥32 字符）与 `ADMIN_PASSWORD`（≥12 字符）；不达标直接退出（exit 1），不带弱配置对外服务；
- 同时校验非法 `PORT` / `HOST`（**即使未开强配置**，非法 PORT/HOST 也会在配置预检阶段退出 1）；`NODE_ENV=production` 但未开启强配置时只写 warning（不强制退出）；
- 不开启时保持旧行为：未配置的密钥/口令首启随机生成并持久化（口令打印一次，见 README 环境变量表）。
- **启动失败一律退出 1、不带病存活**：PORT/HOST 非法、数据目录/DB 初始化失败、监听失败（如端口被占用）都会明确记日志后退出 1，不会宣称就绪。

**部署后核验**：

```bash
curl -fsS http://127.0.0.1:3000/healthz     # 200 {"ok":true}（存活；starting/draining 也为 200）
curl -fsS http://127.0.0.1:3000/readyz      # 200 {"ok":true,"ready":true,"state":"ready"}（就绪）
curl -fsS http://127.0.0.1:3000/api/home | head -c 300   # 返回 version 应为 2.2.0
```

- `GET /healthz`：**存活探针**，始终 200 `{ok:true}`，`Cache-Control: no-store`；适合作为进程存活检查（不要因它 200 就认为可接流量）。
- `GET /readyz`：**就绪探针**，就绪 200 `{ok:true,ready:true,state:"ready"}`；启动中/排水停机中/DB 降级为
  503 `{ok:false,ready:false,state:"starting"|"draining"|"degraded"}`，带 `Cache-Control: no-store` 与 `Retry-After: 5`。
  负载均衡 / 滚动升级请用 `/readyz` 判断是否接流量。两者均无需登录、不受 `/api` 限流。
- 管理员详情：`GET /api/admin/ops/health`，需管理员令牌（`x-admin-token` 或既有 checkAdmin 支持的 token 参数）；
  无权限返回 403 `{error:"无管理员权限"}`。响应含 db/rooms/queue/mem/http/ws/fatal/logs/shutdown/version/pid/node/uptime/startedAt/state/ok/ready，
  不含密钥/路径/令牌；停机排水窗口内仍可访问，便于排障（业务接口排水期间返回 503 + `Retry-After: 5`）。

**管理后台入口（普通用户不可见）：**

- 导航栏的 🛡️ 入口**仅在本机已登录过管理员时显示**（token 存于该浏览器的 localStorage），
  普通用户任何页面都看不到入口。
- 管理员自己直接访问 `/admin.html` 即可进入登录页。
- 更隐蔽：设置 `ADMIN_ENTRY_KEY` 后，访问 `/admin.html` 必须带 `?k=<ADMIN_ENTRY_KEY>`
  （如 `https://站点/admin.html?k=你的key`），否则返回 404——连后台存在都不暴露。
  该 key 只用于"找到页面"，登录仍需管理密码（服务端 `admin.verify` 鉴权不变）。

**用 PM2 保持常驻：**

```bash
npm install -g pm2
# 停机时 PM2 发送 SIGINT/SIGTERM；kill_timeout 需大于 SHUTDOWN_TIMEOUT_MS（默认 10s）
pm2 start server.js --name tdshogi --kill-timeout 15000 --env production
pm2 save && pm2 startup
```

> 生产环境请在 PM2 ecosystem 配置里设置 `REQUIRE_STRONG_SECRETS=1` 与各项密钥，
> 不要把密钥写进仓库或命令行历史。滚动升级时先看 `/readyz`，再切流量。

**用 systemd（推荐，Linux 服务器）：**

```ini
# /etc/systemd/system/tdshogi.service
[Unit]
Description=TDShogi shogi server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/tdshogi
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=3000
Environment=DATA_DIR=/var/lib/tdshogi
Environment=REQUIRE_STRONG_SECRETS=1
Environment=ADMIN_PASSWORD=请替换为至少12位强密码
Environment=ADMIN_SECRET=请替换为至少32字符随机长串
Environment=SESSION_SECRET=请替换为至少32字符随机长串
Environment=TRUST_PROXY=1
Environment=PUBLIC_BASE_URL=https://shogi.example.com
ExecStart=/usr/bin/node server.js
# 收到 SIGTERM 后：draining（/readyz 503）并立即冻结计时器/关现有 WS(1001)（与排水并行）→
# 等 SHUTDOWN_DRAIN_MS → server.close 等在途请求 → 落盘快照 → WAL checkpoint → exit 0。
# systemd 默认发 SIGTERM，无需额外 ExecStop。
KillSignal=SIGTERM
# 必须大于 SHUTDOWN_TIMEOUT_MS（默认 10s），给优雅停机留足时间
TimeoutStopSec=20
Restart=on-failure
RestartSec=2
User=www-data

[Install]
WantedBy=multi-user.target
```

> 停机时**不会因停机本身把进行中的对局判负**：信号到达即冻结房间计时器并立即以 WS close code 1001
>（reason `server shutting down`）关闭现有连接，**与排水窗口并行**；同时把 PLAYING/WAITING 快照落盘。
> 重启后未完成对局由快照恢复，客户端需用原身份重连（`hello.reconnect` + `request_state`）；恢复时会按 `clockAt`
> 补扣停机耗时，若已超时则在恢复时结算。`SHUTDOWN_TIMEOUT_MS` 内未收尾完整会强制退出（exit 1），
> 第二次信号也立即退出（exit 1）——systemd 的 `Restart=on-failure` 会拉起新进程，数据恢复依赖快照与 WAL。
> 如停机时希望**不**自动重启（例如升级切换），先 `systemctl stop tdshogi` 再换包。

**用 Docker（可选）：**

```dockerfile
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev
COPY server.js README.md DEPLOY.md ./
COPY scripts/backup.js ./scripts/backup.js
COPY src ./src
COPY public ./public
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data
EXPOSE 3000
VOLUME ["/data", "/app/public/uploads"]
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:3000/readyz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "server.js"]
```

```bash
docker build -t tdshogi:2.2.0 .
docker run -d --name tdshogi -p 3000:3000 \
  -v tdshogi-data:/data -v tdshogi-uploads:/app/public/uploads \
  -e REQUIRE_STRONG_SECRETS=1 \
  -e ADMIN_PASSWORD='至少12位强密码' \
  -e ADMIN_SECRET='至少32字符随机长串' \
  -e SESSION_SECRET='至少32字符随机长串' \
  tdshogi:2.2.0
# 如构建上下文用发布包目录：docker build -t tdshogi:2.2.0 ./release/tdshogi-2.2.0
```

> 容器里**必须**同时持久化 `/data`（`DATA_DIR`）与 `/app/public/uploads`（管理员上传素材；若设了
> `ITEMS_UPLOAD_DIR` 则挂载对应目录）。只挂 `/data` 会让头像/BGM 等素材随容器销毁丢失。
> `docker stop` 默认发 SIGTERM 并等 10s；请加 `-t 20`（大于 `SHUTDOWN_TIMEOUT_MS`）让优雅停机完成：
> `docker stop -t 20 tdshogi`。

**Nginx 反代（WebSocket 必须）：**

```nginx
server {
    listen 80;
    server_name shogi.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;      # WebSocket 升级
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;  # 配合 TRUST_PROXY=1
        proxy_read_timeout 86400;
    }
    # 可选：健康探针只给本机/监控访问；/healthz 存活、/readyz 就绪（排水时 503，别缓存）
    location = /healthz { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host; access_log off; }
    location = /readyz  { proxy_pass http://127.0.0.1:3000; proxy_set_header Host $host; access_log off; }
}
```

> 反代与负载均衡：**存活检查用 `/healthz`，接流量用 `/readyz`**；不要把 `/readyz` 的 503 当成进程挂了而重启。
> 优雅停机排水期间 `/readyz` 返回 503，LB 摘流后再完成收尾。

**旧上传区（`github-upload/`）说明**：
- `github-upload/` 是历史流程 `npm run pack` 的同步目标（会先清空再重写），**不参与正式发布**；
- `release:pack` / `release:verify` / `release:smoke` **只读/只写 `release/` 或 --out 指定目录**，绝不触碰 `github-upload/` 与 `TDshogi-upload/`；
- 仓库里的旧 `github-upload/` 仅供对照/兼容，部署请始终使用 `release/tdshogi-2.2.0/`。

### 1.4 运维相关环境变量（本版新增/补充）

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | 不设（全部网卡） | 监听地址；配合 Nginx 可设 `127.0.0.1`；非法值启动自检报错 |
| `PORT` | `3000` | 监听端口；校验必须是 0–65535 整数；`PORT=0` 取随机端口（测试用） |
| `SHUTDOWN_DRAIN_MS` | `1000` | 优雅停机排水等待（0–60000；非法回退 1000；收敛到 ≤ `SHUTDOWN_TIMEOUT_MS`-500，至少留 500ms 给 WS/快照/checkpoint 收尾） |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | 优雅停机总超时（50–300000；非法回退 10000）；超时/二次信号/未捕获异常（`EXIT_ON_UNCAUGHT=1`）退出码 1 |
| `EXIT_ON_UNCAUGHT` | `0` | 默认 0：未捕获异常记日志并存活（旧行为）；设 `1`：触发优雅停机并退出 1 |
| `OPS_HEARTBEAT_MS` | `0` | 0 关闭；设为 1000–3600000 毫秒后周期性输出 info 心跳日志（ctx='ops'，内存/房间/WS/HTTP 计数）；非法回退 0 |
| `REQUIRE_STRONG_SECRETS` | 不设 | `1` 时启动校验强密钥/口令与 PORT/HOST；不达标拒绝启动（见 1.3） |
| `ITEMS_UPLOAD_DIR` | `public/uploads/items` | 道具/头像/BGM 上传素材目录；容器/多实例部署请指向持久卷（默认已在 `public/uploads/` 下） |
| `ITEMS_PACK_DIR` | `public/uploads/packs` | `.tdpack` 扩展包安装目录；容器/多实例部署请指向持久卷（默认已在 `public/uploads/` 下） |

> 其余环境变量（`DATA_DIR`、`ADMIN_*`、`SESSION_SECRET`、`TRUST_PROXY`、`FEATURE_*`、SMTP 等）见 README「环境变量」。

**优雅停机顺序（SIGTERM / SIGINT / Windows IPC `'shutdown'` 或 `{type:"shutdown"}`；父进程 IPC 断开也触发）**：
1. 置 draining：`/readyz` → 503、`/healthz` 仍 200；拒绝新 WS 握手（HTTP 503 + `Retry-After: 5`）；新业务 HTTP 返回 503 +
   `Retry-After: 5`（只读 `GET/HEAD /api/admin/ops/health` 仍可访问，`/api` 其它请求 503）；
   **同时立即冻结房间计时器**（棋钟/断线宽限/等待销毁/周期快照/匹配扫描），并向现有 WS 发 close code 1001
   （reason `server shutting down`）——**现有 WS 关闭与排水窗口并行，不是等排水结束才关**；
2. 等待 `SHUTDOWN_DRAIN_MS`（给 LB/探针看到 `/readyz` 503 并摘流的时间）；
3. `server.close` 停止接新 HTTP，等在途 HTTP 请求完成（上限为总预算前 300ms）；
4. 再清房间计时器 → `_snapshotAll()` 将 PLAYING/WAITING 快照落盘（**停机本身不判负**）；
5. `storage.checkpointWal()`（WAL TRUNCATE）；记录「优雅停机完成（退出码 0）」与耗时；**exit 0**。

> 自动/手动备份行为不变；停机只做 WAL checkpoint，不额外触发备份。升级前仍请 `npm run backup`。
> 退出码：正常优雅停机 0；超时（总预算或等 HTTP 超时）/二次信号/`EXIT_ON_UNCAUGHT=1` 触发/停机流程异常 → 尽力快照+checkpoint 后退出 1；
> 监听失败、配置/强配置校验失败 → 退出 1。重启后恢复快照时会按 `clockAt` 补扣停机耗时，若已超时会在恢复时结算。

---

## 二、能否用 EdgeOne Pages 部署？

**结论：当前架构（单进程常驻 Node + WebSocket + 文件落盘）不能直接部署在 EdgeOne Pages 上。**

原因如下：

| 需求 | TDShogi 需要 | EdgeOne Pages 提供 |
|------|-------------|---------------------|
| 常驻进程 | 服务端维护对局状态机、棋钟 tick、WebSocket 长连接 | **Serverless/边缘函数，按请求触发，无常驻进程** |
| WebSocket | 实时对局双向推送（ws 库） | 边缘函数不支持自建 WebSocket 长连接推送（EdgeOne 的 WebSocket 是**反向代理加速**给源站，不托管运行） |
| 持久文件系统 | `data/` 落盘棋谱/会话/评级 | 函数运行环境**临时/只读**，无持久文件写入（需配合外部存储） |
| 规则引擎 | shogi.js 服务端权威判定 | 无 Node 长驻运行时 |

**能部署的部分：**
- `public/` 静态资源（HTML/CSS/JS/图片）可发布到 EdgeOne Pages 作为**静态站点**，但没有后端则无法对局、登录、存棋谱。

**如果一定要上 EdgeOne，需要重构：**
1. 把规则引擎 + 对局状态迁移到**云函数**（按走子请求触发）
2. 对局状态存**内存共享 / Redis / EdgeOne KV**
3. WebSocket 改为**长轮询 / SSE / EdgeOne 专属通道**
4. 棋谱存对象存储或数据库
> 这是一个较大改造，**建议先上传统 Node 服务器**跑通，后续如需弹性可再演进。

---

## 三、推荐的部署目标（按成本/复杂度排序）

1. **云服务器 VPS**（腾讯云轻量 / 阿里云 ECS）— 最简单，`release:pack` 上传 + `npm ci --omit=dev && npm start`，配合 PM2/systemd
2. **宝塔面板**（国内方便）— 上传发布包 + Node 项目管理器
3. **Docker**（任一云主机 / 容器平台）— 可移植
4. **PaaS 平台**（Railway / Render / Fly.io）— 支持常驻 Node + WebSocket + 持久卷，`DATA_DIR` 指到挂载卷，`public/uploads` 也需持久卷

---

## 四、备份与恢复

全部数据（账号 / 游客会话 / 棋谱 / 等级分 / 赛事 / 公告 / 审计日志）都在**一个 SQLite 文件**
`<DATA_DIR>/tdshogi.db` 里。**磁盘坏了就全没了**，所以备份不是可选项。

### 4.1 自动备份（已内置，无需配置）

服务启动时自动开启每日备份（`src/backup.js`）：

- **时机**：启动时补一次（当天没备过才备，**反复重启不会重复备份**）+ 之后每 6 小时检查一次
- **位置**：`<DATA_DIR>/backups/tdshogi-YYYYMMDD-HHMMSS.db`（默认 `data/backups/`）
- **保留**：最近 14 份；另有 2GB 总量上限兜底（棋谱涨大后不会撑爆磁盘）
- **每次备份都做 `PRAGMA integrity_check`**，校验不通过的**当场删除**——
  宁可没有备份，也不要留一个坏文件让人以为安全
- 失败只写日志，**绝不影响对局服务**

> 为什么用 `VACUUM INTO` 而不是复制 `.db` 文件：数据库是 WAL 模式，数据分散在
> `.db` / `.db-wal` / `.db-shm` 三个文件里，运行中直接拷贝很可能拿到**不一致的中间状态**
> （WAL 里的新数据还没并进主库）。`VACUUM INTO` 走一次读事务取**一致性快照**，
> 服务运行中也能安全备份，且不阻塞正在进行的对局。
> （实测印证：本机源库文件 80KB，备份出来 100KB——多出的正是 WAL 里未合并的数据。）

### 4.2 手动备份（升级 / 改数据结构前**务必执行**）

```bash
npm run backup                  # 备份一次
npm run backup -- --list        # 查看已有备份
npm run backup -- --keep=30     # 本次备份后保留 30 份
```

> ⚠️ 后台商城上传的头像 / BGM 等素材在 `public/uploads/`（或 `ITEMS_UPLOAD_DIR` 指向的目录，默认已被 gitignore），
> **不在 SQLite 里**。迁移服务器或做完整备份时，请把该目录（以及 `ITEMS_PACK_DIR` 如自定义）与 `<DATA_DIR>` 一起打包。
> 发布包**不包含** `data/` 与 `public/uploads/`，上传新包不会覆盖它们；升级前只需确保已备份。

### 4.3 恢复步骤（**照顺序做，尤其第 3 步**）

```bash
# 1. 停服务（PM2 / systemd / docker stop -t 20）
pm2 stop tdshogi

# 2. 把当前库再留一份（万一是误操作，还能回来）
mv /var/lib/tdshogi/tdshogi.db /var/lib/tdshogi/tdshogi.db.broken

# 3. ⚠️ 必须同时删掉 -wal / -shm —— 它们属于"上一条"数据库，
#    留着会让新库读到不一致的旧事务日志
rm -f /var/lib/tdshogi/tdshogi.db-wal /var/lib/tdshogi/tdshogi.db-shm

# 4. 用备份覆盖（备份是"紧凑单文件"，不需要 -wal/-shm）
cp /var/lib/tdshogi/backups/tdshogi-20260910-212104.db /var/lib/tdshogi/tdshogi.db

# 5. 启动
pm2 start tdshogi
```

**恢复后自检**：首页「最新战报」有数据 → 随便进一局复盘 → 管理员后台用户列表正常；`curl /healthz`、`/readyz` 正常。
若用 `sqlite3` 命令行，可先 `PRAGMA integrity_check;`（应返回 `ok`）。

### 4.4 两个容易漏的点

- **`DATA_DIR` 自定义时备份目录跟着走**（`<DATA_DIR>/backups`）。别只在 `/app/data` 挂了卷、
  却把 `DATA_DIR` 指向容器内的非持久目录——那样**库和备份都会随容器销毁一起消失**。
- **备份与库在同一块磁盘上，防不了整盘损坏**。重要数据请定期把 `backups/` 里最新那份
  同步到异地（对象存储 / 另一台机器）。

---

## 五、日志与排障

服务端日志统一走 `src/logger.js`。本版新增：JSON 日志带 `pid`；结构化字段里的
`password` / `secret` / `token` / `authorization` / `cookie` / `key` 等敏感键统一脱敏为 `[REDACTED]`；
启动就绪、收到信号、WS/房间/HTTP 收尾、WAL checkpoint、停机耗时与退出码都有结构化事件。

**默认格式**（text，带时间戳与级别）：

```
20:41:42.123 INFO  [rooms] 房间 abc123 (XYZ789) 销毁 (leave) roomId=abc123 reason=leave
20:41:45.900 ERROR [storage] 写入 kv 失败 err="磁盘满了"
    at Storage.write (/opt/tdshogi/src/storage.js:191:9)
```

**环境变量**：

| 变量 | 取值 | 用途 |
|---|---|---|
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error`（默认 `info`） | 排障时临时调 `debug` 看细节；非法值 warning 并回落默认 |
| `LOG_FORMAT` | `text`（默认）/ `json` | `json` 时每行一个 JSON 对象（含 `pid`），便于交给日志系统或结构化检索；非法值 warning 并回落默认 |
| `OPS_HEARTBEAT_MS` | 毫秒，默认 `0`（关闭）；允许 0 或 1000–3600000 | 开启后周期性 info 心跳（ctx='ops'，内存/房间/WS/HTTP 计数）；非法回退 0 |

**告警分流**：`warn` / `error` 写 **stderr**，`debug` / `info` 写 **stdout**。所以推荐这样收集：

```bash
npm start > srv.log 2> srv.err      # srv.err 里只有告警与异常，一眼可见
```

**健康探针与运维详情**：

| 端点 | 鉴权 | 用途 |
|---|---|---|
| `GET /healthz` | 无 | 存活探针：始终 200 `{ok:true}`（含 starting/draining），`no-store` |
| `GET /readyz` | 无 | 就绪探针：200 ready / 503 starting·draining·degraded（带 `Retry-After: 5`），`no-store` |
| `GET /api/admin/ops/health` | 管理员令牌（`x-admin-token` 或既有 `token`/`adminToken` 参数） | 详细运行态（db/rooms/queue/mem/http/ws/fatal/logs/shutdown/version/pid/node/uptime/startedAt/state 等；无密钥/路径/令牌） |

**requestId 排障法**：每个 HTTP 请求都会分配一个 8 位短 id，随响应头 `X-Request-Id` 返回
（管理写接口报 500 时，响应体里也会带 `requestId`）。让用户报障时把该 id 给你，
直接定位到那一次请求的日志：

```bash
grep 'a1b2c3d4' srv.log srv.err
```

不必再靠"大概几点几分出错"去反推。前端在浏览器开发者工具的 Network 面板里即可看到
`X-Request-Id` 响应头。

### 前端调试日志（`window.debugLog`）

浏览器端也有对应的调试日志（定义在 `js/util.js`，SPA bundle 已包含），**默认关闭**：

| 开启方式 | 场景 |
|---|---|
| 访问带 `?debug=1` 的地址 | 排障时直接发这个链接给用户，最快 |
| 控制台执行 `debugLog.enable()` | 已在页面上时随时打开（会记住，刷新仍生效；`debugLog.disable()` 关闭） |
| `window.TDSHOGI_DEBUG = true` | 自动化测试预置 |

开启后输出形如 `12:34:56.789 DEBUG [play] state 到达 {...}`，**与服务端 text 日志同格式**，两端可对照着看。

**让用户报障时多跑一句 `copy(debugLog.dump())`**，把最近 200 条日志整段贴给你——
比"截图 + 描述现象"精确得多。
