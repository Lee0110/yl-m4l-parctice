'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const SS = require('../src/core/settings-state.js');

function note(pitch, start, dur, extra) {
  return Object.assign({
    pitch,
    start_time: start,
    duration: dur,
    velocity: 90,
    mute: 0,
    probability: 1,
    velocity_deviation: 0,
    release_velocity: 64,
  }, extra || {});
}

function clip(start, end, notes, extra) {
  return Object.assign({
    is_midi_clip: 1,
    muted: 0,
    start_time: start,
    end_time: end,
    start_marker: 0,
    end_marker: end - start,
    looping: 0,
    loop_start: 0,
    loop_end: end - start,
    notes: notes || [],
  }, extra || {});
}

function track(key, name, clips, extra) {
  return Object.assign({
    key,
    index: 0,
    name,
    role: 'none',
    isPlayingTrack: false,
    clips: clips || [],
  }, extra || {});
}

function base64UrlOf(text) {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function fixture() {
  return {
    lh: track('101', 'LH', [clip(0, 8, [note(48, 0, 1, { note_id: 'n1' }), note(50, 4, 1, { note_id: 'n2' })])], { index: 0 }),
    rh: track('102', 'RH', [clip(0, 16, [note(72, 0, 0.5, { note_id: 'm1' }), note(76, 2, 1, { note_id: 'm2' })])], { index: 1 }),
    drums: track('103', 'Drums', [clip(0, 8, [note(36, 0, 0.25, { note_id: 'd1' })])], { index: 2 }),
    empty: track('104', 'Empty MIDI', [clip(0, 8, [])], { index: 3 }),
    audio: track('105', 'Audio', [clip(0, 8, [], { is_midi_clip: 0 })], { index: 4 }),
  };
}

// ---------------------------------------------------------------------------
// 底层编码（纯 JS SHA-256 / UTF-8 / base64url）
// ---------------------------------------------------------------------------

test('纯 JS SHA-256 与 Node crypto 一致（含多块、UTF-8、代理对与孤立代理）', () => {
  const samples = [
    '', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(65),
    'a'.repeat(1000), '中文轨道 🎹', '轨道'.repeat(200), 'lone\ud800surrogate\udc00end',
  ];
  for (const s of samples) {
    const expected = crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    assert.equal(SS.sha256Hex(s), expected, 'sample len=' + s.length);
  }
});

test('状态编码为无空格 base64url 并完整往返', () => {
  const fpA = SS.fingerprintTrack(fixture().lh);
  const fpB = SS.fingerprintTrack(fixture().rh);
  const st = SS.createState({
    handMode: 'leftOnly', demoOn: true, accompanyOn: true, previewBeats: 16, keyboardSize: 88,
    displayMode: 'notes', feedbackOn: false, calibrationMs: -35,
    hitMs: 30, earlyLateMs: 90, showDiagnostics: true,
  });
  st.records = [
    { id: 'r1', fingerprint: fpA, role: 'left' },
    { id: 'r2', fingerprint: fpB, role: 'unsplit' },
  ];
  const encoded = SS.encodeState(st);
  assert.equal(typeof encoded, 'string');
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.ok(!/\s/.test(encoded));
  assert.ok(encoded.indexOf('=') < 0);
  assert.equal(encoded.indexOf('+'), -1);
  assert.equal(encoded.indexOf('/'), -1);

  // 设置默认关闭诊断：即使传入 true 也不会被持久化/恢复
  assert.equal(st.settings.showDiagnostics, false);
  const decoded = SS.decodeState(encoded);
  assert.deepEqual(decoded, {
    version: 1,
    settings: {
      handMode: 'leftOnly', demoOn: true, accompanyOn: true, previewBeats: 16, keyboardSize: 88, lowKey: 21,
      displayMode: 'notes', feedbackOn: false, hitMs: 30, earlyLateMs: 90, calibrationMs: -35,
      showDiagnostics: false,
    },
    records: [
      { id: 'r1', fingerprint: fpA, role: 'left' },
      { id: 'r2', fingerprint: fpB, role: 'unsplit' },
    ],
  });
  assert.equal(decoded.settings.showDiagnostics, false);
  assert.equal(SS.encodeState(decoded), encoded, '编码稳定可重复');
  assert.deepEqual(SS.decodeState('  ' + encoded + '\n'), decoded, '容忍 Max symbol 首尾空白');
  // 解码后设置仍满足约束（校准/预览/窗口）
  const clamped = SS.decodeState(SS.encodeState({
    version: 1,
    settings: { hitMs: 999, earlyLateMs: 60, calibrationMs: 500, previewBeats: 12, displayMode: 'bad' },
    records: [],
  }));
  assert.equal(clamped.settings.hitMs, 60);
  assert.equal(clamped.settings.earlyLateMs, 60);
  assert.equal(clamped.settings.calibrationMs, 200);
  assert.equal(clamped.settings.previewBeats, 8);
  assert.equal(clamped.settings.displayMode, 'hands');
});

test('编码往返保留非 ASCII 记录 id，忽略无指纹记录与未知字段', () => {
  const fp = SS.fingerprintTrack(fixture().rh);
  const st = SS.createState({ handMode: 'rightOnly', demoOn: false });
  st.records = [
    { id: '轨道🎹A', fingerprint: fp, role: 'right', runtimeKey: '102' },
    { id: 'session-only', fingerprint: '', role: 'left' },
  ];
  const decoded = SS.decodeState(SS.encodeState(st));
  assert.deepEqual(decoded.records, [{ id: '轨道🎹A', fingerprint: fp, role: 'right' }]);
  // 持久状态不含运行时 key
  assert.ok(JSON.stringify(decoded).indexOf('runtimeKey') < 0);
  assert.ok(JSON.stringify(decoded).indexOf('"102"') < 0);
});

test('损坏、缺失或版本不符的编码返回 null', () => {
  assert.equal(SS.decodeState(null), null);
  assert.equal(SS.decodeState(undefined), null);
  assert.equal(SS.decodeState(123), null);
  assert.equal(SS.decodeState({}), null);
  assert.equal(SS.decodeState(''), null);
  assert.equal(SS.decodeState('   '), null);
  assert.equal(SS.decodeState('not base64!'), null);
  assert.equal(SS.decodeState('abc='), null);
  assert.equal(SS.decodeState('a'), null); // base64url 长度 mod 4 === 1 非法
  assert.equal(SS.decodeState(base64UrlOf('not json')), null);
  assert.equal(SS.decodeState(base64UrlOf('[]')), null);
  assert.equal(SS.decodeState(base64UrlOf('null')), null);
  assert.equal(SS.decodeState(base64UrlOf(JSON.stringify({ v: 2, s: {}, r: [] }))), null);
  assert.equal(SS.decodeState(base64UrlOf(JSON.stringify({ v: 1, s: [], r: [] }))), null);
  assert.equal(SS.decodeState(base64UrlOf(JSON.stringify({ v: 1, s: {}, r: {} }))), null);
  // 非法 UTF-8 字节
  assert.equal(SS.decodeState(Buffer.from([0xff, 0xfe, 0x01]).toString('base64url')), null);
  // 结构合法但个别记录非法：忽略非法记录，保留有效记录
  const fp = SS.fingerprintTrack(fixture().lh);
  const payload = { v: 1, s: { handMode: 'leftOnly' }, r: [['x', fp, 'bogus'], ['y', '', 'left'], ['z', fp, 'right']] };
  const ok = SS.decodeState(base64UrlOf(JSON.stringify(payload)));
  assert.equal(ok.version, 1);
  assert.equal(ok.settings.handMode, 'leftOnly');
  assert.deepEqual(ok.records, [{ id: 'z', fingerprint: fp, role: 'right' }]);
});

// ---------------------------------------------------------------------------
// 轨道结构指纹
// ---------------------------------------------------------------------------

test('结构指纹不含名称、轨序、运行时 id、clip/note id 与数组顺序', () => {
  const f = fixture();
  const base = f.lh;
  const fp = SS.fingerprintTrack(base);
  assert.match(fp, /^fp1-[0-9a-f]{32}$/);

  const reorderedNotes = track('999', '完全不同的轨名', [clip(0, 8, [
    note(50, 4, 1, { note_id: 'other-2' }),
    note(48, 0, 1, { note_id: 'other-1' }),
  ], { key: 'clip-zzz' })], { index: 42 });
  assert.equal(SS.fingerprintTrack(reorderedNotes), fp);

  const multiA = track('1', 'A', [
    clip(0, 4, [note(60, 0, 1)]),
    clip(4, 8, [note(62, 0, 1)], { key: 'c2' }),
  ]);
  const multiB = track('2', 'B', [
    clip(4, 8, [note(62, 0, 1)], { key: 'c-other' }),
    clip(0, 4, [note(60, 0, 1)], { key: 'c-other-2' }),
  ], { index: 7 });
  assert.equal(SS.fingerprintTrack(multiA), SS.fingerprintTrack(multiB));

  // 非 MIDI 片段不参与身份
  const withAudio = track('5', 'A+audio', [
    clip(100, 104, [], { is_midi_clip: 0 }),
  ].concat(multiA.clips));
  assert.equal(SS.fingerprintTrack(withAudio), SS.fingerprintTrack(multiA));

  // 内容变化必须改变指纹
  const variants = [
    track('1', 'A', [clip(0, 8, [note(49, 0, 1), note(50, 4, 1)])]),               // 音高
    track('1', 'A', [clip(0, 8, [note(48, 0, 2), note(50, 4, 1)])]),               // 时值
    track('1', 'A', [clip(0, 8, [note(48, 0, 1), note(50, 4.5, 1)])]),             // 位置
    track('1', 'A', [clip(0, 8, [note(48, 0, 1, { velocity: 91 }), note(50, 4, 1)])]), // 力度
    track('1', 'A', [clip(0, 8, [note(48, 0, 1, { mute: 1 }), note(50, 4, 1)])]),   // 音符静音
    track('1', 'A', [clip(0, 8, [note(48, 0, 1), note(50, 4, 1)], { muted: 1 })]), // 片段静音
    track('1', 'A', [clip(1, 8, [note(48, 0, 1), note(50, 4, 1)])]),               // 片段起点
    track('1', 'A', [clip(0, 8, [note(48, 0, 1), note(50, 4, 1)], { looping: 1 })]) // 循环
  ];
  for (const v of variants) {
    assert.notEqual(SS.fingerprintTrack(v), fp);
  }
});

test('空轨、无音符轨、非 MIDI 轨与非法输入指纹为空', () => {
  assert.equal(SS.fingerprintTrack(null), '');
  assert.equal(SS.fingerprintTrack({}), '');
  assert.equal(SS.fingerprintTrack(track('1', 'No clips', [])), '');
  assert.equal(SS.fingerprintTrack(track('1', 'Empty MIDI', [clip(0, 8, [])])), '');
  assert.equal(SS.fingerprintTrack(track('1', 'Audio', [clip(0, 8, [note(60, 0, 1)], { is_midi_clip: 0 })])), '');
  assert.equal(SS.fingerprintTrack(track('1', 'Muted MIDI not read', [clip(0, 8, [], { muted: 1 })])), '');
});

// ---------------------------------------------------------------------------
// 身份恢复：保存 / 重开
// ---------------------------------------------------------------------------

test('保存/重开：唯一内容匹配自动恢复角色，运行时 key 不写入持久身份', () => {
  const saved = fixture();
  const a = SS.createRoleIdentity();
  assert.deepEqual(a.getView(), { applied: {}, pending: [] });

  const view = a.applyRoles([
    { key: saved.lh.key, role: 'left' },
    { key: saved.rh.key, role: 'right' },
    { key: saved.drums.key, role: 'unsplit' },
    { key: saved.empty.key, role: 'none' },
  ], [saved.lh, saved.rh, saved.drums, saved.empty, saved.audio]);
  assert.deepEqual(view.applied, { 101: 'left', 102: 'right', 103: 'unsplit' });
  assert.deepEqual(view.pending, []);

  const state = a.getState();
  assert.equal(state.version, 1);
  assert.equal(state.records.length, 3);
  for (const r of state.records) {
    assert.deepEqual(Object.keys(r).sort(), ['fingerprint', 'id', 'role']);
  }
  const encoded = a.exportState();
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  const decodedPayload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  assert.equal(decodedPayload.v, 1);
  for (const rec of decodedPayload.r) {
    assert.equal(rec.length, 3);
    assert.ok(!rec.join('|').includes('101'));
  }

  // 重开：Live 对象 id（运行时 key）全变、名称与轨序变化、note_id 变化，内容不变
  const reopenedTracks = [
    track('9001', 'RH renamed', [clip(0, 16, [
      note(72, 0, 0.5, { note_id: 'x1' }), note(76, 2, 1, { note_id: 'x2' }),
    ])], { index: 0 }),
    track('9002', 'LH renamed', [clip(0, 8, [
      note(48, 0, 1, { note_id: 'y1' }), note(50, 4, 1, { note_id: 'y2' }),
    ])], { index: 1 }),
    track('9003', 'Drums renamed', [clip(0, 8, [note(36, 0, 0.25, { note_id: 'z1' })])], { index: 2 }),
    track('9004', 'Empty MIDI', [clip(0, 8, [])], { index: 3 }),
  ];
  const b = SS.createRoleIdentity(encoded);
  const reopened = b.reconcile(reopenedTracks);
  assert.deepEqual(reopened.applied, { 9002: 'left', 9001: 'right', 9003: 'unsplit' });
  assert.deepEqual(reopened.pending, []);

  // 幂等：再次核对结果不变
  const again = b.reconcile(reopenedTracks);
  assert.deepEqual(again, reopened);
});

test('持久偏好随状态恢复；诊断开关不持久化；恢复不触发额外动作', () => {
  const f = fixture();
  const initial = SS.createState({
    handMode: 'leftOnly', demoOn: true, accompanyOn: true, previewBeats: 16,
    displayMode: 'notes', feedbackOn: false, calibrationMs: -25,
    hitMs: 35, earlyLateMs: 120, showDiagnostics: true,
  });
  const a = SS.createRoleIdentity(initial);
  a.applyRoles([{ key: f.lh.key, role: 'left' }, { key: f.rh.key, role: 'right' }], [f.lh, f.rh]);
  const encoded = a.exportState();
  const b = SS.createRoleIdentity(encoded);
  const view = b.reconcile([
    track('u1', 'LH', [f.lh.clips[0]]),
    track('u2', 'RH', [f.rh.clips[0]]),
  ]);
  assert.deepEqual(view.applied, { u1: 'left', u2: 'right' });
  assert.deepEqual(b.getState().settings, {
    handMode: 'leftOnly', demoOn: true, accompanyOn: true, previewBeats: 16, keyboardSize: 49, lowKey: 36,
    displayMode: 'notes', feedbackOn: false, hitMs: 35, earlyLateMs: 120, calibrationMs: -25,
    showDiagnostics: false,
  });
  // 非法编码回退默认状态
  const fallback = SS.createRoleIdentity('###broken###');
  assert.deepEqual(fallback.getState(), SS.createState());
  assert.deepEqual(fallback.getView(), { applied: {}, pending: [] });
});

test('同步后用最新结构刷新已绑定记录指纹，改名/重排/改音符后重开仍能匹配', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([{ key: f.lh.key, role: 'left' }, { key: f.rh.key, role: 'right' }], [f.lh, f.rh]);
  const fpLhOld = a.getState().records.find(r => r.role === 'left').fingerprint;
  const idLh = a.getState().records.find(r => r.role === 'left').id;

  const lhEdited = track('101', 'LH edited', [clip(0, 8, [note(48, 0, 1), note(52, 4, 1.5)])], { index: 5 });
  const rhMoved = track('102', 'RH moved', [f.rh.clips[0]], { index: 0 });
  const view = a.reconcile([rhMoved, lhEdited]);
  assert.deepEqual(view.applied, { 102: 'right', 101: 'left' });
  assert.deepEqual(view.pending, []);

  const fpLhNew = a.getState().records.find(r => r.role === 'left').fingerprint;
  assert.notEqual(fpLhNew, fpLhOld, '已绑定记录的指纹应更新到最新结构');
  assert.equal(a.getState().records.find(r => r.role === 'left').id, idLh, '记录 id 保持稳定');
  const encoded = a.exportState();

  // 重开按最新结构唯一匹配（名称、轨序、对象 id 均不同）
  const b = SS.createRoleIdentity(encoded);
  const reopened = b.reconcile([
    track('777', 'whatever', [lhEdited.clips[0]], { index: 9 }),
    track('778', 'whatever2', [rhMoved.clips[0]], { index: 2 }),
  ]);
  assert.deepEqual(reopened.applied, { 777: 'left', 778: 'right' });

  // 用编辑前的旧结构重开：指纹不符 → missing，不猜测
  const c = SS.createRoleIdentity(encoded);
  const oldView = c.reconcile([f.lh, f.rh]);
  assert.deepEqual(oldView.applied, { 102: 'right' }, '未改动的 RH 仍按原内容匹配');
  assert.equal(oldView.pending.length, 1, '编辑过的 LH 旧结构不再匹配');
  assert.equal(oldView.pending[0].role, 'left');
  assert.equal(oldView.pending[0].status, 'missing');
  assert.equal(oldView.pending[0].reason, 'not_found');
});

