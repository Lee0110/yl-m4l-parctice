'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../src/core/score.js');

function note(pitch, start, dur, extra) {
  return Object.assign({ pitch, start_time: start, duration: dur, velocity: 90, mute: 0 }, extra || {});
}
function clip(extra) {
  return Object.assign({
    key: 'clipA', is_midi_clip: 1, muted: 0,
    start_time: 8, end_time: 12, start_marker: 0, end_marker: 4,
    looping: 0, loop_start: 0, loop_end: 4, notes: [],
  }, extra || {});
}
function snapshot(tracks) { return { tracks }; }
function track(extra) {
  return Object.assign({ key: 'trk0', index: 0, name: 'LH', role: 'left', isPlayingTrack: false, clips: [] }, extra || {});
}
function brief(targets) {
  return targets.map(t => [t.pitch, t.onsetBeat, t.endBeat, t.passIndex]);
}

test('非循环 Arrangement clip：时间线位置 + 长音结束时值', () => {
  const snap = snapshot([track({ clips: [clip({ notes: [
    note(60, 0, 1), note(64, 1, 2), note(67, 2, 1.5),
  ] })] })]);
  const r = S.buildArrangementTargets(snap);
  assert.equal(r.issues.length, 0);
  assert.deepEqual(brief(r.targets), [[60, 8, 9, 0], [64, 9, 11, 0], [67, 10, 11.5, 0]]);
  assert.equal(r.counts.targets, 3);
});

test('起止标记裁切：start_marker 之前的起音不触发，越过 end_marker/片段右缘的尾音被裁断', () => {
  const snap = snapshot([track({ clips: [clip({
    start_time: 8, end_time: 13, start_marker: 1, end_marker: 4,
    notes: [note(60, 0, 1), note(62, 1, 4), note(64, 2, 1), note(65, 4, 1)],
  })] })]);
  const r = S.buildArrangementTargets(snap);
  // 内容从 clip 时间 1 映射到 8；片段长 3 拍（end_marker 4 - start_marker 1）虽然 end_time-start_time=5
  assert.deepEqual(brief(r.targets), [[62, 8, 11, 0], [64, 9, 10, 0]]);

  const snap2 = snapshot([track({ clips: [clip({
    start_time: 10, end_time: 12, start_marker: 2, end_marker: 5,
    notes: [note(60, 2, 5), note(62, 3, 1), note(64, 4.5, 1)],
  })] })]);
  const r2 = S.buildArrangementTargets(snap2);
  // 片段右缘 12 裁断：D=2，note 2→10..12，note 3→11..12，note 4.5 越过裁切不触发
  assert.deepEqual(brief(r2.targets), [[60, 10, 12, 0], [62, 11, 12, 0]]);
});

test('片段 Loop 展开：首轮从 start_marker 到 loop_end，之后循环 loop 区间直到片段右缘', () => {
  const n = [
    note(60, 0, 1), // A 只在首轮
    note(61, 1, 2), // F 只在首轮
    note(62, 2, 1), // B 每轮
    note(64, 4, 1), // C 在循环体内
    note(65, 5, 3), // D 跨循环右边界，被裁为 1 拍
    note(66, 6, 1), // E 位于 loop_end，不触发
  ].map((x, i) => Object.assign(x, { note_id: i + 1 }));
  const snap = snapshot([track({ clips: [clip({
    key: 'loopclip', start_time: 0, end_time: 12, start_marker: 0, end_marker: 8,
    looping: 1, loop_start: 2, loop_end: 6, notes: n,
  })] })]);
  const r = S.buildArrangementTargets(snap);
  assert.deepEqual(brief(r.targets), [
    [60, 0, 1, 0],
    [61, 1, 3, 0],
    [62, 2, 3, 0],
    [64, 4, 5, 0],
    [65, 5, 6, 0],
    [62, 6, 7, 1],
    [64, 8, 9, 1],
    [65, 9, 10, 1],
    [62, 10, 11, 2],
  ]);
});

test('片段右缘短于 loop_end：不折返，尾音被片段右缘裁断', () => {
  const snap = snapshot([track({ clips: [clip({
    start_time: 0, end_time: 3, start_marker: 0, end_marker: 8,
    looping: 1, loop_start: 2, loop_end: 6,
    notes: [note(60, 1, 1), note(62, 2, 4)],
  })] })]);
  const r = S.buildArrangementTargets(snap);
  assert.deepEqual(brief(r.targets), [[60, 1, 2, 0], [62, 2, 3, 0]]);
});

