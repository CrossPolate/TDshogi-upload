/**
 * sound.js — 音效与 BGM（Web Audio 合成 + 真实音频文件，PLAN §U4）
 *
 * 提供：
 *  - playImpact()    统一走子打击音（2026-12-27）：落子/打子/吃子/升变/将军分级。
 *                    落子顿挫、吃子碎金、升变金属泛音、王手→双王手→詰み逐级加重；
 *                    只做短促噪声瞬态 + 阻尼共振 + 非谐泛音，**不写旋律**，不循环。
 *  - playMove()/playCapture()  旧入口，内部转调 playImpact()，保持旧调用方兼容
 *  - playByoyomi()   读秒滴答：高频短「嗒」
 *  - playStart()     对局开始：上扬双音
 *  - playEnd()       对局结束：下行双音
 *  - bgmStart/Stop/Sync 对局 BGM（只播放管理员上架/装备的音频；没有则不播）
 *  - playBgmPreview/stopBgmPreview 试听
 *  - BGM 单通道独占（2026-12-19）：三轨主 BGM、试听、页面里任何原生音频（如后台
 *    <audio controls>）同属 BGM 类，同一时刻只允许一种出声；行棋/读秒等音效不受限。
 *
 * 两种音源并存（2026-10-22 起：落子/吃子默认真实棋子敲击声；其余音效默认关闭）：
 *  - `default` 方案由 AudioContext 实时合成（仅当用户明确选择时使用）；
 *  - `file:<名字>` / 后台素材 URL 播放真实音频；
 *    文件缺失或自动播放被拦时**保持静音**，不回退合成音，也绝不抛错。
 *    （2026-12-27：file 方案的真实木击仍是主体；碎金/升变/将军的装饰层只在
 *    真实音频确认开播后才叠加，维持“失败即静音、不合成主体”的旧契约。）
 *  代码仓库不内置任何 BGM / 读秒音，素材统一由后台上传。
 *
 * 首次用户交互后 AudioContext 才允许出声（浏览器自动播放策略），
 * 因此 play.js 在用户点击棋盘时初始化音频上下文。
 */
