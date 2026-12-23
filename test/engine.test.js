'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MidiStreamParser, MidiArbiter, isNoteAttack, isNoteRelease } = require('../src/core/engine.js');

function feedAll(parser, bytes) {
  const events = [];
  for (const b of bytes) events.push(...parser.feed(b));
  return events;
}

test('解析器：逐字节重组 3 字节通道消息并保留原始字节', () => {
  const p = new MidiStreamParser();
  assert.deepEqual(p.feed(0x90), []);
  assert.deepEqual(p.feed(60), []);
  const evs = p.feed(100);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, 'noteOn');
  assert.equal(evs[0].channel, 0);
  assert.equal(evs[0].note, 60);
  assert.equal(evs[0].velocity, 100);
  assert.deepEqual(evs[0].bytes, [0x90, 60, 100]);
});

test('解析器：力度 0 的 Note On 仍是 noteOn 事件但属于释放语义', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0x93, 64, 0]);
  assert.equal(evs[0].type, 'noteOn');
  assert.equal(evs[0].channel, 3);
  assert.equal(evs[0].velocity, 0);
  assert.equal(isNoteAttack(evs[0]), false);
  assert.equal(isNoteRelease(evs[0]), true);
  assert.deepEqual(evs[0].bytes, [0x93, 64, 0]);
});

test('解析器：运行状态可连续解析多个音符并按原字节保留', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0x92, 60, 80, 64, 90, 60, 0, 0x82, 64, 40]);
  assert.deepEqual(evs.map(e => e.type), ['noteOn', 'noteOn', 'noteOn', 'noteOff']);
  assert.deepEqual(evs[3].bytes, [0x82, 64, 40]);
  assert.equal(evs[2].channel, 2);
  assert.equal(evs[2].velocity, 0);
});

test('解析器：1 数据字节消息、CC、弯音、触后都正确', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0xC1, 7, 0xD2, 55, 0xE0, 0x00, 0x40, 0xA9, 60, 33, 0xB9, 64, 127]);
  assert.deepEqual(evs.map(e => e.type), ['program', 'chanTouch', 'pitchBend', 'polyTouch', 'cc']);
  assert.equal(evs[0].channel, 1);
  assert.equal(evs[0].program, 7);
  assert.equal(evs[1].pressure, 55);
  assert.equal(evs[2].lsb, 0);
  assert.equal(evs[2].msb, 64);
  assert.equal(evs[4].controller, 64);
  assert.equal(evs[4].value, 127);
});

test('解析器：SysEx 完整重组，实时字节可插入其间并立即输出', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0xF0, 0x7E, 0x00, 0xF8, 0x06, 0x01, 0xF7]);
  assert.deepEqual(evs.map(e => e.type), ['realtime', 'sysex']);
  assert.deepEqual(evs[0].bytes, [0xF8]);
  assert.deepEqual(evs[1].bytes, [0xF0, 0x7E, 0x00, 0x06, 0x01, 0xF7]);
  // realtime 不打断之后的音符解析
  const evs2 = feedAll(p, [0x90, 0x3C, 0x40]);
  assert.equal(evs2[0].type, 'noteOn');
});

test('解析器：SysEx 未闭合遇新状态时先送出已收字节，再解析新消息', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0xF0, 0x01, 0x02, 0x90, 60, 70]);
  assert.equal(evs.length, 2);
  assert.equal(evs[0].type, 'sysex');
  assert.deepEqual(evs[0].bytes, [0xF0, 0x01, 0x02]);
  assert.equal(evs[1].type, 'noteOn');
  assert.deepEqual(evs[1].bytes, [0x90, 60, 70]);
});

test('解析器：System Common 清除运行状态，孤立数据字节原样透传', () => {
  const p = new MidiStreamParser();
  const evs = feedAll(p, [0x90, 60, 70, 0xF2, 0x10, 0x20, 61, 62, 0xF6, 63]);
  assert.deepEqual(evs.map(e => e.type), ['noteOn', 'system', 'raw', 'raw', 'system', 'raw']);
  assert.deepEqual(evs[1].bytes, [0xF2, 0x10, 0x20]);
  assert.deepEqual(evs[2].bytes, [61]);
  assert.deepEqual(evs[3].bytes, [62]);
  assert.deepEqual(evs[4].bytes, [0xF6]);
  assert.deepEqual(evs[5].bytes, [63]);
});

test('仲裁：无重叠时现场 Note On/Off 立即原样转发', () => {
  const a = new MidiArbiter();
  assert.deepEqual(a.liveNoteOn(0, 60, 90, [0x90, 60, 90]), [0x90, 60, 90]);
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x80, 60, 0]), [0x80, 60, 0]);
  assert.deepEqual(a.getCounts(0, 60), { live: 0, demo: 0 });
  // 孤立 Note Off 原样透传
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x80, 60, 20]), [0x80, 60, 20]);
});