test('已绑定轨暂时清空：保留角色与旧指纹（清空不写入身份），恢复内容后继续匹配', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([{ key: f.lh.key, role: 'left' }], [f.lh]);
  const fp = a.getState().records[0].fingerprint;

  let view = a.reconcile([track(f.lh.key, 'LH', [clip(0, 8, [])])]);
  assert.deepEqual(view.applied, { 101: 'left' });
  assert.deepEqual(view.pending, []);
  assert.equal(a.getState().records[0].fingerprint, fp);

  view = a.reconcile([f.lh]);
  assert.deepEqual(view.applied, { 101: 'left' });
  assert.equal(a.getState().records[0].fingerprint, fp);
});

// ---------------------------------------------------------------------------
// 歧义 / 删除 / 弹奏轨
// ---------------------------------------------------------------------------

test('同内容多候选：不猜测，返回 pending/ambiguous；候选减少后可自动恢复', () => {
  const notes = [note(60, 0, 1), note(64, 1, 1)];
  const src = track('1', 'Piano', [clip(0, 4, notes)]);
  const a = SS.createRoleIdentity();
  a.applyRoles([{ key: '1', role: 'left' }], [src]);
  const encoded = a.exportState();

  const copyA = track('20', 'Piano', [clip(0, 4, notes)]);
  const copyB = track('21', 'Piano copy', [clip(0, 4, notes)]);
  const b = SS.createRoleIdentity(encoded);
  let view = b.reconcile([copyA, copyB]);
  assert.deepEqual(view.applied, {});
  assert.equal(view.pending.length, 1);
  assert.equal(view.pending[0].status, 'pending');
  assert.equal(view.pending[0].reason, 'ambiguous');
  assert.equal(view.pending[0].role, 'left');
  assert.match(view.pending[0].fingerprint, /^fp1-[0-9a-f]{32}$/);
  assert.deepEqual(view.pending[0].candidateKeys.slice().sort(), ['20', '21']);
  // 记录保留，未被删除
  assert.equal(b.getState().records.length, 1);
  // 返回值为拷贝，外部修改不影响会话
  const pendingCopy = b.getPendingRecords();
  pendingCopy[0].candidateKeys.push('hack');
  pendingCopy[0].role = 'none';
  assert.deepEqual(b.getPendingRecords()[0].candidateKeys.slice().sort(), ['20', '21']);
  assert.equal(b.getPendingRecords()[0].role, 'left');

  // 删掉一个重复副本后，唯一候选可安全恢复
  const resolved = b.reconcile([copyB]);
  assert.deepEqual(resolved.applied, { 21: 'left' });
  assert.deepEqual(resolved.pending, []);

  // 同名但内容不同：不按名称匹配；原内容仍在其他名字的轨上则可恢复
  const c = SS.createRoleIdentity(encoded);
  view = c.reconcile([
    track('30', 'Piano', [clip(0, 4, [note(61, 0, 1), note(64, 1, 1)])]),
    track('31', 'Other name', [clip(0, 4, notes)]),
  ]);
  assert.deepEqual(view.applied, { 31: 'left' });
  assert.deepEqual(view.pending, []);

  // 原名轨存在但内容不同、原内容不存在 → missing
  const d = SS.createRoleIdentity(encoded);
  view = d.reconcile([track('30', 'Piano', [clip(0, 4, [note(61, 0, 1)])])]);
  assert.deepEqual(view.applied, {});
  assert.equal(view.pending.length, 1);
  assert.equal(view.pending[0].status, 'missing');
  assert.equal(view.pending[0].reason, 'not_found');
  assert.deepEqual(view.pending[0].candidateKeys, []);
});

