'use strict';

// 评审 2026-12-23-01 的纯逻辑回归（CR-04/05/07/08/11 等）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { MidiArbiter } = require('../src/core/engine.js');
const { DemoScheduler } = require('../src/core/scheduler.js');
const { PracticeEngine } = require('../src/core/practice-engine.js');

function T(id, role, pitch, onsetBeat, endBeat, velocity) {
  return { id, role, pitch, onsetBeat, endBeat, velocity: velocity || 80 };
}
function tr(beat, wallMs, playing, extra) {
  return Object.assign({ beat, wallMs, playing: playing !== false, bpm: 120 }, extra || {});
}
function sched() { return new DemoScheduler(new MidiArbiter(), { gapMs: 1e9 }); }

test('CR-04：停在 8 后直接从 0 起播，首音触发一次', () => {
  const s = sched();
  const targets = [T('first', 'left', 60, 0, 1)];
  s.update(tr(8, 1000, false), targets, ['left']);
  const u = s.update(tr(0.002, 1005, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  assert.equal(s.stats.triggered, 1);
});

test('CR-04：停在 0 后直接跳到 4 起播，不追补跨越起音的 [1,9) 长音', () => {
  const s = sched();
  const targets = [T('long', 'left', 60, 1, 9)];
  s.update(tr(0, 1000, false), targets, ['left']);
  const u = s.update(tr(4.002, 1005, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  assert.equal(s.getActiveVoices().length, 0);
});

test('CR-04：正常暂停恢复与第一帧略晚于起音都不漏首音', () => {
  const s1 = sched();
  const targets = [T('a', 'left', 60, 2, 3)];
  s1.update(tr(2, 1000, false), targets, ['left']); // 暂停在 2
  const u1 = s1.update(tr(2.002, 1005, true), targets, ['left']);
  assert.deepEqual(u1.bytes, [0x90, 60, 80]);

  // 停在 8，起播 0，第一帧已走到 0.015（15ms 后），预期仍触发起音 0
  const s2 = sched();
  const targets2 = [T('a', 'left', 60, 0, 1)];
  s2.update(tr(8, 1000, false), targets2, ['left']);
  const u2 = s2.update(tr(0.015, 1015, true), targets2, ['left']);
  assert.deepEqual(u2.bytes, [0x90, 60, 80]);
});

function loopTr(beat, wallMs, on) {
  return { beat, wallMs, playing: true, bpm: 120, loop: on !== false, loopStart: 4, loopEnd: 8 };
}

test('CR-05：真实折返 7.992→4.002 只触发循环内 4.000 的音，不触发 3.995', () => {
  const s = sched();
  const targets = [
    T('pre', 'left', 60, 3.995, 4.1),
    T('first', 'left', 64, 4.0, 5.0),
  ];
  let u = s.update(loopTr(7.992, 1000, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = s.update(loopTr(4.002, 1005, true), targets, ['left']);
  assert.equal(u.jumpKind, 'wrap');
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
  // 同一轮后续 tick 不重复触发循环首音
  u = s.update(loopTr(4.03, 1010, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  assert.equal(s.stats.triggered, 1);
});

test('CR-05：连续重复采样 7.99→7.99→4.015 仍触发 4.000 首音', () => {
  const s = sched();
  const targets = [T('first', 'left', 64, 4.0, 5.0)];
  s.update(loopTr(7.99, 1000, true), targets, ['left']);
  let u = s.update(loopTr(7.99, 1005, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = s.update(loopTr(4.015, 1010, true), targets, ['left']);
  assert.equal(u.jumpKind, 'wrap');
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
});

test('CR-05：关闭循环时向后定位按定位处理，不启用循环左边界补音', () => {
  const s = sched();
  const targets = [
    T('pre', 'left', 60, 3.995, 4.1),
    T('at', 'left', 64, 4.0, 5.0),
    T('old', 'left', 67, 7.0, 9.0),
  ];
  let u = s.update(loopTr(7.98, 1000, false), targets, ['left']);
  assert.deepEqual(u.bytes, []); // 首次样本只允许恰好当前位置
  u = s.update(loopTr(4.002, 1005, false), targets, ['left']);
  assert.equal(u.jumpKind, 'locate');
  // 新位置 4.002 之后无起音；3.995/4.000 均已越过
  assert.deepEqual(u.bytes, []);
  assert.ok(!u.events.some(e => e.type === 'on'));
});

test('CR-05：折返先释放旧轮活动音，再触发新轮；现场按住同音不被截断', () => {
  const arb = new MidiArbiter();
  const s = new DemoScheduler(arb, { gapMs: 1e9 });
  const targets = [T('first', 'left', 60, 4.0, 5.0)];
  // 先在循环内 4.0 起播放触发首音
  let u = s.update(loopTr(4.0, 1000, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  // 现场也按住同音
  assert.deepEqual(arb.liveNoteOn(0, 60, 100, [0x90, 60, 100]), [0x90, 60, 100]);
  // 到 7.99 仍活动（目标到 5.0 已结束？这里让目标持续到 9 才能跨折返）
  const longTargets = [T('long', 'left', 60, 4.0, 9.0)];
  // 上述 update 已消耗 first；用独立调度器验证长音跨折返释放保护
  const arb2 = new MidiArbiter();
  const s2 = new DemoScheduler(arb2, { gapMs: 1e9 });
  u = s2.update(loopTr(4.0, 1000, true), longTargets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]); // 目标 endBeat 9，截断到循环折返由折返释放
  arb2.liveNoteOn(0, 60, 100, [0x90, 60, 100]);
  u = s2.update(loopTr(7.99, 1000 + 3.99 * 500, true), longTargets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = s2.update(loopTr(4.002, 1000 + 3.99 * 500 + 5, true), longTargets, ['left']);
  // 折返先释放旧示范：现场仍按住 → 不发 Off；再触发新轮首音
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  assert.ok(u.events.some(e => e.type === 'off' && e.reason === 'wrap'));
  arb2.liveNoteRelease(0, 60, [0x80, 60, 0]); // 现场松开，示范仍在 → 暂缓
  // 推进到下一轮折返：先释放新轮示范（发 Off），再触发再下一轮首音
  u = s2.update(loopTr(7.99, 3000 + (7.99 - 4.002) * 500, true), longTargets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = s2.update(loopTr(4.003, 3000 + (7.99 - 4.002) * 500 + 5, true), longTargets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0, 0x90, 60, 80]);
});

test('CR-08：纯现场同音重复按下/松开，每条释放按原始字节与力度转发', () => {
  const a = new MidiArbiter();
  assert.deepEqual(a.liveNoteOn(0, 60, 100, [0x90, 60, 100]), [0x90, 60, 100]);
  assert.deepEqual(a.liveNoteOn(0, 60, 90, [0x90, 60, 90]), [0x90, 60, 90]);
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x80, 60, 0x37]), [0x80, 60, 0x37]);
  assert.deepEqual(a.liveNoteRelease(0, 60, [0x80, 60, 0x21]), [0x80, 60, 0x21]);
  // 力度 0 的 Note On 释放同样保留原始字节
  assert.deepEqual(a.liveNoteOn(0, 64, 80, [0x90, 64, 80]), [0x90, 64, 80]);
  assert.deepEqual(a.liveNoteRelease(0, 64, [0x90, 64, 0]), [0x90, 64, 0]);
  assert.deepEqual(a.getLivePitches(), []);
});

test('CR-08：只有与示范重叠时才暂缓现场释放；示范先松则现场释放时正常转发', () => {
  const a = new MidiArbiter();
  assert.deepEqual(a.liveNoteOn(0, 60, 100, [0x90, 60, 100]), [0x90, 60, 100]);
  assert.deepEqual(a.demoNoteOn(0, 60, 80), [0x90, 60, 80]);
  assert.deepEqual(a.demoNoteOff(0, 60), []); // 示范先松，现场仍按住
  const raw = [0x90, 60, 0];
  assert.deepEqual(a.liveNoteRelease(0, 60, raw), raw);
  assert.deepEqual(a.getCounts(0, 60), { live: 0, demo: 0 });
});

test('CR-07：panic 同时关闭示范与伴弹，后续起音/循环折返保持静默直到主动重开', () => {
  const sn = { tracks: [{
    key: 'LH', index: 0, name: 'LH', role: 'left', isPlayingTrack: false,
    clips: [{
      key: 'c', is_midi_clip: 1, muted: 0, start_time: 0, end_time: 8,
      start_marker: 0, end_marker: 8, looping: 0, loop_start: 0, loop_end: 8,
      notes: [
        { note_id: 'a', pitch: 60, start_time: 0, duration: 0.5, velocity: 90, mute: 0 },
        { note_id: 'b', pitch: 62, start_time: 1, duration: 0.5, velocity: 90, mute: 0 },
      ],
    }],
  }] };
  const e = new PracticeEngine({ settings: { demoOn: true, handMode: 'leftOnly', accompanyOn: true } });
  e.setArrangementSnapshot(sn);
  assert.equal(e.policy.accompanyOn, true);
  e.tick(tr(0, 0, false)); // stopped
  let bytes = e.tick(tr(0, 10, true));
  assert.deepEqual(bytes, [0x90, 60, 90]);
  const offs = e.panic();
  assert.deepEqual(offs, [0x80, 60, 0]);
  assert.equal(e.settings.demoOn, false);
  assert.equal(e.settings.accompanyOn, false);
  assert.equal(e.getActiveDemoVoices().length, 0);
  // 之后起音不再自动演奏
  const wall101 = 10 + 1.01 * 500;
  bytes = e.tick(tr(1.01, wall101, true));
  assert.deepEqual(bytes, []);
  // 循环折返也不自动演奏
  const wall799 = wall101 + (7.99 - 1.01) * 500;
  bytes = e.tick({ beat: 7.99, wallMs: wall799, bpm: 120, playing: true, loop: true, loopStart: 0, loopEnd: 8 });
  assert.deepEqual(bytes, []);
  bytes = e.tick({ beat: 0.002, wallMs: wall799 + 5, bpm: 120, playing: true, loop: true, loopStart: 0, loopEnd: 8 });
  assert.deepEqual(bytes, []);
  // 主动重开示范后，从下一个起音恢复（关闭期间越过的 1.0 起音不追补）
  e.setSettings({ demoOn: true });
  const wallNow = wall799 + 5;
  bytes = e.tick(tr(0.99, wallNow + (0.99 - 0.002) * 500, true));
  assert.deepEqual(bytes, []);
  bytes = e.tick(tr(1.01, wallNow + (1.01 - 0.002) * 500 + 5, true));
  assert.deepEqual(bytes, [0x90, 62, 90]);
  // 现场输入不因 panic 关闭自动演奏而被禁用：无论自动开关状态均原样转发
  assert.deepEqual(e.handleLiveBytes([0x90, 72, 100]), [0x90, 72, 100]);
  assert.deepEqual(e.handleLiveBytes([0x80, 72, 0]), [0x80, 72, 0]);
});

test('CR-11：循环 [4,8) 内，循环右边界 8.00 与循环外目标不参与判定；左边界与下一轮可命中', () => {
  const sn = { tracks: [{
    key: 'LH', index: 0, name: 'LH', role: 'left', isPlayingTrack: false,
    clips: [{
      key: 'c', is_midi_clip: 1, muted: 0, start_time: 0, end_time: 12,
      start_marker: 0, end_marker: 12, looping: 0, loop_start: 0, loop_end: 12,
      notes: [
        { note_id: 'pre', pitch: 62, start_time: 3.995, duration: 0.5, velocity: 90, mute: 0 },
        { note_id: 'left', pitch: 60, start_time: 4.0, duration: 1, velocity: 90, mute: 0 },
        { note_id: 'right', pitch: 64, start_time: 8.0, duration: 1, velocity: 90, mute: 0 },
      ],
    }],
  }] };
  const e = new PracticeEngine({ settings: { feedbackOn: true, demoOn: false } });
  e.setArrangementSnapshot(sn);
  // 先进入播放，位置 7.98（循环内）
  e.tick({ beat: 7.0, wallMs: 0, bpm: 120, playing: true, loop: true, loopStart: 4, loopEnd: 8 });
  e.tick({ beat: 7.98, wallMs: 10, bpm: 120, playing: true, loop: true, loopStart: 4, loopEnd: 8 });
  // 在 7.98 按目标 8.00 的音：偏差 10ms 本会 hit，但 8.00 不在左闭右开循环内 → none
  e.handleLiveBytes([0x90, 64, 100]);
  assert.equal(e.lastJudgment.kind, 'none');
  e.handleLiveBytes([0x80, 64, 0]);
  // 循环外 3.995 的音同样不命中
  e.handleLiveBytes([0x90, 62, 100]);
  assert.equal(e.lastJudgment.kind, 'none');
  e.handleLiveBytes([0x80, 62, 0]);
  // 折返到 4.002：左边界 4.0 是下一轮有效起音 → hit
  e.tick({ beat: 4.002, wallMs: 15, bpm: 120, playing: true, loop: true, loopStart: 4, loopEnd: 8 });
  e.handleLiveBytes([0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
  assert.equal(e.lastJudgment.targetId, 'LH/c/left/0');
  e.handleLiveBytes([0x80, 60, 0]);
  // 再走一轮折返：同一目标可再次命中
  e.tick({ beat: 7.98, wallMs: 15 + (7.98 - 4.002) * 500, bpm: 120, playing: true, loop: true, loopStart: 4, loopEnd: 8 });
  e.tick({ beat: 4.002, wallMs: 15 + (7.98 - 4.002) * 500 + 5, bpm: 120, playing: true, loop: true, loopStart: 4, loopEnd: 8 });
  e.handleLiveBytes([0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
});