test('仲裁 B：示范先按住、现场后松手不截断示范，最后一个来源松开才发 Note Off', () => {
  const a = new MidiArbiter();
  assert.deepEqual(a.demoNoteOn(0, 60, 80), [0x90, 60, 80]);
  assert.deepEqual(a.demoNoteOn(0, 60, 70), [0x90, 60, 70]); // 同音重叠起音仍重触发
  assert.deepEqual(a.liveNoteOn(0, 60, 100, [0x90, 60, 100]), [0x90, 60, 100]);
  assert.deepEqual(a.getCounts(0, 60), { live: 1, demo: 2 });
  // 现场先松：暂缓，不发
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x90, 60, 0]), []);
  assert.deepEqual(a.getCounts(0, 60), { live: 0, demo: 2 });
  // 示范先释放一个：仍有一个示范来源
  assert.deepEqual(a.demoNoteOff(0, 60), []);
  // 最后一个示范来源松开：发 Note Off
  assert.deepEqual(a.demoNoteOff(0, 60), [0x80, 60, 0]);
  assert.deepEqual(a.getCounts(0, 60), { live: 0, demo: 0 });
});

test('仲裁 B：现场先按住、示范后松手不截断现场，现场松手发原始字节', () => {
  const a = new MidiArbiter();
  assert.deepEqual(a.liveNoteOn(0, 64, 100, [0x90, 64, 100]), [0x90, 64, 100]);
  assert.deepEqual(a.demoNoteOn(0, 64, 75), [0x90, 64, 75]);
  assert.deepEqual(a.demoNoteOff(0, 64), []); // 示范先松，现场仍按住
  assert.deepEqual(a.getCounts(0, 64), { live: 1, demo: 0 });
  assert.deepEqual(a.liveNoteRelease(0, 64, [0x90, 64, 0]), [0x90, 64, 0]);
  assert.deepEqual(a.getCounts(0, 64), { live: 0, demo: 0 });
});

test('仲裁：不同通道/音高互不影响；现场力度 0 Note On 作为释放', () => {
  const a = new MidiArbiter();
  a.demoNoteOn(0, 60, 80);
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x90, 60, 0]), []);
  assert.deepEqual(a.liveNoteOn(1, 60, 90, [0x91, 60, 90]), [0x91, 60, 90]);
  assert.deepEqual(a.liveNoteRelease(1, 60, [0x81, 60, 0]), [0x81, 60, 0]);
  assert.deepEqual(a.demoNoteOff(0, 60), [0x80, 60, 0]);
});

test('仲裁：示范重复释放不会多发送 Note Off；panic 只对含示范的键发声并清空全部计数', () => {
  const a = new MidiArbiter();
  a.demoNoteOn(0, 60, 80);
  a.demoNoteOn(0, 60, 80);
  assert.deepEqual(a.demoNoteOff(0, 60), []);        // 还有一个示范来源按住
  assert.deepEqual(a.demoNoteOff(0, 60), [0x80, 60, 0]);
  assert.deepEqual(a.demoNoteOff(0, 60), []); // 无记录不再发
  // panic 场景
  const b = new MidiArbiter();
  b.demoNoteOn(0, 60, 80);
  b.liveNoteOn(0, 60, 90, [0x90, 60, 90]);
  b.liveNoteOn(0, 67, 90, [0x90, 67, 90]); // 现场单独按住
  b.demoNoteOn(0, 72, 80);
  const offs = b.panic();
  assert.deepEqual(offs, [[0x80, 60, 0], [0x80, 72, 0]]);
  assert.deepEqual(b.getCounts(0, 60), { live: 0, demo: 0 });
  assert.deepEqual(b.getLivePitches(), []);
  // panic 后现场释放事件按孤立事件透传，不会卡死
  assert.deepEqual(b.liveNoteRelease(0, 67, [0x80, 67, 0]), [0x80, 67, 0]);
});

test('仲裁：实按层只看现场 live 计数，不受示范影响', () => {
  const a = new MidiArbiter();
  a.demoNoteOn(0, 60, 80);
  assert.deepEqual(a.getLivePitches(), []);
  a.liveNoteOn(0, 60, 100, [0x90, 60, 100]);
  a.liveNoteOn(0, 64, 100, [0x90, 64, 100]);
  assert.deepEqual(a.getLivePitches(), [60, 64]);
  a.liveNoteRelease(0, 60, [0x80, 60, 0]);
  assert.deepEqual(a.getLivePitches(), [64]);
  a.demoNoteOff(0, 60);
  assert.deepEqual(a.getLivePitches(), [64]);
});
