/**
 * security-check.js — 启动期安全/运行配置自检（fail-fast + 配置审计）
 *
 * 背景：本项目支持"零配置启动"——`SESSION_SECRET` / `ADMIN_SECRET` 未配置时自动生成随机值并持久化，
 * `ADMIN_PASSWORD` 未配置时生成随机口令并打印一次。这在**单机自用**时很方便，但**公开部署**时
 * 一个疏忽（忘配密钥、口令设成 123456）就会让整套鉴权形同虚设——而这类问题在启动阶段是**可判定**的。
 *
 * 本模块提供显式的"强配置模式"：设置 `REQUIRE_STRONG_SECRETS=1` 时，启动阶段校验关键密钥/口令，
 * 任一不达标立即 `exit(1)`（而不是带着弱配置默默跑起来对外服务）。
 *
 * ⚠️ 默认（未设置该变量）**完全不改变现有行为**——仍走自动生成/持久化路径，避免把现有部署打断。
 * 建议在 `DEPLOY.md` 指引的正式部署里显式开启。
 *
 * 2026-12 运维加固（task-5）：
 *  - 新增 `resolveRuntimeConfig(env)`：集中解析/校验 PORT、HOST、停机参数、心跳间隔等运行配置，
 *    返回 `{ settings, errors, warnings }`，**绝不包含密钥值**（警告里只提变量名与原因）。
 *    - errors（如非法 PORT/HOST）会让 server.js 在初始化存储前退出 1；
 *    - warnings（如 NODE_ENV=production 但未开强配置、非法日志级别/停机参数）只记日志并按默认值继续。
 *  - `enforceOrExit()` 在强配置模式下同时校验密钥与运行配置错误（保持原有行为：非强配置模式无输出）。
 *  - 只做纯函数解析（便于单测）；真正的进程退出仍由调用方/`enforceOrExit` 负责。
 */
'use strict';

/** HMAC 密钥（SESSION_SECRET / ADMIN_SECRET）最小长度 */
const MIN_SECRET_LEN = 32;
/** 管理口令最小长度 */
const MIN_ADMIN_PASSWORD_LEN = 12;

/** 运行配置默认值（与历史硬编码行为一致） */
const RUNTIME_DEFAULTS = Object.freeze({
  port: 3000,
  host: undefined,
  shutdownTimeoutMs: 10000,
  shutdownDrainMs: 1000,
  exitOnUncaught: false,
  heartbeatIntervalMs: 0,
});

/** 运行配置允许范围 */
const LIMITS = Object.freeze({
  shutdownTimeoutMs: { min: 50, max: 300000 },
  shutdownDrainMs: { min: 0, max: 60000 },
  heartbeatIntervalMs: { min: 1000, max: 3600000 },
});

/**
 * 纯函数：返回"不达标"的配置项清单（无副作用，便于单测）。
 * @param {Record<string, string|undefined>} [env]
 * @returns {Array<{key:string, reason:string}>}
 */
function assertStrongSecrets(env = process.env) {
  const problems = [];
  const needSecret = (key) => {
    const v = env[key];
    if (!v) problems.push({ key, reason: '未设置' });
    else if (String(v).length < MIN_SECRET_LEN) {
      problems.push({ key, reason: `长度 ${String(v).length} 不足 ${MIN_SECRET_LEN}` });
    }
  };
  needSecret('SESSION_SECRET');
  needSecret('ADMIN_SECRET');

  const pw = env.ADMIN_PASSWORD;
  if (!pw) problems.push({ key: 'ADMIN_PASSWORD', reason: '未设置' });
  else if (String(pw).length < MIN_ADMIN_PASSWORD_LEN) {
    problems.push({ key: 'ADMIN_PASSWORD', reason: `长度 ${String(pw).length} 不足 ${MIN_ADMIN_PASSWORD_LEN}` });
  }
  return problems;
}