test('同内容两轨同时指定角色：会话内生效，重开因歧义不恢复', () => {
  const notes = [note(60, 0, 1), note(64, 1, 1)];
  const a = SS.createRoleIdentity();
  const view = a.applyRoles([
    { key: '1', role: 'left' },
    { key: '2', role: 'right' },
  ], [
    track('1', 'A', [clip(0, 4, notes)]),
    track('2', 'B', [clip(0, 4, notes)]),
  ]);
  assert.deepEqual(view.applied, { 1: 'left', 2: 'right' });
  const state = a.getState();
  assert.equal(state.records.length, 2);
  assert.equal(state.records[0].fingerprint, state.records[1].fingerprint);

  const b = SS.createRoleIdentity(a.exportState());
  let reopened = b.reconcile([
    track('70', 'A', [clip(0, 4, notes)]),
    track('71', 'B', [clip(0, 4, notes)]),
  ]);
  assert.deepEqual(reopened.applied, {});
  assert.equal(reopened.pending.length, 2);
  for (const p of reopened.pending) {
    assert.equal(p.status, 'pending');
    assert.equal(p.reason, 'ambiguous');
  }

  // 只剩一个候选：两条记录争同一身份，仍不猜测
  reopened = b.reconcile([track('70', 'A', [clip(0, 4, notes)])]);
  assert.deepEqual(reopened.applied, {});
  assert.equal(reopened.pending.length, 2);
  for (const p of reopened.pending) {
    assert.equal(p.status, 'pending');
    assert.equal(p.reason, 'duplicate_records');
    assert.deepEqual(p.candidateKeys, ['70']);
  }
});

