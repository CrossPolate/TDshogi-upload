'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { OUT, build, unlisted } = require('../scripts/pack');

test('app.bundle.js 与源文件一致', () => {
  assert.ok(fs.readFileSync(OUT, 'utf8') === build(), '请运行 npm run pack -- app');
});

test('public/js 下的脚本都已登记', () => {
  assert.deepStrictEqual(unlisted(), []);
});