/** 把环境变量值规整为去空白字符串（undefined/null → ''） */
function text(raw) {
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

/** 解析非负整数；非法返回 null（不接受小数/正负号/科学计数法/空串） */
function parseNonNegInt(raw) {
  const s = text(raw);
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * 解析并校验运行配置（纯函数，无副作用）。
 *
 * 设计取舍：
 *  - `PORT` / `HOST` 写错属于"服务根本起不来/起错地方"，归 errors，由 server.js 拒绝启动；
 *  - 停机/心跳/日志等调优项写错属于"配置提示"，归 warnings，按默认值继续（不因一个调优项把服务拒之门外）；
 *  - 所有 `reason` 都是可公开写入日志的说明：**不包含**任何密钥/口令值。
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{settings:{port:number,host:(string|undefined),shutdownTimeoutMs:number,shutdownDrainMs:number,exitOnUncaught:boolean,heartbeatIntervalMs:number},errors:Array<{key:string,reason:string}>,warnings:Array<{key:string,reason:string}>}}
 */
function resolveRuntimeConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const settings = {
    port: RUNTIME_DEFAULTS.port,
    host: RUNTIME_DEFAULTS.host,
    shutdownTimeoutMs: RUNTIME_DEFAULTS.shutdownTimeoutMs,
    shutdownDrainMs: RUNTIME_DEFAULTS.shutdownDrainMs,
    exitOnUncaught: RUNTIME_DEFAULTS.exitOnUncaught,
    heartbeatIntervalMs: RUNTIME_DEFAULTS.heartbeatIntervalMs,
  };

  // ---- PORT（0 表示随机端口，便于测试/本机临时启动；生产请用固定端口） ----
  const rawPort = text(env.PORT);
  if (rawPort === '') {
    settings.port = RUNTIME_DEFAULTS.port;
  } else {
    const n = parseNonNegInt(rawPort);
    if (n === null || n > 65535) {
      errors.push({ key: 'PORT', reason: `必须为 0–65535 的整数（当前值：${JSON.stringify(rawPort)}）` });
    } else {
      settings.port = n;
    }
  }

  // ---- HOST（可选；不设 = 沿用 Node 默认的全部网卡） ----
  const rawHost = text(env.HOST);
  if (rawHost !== '') {
    if (/[\s\u0000-\u001f\u007f]/.test(rawHost)) {
      errors.push({ key: 'HOST', reason: '不能包含空白或控制字符' });
    } else {
      settings.host = rawHost;
    }
  }

  // ---- 停机超时（总预算） ----
  const rawTimeout = text(env.SHUTDOWN_TIMEOUT_MS);
  if (rawTimeout !== '') {
    const n = parseNonNegInt(rawTimeout);
    if (n === null || n < LIMITS.shutdownTimeoutMs.min || n > LIMITS.shutdownTimeoutMs.max) {
      warnings.push({
        key: 'SHUTDOWN_TIMEOUT_MS',
        reason: `非法或超出 ${LIMITS.shutdownTimeoutMs.min}–${LIMITS.shutdownTimeoutMs.max}ms，已回退默认值 ${RUNTIME_DEFAULTS.shutdownTimeoutMs}ms`,
      });
    } else {
      settings.shutdownTimeoutMs = n;
    }
  }

  // ---- 排水等待（给负载均衡/探针看到 readyz=503 的窗口；必须给收尾留预算） ----
  let drain = RUNTIME_DEFAULTS.shutdownDrainMs;
  const rawDrain = text(env.SHUTDOWN_DRAIN_MS);
  if (rawDrain !== '') {
    const n = parseNonNegInt(rawDrain);
    if (n === null || n < LIMITS.shutdownDrainMs.min || n > LIMITS.shutdownDrainMs.max) {
      warnings.push({
        key: 'SHUTDOWN_DRAIN_MS',
        reason: `非法或超出 ${LIMITS.shutdownDrainMs.min}–${LIMITS.shutdownDrainMs.max}ms，已回退默认值 ${RUNTIME_DEFAULTS.shutdownDrainMs}ms`,
      });
    } else {
      drain = n;
    }
  }
  // 必须给 WS 关闭 / 快照 / WAL checkpoint 留至少 500ms；否则排水窗口会把总预算吃光。
  const maxDrain = Math.max(0, settings.shutdownTimeoutMs - 500);
  if (drain > maxDrain) {
    warnings.push({
      key: 'SHUTDOWN_DRAIN_MS',
      reason: `${drain}ms 过大，已收敛为 ${maxDrain}ms（须小于 SHUTDOWN_TIMEOUT_MS 并至少留 500ms 收尾）`,
    });
    drain = maxDrain;
  }
  settings.shutdownDrainMs = drain;

  // ---- 未捕获异常策略（默认沿用"记录并继续存活"） ----
  const rawExitOnUncaught = text(env.EXIT_ON_UNCAUGHT);
  if (rawExitOnUncaught !== '') {
    if (rawExitOnUncaught === '1') settings.exitOnUncaught = true;
    else if (rawExitOnUncaught === '0') settings.exitOnUncaught = false;
    else {
      warnings.push({ key: 'EXIT_ON_UNCAUGHT', reason: '仅支持 0 或 1，已按 0（继续存活）处理' });
    }
  }

  // ---- 运行心跳日志间隔（0/未设 = 关闭） ----
  const rawHeartbeat = text(env.OPS_HEARTBEAT_MS);
  if (rawHeartbeat !== '') {
    const n = parseNonNegInt(rawHeartbeat);
    if (n === null || (n !== 0 && (n < LIMITS.heartbeatIntervalMs.min || n > LIMITS.heartbeatIntervalMs.max))) {
      warnings.push({
        key: 'OPS_HEARTBEAT_MS',
        reason: `非法或超出范围（0 关闭，或 ${LIMITS.heartbeatIntervalMs.min}–${LIMITS.heartbeatIntervalMs.max}ms），已关闭心跳日志`,
      });
    } else {
      settings.heartbeatIntervalMs = n;
    }
  }

  // ---- 与 logger.js / net.js 实际兜底口径对齐的告警（不改变现有回落规则） ----
  const rawLevel = text(env.LOG_LEVEL).toLowerCase();
  if (rawLevel !== '' && !['debug', 'info', 'warn', 'error'].includes(rawLevel)) {
    warnings.push({ key: 'LOG_LEVEL', reason: `非法值（仅 debug|info|warn|error），将按 info 处理` });
  }
  const rawFormat = text(env.LOG_FORMAT).toLowerCase();
  if (rawFormat !== '' && !['text', 'json'].includes(rawFormat)) {
    warnings.push({ key: 'LOG_FORMAT', reason: `非法值（仅 text|json），将按 text 处理` });
  }
  const rawTrustProxy = text(env.TRUST_PROXY);
  if (rawTrustProxy !== '' && rawTrustProxy !== 'true' && rawTrustProxy !== 'false' && !/^\d+$/.test(rawTrustProxy)) {
    warnings.push({ key: 'TRUST_PROXY', reason: `仅支持 true|false|非负整数，当前值将被 net.js 按 0（不信任代理头）处理` });
  }
  const rawWsMax = text(env.WS_MAX_CONN_PER_IP);
  if (rawWsMax !== '' && (!/^\d+$/.test(rawWsMax) || Number(rawWsMax) < 1)) {
    warnings.push({ key: 'WS_MAX_CONN_PER_IP', reason: '应为正整数；非法值将回退默认 60 或被钳制为 1' });
  }

  // ---- 生产弱配置提醒（只告警、不擅自改变零配置启动行为；强配置模式由 enforceOrExit 负责退出） ----
  const isProduction = text(env.NODE_ENV).toLowerCase() === 'production';
  if (isProduction && text(env.REQUIRE_STRONG_SECRETS) !== '1') {
    warnings.push({
      key: 'REQUIRE_STRONG_SECRETS',
      reason: 'NODE_ENV=production 但未设为 1：可能使用自动生成/持久化的密钥与管理员口令；正式对外部署建议设为 1 并配置强密钥',
    });
  }

  return { settings, errors, warnings };
}

