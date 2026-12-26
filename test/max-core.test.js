'use strict';

// max-core（PRD2 v0.2）消息、MIDI 直通与 UI 握手回归。假 Live/Max 环境见 helpers/max-env.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env.js');

function emptyEnv(values) {
  return makeEnv({ tracks: [{ id: 101, name: 'Piano', own: true }], values: values || { is_playing: 0 } });
}

test('max-core：从第一条 MIDI 起透传；未 init 也能收；init 后按需请求首帧才推 UI', () => {
  const env = emptyEnv({ is_playing: 0, current_song_time: 8.5 });
  env.sendMidi([0x90, 60, 100, 0x80, 60, 0]);
  assert.deepEqual(env.bytes(), [0x90, 60, 100, 0x80, 60, 0]);
  assert.equal(env.messages('ylsnap').length, 0);
  env.context.init();
  env.tick(5);
  assert.equal(env.messages('ylsnap').length, 0, '没有窗口 hello/ack 租约时不得周期推帧');
  env.uiHello();
  const snap = env.snap();
  assert.equal(snap.beat, 8.5);
  assert.equal(snap.bpm, 120);
  assert.equal(snap.playing, 0);
  assert.equal(snap.loop, 0);
  assert.equal(snap.beatValid, 1);
  assert.equal(snap.handMode, 'both');
  assert.equal(snap.route.state, 'active');
  assert.deepEqual(env.timer().slice(0, 2), ['interval 20', '1']);
});

test('键数通过设置命令推送至快照，重载 Set 恢复选择', () => {
  const env = emptyEnv();
  env.context.init();
  env.tick(20);
  env.uiHello();
  assert.equal(env.snap().keyboardSize, 49);
  for (const size of [61, 88]) {
    env.uiAck();
    env.context.cmd('set', 'keyboardSize', String(size));
    env.tick(40);
    assert.equal(env.snap().keyboardSize, size);
    const restored = emptyEnv();
    restored.context.ylState(env.persisted());
    restored.context.init();
    restored.tick(20);
    restored.uiHello();
    assert.equal(restored.snap().keyboardSize, size);
  }
});

test('metro 左入口整数启动即同步回首拍时不重入启动，起播可改间隔且能关闭', () => {
  const env = emptyEnv({ is_playing: 1 });
  const record = env.context.outlet;
  env.context.outlet = (out, ...args) => {
    record(out, ...args);
    if (out === 2 && args[0] === 1) {
      assert.equal(env.context.timerOn, true);
      env.context.bang();
    }
  };
  env.context.init();
  assert.deepEqual(env.timer(), ['interval 20', '1', 'interval 5']);
  assert.equal(env.context.timerMs, 5);
  env.context.hostClose();
  assert.equal(env.timer().at(-1), 'stop');
});

test('已确认窗口长时间静止后关闭，首个变化只探测一次，旧 ACK 不能恢复推送', () => {
  const env = emptyEnv();
  env.context.init();
  env.tick(20);
  env.uiHello();
  env.uiAck();
  env.run(2000, 20);
  assert.equal(env.messages('ylwake').length, 0);
  env.seek(8);
  env.run(300, 20);
  assert.equal(env.messages('ylwake').length, 1);
  env.uiAck(); // 重复确认上一帧
  env.context.uiAck(env.snap().seq + 1); // 未发出的未来序号
  env.sendMidi([144, 62, 80]);
  env.play(8);
  env.run(2000, 5);
  assert.equal(env.messages('ylwake').length, 1);
  assert.equal(env.messages('ylsnap').length, 1);
  assert.equal(env.messages('ylwin').length, 1);
  env.uiHello();
  assert.equal(env.snap().playing, 1);
  assert.deepEqual(env.snap().livePitches, [62]);
});

test('max-core：原始字节按序透传（Note/CC/Bend/Aftertouch/SysEx/运行状态/实时）', () => {
  const env = emptyEnv();
  const bytes = [
    0x90, 60, 100,
    0x90, 64, 80,
    64, 0,
    0xB0, 64, 127,
    0xE0, 0x00, 0x40,
    0xA0, 60, 40,
    0xC0, 5,
    0xD0, 77,
    0xF0, 0x7E, 0x7F, 0x06, 0x01, 0xF7,
    0xF8,
    0x81, 60, 0,
  ];
  env.sendMidi(bytes);
  assert.deepEqual(env.bytes(), [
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

test('max-core：纯现场无重叠即时转发；现场先松而示范仍在时按来源计数暂缓最终 Note Off', () => {
  const env = emptyEnv();
  env.context.init();
  env.sendMidi([0x90, 60, 100]);
  assert.deepEqual(env.bytes(), [0x90, 60, 100]);
  const demo = env.context.engine.arbiter.demoNoteOn(0, 60, 80);
  assert.deepEqual(Array.from(demo), [0x90, 60, 80]);
  env.clearBytes();
  env.sendMidi([0x90, 60, 0]); // 现场松手（力度 0 Note On）
  assert.deepEqual(env.bytes(), []);
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), []);
  const off = env.context.engine.arbiter.demoNoteOff(0, 60);
  assert.deepEqual(Array.from(off), [0x80, 60, 0]);
  // 纯现场再次按/松：不经过示范来源，原字节立即透传
  env.sendMidi([0x90, 64, 55, 0x80, 64, 33]);
  assert.deepEqual(env.bytes(), [0x90, 64, 55, 0x80, 64, 33]);
});

test('max-core：panic 只对含示范音的键发 Note Off、清亮键并关闭自动开关', () => {
  const env = emptyEnv();
  env.context.init();
  env.context.engine.arbiter.demoNoteOn(0, 60, 80);
  env.context.engine.arbiter.liveNoteOn(0, 60, 90, [0x90, 60, 90]);
  env.context.engine.arbiter.liveNoteOn(0, 67, 90, [0x90, 67, 90]);
  env.context.engine.setSettings({ demoOn: true, handMode: 'leftOnly', accompanyOn: true });
  env.clearBytes();
  env.context.panic();
  assert.deepEqual(env.bytes(), [0x80, 60, 0]);
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), []);
  assert.equal(env.context.engine.settings.demoOn, false);
  assert.equal(env.context.engine.settings.accompanyOn, false);
});
