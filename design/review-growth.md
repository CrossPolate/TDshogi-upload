# 复盘成长：关键手 / 问题手（2027-01）

复盘从「看曲线和计数」推进到「知道哪几手出了问题、能回到哪一手」。仍只用浏览器本地 WASM（`FEATURE_ANALYSIS=1` 且 `AnalysisEngine.isSupported()`），不新增服务端引擎或评分接口，不改变棋谱、ELO、对局公平。

## 数据与纯函数（`public/js/analysis.js`）

- 一次分析输出 `positions[ply] = { cp, score, bestmove, pv, depth }`；`positions[0]` 是初始局面，`positions[ply]` 是走完第 `ply` 手后的局面，`cp` 为红方/先手视角；`bestmove` 是**该局面轮走方**的推荐着（第 `ply` 手的最优着存在 `positions[ply-1]`）。
- `deriveMistakes(record, data)` 纯函数返回 `{ ply, mover, played, best, loss, tag }[]`：
  - 每手损失 = 行棋方视角下 `走前评分 - 走后评分`，夹在 `0..MATE_CP(30000)`；
  - 阈值沿用 `classifyLoss`：`≥50 不精确 / ≥150 失误 / ≥300 恶手`；
  - 推荐着优先 `positions[ply-1].bestmove`，缺失退回 `pv` 首个合法 USI；旧缓存无推荐着时 `best=''` 由 UI 显示「未记录」；
  - 将死评价不溢出/不误报；缺数据/坏数据不抛错、不修改入参、不改原缓存结构（仍 `tdshogi_analysis_v2_*`，只留最近 20 局、最多 300 手）。

## 界面（`public/js/review-analysis.js` + `review-growth.css`）

- 分析完成或载入旧缓存后，在现有分析面板渲染「关键手 / 问题手」：默认只列失误+恶手，可切「全部」（含不精确）、按阵营筛选（双方/先手/后手/当前视角）；每项显示手数、执子方、实战着法、推荐着法、损失与类型。
- 点击条目 `navigate(ply - 1)` 定位到走错**之前**的局面并高亮；棋盘叠加红色实战箭头、绿色推荐箭头（打入用圆环）。游标移开、翻盘或自由摆放时自动收起箭头/高亮。
- CSP 合规（无 inline handler）；所有新文案经页面 `tr()`，未加入 en/ja 词典（跨语言暂显原文）。这是单局反馈；跨局长期棋力报告不在本次范围。

## 验收

`tests/analysis.test.js`（损失视角/阈值/将死/旧缓存缺失/缺数据）、`tests/review-growth.test.js`（筛选、旧缓存渲染、点击定位、箭头、开关/引擎不支持降级、CSP 源码检查）；浏览器场景 `复盘成长：关键手定位走错前局面并画出实战与推荐箭头` 用固定缓存夹具走真实页面闭环。
