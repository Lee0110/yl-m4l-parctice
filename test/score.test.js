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

test('目标缓存增量重建：未改片段复用、改音符/角色/裁切后与全量构建逐字段一致', () => {
  const nA = () => [note(60, 0, 1, { note_id: 'a1' }), note(64, 1, 2, { note_id: 'a2' })];
  const nB = () => [note(67, 0, 1, { note_id: 'b1' }), note(72, 3, 1, { note_id: 'b2' })];
  const base = snapshot([
    track({ key: 'LH', index: 0, role: 'left', name: 'LH', clips: [
      clip({ key: 'A', start_time: 0, end_time: 8, end_marker: 8, notes: nA() }),
    ] }),
    track({ key: 'RH', index: 1, role: 'right', name: 'RH', clips: [
      clip({ key: 'B', start_time: 0, end_time: 8, end_marker: 8, notes: nB() }),
    ] }),
  ]);
  const markImmutable = (snap) => {
    for (const t of snap.tracks) {
      Object.defineProperty(t, '_snapshotImmutable', { value: true, enumerable: false, configurable: true });
    }
    return snap;
  };
  markImmutable(base);
  const withA = (notesA, roleA, loopA) => snapshot([
    Object.assign({}, base.tracks[0], {
      role: roleA || 'left',
      clips: [Object.assign({}, base.tracks[0].clips[0], {
        notes: notesA, looping: loopA ? 1 : 0, loop_start: 0, loop_end: 4,
      })],
    }),
    base.tracks[1],
  ]);
  // withA 新建的 LH 轨对象需同样携带不可变标记（生产快照每条轨均有）
  const withAImmutable = (notesA, roleA, loopA) => {
    const snap = withA(notesA, roleA, loopA);
    Object.defineProperty(snap.tracks[0], '_snapshotImmutable', { value: true, enumerable: false, configurable: true });
    return snap;
  };
  const settings = { lowKey: 36, keyboardSize: 49 };
  const r1 = S.buildArrangementTargets(base, settings);
  const cache = r1._cache;
  assert.ok(cache && Object.keys(cache).length === 2, '返回非枚举目标缓存');
  const b1 = r1.targets.find((t) => t.id.startsWith('RH/B/'));

  const editedA = nA();
  editedA[0].pitch = 61;
  const snap2 = withAImmutable(editedA);
  const r2 = S.buildArrangementTargets(snap2, settings, cache);
  const fresh2 = S.buildArrangementTargets(snap2, settings);
  assert.deepEqual(r2.targets, fresh2.targets, '改音符后增量目标与全量一致');
  assert.deepEqual(r2.counts, fresh2.counts);
  assert.equal(r2.targets.find((t) => t.id.startsWith('RH/B/')), b1, '未改片段复用原目标对象');
  assert.notEqual(r2.targets.find((t) => t.id.startsWith('LH/A/')), r1.targets.find((t) => t.id.startsWith('LH/A/')));

  const snap3 = withAImmutable(editedA, 'right');
  const r3 = S.buildArrangementTargets(snap3, settings, r2._cache);
  const fresh3 = S.buildArrangementTargets(snap3, settings);
  assert.deepEqual(r3.targets, fresh3.targets, '改角色后应重建该片段目标');
  assert.deepEqual(r3.counts, fresh3.counts);

  const snap4 = withAImmutable(editedA, 'right', true);
  const r4 = S.buildArrangementTargets(snap4, settings, r3._cache);
  const fresh4 = S.buildArrangementTargets(snap4, settings);
  assert.deepEqual(r4.targets, fresh4.targets, '改循环元数据后应重建该片段目标');
  assert.deepEqual(r4.counts, fresh4.counts);
  assert.equal(S.buildArrangementTargets(snap4, settings).targets.length, r4.targets.length);
});