test('Loop + start_marker 非零：首轮映射起点为 start_marker，后续轮从 loop_start 展开', () => {
  const snap = snapshot([track({ clips: [clip({
    start_time: 4, end_time: 10, start_marker: 1, end_marker: 8,
    looping: 1, loop_start: 2, loop_end: 5,
    notes: [note(60, 1, 1), note(62, 2, 1), note(64, 4, 1)],
  })] })]);
  const r = S.buildArrangementTargets(snap);
  // 首轮 e=0..4 覆盖 clip 1..5（4→5）；之后 e=4..7 但 D=6 → 只到 e=6 覆盖 clip 2..4（6→8）
  // 注意 note 60 在 clip 1 只首轮；note 62 每轮；note 64 在 clip 4：首轮 e=3→7? 实际首轮 e0=0,clipStart=1 => local=3, passLen=4 => onset 4+3=7??
  // 重新核对：首轮映射 clip 时间 = 1 + e；clip 时间 4 对应 e=3 → arrangement 4+3=7，结束 4+3+1=8（在首轮 e=4 之前）
  // 第二轮 clipStart=2, e0=4,e1=6：clip 时间 4 对应 local=2, passLen=2 → local >= passLen 不触发。
  assert.deepEqual(brief(r.targets), [
    [60, 4, 5, 0],
    [62, 5, 6, 0],
    [64, 7, 8, 0],
    [62, 8, 9, 1],
  ]);
});

test('静音片段、非 MIDI 片段、静音音符、不参与角色与越界音', () => {
  const tracks = [
    track({ key: 'lh', role: 'left', clips: [
      clip({ key: 'a', notes: [note(60, 0, 1), note(61, 1, 1, { mute: 1 }), note(35, 2, 1), note(85, 3, 1)] }),
      clip({ key: 'muted', muted: 1, notes: [note(62, 0, 1)] }),
      clip({ key: 'audio', is_midi_clip: 0, notes: [note(63, 0, 1)] }),
    ] }),
    track({ key: 'rh', role: 'none', clips: [clip({ key: 'n', notes: [note(64, 0, 1)] })] }),
    track({ key: 'un', role: 'unsplit', clips: [clip({ key: 'u', start_time: 0, notes: [note(65, 0, 1)] })] }),
  ];
  const r = S.buildArrangementTargets(snapshot(tracks));
  assert.deepEqual(brief(r.targets), [[65, 0, 1, 0], [60, 8, 9, 0], [35, 10, 11, 0], [85, 11, 12, 0]]);
  assert.equal(r.counts.notesMuted, 1);
  assert.equal(r.counts.clipsMuted, 1);
  assert.equal(r.counts.clipsNonMidi, 1);
  assert.equal(r.counts.belowRange, 1);
  assert.equal(r.counts.aboveRange, 1);
  assert.equal(S.countTargetsByRole(r.targets, 'left'), 3);
  assert.equal(S.countTargetsByRole(r.targets, 'unsplit'), 1);
});

test('弹奏轨被错误指定为谱面轨：拒绝并报告问题，不产生目标', () => {
  const snap = snapshot([
    track({ key: 'play', role: 'left', isPlayingTrack: true, clips: [clip({ notes: [note(60, 0, 1)] })] }),
    track({ key: 'rh', role: 'right', clips: [clip({ key: 'r', notes: [note(64, 0, 1)] })] }),
  ]);
  const r = S.buildArrangementTargets(snap);
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].type, 'playing_track_role');
  assert.deepEqual(r.targets.map(t => t.role), ['right']);
});

test('目标 id 含轨道/片段/音符/pass 索引：改时值不改 id，循环各轮 id 不同', () => {
  const make = (dur) => snapshot([track({ key: 'LH', clips: [clip({
    key: 'C1', start_time: 0, end_time: 8, looping: 1, loop_start: 0, loop_end: 4,
    notes: [note(60, 0, dur, { note_id: 77 })],
  })] })]);
  const a = S.buildArrangementTargets(make(1)).targets;
  const b = S.buildArrangementTargets(make(2)).targets;
  assert.equal(a.length, 2);
  assert.equal(a[0].id, 'LH/C1/77/0');
  assert.equal(a[1].id, 'LH/C1/77/1');
  assert.deepEqual(b.map(t => t.id), a.map(t => t.id));
  assert.equal(a[0].endBeat, 1);
  assert.equal(b[0].endBeat, 2);
});

test('filterVisibleTargets 只保留当前模式显示角色', () => {
  const targets = [{ id: 'l', role: 'left' }, { id: 'r', role: 'right' }, { id: 'u', role: 'unsplit' }];
  assert.deepEqual(S.filterVisibleTargets(targets, { visibleRoles: ['left'] }).map(t => t.id), ['l']);
  assert.deepEqual(S.filterVisibleTargets(targets, { visibleRoles: ['left', 'right', 'unsplit'] }).map(t => t.id), ['l', 'r', 'u']);
});

test('速度/力度原样带入目标；排序按 onset、pitch、id', () => {
  const snap = snapshot([track({ clips: [clip({ start_time: 0, end_time: 4, notes: [
    note(64, 0, 0.5, { velocity: 33 }),
    note(60, 0, 0.5, { velocity: 127 }),
    note(60, 0, 0.5, { velocity: 10 }), // 同拍同音高不同 note id
  ] })] })]);
  const r = S.buildArrangementTargets(snap);
  assert.deepEqual(r.targets.map(t => [t.pitch, t.velocity]), [[60, 127], [60, 10], [64, 33]]);
  assert.equal(new Set(r.targets.map(t => t.id)).size, 3);
});
