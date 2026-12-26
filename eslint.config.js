'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const rules = {
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
  'no-empty': ['error', { allowEmptyCatch: true }],
  // 现有代码的风格类问题，先记为警告，改到时顺手清
  'no-useless-assignment': 'warn',
  'no-useless-escape': 'warn',
  'preserve-caught-error': 'warn',
  // 中文全角空格在注释、字符串里是正常内容
  'no-irregular-whitespace': ['error', { skipComments: true, skipStrings: true, skipTemplates: true, skipRegExps: true }],
  'no-control-regex': 'off',
};

module.exports = [
  { ignores: ['node_modules/**', 'data/**', 'public/engine/**', 'public/js/app.bundle.js', 'public/uploads/**'] },
  js.configs.recommended,
  {
    files: ['server.js', 'src/**/*.js', 'scripts/**/*.js', 'tests/**/*.js', 'eslint.config.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules,
  },
  {
    // 浏览器脚本靠全局变量互相引用，no-undef 会全是误报
    files: ['public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, ...globals.serviceworker, ...globals.worker } },
    rules: { ...rules, 'no-undef': 'off', 'no-redeclare': 'off' },
  },
  {
    // 从大页面拆出的模块：依赖全部经 ctx 注入，可以开 no-undef 防漏引用
    files: ['public/js/{review-analysis,review-palette,review-share,profile-items}.js'],
    languageOptions: { globals: { global: 'readonly' } },
    rules: { 'no-undef': 'error' },
  },
];