test('目标缓存按音符增量重建：未变音符复用目标对象，随机编辑/静音/删除/重排与全量构建一致', () => {
  const mkClip = (notes, loop) => clip({
    key: 'A', start_time: 0, end_time: 8, start_marker: 0, end_marker: 8,
    looping: loop ? 1 : 0, loop_start: 0, loop_end: 3, notes,
  });
  const mkSnap = (notes, loop) => {
    const t = track({ key: 'LH', index: 0, role: 'left', name: 'LH', clips: [mkClip(notes, loop)] });
    Object.defineProperty(t, '_snapshotImmutable', { value: true, enumerable: false, configurable: true });
    return snapshot([t]);
  };
  let seed = 20261228;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  let notes = [
    note(60, 0, 0.6, { note_id: 'n1' }), note(64, 0.5, 1.5, { note_id: 'n2' }),
    note(67, 1.2, 0.4, { note_id: 'n3' }), note(72, 2.1, 2, { note_id: 'n4' }),
    note(48, 5.5, 1, { note_id: 'n5' }), note(52, 6, 0.2, { note_id: 'n6' }),
  ];
  let loop = false;
  let snap = mkSnap(notes, loop);
  let r = S.buildArrangementTargets(snap, { keyboardSize: 61 });
  assert.deepEqual(r.targets, S.buildArrangementTargets(snap, { keyboardSize: 61 }).targets);
  for (let step = 0; step < 150; step++) {
    notes = notes.map((n) => Object.assign({}, n));
    const op = Math.floor(rnd() * 10);
    if (op === 0) { // 改音高
      const i = Math.floor(rnd() * notes.length); notes[i].pitch = pick([48, 60, 61, 64, 67, 72, 96]);
    } else if (op === 1) { // 改起音
      const i = Math.floor(rnd() * notes.length); notes[i].start_time = pick([0, 0.5, 1.2, 2.5, 4, 7.9]);
    } else if (op === 2) { // 改时值/力度
      const i = Math.floor(rnd() * notes.length); notes[i].duration = pick([0.05, 0.2, 1, 3]); notes[i].velocity = pick([1, 80, 90, 127]);
    } else if (op === 3) { // 静音/取消
      const i = Math.floor(rnd() * notes.length); notes[i].mute = notes[i].mute ? 0 : 1;
    } else if (op === 4) { // 删除（长度变化→回退全量）
      const i = Math.floor(rnd() * notes.length); notes.splice(i, 1);
    } else if (op === 5) { // 插入
      notes.push(note(pick([50, 62, 70]), pick([0, 1.5, 3, 6]), pick([0.2, 1]), { note_id: 'new' + step }));
    } else if (op === 6) { // 重排
      if (notes.length > 1) { const i = Math.floor(rnd() * notes.length); const j = Math.floor(rnd() * notes.length); const tmp = notes[i]; notes[i] = notes[j]; notes[j] = tmp; }
    } else if (op === 7) { // 改 note_id / 删 note_id
      const i = Math.floor(rnd() * notes.length); notes[i].note_id = rnd() < 0.5 ? ('x' + step) : undefined;
    } else if (op === 8) { // 一个音符覆盖多轮循环
      notes.push(note(55, 0.1, 0.5, { note_id: 'loop' + step }));
    } else { // 关闭/开启循环（元数据变化→全量）
      loop = !loop;
    }
    const nextSnap = mkSnap(notes, loop);
    r = S.buildArrangementTargets(nextSnap, { keyboardSize: 61 }, r._cache);
    const fresh = S.buildArrangementTargets(nextSnap, { keyboardSize: 61 });
    assert.deepEqual(r.targets, fresh.targets, 'step ' + step + ' 目标应与全量一致');
    assert.deepEqual(r.counts, fresh.counts, 'step ' + step + ' 统计应与全量一致');
  }
  // 明确的单音复用：仅改一个音高，其它音符目标对象保留。
  const baseSnap = mkSnap([note(60, 0, 1, { note_id: 'a' }), note(64, 1, 1, { note_id: 'b' })], false);
  const r1 = S.buildArrangementTargets(baseSnap);
  const edited = [note(61, 0, 1, { note_id: 'a' }), note(64, 1, 1, { note_id: 'b' })];
  const r2 = S.buildArrangementTargets(mkSnap(edited, false), undefined, r1._cache);
  assert.deepEqual(r2.targets, S.buildArrangementTargets(mkSnap(edited, false)).targets);
  const oldById = new Map(r1.targets.map((t) => [t.id, t]));
  assert.notEqual(r2.targets.find((t) => t.noteId === 'a'), oldById.get('LH/A/a/0'), '改过的音符应生成新目标');
  assert.equal(r2.targets.find((t) => t.noteId === 'b'), oldById.get('LH/A/b/0'), '未改音符应复用原目标对象');
});

test('目标缓存：对象型 note_id 原地改字符串时该音符必须重建（score-sync 慢路径）', () => {
  const id = { v: 1, toString() { return 'id' + this.v; } };
  const mkSnap = () => {
    const t = track({ key: 'LH', index: 0, role: 'left', name: 'LH', clips: [
      clip({ key: 'A', start_time: 0, end_time: 8, start_marker: 0, end_marker: 8,
        notes: [note(60, 0, 1, { note_id: id }), note(64, 1, 1, { note_id: 'stable' })] }),
    ] });
    Object.defineProperty(t, '_snapshotImmutable', { value: true, enumerable: false, configurable: true });
    return snapshot([t]);
  };
  const r1 = S.buildArrangementTargets(mkSnap());
  const stableBefore = r1.targets.find((t) => t.noteId === 'stable');
  id.v = 2;
  const r2 = S.buildArrangementTargets(mkSnap(), undefined, r1._cache);
  const fresh = S.buildArrangementTargets(mkSnap());
  assert.deepEqual(r2.targets, fresh.targets);
  assert.deepEqual(r2.counts, fresh.counts);
  assert.equal(r2.targets.find((t) => t.noteId === 'id2').id, 'LH/A/id2/0');
  assert.equal(r2.targets.some((t) => t.noteId === 'id1'), false);
  assert.equal(r2.targets.find((t) => t.noteId === 'stable'), stableBefore, '未变音符仍复用');
});
