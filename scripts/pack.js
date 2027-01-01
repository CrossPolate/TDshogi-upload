#!/usr/bin/env node
/**
 * 由 public/js 源脚本重建 public/js/app.bundle.js。
 *   npm run pack -- app     重建
 *   npm run pack -- check   只检查 bundle 是否与源文件一致
 * 新增页面脚本时，按加载顺序登记到 FILES。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'public', 'js');
const OUT = path.join(DIR, 'app.bundle.js');

// 顺序即执行顺序，boot.js 必须最后
const FILES = [
  'a11y.js',
  'settings.js',
  'features.js',
  'analysis.js',
  'pwa.js',
  'sound.js',
  'util.js',
  'i18n.js',
  'rank.js',
  'nav.js',
  'api.js',
  'hovercard.js',
  'pieces.js',
  'piece-kinds.js',
  'fx.js',
  'board.js',
  'freeboard-dnd.js',
  'freeboard.js',
  'portrait.js',
  'anime.js',
  'stage.js',
  'router.js',
  'home.js',
  'lobby.js',
  'gallery.js',
  'tournaments.js',
  'tournament.js',
  'arenas.js',
  'profile-items.js',
  'profile.js',
  'friends.js',
  'notifications.js',
  'reset.js',
  'correspondence.js',
  'study.js',
  'puzzles.js',
  'practice-ai.js',
  'practice.js',
  'characters.js',
  'records-console.js',
  'tabs.js',
  'review-analysis.js',
  'review-palette.js',
  'review-share.js',
  'review.js',
  'play-clock.js',
  'play-chat.js',
  'play-demo.js',
  'play-views.js',
  'play.js',
  'admin-shell.js',
  'admin-records.js',
  'admin-users.js',
  'admin-audit.js',
  'admin-tournaments.js',
  'admin-seasons.js',
  'admin-moderation.js',
  'admin-console.js',
  'admin-items.js',
  'admin-puzzles.js',
  'admin.js',
  'boot.js',
];

/** 统一按 LF 读取/比较：Windows 上 core.autocrlf 把工作区换成 CRLF，但提交的 bundle 是 LF */
function readScript(file) {
  return fs.readFileSync(path.join(DIR, file), 'utf8').replace(/\r\n/g, '\n');
}

function readBundle() {
  return fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n');
}

function build() {
  return FILES.map((f) => `/* ==== js/${f} ==== */\n${readScript(f)}`).join('\n');
}

/** 磁盘上有、清单里没有的脚本（漏登记会导致页面静默缺功能） */
function unlisted() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.js') && f !== 'app.bundle.js' && !FILES.includes(f));
}

module.exports = { FILES, OUT, build, unlisted };

if (require.main === module) {
  const mode = process.argv[2] || 'app';
  const missing = unlisted();
  if (missing.length) {
    console.error(`未登记到 FILES 的脚本：${missing.join(', ')}`);
    process.exit(1);
  }
  if (mode === 'check') {
    if (readBundle() !== build()) {
      console.error('app.bundle.js 与源文件不一致，请运行 npm run pack -- app');
      process.exit(1);
    }
    console.log('app.bundle.js 与源文件一致');
  } else if (mode === 'app') {
    fs.writeFileSync(OUT, build());
    console.log(`已写入 app.bundle.js（${FILES.length} 个脚本）`);
  } else {
    console.error('用法：npm run pack -- app | check');
    process.exit(1);
  }
}
