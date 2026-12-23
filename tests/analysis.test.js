'use strict';

const test = require('node:test');
const assert = require('node:assert');
const AnalysisEngine = require('../public/js/analysis');

test('引擎以 usi 协议启动，并拿到完整走法', async (t) => {
  const sent = [];
  class FakeWorker {
    constructor() { setImmediate(() => this.onmessage({ data: { t: 'ready' } })); }

    postMessage({ line }) {
      if (!line) return;
      sent.push(line);
      const reply = (l) => setImmediate(() => this.onmessage({ data: { t: 'line', line: l } }));
      if (line === 'usi') reply('usiok');
      if (line === 'isready') reply('readyok');
      if (line.startsWith('go ')) reply('bestmove 7g7f');
    }

    terminate() {}
  }
  const stubs = { Worker: FakeWorker, location: { href: 'http://localhost/' }, localStorage: undefined };
  for (const [name, value] of Object.entries(stubs)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }

  await AnalysisEngine.analyze({ id: 'x', moves: ['7g7f', '3c3d'] });

  assert.strictEqual(sent[0], 'usi');
  assert.ok(sent.some((l) => l.startsWith('position sfen ') && l.endsWith(' moves 7g7f 3c3d')), sent.join('\n'));
});