test('删除、空轨、弹奏轨：不自动恢复，保留旧记录并返回 missing/pending', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([
    { key: f.lh.key, role: 'left' },
    { key: f.rh.key, role: 'right' },
  ], [f.lh, f.rh]);
  const encoded = a.exportState();

  // 1) LH 被删除：记录保留，标 missing，不参与；RH 仍恢复
  let b = SS.createRoleIdentity(encoded);
  let view = b.reconcile([track('200', 'RH', [f.rh.clips[0]])]);
  assert.deepEqual(view.applied, { 200: 'right' });
  assert.equal(view.pending.length, 1);
  assert.equal(view.pending[0].role, 'left');
  assert.equal(view.pending[0].status, 'missing');
  assert.equal(view.pending[0].reason, 'not_found');
  assert.equal(b.getState().records.length, 2, '旧配置保留，可再次导出');
  assert.equal(SS.decodeState(b.exportState()).records.length, 2);

  // 2) 原位轨被清空 / 变成空轨 / 只剩非 MIDI 内容：指纹为空 → missing
  const emptyVariants = [
    [],
    [clip(0, 8, [])],
    [clip(0, 8, [note(48, 0, 1)], { is_midi_clip: 0 })],
    [clip(0, 8, [], { muted: 1 })],
  ];
  for (const clips of emptyVariants) {
    b = SS.createRoleIdentity(encoded);
    view = b.reconcile([track('1', 'LH', clips), track('200', 'RH', [f.rh.clips[0]])]);
    assert.deepEqual(view.applied, { 200: 'right' });
    assert.equal(view.pending.length, 1);
    assert.equal(view.pending[0].status, 'missing');
    assert.equal(view.pending[0].reason, 'not_found');
    assert.deepEqual(view.pending[0].candidateKeys, []);
  }

  // 3) 唯一匹配落在弹奏轨：不自动恢复，状态 pending / playing_track
  b = SS.createRoleIdentity(encoded);
  view = b.reconcile([
    track('300', 'Instrument', [f.lh.clips[0]], { isPlayingTrack: true }),
    track('200', 'RH', [f.rh.clips[0]]),
  ]);
  assert.deepEqual(view.applied, { 200: 'right' });
  assert.equal(view.pending.length, 1);
  assert.equal(view.pending[0].status, 'pending');
  assert.equal(view.pending[0].reason, 'playing_track');
  assert.deepEqual(view.pending[0].candidateKeys, ['300']);

  // 4) 同内容两候选，其中一条是弹奏轨：仍视为歧义，不猜测
  b = SS.createRoleIdentity(encoded);
  view = b.reconcile([
    track('300', 'Instrument', [f.lh.clips[0]], { isPlayingTrack: true }),
    track('400', 'Twin', [f.lh.clips[0]]),
    track('200', 'RH', [f.rh.clips[0]]),
  ]);
  assert.deepEqual(view.applied, { 200: 'right' });
  assert.equal(view.pending[0].reason, 'ambiguous');
  assert.deepEqual(view.pending[0].candidateKeys.slice().sort(), ['300', '400']);

  // 5) 已绑定轨在会话中成为弹奏轨：解除绑定转 pending，不参与
  const c = SS.createRoleIdentity();
  c.applyRoles([{ key: '1', role: 'left' }], [track('1', 'LH', [f.lh.clips[0]])]);
  view = c.reconcile([track('1', 'LH', [f.lh.clips[0]], { isPlayingTrack: true })]);
  assert.deepEqual(view.applied, {});
  assert.equal(view.pending[0].status, 'pending');
  assert.equal(view.pending[0].reason, 'playing_track');
  assert.equal(c.getState().records.length, 1);
});

