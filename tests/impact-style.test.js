'use strict';

/** impactStyle 设置与异常值回退的紧凑单测；棋盘渲染由浏览器套件覆盖。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SETTINGS_SRC = fs.readFileSync(path.join(__dirname, '..', 'public/js/settings.js'), 'utf8');

function makeSettings(storage) {
  const classList = { toggle() {} };
  const sandbox = {
    localStorage: storage || {
      map: new Map(),
      getItem(k) { return this.map.has(k) ? this.map.get(k) : null; },
      setItem(k, v) { this.map.set(k, String(v)); },
    },
    document: {
      documentElement: { classList, style: { setProperty() {} } },
      body: { classList },
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: () => {},
    },
    console,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SETTINGS_SRC, sandbox, { filename: 'settings.js' });
  return { Settings: sandbox.Settings, storage: sandbox.localStorage };
}

test('impactStyle：select 三档，默认 classic，独立于 animeMode', () => {
  const { Settings } = makeSettings();
  assert.strictEqual(Settings.DEFAULTS.impactStyle, 'classic');
  const item = Settings.SCHEMA.find((it) => it.key === 'impactStyle');
  assert.strictEqual(item.type, 'select');
  assert.strictEqual(item.group, '显示');
  assert.deepStrictEqual(Array.from(item.options, (o) => String(o[0])), ['classic', 'cartoon', 'anime']);
  Settings.set('animeMode', 'classic');
  assert.strictEqual(Settings.set('impactStyle', 'anime'), true);
  assert.strictEqual(Settings.get('impactStyle'), 'anime');
  assert.strictEqual(Settings.get('animeMode'), 'classic');
  Settings.set('animeMode', 'full');
  assert.strictEqual(Settings.get('impactStyle'), 'anime');
});

test('impactStyle：持久化刷新保留，非法存储值与非法写入回退 classic', () => {
  const env = makeSettings();
  env.Settings.set('impactStyle', 'cartoon');
  assert.strictEqual(env.Settings.get('impactStyle'), 'cartoon');
  const saved = JSON.parse(env.storage.map.get('tdshogi_settings'));
  assert.strictEqual(saved.impactStyle, 'cartoon');

  const reloaded = makeSettings(env.storage);
  assert.strictEqual(reloaded.Settings.get('impactStyle'), 'cartoon');

  saved.impactStyle = 'neon';
  env.storage.map.set('tdshogi_settings', JSON.stringify(saved));
  const broken = makeSettings(env.storage);
  assert.strictEqual(broken.Settings.get('impactStyle'), 'classic');

  assert.strictEqual(broken.Settings.set('impactStyle', 'bogus'), false, '已是默认值时不广播');
  assert.strictEqual(broken.Settings.get('impactStyle'), 'classic');
  broken.Settings.set('impactStyle', 'cartoon');
  assert.strictEqual(broken.Settings.set('impactStyle', 'bogus'), true);
  assert.strictEqual(broken.Settings.get('impactStyle'), 'classic');
});