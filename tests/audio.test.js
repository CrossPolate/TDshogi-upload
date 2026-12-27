'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const audio = require('../src/items/audio');

const asset = (p) => fs.readFileSync(path.join(__dirname, '..', 'public', 'sound', p));

/** 1 秒单声道 16bit 静音 WAV */
function wav(rate = 44100) {
  const data = rate * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0); b.writeUInt32LE(36 + data, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(data, 40);
  return b;
}

for (const [name, buf, kind] of [
  ['wav', wav(), 'wav'],
  ['ogg', asset('packs/byoyomi-sample-v1/count-01.ogg'), 'ogg'],
  ['mp3', asset('pieces/pieces_wood.mp3'), 'mp3'],
]) {
  test(`解析 ${name}`, async () => {
    const r = await audio.probe(buf);
    assert.ok(r.ok, r.error);
    assert.strictEqual(r.info.kind, kind);
    assert.ok(r.info.durationMs > 0);
    assert.ok(r.info.sampleRate >= 22050);
    assert.ok(r.info.channels >= 1);
  });
}

test('WAV 的时长与参数准确', async () => {
  const { info } = await audio.probe(wav(48000));
  assert.deepStrictEqual([info.durationMs, info.sampleRate, info.channels], [1000, 48000, 1]);
});

test('读秒示例包按标称码率判断，不报码率偏低', async () => {
  const r = await audio.validateByoyomiCue(asset('packs/byoyomi-sample-v1/count-01.ogg'), 'count-01');
  assert.ok(r.ok, r.error);
  assert.strictEqual(r.info.bitrate, 96000);
  assert.ok(!r.warnings.some((w) => w.includes('码率')), r.warnings.join());
});

test('拒绝非音频与损坏文件', async () => {
  assert.strictEqual((await audio.probe(Buffer.from('not audio at all'))).code, 'BAD_AUDIO');
  assert.strictEqual((await audio.probe(Buffer.from('OggS\0\0\0\0garbage'))).code, 'BAD_AUDIO');
});