test('同步中删除绑定轨保留旧记录并转 missing，轨恢复后自动重新绑定', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([
    { key: f.lh.key, role: 'left' },
    { key: f.rh.key, role: 'right' },
  ], [f.lh, f.rh]);

  let view = a.reconcile([f.rh]);
  assert.deepEqual(view.applied, { 102: 'right' });
  assert.equal(view.pending.length, 1);
  assert.equal(view.pending[0].status, 'missing');
  assert.equal(view.pending[0].role, 'left');
  assert.equal(a.getState().records.length, 2);

  view = a.reconcile([f.lh, f.rh]);
  assert.deepEqual(view.applied, { 101: 'left', 102: 'right' });
  assert.deepEqual(view.pending, []);
});

// ---------------------------------------------------------------------------
// 角色应用 / 取消 / 空轨 / 未决记录
// ---------------------------------------------------------------------------

test('角色取消只撤销指定轨并保留其余旧配置；未调用 applyRoles 时状态不变', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([
    { key: f.lh.key, role: 'left' },
    { key: f.rh.key, role: 'right' },
    { key: f.drums.key, role: 'unsplit' },
  ], [f.lh, f.rh, f.drums]);
  const idRh = a.getState().records.find(r => r.role === 'right').id;
  const idLh = a.getState().records.find(r => r.role === 'left').id;

  // 设置页「取消」：不调用 applyRoles，状态保持原样
  const beforeState = a.exportState();
  const beforeView = a.getView();
  assert.deepEqual(a.getView(), beforeView);
  assert.equal(a.exportState(), beforeState);

  // 仅取消 RH：LH 与 UN 配置保留
  let view = a.applyRoles([{ key: f.rh.key, role: 'none' }]);
  assert.deepEqual(view.applied, { 101: 'left', 103: 'unsplit' });
  assert.deepEqual(view.pending, []);
  assert.equal(a.getState().records.length, 2);
  assert.ok(!a.getState().records.some(r => r.id === idRh));
  assert.ok(a.getState().records.some(r => r.id === idLh));

  // 修改已绑定轨的角色：沿用同一条记录，不新增
  view = a.applyRoles([{ key: f.lh.key, role: 'unsplit' }]);
  assert.deepEqual(view.applied, { 101: 'unsplit', 103: 'unsplit' });
  assert.equal(a.getState().records.length, 2);
  assert.equal(a.getState().records.find(r => r.id === idLh).role, 'unsplit');

  // 重开后 LH/UN 旧配置仍恢复，已取消的 RH 不恢复
  const b = SS.createRoleIdentity(a.exportState());
  const reopened = b.reconcile([f.drums, f.rh, f.lh]);
  assert.deepEqual(reopened.applied, { 103: 'unsplit', 101: 'unsplit' });
  assert.deepEqual(reopened.pending, []);

  // 整组全部取消 → 无记录
  view = a.applyRoles([
    { key: f.lh.key, role: 'none' },
    { key: f.drums.key, role: 'none' },
  ]);
  assert.deepEqual(view, { applied: {}, pending: [] });
  assert.equal(a.getState().records.length, 0);
  assert.deepEqual(SS.decodeState(a.exportState()).records, []);
});