/**
 * 启动自检：**仅当** `REQUIRE_STRONG_SECRETS=1` 时生效。
 *   - 不达标（密钥/口令弱、或 PORT/HOST 非法）→ 打印问题清单到 stderr 并 `exit(1)`，返回 true；
 *   - 达标或未启用 → 返回 false（继续正常启动；未启用时**不输出、不退出**，保持历史行为）。
 *
 * @param {{stderr:{write:Function}, exit:Function}} [io] 可注入的 IO（默认 process，便于单测）
 * @param {Record<string,string|undefined>} [env] 可注入的环境（默认 process.env）
 * @returns {boolean} 是否已强制退出
 */
function enforceOrExit(io = process, env = process.env) {
  if (String(env.REQUIRE_STRONG_SECRETS) !== '1') return false;
  const problems = assertStrongSecrets(env);
  const runtime = resolveRuntimeConfig(env);
  const all = [...problems];
  const seen = new Set(problems.map((p) => p.key));
  for (const e of runtime.errors) {
    if (!seen.has(e.key)) { seen.add(e.key); all.push(e); }
  }
  if (all.length === 0) return false;
  const lines = all.map((p) => `  - ${p.key}：${p.reason}`).join('\n');
  io.stderr.write(
    '[security] REQUIRE_STRONG_SECRETS=1，但以下启动配置不达标，拒绝启动：\n'
    + lines + '\n'
    + '（请设置足够强的 SESSION_SECRET / ADMIN_SECRET / ADMIN_PASSWORD 并修正非法运行配置后重试；'
    + '本次启动已中止，以避免带弱配置对外服务。详见 SECURITY.md。）\n',
  );
  io.exit(1);
  return true;
}

module.exports = {
  assertStrongSecrets,
  enforceOrExit,
  resolveRuntimeConfig,
  MIN_SECRET_LEN,
  MIN_ADMIN_PASSWORD_LEN,
  RUNTIME_DEFAULTS,
  LIMITS,
};
