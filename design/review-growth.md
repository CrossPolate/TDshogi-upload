# 复盘成长：关键手 / 问题手（2027-01）

复盘从「看曲线和计数」推进到「知道哪几手出了问题、能回到哪一手」。仍只用浏览器本地 WASM（`FEATURE_ANALYSIS=1` 且 `AnalysisEngine.isSupported()`），不新增服务端引擎或评分接口，不改变棋谱、ELO、对局公平。

## 数据与纯函数（`public/js/analysis.js`）

- 一次分析输出 `positions[ply] = { cp, score, bestmove, pv, depth }`；`positions[0]` 是初始局面，`positions[ply]` 是走完第 `ply` 手后的局面，`cp` 为红方/先手视角；`bestmove` 是**该局面轮走方**的推荐着（第 `ply` 手的最优着存在 `positions[ply-1]`）。
- `deriveMistakes(record, data)` 纯函数返回 `{ ply, mover, played, best, loss, tag }[]`：
  - 每手损失 = 行棋方视角下 `走前评分 - 走后评分`，夹在 `0..MATE_CP(30000)`；
  - 阈值沿用 `classifyLoss`：`≥50 不精确 / ≥150 失误 / ≥300 恶手`；
  - 推荐着优先 `positions[ply-1].bestmove`，缺失退回 `pv` 首个合法 USI；旧缓存无推荐着时 `best=''` 由 UI 显示「未记录」；
- 将死评价不溢出/不误报；缺数据/坏数据不抛错、不修改入参、不改原缓存结构（仍 `tdshogi_analysis_v2_*`，只留最近 20 局、最多 300 手）。
- 生命周期：`EngineSession.destroy()` / 启动/协议行/分析超时会清掉未决定时器与等待队列，以 `ENGINE_CANCELLED`/`ENGINE_TIMEOUT` 结束等待并释放 worker；超时或销毁后的迟到消息不再生效。`analyze(record, { signal, onProgress, depth, movetime, force })` 支持可选 `AbortSignal`，取消/失败立即拒绝且不写缓存；只有全部手分析完成才按原结构保存成功结果。

## 界面（`public/js/review-analysis.js` + `review-growth.css`）

- 分析完成或载入旧缓存后，在现有分析面板渲染「关键手 / 问题手」：默认只列失误+恶手，可切「全部」（含不精确）、按阵营筛选（双方/先手/后手/当前视角）；每项显示手数、执子方、实战着法、推荐着法、损失与类型。
- 点击条目 `navigate(ply - 1)` 定位到走错**之前**的局面并高亮；棋盘叠加红色实战箭头、绿色推荐箭头（打入用圆环）。游标移开、翻盘或自由摆放时自动收起箭头/高亮。
- 复盘卸载（`review.js` teardown → `reviewAnalysis.dispose()`）立即中止在途分析的 `AbortSignal`、清理箭头重绘定时器；已取消/迟到的分析结果或失败不再写入界面，也不保留半份分析状态。`FEATURE_ANALYSIS` 关闭或引擎不支持时仍不显示分析卡片。
- CSP 合规（无 inline handler）；所有新文案经页面 `tr()`，未加入 en/ja 词典（跨语言暂显原文）。这是单局反馈；跨局长期棋力报告不在本次范围。

## 验收

`tests/analysis.test.js`（损失视角/阈值/将死/旧缓存缺失/缺数据；假 worker 验证启动/等待/分析超时与 destroy 清理、`analyze` 取消不写半份缓存、成功缓存结构/命中兼容）、`tests/review-growth.test.js`（筛选、旧缓存渲染、点击定位、箭头、开关/引擎不支持降级、卸载取消与迟到结果不写界面、CSP 源码检查）；浏览器场景 `复盘成长：关键手定位走错前局面并画出实战与推荐箭头` 用固定缓存夹具走真实页面闭环。

## 跨局复盘摘要（2027-01 追加）

- `analysis.js` 新增 `recentAnalyses(limit)`（只读本机 `tdshogi_analysis_v2_*` 缓存，跳过旧版/坏 JSON/缺 positions，不写存储）与纯函数 `buildGrowthReport(entries)`；`phaseForPly(ply)` 按**实际落子序号**分段：开局 1–30、中盘 31–80、残局 81+。
- 口径：同一 `recordId` 只取缓存最新一条；有效手数只计「相邻两局面评分均可比较」的手；每百手关键手密度 =（失误 + 恶手）÷ 有效手数 × 100，不是真实胜率/胜率估计；恶手/失误/不精确计数由 `deriveMistakes` 推导，先/后手视角沿用行棋方规则。
- 趋势：按缓存写入时间 `createdAt` 降序，最近最多 5 局对比此前最多 5 局；两组各至少 3 局、且所有纳入条目的 engine/depth 配置一致才计算；相对变化 ±10% 内为 `flat`，低于/−10% 为 `better`，高于/+10% 为 `worse`；样本不足 `insufficient`，混合配置 `mixed_config`。`createdAt` 是**分析保存时间**，重分析旧棋谱可能改变排序，界面明确标注。
- UI：分析面板顶部新增「本机复盘摘要」：近 N 局 / 有效 M 手、引擎/深度是否一致、关键手密度 / 百手、恶手/失误/不精确计数、开局/中盘/残局密度、趋势或“样本不足/混合配置”说明；底注说明“本机浏览器最近 20 局分析（双方走子合计，按保存时间排序），不随设备同步，也不代表真实胜率或棋力评级”。无有效样本/坏数据隐藏，无服务器新增字段；仅 `FEATURE_ANALYSIS=1` + 引擎可用时展示。
- 验收：`tests/growth-report.test.js`（空/坏数据、阶段边界 30/31 与 80/81、只计有效分母、缺失评分、趋势双向/样本不足/混合深度、去重、±10% 持平、recentAnalyses 读取/跳过坏数据且不写缓存）；浏览器复盘场景注入两局缓存，断言摘要显示局数、有效手数、密度、阶段与样本不足提示。