test('无效的选择项（未知轨、弹奏轨、非法角色）不破坏已有配置', () => {
  const f = fixture();
  const a = SS.createRoleIdentity();
  a.applyRoles([{ key: f.lh.key, role: 'left' }], [f.lh]);
  const beforeId = a.getState().records[0].id;
  const view = a.applyRoles([
    { key: 'nope', role: 'right' },
    { key: f.lh.key, role: 'weird' },
    null,
    { key: f.rh.key, role: 'right' },
  ], [f.lh, track(f.rh.key, 'RH', [f.rh.clips[0]], { isPlayingTrack: true })]);
  assert.deepEqual(view.applied, { 101: 'left' });
  assert.deepEqual(view.pending, []);
  assert.equal(a.getState().records.length, 1);
  assert.equal(a.getState().records[0].id, beforeId);
});

test('空轨可临时指定角色但不写持久身份，写入音符同步后补记指纹并可重开恢复', () => {
  const empty = track('1', 'Empty', [clip(0, 8, [])]);
  const a = SS.createRoleIdentity();
  let view = a.applyRoles([{ key: '1', role: 'left' }], [empty]);
  assert.deepEqual(view.applied, { 1: 'left' });
  assert.deepEqual(view.pending, []);
  assert.deepEqual(a.getState().records, [], '无指纹不写入持久状态');
  assert.deepEqual(SS.decodeState(a.exportState()).records, []);

  // 用户在 Live 中写入音符，同步完成
  const filled = track('1', 'Empty', [clip(0, 8, [note(60, 0, 1), note(62, 2, 1)])]);
  view = a.reconcile([filled]);
  assert.deepEqual(view.applied, { 1: 'left' });
  assert.equal(a.getState().records.length, 1);
  assert.match(a.getState().records[0].fingerprint, /^fp1-[0-9a-f]{32}$/);

  // 重开可恢复
  const b = SS.createRoleIdentity(a.exportState());
  const reopened = b.reconcile([track('55', 'Renamed', [clip(0, 8, [note(60, 0, 1), note(62, 2, 1)])])]);
  assert.deepEqual(reopened.applied, { 55: 'left' });
});

