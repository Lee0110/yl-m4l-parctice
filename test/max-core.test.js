'use strict';

// 在 Node vm 中用假的 Max 环境运行 build/core.bundle.js，验证胶水层的事件转发与快照输出。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bundlePath = path.join(__dirname, '..', 'build', 'core.bundle.js');

function loadCore(overrides) {
  const posted = [];
  const out0 = [];
  const out1 = [];
  const values = Object.assign({
    current_song_time: 8.5,
    tempo: 120,
    is_playing: 1,
    loop: 1,
    loop_start: 4,
    loop_length: 8,
  }, overrides || {});
  class FakeLiveAPI {
    constructor(cb, p) {
      if (typeof cb === 'string') { p = cb; cb = null; }
      this._path = p || '';
      this.path = '"' + this._path + '"';
      this.unquotedpath = this._path;
      this.id = (this._path === 'live_set') ? 1 : 0;
    }
    get(prop) { return [values[prop]]; }
    getstring(prop) { return ''; }
    getcount(child) { return 0; }
    call() { return '{"notes":[]}'; }
  }
  const context = {
    post: (s) => posted.push(String(s)),
    outlet: (index, ...args) => {
      if (index === 0) out0.push(...args);
      else if (index === 1) out1.push(args);
    },
    LiveAPI: FakeLiveAPI,
    Date, Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseFloat, parseInt,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  const code = fs.readFileSync(bundlePath, 'utf8');
  vm.runInContext(code, context, { filename: 'core.bundle.js' });
  return { context, posted, out0, out1 };
}

test('max-core：未 init 时 bang 不输出；init 后 bang 输出 ylsnap 快照', () => {
  const { context, out1 } = loadCore();
  context.bang();
  assert.equal(out1.length, 0);
  context.init();
  context.bang();
  assert.ok(out1.length >= 1);
  const [selector, json] = out1[out1.length - 1];
  assert.equal(selector, 'ylsnap');
  const snap = JSON.parse(json);
  assert.equal(snap.beat, 8.5);
  assert.equal(snap.bpm, 120);
  assert.equal(snap.playing, 1);
  assert.equal(snap.loop, 1);
  assert.equal(snap.loopStart, 4);
  assert.equal(snap.loopEnd, 12);
  assert.deepEqual(snap.livePitches, []);
});

test('max-core：原始字节经解析后按原顺序逐字节输出（Note/CC/Bend/Aftertouch/SysEx/运行状态）', () => {
  const { context, out0 } = loadCore();
  context.init();
  const bytes = [
    0x90, 60, 100,             // Note On
    0x90, 64, 80,              // Note On (running status next)
    64, 0,                     // Note On vel0 via running status
    0xB0, 64, 127,             // CC64 sustain
    0xE0, 0x00, 0x40,          // Pitch bend
    0xA0, 60, 40,              // Poly aftertouch
    0xC0, 5,                   // Program change
    0xD0, 77,                  // Channel pressure
    0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7, // SysEx
    0xF8,                      // realtime
    0x81, 60, 0,               // Note Off ch2
  ];
  for (const b of bytes) context.msg_int(b);
  // 运行状态在输出端补回显式状态字节，语义与原消息相同
  assert.deepEqual(out0, [
    0x90, 60, 100,
    0x90, 64, 80,
    0x90, 64, 0,
    0xB0, 64, 127,
    0xE0, 0x00, 0x40,
    0xA0, 60, 40,
    0xC0, 5,
    0xD0, 77,
    0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7,
    0xF8,
    0x81, 60, 0,
  ]);
});

test('max-core：无重叠的现场 Note Off 即时输出；现场同音重叠时按来源计数', () => {
  const { context, out0 } = loadCore();
  context.init();
  for (const b of [0x90, 60, 100]) context.msg_int(b);
  assert.deepEqual(out0, [0x90, 60, 100]);
  // 设备演示音同音叠加（通过全局 arbiter 模拟 M1 调度器调用）
  const demo = context.engine.arbiter.demoNoteOn(0, 60, 80);
  for (const b of demo) context.outlet(0, b);
  const before = out0.length;
  // 现场先松：被暂缓
  context.msg_int(0x90); context.msg_int(60); context.msg_int(0);
  assert.equal(out0.length, before);
  // 示范松开：发 Note Off
  const off = context.engine.arbiter.demoNoteOff(0, 60);
  for (const b of off) context.outlet(0, b);
  assert.deepEqual(out0.slice(before), [0x80, 60, 0]);
  // 实按层不再包含 60
  context.bang();
  const snaps = context.engine.getLivePitches();
  assert.deepEqual(snaps, []);
});

test('max-core：panic 只对含示范音的键发 Note Off 并清空', () => {
  const { context, out0 } = loadCore();
  context.init();
  context.engine.arbiter.demoNoteOn(0, 60, 80);
  context.engine.arbiter.liveNoteOn(0, 60, 90, [0x90, 60, 90]);
  context.engine.arbiter.liveNoteOn(0, 67, 90, [0x90, 67, 90]);
  out0.length = 0;
  context.panic();
  assert.deepEqual(out0, [0x80, 60, 0]);
  assert.deepEqual(context.engine.getLivePitches(), []);
});
