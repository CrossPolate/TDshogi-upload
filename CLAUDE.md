# TDShogi 维护说明

接手先读 [AGENTS.md](AGENTS.md) 和 [设计目录](design/README.md)，按完整用户流程检查关联模块。只同步 Upload 仓库。

在线将棋对战平台。Node 22+（见 `.nvmrc`），Express + ws 单进程，SQLite；前端原生 JS 单页应用。
功能与环境变量见 `README.md`，部署见 `DEPLOY.md`。

## 常用命令

```bash
npm ci                 # 安装依赖（.npmrc 里 ignore-scripts=true，不要删）
npm run dev            # http://localhost:3000
npm test               # tests/*.test.js
npm run test:browser   # 对局页浏览器测试（超时、断线、手机布局、离线页），需本机 Chrome，约 2 分钟；可加名称片段只跑一项
npm run lint           # 应为 0 error；现有 warning 改到时顺手清
npm run typecheck      # 只检查带 // @ts-check 的文件
npm run pack -- app    # 改了 public/js 后必须运行
```

## 注意

- 页面只加载 `public/js/app.bundle.js`。改源脚本后要重建 bundle，两者一起提交；不要手改 bundle。
- 新增页面脚本要登记到 `scripts/pack.js` 的 `FILES`。
- 新功能挂在 `FEATURE_*` 开关后（`src/features.js`），默认全关。本地调试时按需设环境变量。
- 新增 WebSocket 客户端消息要同步 `src/messages.js` 的 `C2S`。
- 前端请求的身份放请求头（`x-admin-token` / `x-account-token` / `x-guest-id`），WebSocket 放在连接后的首条 `auth` 消息里；不要放网址或子协议。
  服务端仍接受旧的查询参数，仅为兼容。
- `review-*.js`、`profile-items.js` 的依赖经 `init(ctx)` 注入，eslint 对它们开了 `no-undef`。
- 改了 `public/sw.js` 的预缓存清单或其中不走网络优先的文件（离线页、图片），要改 `CACHE` 名，否则老用户拿到旧文件。
- 横屏手机的对局布局分三处，条件都是“高 ≤520 且横屏”，要一起改：`style.css` 的媒体查询、`board.js` 的 `cellSize()` / `renderHands()`、
  `play-views.js` 的自动滚动。
- 运行数据在 `data/`、`public/uploads/`，不进 git。
- `public/engine/` 是 GPL-3.0 的 Fairy-Stockfish，已提交进仓库。

## 与 README 不一致的地方

本仓库是发布副本。README / DEPLOY 提到的 `docs/`、CI、`npm run e2e`、`release:*`、`backup` 以外的
脚本、`sync-engine`、`i18n` 均不在仓库里，对应命令会失败。
`scripts/pack.js`、`tests/`、eslint 与 jsconfig 配置是接手维护后新写的。

## 分支

- `dev`：我们的长期开发分支，日常改动都在这里。
- `main`：跟随 `origin/main`（上游发布副本），不在上面提交。同步时先 `git fetch`，再把 `origin/main` 合并进 `dev`，
  合并后运行 `npm run pack -- app` 和 `npm test`。