test('歧义未决记录：全部候选明确设为不参与时清除；指定候选轨时取代旧记录', () => {
  const notes = [note(60, 0, 1), note(64, 1, 1)];
  const src = track('1', 'Piano', [clip(0, 4, notes)]);
  const a = SS.createRoleIdentity();
  a.applyRoles([{ key: '1', role: 'left' }], [src]);
  const encoded = a.exportState();

  const tA = track('20', 'Piano', [clip(0, 4, notes)]);
  const tB = track('21', 'Piano 2', [clip(0, 4, notes)]);

  const b = SS.createRoleIdentity(encoded);
  b.reconcile([tA, tB]);
  let view = b.applyRoles([{ key: '20', role: 'none' }, { key: '21', role: 'none' }]);
  assert.deepEqual(view, { applied: {}, pending: [] });
  assert.equal(b.getState().records.length, 0);

  const c = SS.createRoleIdentity(encoded);
  c.reconcile([tA, tB]);
  view = c.applyRoles([{ key: '20', role: 'right' }, { key: '21', role: 'none' }]);
  assert.deepEqual(view.applied, { 20: 'right' });
  assert.deepEqual(view.pending, []);
  assert.equal(c.getState().records.length, 1);
  assert.equal(c.getState().records[0].role, 'right');
});