(function (global) {
  'use strict';

  const SOUND_KEY = 'tdshogi_sound';
  let ctx = null;
  let enabled = true;

  // 音效开关的唯一数据源是 Settings（PLAN §S1）；Settings 未加载时回退旧键
  if (global.Settings) {
    enabled = global.Settings.get('sound');
  } else {
    try { enabled = localStorage.getItem(SOUND_KEY) !== 'off'; } catch (_) {}
  }

  /** 懒初始化 AudioContext（需在用户手势后调用才可出声） */
  function ensureCtx() {
    if (!ctx) {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (AC) {
        // 短促打击优先低延迟；老浏览器不认识 options 时退回无参构造
        try { ctx = new AC({ latencyHint: 'interactive' }); } catch (_) {
          try { ctx = new AC(); } catch (_) { ctx = null; }
        }
      }
    }
    if (ctx && ctx.state === 'suspended') { try { ctx.resume(); } catch (_) {} }
    return ctx;
  }

  /** 主音量（0-1），避免突兀 */
  const MASTER = 0.35;

  function env(gainNode, t0, peak, decay) {
    gainNode.gain.setValueAtTime(0.0001, t0);
    gainNode.gain.exponentialRampToValueAtTime(peak, t0 + 0.005);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
  }

  // ==================================================================
  // 走子打击音引擎（2026-12-27 统一打击感）
  // ----------------------------------------------------------------
  // 目标：落子顿挫 / 吃子碎金 / 升变 / 将军分级（王手 → 双王手 → 詰み）。
  // 设计原则：
  //  - 只做“短促打击”：噪声瞬态 + 阻尼共振 + 非谐金属泛音，**不写旋律与和弦进行**，
  //    单次总时长 ≤ ~0.45s；不循环，不加保持音，不碰 BGM。
  //  - 音色方案仍由 Settings.soundMove 决定：file:* 用真实木击做主体（保持旧契约：
  //    文件失败/自动播放被拦时保持静音，不合成主体），default 用本引擎全合成；
  //    off / Settings.sound=false → 一律不出声。
  //  - 解锁期不排队：AudioContext 未 running 时只保留“最新一条”，resume 成功且仍在
  //    RESUME_WAIT_MS 内才补播，避免解锁瞬间把之前积压的落子音一口气重放。
  //  - 快速走子：CHOKE_WINDOW_MS 内触发越多，主体增益略降、装饰层减量（只留主体）。
  //  - 重放保护：带 id 的事件（board.js 的 impactSeq）只播一次；无 id 时同形态 30ms 合并。
  // ==================================================================
  const RESUME_WAIT_MS = 460;
  const DEDUPE_MS = 30;
  const CHOKE_WINDOW_MS = 220;
  let sfxBus = null;
  let sfxBusAc = null;
  let noiseBuf = null;
  let noiseBufAc = null;
  let lastImpactId = '';
  let lastImpactSig = '';
  let lastImpactAt = -1e9;
  let impactTimes = [];
  let pendingImpact = null;

  function nowMs() {
    try {
      if (global.performance && typeof global.performance.now === 'function') return global.performance.now();
    } catch (_) { /* ignore */ }
    return Date.now();
  }

  /** 将军级别 → 1/2/3；0 或非法值视为“无”。支持数字与 'check'|'double'|'mate'。 */
  function tierNumber(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(3, Math.round(v)));
    if (typeof v === 'string') {
      const s = v.toLowerCase().trim();
      if (s === 'check' || s === '王手') return 1;
      if (s === 'double' || s === 'double-check' || s === 'doublecheck' || s === '双王手') return 2;
      if (s === 'mate' || s === 'checkmate' || s === '詰み') return 3;
      const n = Number(s);
      if (Number.isFinite(n)) return Math.max(0, Math.min(3, Math.round(n)));
    }
    return v === true ? 1 : 0;
  }

  /**
   * 规范化事件（纯函数，便于测试/多入口复用）。
   * 入参可为字符串（'move'|'drop'|'capture'|'promote'）或对象：
   *   { kind, drop, capture, promote, check/checkTier: 0..3, captureLevel: 1..3, id }
   * board.js 的 impact 事件可直接传入。
   */
  function normalizeImpact(ev) {
    let e = ev;
    if (typeof e === 'string') e = { kind: e };
    if (!e || typeof e !== 'object') e = {};
    const kind0 = String(e.kind || e.type || '').toLowerCase();
    const capture = !!(e.capture || kind0 === 'capture');
    const promote = !!(e.promote || e.promotion || kind0 === 'promote' || kind0 === 'promotion');
    const drop = !!(e.drop || kind0 === 'drop');
    const check = tierNumber(e.checkTier != null ? e.checkTier : e.check);
    let level = Number(e.captureLevel);
    if (!Number.isFinite(level) || level <= 0) level = capture ? 1 : 0;
    level = Math.max(0, Math.min(3, Math.round(level)));
    return {
      id: e.id != null ? String(e.id) : '',
      kind: drop ? 'drop' : (capture ? 'capture' : 'move'),
      capture, promote, drop, check, captureLevel: level,
    };
  }

  /** 当前是否允许出打击音（总开关 + soundMove 方案；BGM 开关不影响音效） */
  function impactAudible() {
    if (!enabled) return false;
    const v = variant('soundMove');
    return typeof v === 'string' && v !== 'off';
  }

  /** 合成总线：MASTER 增益 + 限幅压缩，连续触发也不削波 */
  function ensureSfxBus(ac) {
    if (sfxBus && sfxBusAc === ac) return sfxBus;
    const bus = ac.createGain();
    bus.gain.value = MASTER;
    let linked = false;
    if (typeof ac.createDynamicsCompressor === 'function') {
      try {
        const comp = ac.createDynamicsCompressor();
        comp.threshold.value = -16;
        comp.knee.value = 14;
        comp.ratio.value = 5;
        comp.attack.value = 0.002;
        comp.release.value = 0.12;
        bus.connect(comp);
        comp.connect(ac.destination);
        linked = true;
      } catch (_) { linked = false; }
    }
    if (!linked) bus.connect(ac.destination);
    sfxBus = bus;
    sfxBusAc = ac;
    return bus;
  }

  /** 0.6s 白噪声素材（每个 AudioContext 只生成一次，短音从随机偏移截取） */
  function noiseFor(ac) {
    if (noiseBuf && noiseBufAc === ac) return noiseBuf;
    const rate = Number(ac.sampleRate) || 44100;
    const buf = ac.createBuffer(1, Math.max(1, Math.floor(rate * 0.6)), rate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noiseBuf = buf;
    noiseBufAc = ac;
    return buf;
  }

  /** 可选声像（浏览器不支持 StereoPanner 时直连） */
  function connectVoice(ac, node, out, pan) {
    if (pan && typeof ac.createStereoPanner === 'function') {
      try {
        const p = ac.createStereoPanner();
        p.pan.value = Math.max(-1, Math.min(1, pan));
        node.connect(p);
        p.connect(out);
        return;
      } catch (_) { /* 回退直连 */ }
    }
    node.connect(out);
  }

  /** 阻尼共振：快速起音 + 指数衰减；可带音高下滑（木头/皮革的体感） */
  function tone(ac, out, o) {
    const t = o.t;
    const dur = Math.max(0.012, o.dur);
    const f0 = Math.max(20, o.f0);
    const f1 = Math.max(20, o.f1 == null ? f0 : o.f1);
    const osc = ac.createOscillator();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, t + (o.glide || dur));
    const g = ac.createGain();
    const atk = Math.max(0.0008, o.attack == null ? 0.002 : o.attack);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.peak), t + Math.min(atk, dur * 0.5));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    connectVoice(ac, g, out, o.pan);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  }

  /** 滤波噪声瞬态（击打“啪/嚓”），可选扫频 */
  function noiseHit(ac, out, o) {
    const t = o.t;
    const dur = Math.max(0.012, o.dur);
    const buf = noiseFor(ac);
    const src = ac.createBufferSource();
    src.buffer = buf;
    let node = src;
    if (o.filterType !== 'none') {
      const f = ac.createBiquadFilter();
      f.type = o.filterType || 'bandpass';
      f.frequency.setValueAtTime(Math.max(30, o.freq || 2000), t);
      if (o.freqEnd) f.frequency.exponentialRampToValueAtTime(Math.max(30, o.freqEnd), t + dur);
      f.Q.value = o.q == null ? 0.8 : o.q;
      node.connect(f);
      node = f;
    }
    const g = ac.createGain();
    const atk = Math.max(0.0008, o.attack == null ? 0.0015 : o.attack);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.peak), t + Math.min(atk, dur * 0.5));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    node.connect(g);
    connectVoice(ac, g, out, o.pan);
    const total = Number(buf.duration) || 0.6;
    const offset = Math.random() * Math.max(0, total - dur - 0.05);
    src.start(t, offset, dur + 0.02);
  }

  /** 落子/打子/吃子的主体：木质敲击（噪声瞬态 + 下滑共振 + 低体感） */
  function baseMove(ac, bus, t, spec, vel) {
    const drop = !!spec.drop;
    const capture = !!spec.capture;
    noiseHit(ac, bus, { t, dur: drop ? 0.03 : 0.02, peak: (drop ? 0.5 : 0.54) * vel, freq: drop ? 1450 : 2500, q: 0.85 });
    tone(ac, bus, { t, f0: drop ? 232 : 315, f1: drop ? 102 : 160, dur: drop ? 0.14 : 0.085, peak: (drop ? 0.7 : 0.6) * vel, type: 'sine', attack: 0.0015 });
    tone(ac, bus, { t: t + 0.002, f0: drop ? 430 : 570, f1: drop ? 210 : 300, dur: 0.045, peak: 0.2 * vel, type: 'triangle', attack: 0.001 });
    tone(ac, bus, { t, f0: drop ? 92 : 110, f1: drop ? 50 : 72, dur: drop ? 0.13 : 0.075, peak: (drop ? 0.42 : 0.25) * vel, type: 'sine', attack: 0.004 });
    if (capture) {
      // 吃子主体更沉：与上方的碎金层形成“重落 + 碎响”
      tone(ac, bus, { t, f0: 250, f1: 96, dur: 0.12, peak: 0.46 * vel, type: 'sine', attack: 0.002 });
      noiseHit(ac, bus, { t, dur: 0.03, peak: 0.3 * vel, freq: 1200, q: 0.7 });
    }
  }

  /** 吃子碎金：随机错落的非谐金属小片 + 高频噪声 */
  function captureLayers(ac, bus, t, level, vel) {
    noiseHit(ac, bus, { t: t + 0.004, dur: 0.05, peak: 0.26 * vel, freq: 5200, q: 0.7 });
    noiseHit(ac, bus, { t: t + 0.006, dur: 0.035, peak: 0.14 * vel, freq: 7600, q: 0.9, filterType: 'highpass' });
    const n = 4 + level * 2;   // 6 / 8 / 10 片
    for (let i = 0; i < n; i++) {
      const f = 2300 + Math.random() * (level >= 3 ? 5200 : 4200);
      const dt = 0.004 + Math.random() * 0.048;
      tone(ac, bus, {
        t: t + dt,
        f0: f * (0.97 + Math.random() * 0.06),
        f1: f * (0.78 + Math.random() * 0.16),
        dur: 0.035 + Math.random() * 0.085,
        peak: (0.1 + Math.random() * 0.1) * vel,
        type: i % 2 ? 'triangle' : 'sine',
        attack: 0.001,
        pan: (Math.random() * 2 - 1) * 0.5,
      });
    }
    if (level >= 2) {
      // 大子被吃：多一口金属余振（非谐双音，不构成旋律）
      tone(ac, bus, { t: t + 0.02, f0: 1620, f1: 1480, dur: 0.16, peak: 0.07 * vel, type: 'sine' });
    }
  }

  /** 升变：气流上扫 + 非谐金属泛音（比例取自 1/1.59/2.17…，不是音阶） */
  function promotionLayers(ac, bus, t, vel) {
    noiseHit(ac, bus, { t: t + 0.015, dur: 0.24, peak: 0.22 * vel, freq: 1100, freqEnd: 6200, q: 1.8, attack: 0.02 });
    const base = 1380;
    const ratios = [1, 1.59, 2.17, 2.91, 3.67];
    const pans = [-0.35, 0.3, -0.15, 0.4, 0];
    for (let i = 0; i < ratios.length; i++) {
      const f = base * ratios[i] * (0.985 + Math.random() * 0.03);
      tone(ac, bus, {
        t: t + 0.025 + i * 0.012,
        f0: f,
        f1: f * 1.025,
        dur: 0.16 + i * 0.035,
        peak: (0.13 - i * 0.018) * vel,
        type: i % 2 ? 'sine' : 'triangle',
        attack: 0.004,
        pan: pans[i],
      });
    }
    noiseHit(ac, bus, { t: t + 0.06, dur: 0.025, peak: 0.12 * vel, freq: 6200, q: 0.9 });
  }

  /** 将军分级：低「咚」+ 不协和金属警示泛音；双王手两击，詰み重击 + 封印金属声 */
  function checkLayers(ac, bus, t, tier, vel) {
    const hit = (tt, strength, baseF) => {
      tone(ac, bus, { t: tt, f0: baseF, f1: baseF * 0.46, dur: tier >= 3 ? 0.34 : 0.18, peak: 0.62 * strength * vel, type: 'sine', attack: 0.006 });
      tone(ac, bus, { t: tt, f0: baseF * 1.8, f1: baseF * 0.72, dur: 0.08, peak: 0.34 * strength * vel, type: 'triangle', attack: 0.003 });
      noiseHit(ac, bus, { t: tt, dur: 0.028, peak: 0.3 * strength * vel, freq: 720, q: 0.7, filterType: 'lowpass' });
      tone(ac, bus, { t: tt + 0.005, f0: 1183, f1: 1110, dur: 0.07, peak: 0.05 * strength * vel, type: 'triangle', pan: -0.25 });
      tone(ac, bus, { t: tt + 0.005, f0: 1657, f1: 1573, dur: 0.06, peak: 0.045 * strength * vel, type: 'sine', pan: 0.25 });
    };
    if (tier <= 1) { hit(t, 1, 120); return; }
    if (tier === 2) { hit(t, 1, 126); hit(t + 0.075, 0.92, 108); return; }
    hit(t, 1.25, 104);
    hit(t + 0.1, 0.95, 84);
    const seal = [412, 683, 1067, 1651];   // 近似 1 / 1.66 / 2.59 / 4.0，刻意不协和
    const pans = [-0.3, 0.25, 0.1, -0.15];
    for (let i = 0; i < seal.length; i++) {
      tone(ac, bus, { t: t + 0.02 + i * 0.006, f0: seal[i], f1: seal[i] * 0.985, dur: 0.2 + 0.04 * i, peak: (0.12 - 0.022 * i) * vel, type: i % 2 ? 'triangle' : 'sine', attack: 0.002, pan: pans[i] });
    }
  }

  function impactAccents(ac, bus, t, spec, vel) {
    if (spec.capture) captureLayers(ac, bus, t, Math.max(1, spec.captureLevel), vel);
    if (spec.promote) promotionLayers(ac, bus, t, vel);
    if (spec.check > 0) checkLayers(ac, bus, t, spec.check, vel);
  }

  /**
   * 真实音频主体（file 方案）。只在 play() 确认开播后回调 onStarted，
   * 让装饰层跟随真实主体；失败/被拦 → 什么都不合成（保持旧契约）。
   */
  function playImpactFile(path, rate, volume, onStarted) {
    let a;
    try { a = new global.Audio(encodeURI(path)); } catch (_) { return false; }
    a._tdSfx = true;
    try {
      a.volume = volume;
      if (rate) a.playbackRate = rate;
    } catch (_) { /* ignore */ }
    let settled = false;
    const fail = () => { settled = true; };
    a.onerror = fail;
    let p;
    try { p = a.play(); } catch (_) { settled = true; return false; }
    const started = () => {
      if (settled) return;
      settled = true;
      try { if (typeof onStarted === 'function') onStarted(); } catch (_) { /* ignore */ }
    };
    if (p && typeof p.then === 'function') {
      p.then(started).catch(fail);
    } else {
      if (settled) return false;
      started();
      return true;
    }
    return true;
  }

  function scheduleImpact(ac, spec) {
    if (!ac || ac.state !== 'running' || !impactAudible()) return false;
    const bus = ensureSfxBus(ac);
    const now = nowMs();
    impactTimes = impactTimes.filter((x) => now - x < CHOKE_WINDOW_MS);
    const pressure = impactTimes.length;
    const vel = pressure >= 5 ? 0.64 : pressure >= 2 ? 0.84 : 1;   // 快速走子时整体略收
    const sparse = pressure >= 7;                                  // 极密时只留主体，避免糊成噪音墙
    impactTimes.push(now);
    const t = (ac.currentTime || 0) + 0.006;
    const v = variant('soundMove');
    if (typeof v === 'string' && v.indexOf('file:') === 0) {
      const rate = spec.drop ? 0.94 : spec.capture ? 0.88 : spec.promote ? 1.06 : 1;
      playImpactFile('sound/' + v.slice(5) + '.mp3', rate, 0.85, () => {
        if (sparse || ac.state !== 'running') return;
        // 真实主体开播后 ~4ms 再叠装饰层：贴合但不拖后
        impactAccents(ac, bus, (ac.currentTime || 0) + 0.004, spec, vel);
      });
      return true;
    }
    baseMove(ac, bus, t, spec, vel);
    if (!sparse) impactAccents(ac, bus, t, spec, vel);
    return true;
  }

  /**
   * 统一走子打击音入口。
   * @param {string|object} event 见 normalizeImpact；board.js 可直接传 impact 事件对象
   * @returns {boolean} true=本次已计入并（立即或解锁后）发声；false=静音/被去重/被拦
   */
  function playImpact(event) {
    const spec = normalizeImpact(event);
    if (!impactAudible()) return false;
    const at = nowMs();
    const sig = spec.kind + '|' + (spec.capture ? 1 : 0) + '|' + (spec.promote ? 1 : 0) + '|' + spec.check + '|' + spec.captureLevel;
    if (spec.id) {
      if (spec.id === lastImpactId) return false;          // 同一个 board 事件的重放
      lastImpactId = spec.id;
    } else if (sig === lastImpactSig && at - lastImpactAt < DEDUPE_MS) {
      return false;                                        // 同形态的贴脸重复（UI 反馈 + 自动触发撞车）
    }
    lastImpactSig = sig;
    lastImpactAt = at;

    const ac = ensureCtx();
    if (!ac) return false;
    if (ac.state === 'running') return scheduleImpact(ac, spec);

    // 上下文未解锁：只保留最新一条，resume 后仍在 RESUME_WAIT_MS 内才播；不排队补放旧声
    const ticket = { ac, spec, at };
    pendingImpact = ticket;
    try {
      const p = ac.resume();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (pendingImpact !== ticket) return;
          pendingImpact = null;
          if (nowMs() - ticket.at <= RESUME_WAIT_MS && ac.state === 'running') scheduleImpact(ac, spec);
        }).catch(() => { if (pendingImpact === ticket) pendingImpact = null; });
      }
    } catch (_) { /* 解锁失败：保持静音 */ }
    return false;
  }

  /** 旧入口：落子（新引擎的纯移动形态） */
  function playMove() { return playImpact('move'); }

  /** 旧入口：吃子（新引擎的吃子形态，带碎金层） */
  function playCapture() { return playImpact({ kind: 'capture', capture: true }); }

  /**
   * 读秒音方案（2026-10-21：默认**无**）。
   * 取值：null（静音）/ 文件 URL / **语音包 manifest URL（.json）** / `default`（兼容旧数据，合成）
   */
  let byoyomiVariant = null;

  // ==================================================================
  // 读秒语音包（2026-10-12）：正规人声报时
  //   节点播报 remain_60(剩1分) / remain_30(剩30秒) / remain_20(剩20秒)
  //   十秒倒数 count_10 … count_01（十、九、…、一）
  // 一个包 = 一个 manifest.json + 13 条音频（见《读秒语音包设计 v2》）。
  // ⚠️ 2026-10-21：缺条目/加载失败时**静音**（不再回退合成音）；只有旧数据显式选了
  //    `default` 才走合成。默认装扮为无，因此新玩家没有读秒音是预期行为。
  // ==================================================================

  let voicePack = null;         // { url, dir, manifest, failed:{} }
  let voicePackLoading = null;  // 并发加载去重（同一 URL 只发一次）

  /** 是否为语音包 manifest（`kind:'audiopack'` 的 asset.value 以 .json 结尾） */
  function isPackUrl(v) { return typeof v === 'string' && /\.json(\?|$)/i.test(v); }

  /** 是否已装上语音包（play-clock 用它决定走人声报时还是旧提醒） */
  function hasVoicePack() { return !!(voicePack && voicePack.manifest); }

  /** 是否为旧版合成读秒音（仅兼容显式选择 `default` 的老数据） */
  function isSynthByoyomi() {
    return byoyomiVariant === 'default' || (typeof byoyomiVariant === 'string' && byoyomiVariant.indexOf('synth') === 0);
  }

  /**
   * 设置读秒音方案（装扮装备后调用）。
   * 取值：null（静音）/ 文件 URL / **语音包 manifest URL**（.json）/ `default`（兼容合成）
   */
  function setByoyomiVariant(v) {
    const s = v ? String(v) : null;
    byoyomiVariant = s;
    if (isPackUrl(s)) loadVoicePack(s);
    else voicePack = null;
  }

  /**
   * 异步加载语音包 manifest。失败/格式不对一律 `voicePack = null`（静音），
   * 不抛错、不反复重试 404。
   */
  function loadVoicePack(url) {
    if (voicePack && voicePack.url === url) return;
    if (voicePackLoading === url) return;
    voicePackLoading = url;
    const done = (pack) => {
      voicePackLoading = null;
      // 只认「最新一次」请求：换包后旧请求迟到的结果要丢弃
      if (byoyomiVariant === url) voicePack = pack;
    };
    const g = typeof window !== 'undefined' ? window : null;
    if (!g || typeof g.fetch !== 'function') { done(null); return; }
    try {
      g.fetch(url)
        .then((r) => (r && r.ok ? r.json() : null))
        .then((json) => done(json && json.files ? {
          url,
          dir: url.replace(/[^/]*$/, ''),
          manifest: json,
          failed: {},   // 播放过但失败的条目：记住，下次不再试
        } : null))
        .catch(() => done(null));
    } catch (_) { done(null); }
  }

  /**
   * 报时决策（**纯函数**，便于测试）：这一拍该播哪一条。
   *
   * 规则（见设计 v2 §5.1）：
   *  - 倒数：剩余 `countFrom..1` 秒，**逐秒各播一次**（跨秒才播，防抖）；
   *  - 节点：`milestones`（60/30/20）**首次跨越**才播，一次跨多个只播**最紧急**那条
   *    （并把已跨越的都记上，避免下拍再补报）；
   *  - 节点之间的静默期**有意不报**。
   *
   * @param {number} remainingMs 当前计时源的剩余毫秒
   * @param {{source:string, milestones:number[], countFrom:number}} cfg 报时配置（服务端随 clock 下发）
   * @param {{announced?:object, lastSec?:number}} book 每手的播报记账（换手时重置）
   * @returns {{key:string, sec:number, milestone:boolean}|null} null = 本拍不播
   */
  function chooseCountdown(remainingMs, cfg, book) {
    if (!cfg) return null;
    const b = book || {};
    if (!b.announced) b.announced = {};
    const sec = Math.max(0, Math.ceil((Number(remainingMs) || 0) / 1000));
    const countFrom = Math.max(1, Number(cfg.countFrom) || 10);
    // 1) 逐秒倒数
    if (sec >= 1 && sec <= countFrom) {
      if (b.lastSec === sec) return null;   // 同一秒内不重复
      b.lastSec = sec;
      return { key: 'count_' + String(sec).padStart(2, '0'), sec, milestone: false };
    }
    b.lastSec = -1;
    // 2) 节点播报：只报「首次跨越」，跨多个只播最紧急
    const ms = Array.isArray(cfg.milestones) ? cfg.milestones : [];
    const crossed = ms.filter((m) => sec <= m && !b.announced[m]);
    if (crossed.length) {
      for (const m of crossed) b.announced[m] = true; // 已跨越的都记上，不补报
      return { key: 'remain_' + Math.min.apply(null, crossed), sec, milestone: true };
    }
    return null;
  }

  /** 在语音包里播一条（带回退链）；成功开播返回 true。
   *  倒数缺条目 → 依次接「最近的更小倒数」；节点缺条目 → 不播（返回 false，由上层决定）。 */
  function playPackEntry(pick) {
    const pack = voicePack;
    if (!pack || !pack.manifest || !pack.manifest.files) return false;
    const files = pack.manifest.files;
    const chain = [pick.key];
    if (!pick.milestone) {
      const m = /^count_(\d+)$/.exec(pick.key);
      const n = m ? parseInt(m[1], 10) : 0;
      for (let i = n - 1; i >= 1; i--) chain.push('count_' + String(i).padStart(2, '0'));
    }
    let idx = 0;
    const tryNext = () => {
      while (idx < chain.length) {
        const k = chain[idx++];
        const f = files[k];
        if (!f || pack.failed[k]) continue;
        const started = playFileSound(pack.dir + f, { volume: 1.0 }, () => {
          pack.failed[k] = true;  // 记住这条坏了，下次不再试
          tryNext();              // 本次立刻接下一条
        });
        if (started) return true;
      }
      return false;
    };
    return tryNext();
  }

  /**
   * 报时播报入口（play-clock.js 每拍调用）。
   * @returns {string|null} 实际播的条目 key（便于测试断言）
   */
  function announceCountdown(remainingMs, cfg, book) {
    const pick = chooseCountdown(remainingMs, cfg, book);
    if (!pick) return null;
    if (!enabled) return pick.key;   // 总开关关掉：照常记账、只是不发声
    if (playPackEntry(pick)) return pick.key;
    // 2026-10-21：包不可用/缺条目 → 静音；只有旧数据显式 `default` 才合成
    if (isSynthByoyomi()) {
      if (pick.milestone) playByoyomiMark();
      else synthByoyomi();
    }
    return pick.key;
  }

  function playByoyomi() {
    if (!enabled || !byoyomiVariant) return;
    // 逐秒倒数：语音包条目由 announceCountdown 处理；这里只处理文件/旧合成
    if (isPackUrl(byoyomiVariant)) return;
    if (isSynthByoyomi()) { synthByoyomi(); return; }
    // 文件方案：sound/<名字>.mp3 或完整站内路径；失败静音（不回退合成）
    const path = byoyomiVariant.charAt(0) === '/' ? byoyomiVariant : 'sound/' + byoyomiVariant + '.mp3';
    playFileSound(path, { volume: 0.9 });
  }

  /** 读秒合成音（文件缺失时的回退） */
  function synthByoyomi() {
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = MASTER * 0.7;
    master.connect(ac.destination);

    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.value = 2200;
    const g = ac.createGain();
    env(g, t0, 0.6, 0.04);
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + 0.05);
  }

  /**
   * 整分钟提醒（PLAN §U1）：本时剩余每跨过一个整分钟响一次。
   *
   * 音色刻意与读秒「嗒」拉开距离——**低、长、圆润**（正弦，660→440Hz，0.35s）。
   * 这条音是「提示」而不是「催促」：玩家还有好几分钟，不该被高频短音打扰。
   */
  function playMinuteWarning() {
    if (!enabled) return;
    // 2026-10-21：默认无提醒音；只有用户显式选择合成音才发声
    if (variant('soundMinute') !== 'default') return;
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = MASTER * 0.8;
    master.connect(ac.destination);

    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.exponentialRampToValueAtTime(440, t0 + 0.18);
    const g = ac.createGain();
    env(g, t0, 0.9, 0.35); // 明显长于读秒音
    osc.connect(g).connect(master);
    osc.start(t0);
    osc.stop(t0 + 0.4);
  }

  /**
   * 读秒报时（PLAN §U1）：读秒阶段每跨过 10 秒响一次（60/50/40/30/20）。
   *
   * 音色介于两者之间——**三角波双音「叮-咚」**（1100→880Hz，间隔 0.1s）：
   * 比整分钟提醒急促（时间更紧了），但比逐秒「嗒」舒缓（还不是最后关头）。
   */
  function playByoyomiMark() {
    if (!enabled) return;
    // 2026-10-21：默认读秒音为无；10 秒节点只在旧数据显式合成时发声。
    // 语音包自己的节点播报走 playPackEntry（不经过这里）。
    if (!isSynthByoyomi()) return;
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = MASTER * 0.7;
    master.connect(ac.destination);

    [1100, 880].forEach((f, i) => {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = ac.createGain();
      const t = t0 + i * 0.1;
      env(g, t, 0.55, 0.12);
      osc.connect(g).connect(master);
      osc.start(t);
      osc.stop(t + 0.14);
    });
  }

  /**
   * 读取音色方案（PLAN §U4）。
   *
   * 取值：`off`（关闭，**默认**）/ `default`（程序化合成，可选）/ `file:<名字>`（真实音频）。
   * Settings 未加载时回退 `off`（2026-10-21：不再默认发合成音）。
   */
  function variant(key) {
    if (!global.Settings) return 'off';
    try { return global.Settings.get(key) || 'off'; } catch (_) { return 'off'; }
  }

  /**
   * 尝试播放一次真实音频文件（PLAN §U4 实装，2026-09-26）。
   *
   * ⚠️ 契约（Bug5 修）：**必须真的具备降级能力**——文件缺失（404）、格式不支持、
   * 自动播放被拦时，要让调用方回退合成音，而不是"装作播了"。
   * 旧实现的 `const p = a.play(); return true;` 破坏了这个契约：`.catch(()=>{})` 把
   * reject 吞掉又无条件返回 true，调用方 `if (playFileSound(...)) return;` 于是**永不回退**，
   * 结果完全没声音（静默失败，最难查）。
   *
   * 回退触发（两条都要覆盖，不同浏览器走的不一样）：
   *  - `play()` 返回的 Promise reject（自动播放被拦 / 解码失败）；
   *  - 音频元素 `error` 事件（404 等加载错误常走这条）。
   * 同步构造 / `play()` 同步抛错 → 返回 false，由调用方**立刻**回退。
   *
   * @param {string} path
   * @param {{volume?:number, rate?:number}} [opts]
   * @param {Function} [onFail] 异步失败时的回退回调（合成音）
   * @returns {boolean} true=已顶上真实音频（失败会经 onFail 回退）；false=立刻失败，调用方自行回退
   */
  function playFileSound(path, opts, onFail) {
    let a;
    try {
      a = new global.Audio(encodeURI(path));
    } catch (_) {
      return false; // 连元素都建不出：交给调用方回退
    }
    a._tdSfx = true;   // 音效：不参与 BGM 单通道独占（可与 BGM 同时出声）
    a.volume = opts && opts.volume != null ? opts.volume : 1;
    if (opts && opts.rate) a.playbackRate = opts.rate;
    let settled = false;
    const fallback = () => {
      if (settled) return;   // 只回退一次（error 与 promise reject 可能都来）
      settled = true;
      if (typeof onFail === 'function') { try { onFail(); } catch (_) {} }
    };
    a.onerror = fallback;    // 404/格式不支持：多数浏览器走 error 事件
    let p;
    try {
      p = a.play();
    } catch (_) {
      settled = true;        // 同步抛：返回 false 让调用方立刻回退；标记已决，避免再触发 onerror 重复
      return false;
    }
    if (p && typeof p.catch === 'function') p.catch(fallback);
    return true;
  }

  // ==================================================================
  // BGM 三轨（2026-10-07）：菜单 / 开局 / 终盘
  //  - menu：没有对局时（大厅/个人页等）循环
  //  - game：对局进行中循环（玩家装备的 BGM 会覆盖这一轨）
  //  - endgame：进入读秒时切换循环
  // 全局音乐开关独立于行棋音效（右上角 🔊/🔇 控制，持久化在 Settings.music）。
  // ⚠️ 2026-10-21 商城化：代码不再内置任何 BGM；默认三轨 null（静音）。
  // 素材缺失/自动播放被拦 → **静音**，不再合成 ambient pad。
  // ==================================================================

  let bgmEl = null;        // 当前 <audio>（素材路径）
  let bgmUrl = null;       // 当前素材 URL（切换/判等用）
  let bgmMode = null;      // 当前实际出声的路径：'file' | null
  let bgmPhase = 'menu';   // 'menu' | 'game' | 'endgame'
  // 默认全静音；登录后 initFromServer 用后台系统轨 / 玩家装备覆盖。
  let bgmTracks = {
    menu: null,
    game: null,
    endgame: null,
  };
  let bgmMusicOn = true;   // 全局音乐开关（独立于行棋音效 enabled；初始从 Settings 读）
  if (global.Settings) {
    try { bgmMusicOn = global.Settings.get('music') !== false; } catch (_) { /* 默认开 */ }
  }
  let bgmFailed = null;    // 最近一次确认缺失的素材 URL（避免每次同步都重试 404）
  let bgmGen = 0;          // 重建代数：迟到的失败回调不得误伤新曲

  // ⚠️ 2026-10-08：对局中「自己 + 对手」开局曲交替循环
  let bgmOpponentUrl = null;   // 对手开局曲 URL（state.players.opp.bgm）
  let bgmPlayOpponent = true;  // 设置项 playOpponentBgm
  let bgmAltIndex = 0;         // 0=自己的曲，1=对手的曲（game 轨交替）
  let bgmVolume = 0.5;         // 音量 0–1（Settings.musicVolume / 100）
  if (global.Settings) {
    try {
      const v = Number(global.Settings.get('musicVolume'));
      if (Number.isFinite(v)) bgmVolume = Math.min(1, Math.max(0, v / 100));
      bgmPlayOpponent = global.Settings.get('playOpponentBgm') !== false;
    } catch (_) { /* 默认 50% / 开 */ }
  }

  /** BGM 音量：0.7 × 用户百分比（50% → 0.35，与历史默认一致；100% → 0.7） */
  function bgmGain() {
    return 0.7 * bgmVolume;
  }

  /**
   * 对外暴露当前 BGM 音量（0–1），给「试听」这类旁路播放用。
   *
   * ⚠️ 2026-10-11 修：装扮页试听此前把音量写死成 0.7，而实际 BGM 是 0.7×用户百分比
   * （默认 50% → 0.35）——试听听感**比正式播放响一倍**，用户误以为"正式播放会是这个音量"。
   * 试听应与用户设置的音量完全一致，故统一从这里取。
   */
  function bgmVolumeValue() {
    return bgmGain();
  }

  /** 读全局音乐开关（内存态；由 setMusicOn / applyMusicOn 同步，初始从 Settings 读） */
  function musicOn() {
    return bgmMusicOn;
  }

  /** 停掉一切 BGM，并清空状态 */
  function bgmStopAudio() {
    if (bgmEl) { try { bgmEl.pause(); } catch (_) {} }
    bgmEl = null;
    bgmUrl = null;
    bgmMode = null;
  }

  function bgmStartFile(url, name) {
    // BGM 单通道：主 BGM 起播时，试听与原生音频让位（最新开始播放的胜出）
    _dropPreview(true);
    pauseExternalAudios(null);
    const gen = ++bgmGen;
    let settled = false;
    /** permanent=true 表示素材确实坏了（404），记下来别反复重试 */
    const fail = (permanent) => {
      if (gen !== bgmGen || settled) return;
      settled = true;
      if (permanent) bgmFailed = url;
      if (bgmEl) { try { bgmEl.pause(); } catch (_) {} }
      bgmEl = null;
      bgmUrl = null;
      bgmMode = null;
      // 2026-10-21：素材缺失/被拦 → 静音（不再合成 pad）
    };
    try {
      const a = new global.Audio(encodeURI(url));
      a._tdBgm = true;
      // ⚠️ 2026-10-08：game 轨可与对手曲交替 → 不 loop，用 onended 切下一轮
      const alt = bgmPhase === 'game' && bgmOpponentUrl && bgmPlayOpponent
        && bgmOpponentUrl !== bgmTracks.game;
      a.loop = !alt;
      a.volume = bgmGain();
      a.onerror = () => fail(true);
      // ⚠️ 2026-10-08（SPA 迁移）：文档不再随切页销毁，`<audio>` 常驻于外壳，
      // 同一首曲自然从当前时间点继续 —— 无需再把 currentTime 写 sessionStorage、
      // 换页重建后再 seek 回去（那套「停止→重开→快进」必有静音间隙 + metadata 竞态）。
      // 这里保留「同曲不重建」的幂等（见 bgmSync），它才是真正有效的防重建。
      if (alt) {
        a.onended = () => {
          if (gen !== bgmGen) return;
          bgmAltIndex = bgmAltIndex === 0 ? 1 : 0;
          bgmSync(true);
        };
      }
      let p;
      try { p = a.play(); } catch (_) { fail(true); return; }
      if (gen !== bgmGen || settled) return;
      // play() 被拒（多半是自动播放策略）：**不**记 bgmFailed —— 手势解锁后要能重试
      if (p && p.catch) p.catch(() => fail(false));
      bgmEl = a;
      bgmUrl = url;
      bgmMode = 'file';
    } catch (_) { fail(true); }
  }

  /** 当前轨应播的 URL（game 轨在「自己/对手」间交替） */
  function currentTrackUrl() {
    if (bgmPhase === 'game' && bgmOpponentUrl && bgmPlayOpponent
      && bgmOpponentUrl !== bgmTracks.game) {
      return bgmAltIndex === 1 ? bgmOpponentUrl : (bgmTracks.game || bgmOpponentUrl);
    }
    return bgmTracks[bgmPhase] || null;
  }

  /**
   * 同步当前轨播放（幂等）。全局音乐关 / 当前轨无曲 → 停。
   * @param {boolean} [force] 强制重建（换轨/换曲时 true）
   */
  function bgmSync(force) {
    const wantOn = musicOn();
    const url = wantOn ? currentTrackUrl() : null;
    const name = url ? url.split('/').pop().replace(/\.[^.]+$/, '') : bgmPhase;

    if (!wantOn) {
      // 音乐关：主 BGM 与试听一起停（BGM 类全静音）
      bgmStopAudio();
      _dropPreview(true);
      return;
    }

    // ⚠️ 同一首曲已在播/暂停 → 只恢复，不重建（重建会丢失播放进度）
    if (url && bgmMode === 'file' && bgmUrl === url && bgmEl) {
      // 试听 / 原生音频正在播时不要抢回来
      if (bgmEl.paused && !anyBgmActive()) {
        try { const p = bgmEl.play(); if (p && p.catch) p.catch(() => {}); } catch (_) {}
      }
      return;
    }

    bgmStopAudio();
    if (!url) return;
    // ⚠️ 2026-10-08：素材确认缺失 → 静默（不再合成电子音兜底）
    if (bgmFailed === url) return;
    bgmStartFile(url, name);
  }

  /**
   * 设置三轨曲目 URL（null = 该轨静音）。
   * @param {{menu?:string|null, game?:string|null, endgame?:string|null}} tracks
   */
  function setTracks(tracks) {
    if (!tracks || typeof tracks !== 'object') return;
    for (const k of ['menu', 'game', 'endgame']) {
      if (tracks[k] !== undefined) bgmTracks[k] = tracks[k] || null;
    }
    bgmSync(true);
  }

  /**
   * 切换播放阶段（换曲）。
   * @param {'menu'|'game'|'endgame'} phase
   */
  function setPhase(phase) {
    const p = phase === 'game' || phase === 'endgame' ? phase : 'menu';
    if (p === bgmPhase) { bgmSync(false); return; }
    bgmPhase = p;
    bgmAltIndex = 0; // 换阶段从自己的曲起播
    bgmSync(true);
  }

  /**
   * ⚠️ 2026-10-08：设置对手开局曲（对局中交替播放）。
   * @param {string|null} url
   */
  function setOpponentTrack(url) {
    const next = url || null;
    if (next === bgmOpponentUrl) return;
    bgmOpponentUrl = next;
    bgmAltIndex = 0;
    bgmSync(true);
  }

  /** 音量（0–100 百分比；由 Settings.musicVolume 同步） */
  function applyMusicVolume(pct) {
    const v = Number(pct);
    bgmVolume = Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : 0.5;
    if (bgmEl) { try { bgmEl.volume = bgmGain(); } catch (_) {} }
  }

  function applyPlayOpponentBgm(on) {
    bgmPlayOpponent = !!on;
    bgmAltIndex = 0;
    bgmSync(true);
  }

  function getPhase() { return bgmPhase; }
  function getTracks() { return { ...bgmTracks }; }

  /** 全局音乐开关（写 Settings.music 并同步内部状态） */
  function setMusicOn(on) {
    const v = !!on;
    bgmMusicOn = v;
    if (global.Settings) {
      try { global.Settings.set('music', v); } catch (_) { /* 仅内存 */ }
    }
    bgmSync(true);
  }

  /** 仅同步内部状态（Settings.apply 调用）；不可回调 setMusicOn */
  function applyMusicOn(on) {
    bgmMusicOn = !!on;
    bgmSync(true);
  }

  function isMusicOn() { return musicOn(); }

  /** 调试/测试：当前 BGM 状态 */
  function bgmState() {
    return {
      phase: bgmPhase,
      tracks: { ...bgmTracks },
      opponent: bgmOpponentUrl,
      altIndex: bgmAltIndex,
      volume: bgmVolume,
      mode: bgmMode,
      url: bgmUrl,
      musicOn: musicOn(),
    };
  }

  // 兼容旧 API：bgmStart = 进入对局；bgmStop = 回菜单
  function bgmStart() { setPhase('game'); }
  function bgmStop() { setPhase('menu'); }

  // ==================================================================
  // BGM 单通道独占（2026-12-19 用户要求）：「bgm 类只能同时播放一种，用代码控制，
  // 比如商城预览时，暂时把主页的 bgm 静音，音效不限制」。
  //  - 主 BGM（三轨，bgmEl）、试听（previewEl）、页面上的原生媒体元素
  //    （如后台素材库的 <audio controls>）同属 BGM 类；
  //  - 谁开始播，其他 BGM 类立即暂停（最新开始的胜出）；停播后若音乐开关
  //    开着且无别的 BGM 在播，主 BGM 从暂停点恢复；
  //  - 音效（playFileSound 建的元素，标记 _tdSfx）完全不参与，不限制。
  // ==================================================================
  let previewEl = null;      // 当前试听 <audio>
  const extAudios = [];      // 页面上的原生媒体元素（非 Sound 所有）

  function anyExternalPlaying() {
    for (const el of extAudios) {
      if (el && !el.paused) return true;
    }
    return false;
  }

  function anyBgmActive() {
    return !!(previewEl && !previewEl.paused) || anyExternalPlaying();
  }

  function pauseMainBgmForExclusive() {
    if (bgmEl && !bgmEl.paused) { try { bgmEl.pause(); } catch (_) {} }
  }

  function pauseExternalAudios(except) {
    for (const el of extAudios) {
      if (el && el !== except && !el.paused) { try { el.pause(); } catch (_) {} }
    }
  }

  /** 其他 BGM 类都停了 → 恢复主 BGM（从暂停点续播；音乐关则不动） */
  function resumeMainBgmIfIdle() {
    if (anyBgmActive()) return;
    if (!musicOn()) return;
    if (bgmEl && bgmMode === 'file' && bgmEl.paused) {
      try { const p = bgmEl.play(); if (p && p.catch) p.catch(() => {}); } catch (_) {}
    }
  }

  /** 丢弃当前试听。noResume=true 用于「马上要有别的 BGM 顶上来」的场景，不闪回主 BGM */
  function _dropPreview(noResume) {
    const el = previewEl;
    previewEl = null;
    if (el) {
      try { el.onended = null; el.onerror = null; } catch (_) {}
      try { el.pause(); } catch (_) {}
    }
    if (!noResume) resumeMainBgmIfIdle();
  }

  /**
   * 播放一条 BGM 试听（与主 BGM / 其他 BGM 类互斥）。
   * @param {string} url
   * @param {{onEnded?:Function, onError?:(reason:'error'|'blocked')=>void}} [handlers]
   * @returns {boolean} false = 元素建不出/同步即失败
   */
  function playBgmPreview(url, handlers) {
    if (!url) return false;
    _dropPreview(true);            // 换试听：停旧的，不闪回主 BGM
    pauseMainBgmForExclusive();    // 主页 / 对局 BGM 暂时静音
    pauseExternalAudios(null);     // 页面上的原生音频也让位
    let a;
    try { a = new global.Audio(encodeURI(url)); } catch (_) { return false; }
    a._tdBgm = true;
    a.volume = bgmVolumeValue();   // 试听音量 = 用户设置的 BGM 音量（0.7 × 用户百分比）
    const h = handlers || {};
    let settled = false;
    const finish = (cb, arg) => {
      if (settled) return;
      settled = true;
      if (previewEl === a) previewEl = null;
      try { a.pause(); } catch (_) {}
      if (typeof cb === 'function') { try { cb(arg); } catch (_) {} }
      resumeMainBgmIfIdle();
    };
    previewEl = a;
    a.onended = () => finish(h.onEnded);
    a.onerror = () => finish(h.onError, 'error');
    let p;
    try { p = a.play(); } catch (_) {
      if (previewEl === a) previewEl = null;
      settled = true;
      resumeMainBgmIfIdle();
      return false;
    }
    if (p && p.catch) p.catch(() => finish(h.onError, 'blocked'));
    return true;
  }

  /** 停止试听并恢复主 BGM（若音乐开且无其他 BGM 类在播） */
  function stopBgmPreview() { _dropPreview(false); }

  function isBgmPreview() { return !!previewEl; }

  // 原生媒体元素（如后台素材库的 <audio controls>）也纳入 BGM 单通道：
  // 媒体事件不冒泡，但在 document 上以捕获阶段监听可以收到。
  try {
    if (global.document && global.document.addEventListener) {
      global.document.addEventListener('play', (e) => {
        const t = e && e.target;
        if (!t || typeof t.pause !== 'function' || t._tdSfx || t._tdBgm) return;
        if (extAudios.indexOf(t) === -1) extAudios.push(t);
        _dropPreview(true);            // 试听让位
        pauseMainBgmForExclusive();    // 主 BGM 让位
        pauseExternalAudios(t);        // 其他原生音频让位
      }, true);
      const onExtStopped = (e) => {
        const t = e && e.target;
        if (!t || t._tdSfx || t._tdBgm) return;
        if (extAudios.indexOf(t) === -1) return;
        resumeMainBgmIfIdle();
      };
      global.document.addEventListener('pause', onExtStopped, true);
      global.document.addEventListener('ended', onExtStopped, true);
    }
  } catch (_) { /* 测试环境 / 老浏览器：忽略 */ }

  // ⚠️ 2026-10-08（SPA 迁移）：跨页续播不再走 sessionStorage。
  // 单文档常驻后 `bgmEl` 自始至终是同一个 <audio>，切页自然连续；
  // 原 saveBgmPosition / restoreBgmPosition 已删除（那是「整页跳转销毁文档」的补丁）。

  /** 对局开始：上扬双音 */
  function playStart() {
    if (!enabled) return;
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = MASTER * 0.8;
    master.connect(ac.destination);
    [523, 784].forEach((f, i) => {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = ac.createGain();
      const t = t0 + i * 0.09;
      env(g, t, 0.7, 0.18);
      osc.connect(g).connect(master);
      osc.start(t);
      osc.stop(t + 0.2);
    });
  }

  /** 对局结束：下行双音 */
  function playEnd() {
    if (!enabled) return;
    const ac = ensureCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = MASTER * 0.8;
    master.connect(ac.destination);
    [392, 262].forEach((f, i) => {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = ac.createGain();
      const t = t0 + i * 0.12;
      env(g, t, 0.7, 0.22);
      osc.connect(g).connect(master);
      osc.start(t);
      osc.stop(t + 0.25);
    });
  }

  /**
   * 设置音效开关。持久化统一交给 Settings（§S1）——它变更后会回调 `applyEnabled()`
   * 同步这里的内部状态。Settings 未加载时退回旧键，保证单独打开 sound.js 也能用。
   */
  function setEnabled(on) {
    if (global.Settings) { global.Settings.set('sound', !!on); return; }
    enabled = !!on;
    if (!enabled) pendingImpact = null;
    try { localStorage.setItem(SOUND_KEY, enabled ? 'on' : 'off'); } catch (_) {}
  }

  /**
   * 仅同步内部状态（由 Settings.apply 调用）。
   * ⚠️ 这里**不可**再调 setEnabled，否则会 set → apply → set 递归。
   * 注意：行棋音效开关**不再**联动 BGM（2026-10-07 音乐独立开关）。
   */
  function applyEnabled(on) {
    enabled = !!on;
    if (!enabled) pendingImpact = null;   // 静音：丢弃尚未解锁补播的那一条
  }

  function isEnabled() { return enabled; }

  // ==================================================================
  // 初始化（2026-10-07）：从服务端拉三轨配置 + 本机已装备的对局曲
  // ==================================================================
  const BGM_GAME_KEY = 'tdshogi_bgm_game_url';

  /**
   * 装备 BGM 后由装扮页调用：覆盖「开局」轨并记住（刷新后仍生效）。
   * @param {string|null} url 站内音频 URL；null = 恢复系统默认开局曲
   */
  function setGameTrackOverride(url) {
    try {
      if (url) localStorage.setItem(BGM_GAME_KEY, url);
      else localStorage.removeItem(BGM_GAME_KEY);
    } catch (_) { /* 隐私模式：忽略 */ }
    if (url) setTracks({ game: url });
    else {
      bgmTracks.game = null;
      initFromServer();
    }
  }

  function gameTrackOverride() {
    try { return localStorage.getItem(BGM_GAME_KEY) || null; } catch (_) { return null; }
  }

  /**
   * 棋盘纹理（装扮 board 槽）。写入 CSS 变量，所有已渲染棋盘立即生效：
   * `.shogi-board` 的 background-image 第三层读取 `--board-skin`。
   * 传 null / 空 → 移除变量，回落到基础桧木渐变。
   */
  function setBoardSkin(url) {
    const doc = global.document;
    const root = doc && doc.documentElement;
    if (!root || !root.style) return;
    try {
      if (url) {
        const safe = String(url).replace(/["\\\n\r]/g, '');
        root.style.setProperty('--board-skin', `url("${safe}")`);
      } else {
        root.style.removeProperty('--board-skin');
      }
    } catch (_) { /* 老浏览器不支持 CSS 变量：保持基础木纹 */ }
  }

  /**
   * 页面加载后拉取 BGM 三轨并起菜单曲。
   * ⚠️ 2026-10-08：带上会话令牌 —— 登录玩家返回**装备的**三首（默认自带），
   * 游客走系统默认轨。
   */
  let serverInitSeq = 0; // 身份/重拉序号：迟到的旧响应不得覆盖当前身份的 BGM、图集、棋盘纹理与读秒音

  function currentAccountToken() {
    try {
      const g = JSON.parse(localStorage.getItem('tdshogi_guest') || 'null');
      if (g && g.id && String(g.id).includes('.')) return String(g.id);
    } catch (_) { /* ignore */ }
    return null;
  }

  function initFromServer() {
    const token = currentAccountToken();
    const request = ++serverInitSeq;
    // 记录发起时的权威装扮版本：若期间已有更新的快照/换装，只应用 BGM 三轨，
    // 不让旧响应用旧图集/棋盘纹理/读秒音覆盖新快照（同账号同样适用）。
    const appearanceVersion = global.ProfileItems && typeof global.ProfileItems.getAppearanceVersion === 'function'
      ? global.ProfileItems.getAppearanceVersion() : null;

    const applyRoles = (roles) => {
      if (!roles || typeof roles !== 'object') return;
      setTracks({
        menu: roles.menu || null,
        game: roles.game || null,
        endgame: roles.endgame || null,
      });
      if (bgmPhase === 'menu') setPhase('menu');
    };

    /** 棋子图集 / 棋盘纹理 / 读秒音（装扮装备）——写入全局供 board.js / playByoyomi 使用 */
    const applyAppearance = (ap) => {
      if (!ap || typeof ap !== 'object') return;
      try {
        // atlas=null ⇒ 回到游戏基础图集（不是商品默认装扮）；byoyomi=null ⇒ 静音
        if ('atlas' in ap) global.PIECE_ATLAS_DEFAULT = ap.atlas || 'pieces/kinki.png';
        if ('board' in ap) setBoardSkin(ap.board || null);
        if ('byoyomi' in ap) setByoyomiVariant(ap.byoyomi || null);
        // 让已渲染的棋盘按新图集重画（play.js / review.js 监听此事件）
        if (global.document && global.document.dispatchEvent) {
          global.document.dispatchEvent(new global.CustomEvent('tdshogi-appearance'));
        }
      } catch (_) { /* 外观失败不影响 BGM */ }
    };

    try {
      const opts = token ? { headers: { 'x-account-token': token } } : {};
      fetch('/api/items/bgm-roles', opts)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          // 身份已切换 / 已有更新的重拉请求 → 整个旧响应丢弃（不写 BGM 三轨与装扮全局）
          if (request !== serverInitSeq || token !== currentAccountToken()) return;
          if (!d || !d.ok) return;
          applyRoles(d.roles);
          const nowVersion = global.ProfileItems && typeof global.ProfileItems.getAppearanceVersion === 'function'
            ? global.ProfileItems.getAppearanceVersion() : null;
          if (d.appearance && (appearanceVersion === null || nowVersion === appearanceVersion)) {
            applyAppearance(d.appearance);
          }
        })
        .catch(() => {});
    } catch (_) { /* 无 fetch：保持默认 */ }
  }

  // ==================================================================
  // 自动播放解锁（浏览器策略）：首次用户手势后起 BGM / 恢复 AudioContext。
  // 首页等非对局页没有 play.js 的 pointerdown 钩子，必须在这里兜底。
  // ==================================================================
  function unlockAudio() {
    try { ensureCtx(); } catch (_) { /* 无 AudioContext */ }
    if (musicOn()) bgmSync(true);
  }
  try {
    if (global.document && global.document.addEventListener) {
      for (const ev of ['pointerdown', 'click', 'keydown', 'touchstart']) {
        global.document.addEventListener(ev, unlockAudio, { once: true, passive: true });
      }
      // ⚠️ 2026-10-08（SPA 迁移）：不再需要 pagehide/beforeunload 存续播位置，
      // 也不再需要每 2 秒定时写 sessionStorage —— 文档常驻，<audio> 不销毁。
    }
  } catch (_) { /* 测试环境 */ }

  // 页面加载后立即拉轨并尝试起菜单曲（可能被自动播放策略拦下，手势后再起）
  if (global.document && global.document.addEventListener) {
    const boot = () => { try { initFromServer(); bgmSync(false); } catch (_) {} };
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  }

  global.Sound = {
    playMove, playCapture, playByoyomi, playStart, playEnd,
    // 统一打击音（2026-12-27）：落子/打子/吃子/升变/将军分级
    playImpact, normalizeImpact, impactAudible,
    playMinuteWarning, playByoyomiMark,
    variant, setByoyomiVariant, setBoardSkin,
    // 读秒语音包（2026-10-12）：报时决策 + 播报 + manifest 加载
    chooseCountdown, announceCountdown, loadVoicePack, hasVoicePack,
    // BGM 三轨（2026-10-07）+ 音量 / 对手 BGM 交替（2026-10-08）
    setTracks, setPhase, getPhase, getTracks,
    setOpponentTrack, applyMusicVolume, applyPlayOpponentBgm,
    setMusicOn, applyMusicOn, isMusicOn,
    setGameTrackOverride, gameTrackOverride, initFromServer,
    bgmStart, bgmStop, bgmSync, bgmState,
    bgmVolumeValue,
    playBgmPreview, stopBgmPreview, isBgmPreview,
    setEnabled, applyEnabled, isEnabled, ensureCtx,
  };
})(window);