test('getState 支持附带最新运行时设置；导出状态不影响会话记录与绑定', () => {
  const f = fixture();
  const a = SS.createRoleIdentity(SS.createState({ displayMode: 'hands', previewBeats: 8 }));
  a.applyRoles([{ key: f.lh.key, role: 'left' }], [f.lh]);
  const exported = a.exportState({
    handMode: 'leftOnly', demoOn: true, accompanyOn: true, previewBeats: 16,
    displayMode: 'notes', feedbackOn: false, calibrationMs: 15,
    hitMs: 50, earlyLateMs: 200, showDiagnostics: true,
  });
  const decoded = SS.decodeState(exported);
  assert.equal(decoded.settings.displayMode, 'notes');
  assert.equal(decoded.settings.previewBeats, 16);
  assert.equal(decoded.settings.handMode, 'leftOnly');
  assert.equal(decoded.settings.demoOn, true);
  assert.equal(decoded.settings.accompanyOn, true);
  assert.equal(decoded.settings.feedbackOn, false);
  assert.equal(decoded.settings.calibrationMs, 15);
  assert.equal(decoded.settings.hitMs, 50);
  assert.equal(decoded.settings.earlyLateMs, 200);
  assert.equal(decoded.settings.showDiagnostics, false);
  assert.equal(decoded.records.length, 1);
  // 会话本身仍可继续使用
  assert.deepEqual(a.getAppliedRoles(), { 101: 'left' });
  assert.deepEqual(a.reconcile([f.lh]).applied, { 101: 'left' });
});
