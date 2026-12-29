'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PracticeEngine: EngineUnderTest } = require('../src/core/practice-engine.js');
function PracticeEngine(opts) { return new EngineUnderTest(Object.assign({ gapMs: 1e9 }, opts || {})); }

function note(pitch, start, dur, extra) {
  return Object.assign({ pitch, start_time: start, duration: dur, velocity: 90, mute: 0 }, extra || {});
}
function clip(key, start, end, notes, extra) {
  return Object.assign({
    key, is_midi_clip: 1, muted: 0,
    start_time: start, end_time: end, start_marker: 0, end_marker: end - start,
    looping: 0, loop_start: 0, loop_end: end - start, notes,
  }, extra || {});
}
function track(key, role, clips, extra) {
  return Object.assign({ key, name: key, role, isPlayingTrack: false, clips }, extra || {});
}
function snapshot(tracks) { return { tracks }; }
function trAt(beat, playing, bpm) {
  const b = bpm || 120;
  return { beat, bpm: b, playing: playing !== false, wallMs: 100 + beat * 60000 / b };
}
function playStart(engine, targets, beat) {
  engine.tick(trAt(beat || 0, false));
  const out = engine.tick(trAt(beat || 0, true));
  return out;
}

test('键数切换仅更新音域统计，保留高低音、命中、活动示范和索引', () => {
  const pitches = [20, 21, 35, 36, 84, 85, 96, 97, 108, 109];
  const sn = snapshot([track('RH', 'right', [clip('notes', 0, 4,
    pitches.map(p => note(p, 1, 1, { note_id: p })))])]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn);
  const index = e.visibleIndex;
  playStart(e, null, 0);
  e.tick(trAt(1, true));
  assert.deepEqual(e.handleLiveBytes([144, 108, 90]), [144, 108, 90]);
  const epoch = e.feedbackEpoch;
  for (const [keyboardSize, lowKey, below, above] of [[49, 36, 3, 5], [61, 36, 3, 3], [88, 21, 1, 1], [72, 36, 3, 5]]) {
    e.setSettings({ keyboardSize });
    assert.equal(e.settings.keyboardSize, keyboardSize === 72 ? 49 : keyboardSize);
    assert.equal(e.settings.lowKey, lowKey);
    assert.equal(e.index.counts.belowRange, below);
    assert.equal(e.index.counts.aboveRange, above);
    assert.equal(e.visibleIndex, index);
    assert.equal(e.feedbackEpoch, epoch);
    assert.equal(e.lastJudgment.kind, 'hit');
    assert.deepEqual(e.getLivePitches(), [108]);
    assert.equal(e.getActiveDemoVoices().length, pitches.length);
  }
  e.setSettings({ keyboardSize: 88 });
  e.setPublishedIndex({ version: e.scoreVersion + 1, snapshot: sn });
  assert.equal(e.index.counts.belowRange, 1);
  assert.equal(e.index.counts.aboveRange, 1);
});

test('T02 逻辑：LH 8 + RH 24 + 未分手；角色/手部模式筛选与隐藏计数正确', () => {
  const lh = []; for (let i = 0; i < 8; i++) lh.push(note(48 + i, i, 0.5, { note_id: 'L' + i }));
  const rh = []; for (let i = 0; i < 24; i++) rh.push(note(60 + (i % 12), i * 0.25, 0.25, { note_id: 'R' + i }));
  const sn = snapshot([
    track('LH', 'left', [clip('lh', 0, 8, lh)]),
    track('RH', 'right', [clip('rh', 0, 8, rh)]),
    track('UN', 'unsplit', [clip('un', 0, 8, [note(72, 0, 8, { note_id: 'U1' })])]),
    track('DR', 'none', [clip('dr', 0, 8, [note(36, 0, 1, { note_id: 'D1' })])]),
  ]);
  const e = new PracticeEngine();
  e.setArrangementSnapshot(sn);
  assert.equal(e.index.counts.byRole.left, 8);
  assert.equal(e.index.counts.byRole.right, 24);
  assert.equal(e.index.counts.byRole.unsplit, 1);
  assert.equal(e.visibleTargets.length, 33);
  assert.equal(e.hiddenUnsplit, 0);

  e.setSettings({ handMode: 'leftOnly' });
  assert.equal(e.visibleTargets.length, 8);
  assert.equal(e.hiddenUnsplit, 1);
  assert.deepEqual(e.policy.autoRoles, []);
  e.setSettings({ demoOn: true, accompanyOn: true });
  assert.deepEqual(e.policy.autoRoles, ['left', 'right']);
  e.setSettings({ handMode: 'both' });
  assert.equal(e.settings.accompanyOn, false);
  assert.deepEqual(e.policy.autoRoles, ['left', 'right', 'unsplit']);
});

test('T03 逻辑：示范开/关与现场输入共存；示范不吞现场，现场长音不被示范释放截断', () => {
  const sn = snapshot([track('LH', 'left', [clip('c', 0, 4, [note(60, 1, 1, { note_id: 'N1' })])])]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn);
  assert.deepEqual(playStart(e, null, 0), []);
  // 不弹时时间线继续，到 1.01 触发示范
  const outOn = e.tick(trAt(1.01, true));
  assert.deepEqual(outOn, [0x90, 60, 90]);
  assert.equal(e.getActiveDemoVoices().length, 1);
  // 现场同音按下：原样转发 + 判定命中（5ms 偏差）
  const liveOn = e.handleLiveBytes([0x90, 60, 100]);
  assert.deepEqual(liveOn, [0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
  assert.equal(e.stats.hits, 1);
  assert.deepEqual(e.getLivePitches(), [60]);
  // 到 2.01：示范结束释放，但现场仍按住 → 不发 Note Off
  const outDemoEnd = e.tick(trAt(2.01, true));
  assert.deepEqual(outDemoEnd, []);
  assert.equal(e.getActiveDemoVoices().length, 0);
  // 现场松开：原样转发，不挂音
  const liveOff = e.handleLiveBytes([0x80, 60, 0]);
  assert.deepEqual(liveOff, [0x80, 60, 0]);
  assert.deepEqual(e.getLivePitches(), []);
  // 关示范：后续目标不再发声
  e.setSettings({ demoOn: false });
  const sn2 = snapshot([track('LH', 'left', [clip('c', 0, 4, [note(60, 3, 1, { note_id: 'N3' })])])]);
  e.setArrangementSnapshot(sn2);
  e.tick(trAt(2.5, true));
  const outOff = e.tick(trAt(3.01, true));
  assert.deepEqual(outOff, []);
  // 示范关时现场照常发声/亮键（反馈仍在播放中评估；无目标则 none）
  assert.deepEqual(e.handleLiveBytes([0x90, 64, 100]), [0x90, 64, 100]);
  assert.deepEqual(e.getLivePitches(), [64]);
  assert.equal(e.lastJudgment.kind, 'none');
});

test('切换手部模式/关示范：立即释放不再允许的活动示范音，保留允许的', () => {
  const sn = snapshot([
    track('LH', 'left', [clip('l', 0, 8, [note(60, 1, 4, { note_id: 'L1' })])]),
    track('RH', 'right', [clip('r', 0, 8, [note(64, 1, 4, { note_id: 'R1' })])]),
  ]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn);
  playStart(e, null, 0);
  const out = e.tick(trAt(1.01, true));
  assert.deepEqual(out, [0x90, 60, 90, 0x90, 64, 90]);
  e.setSettings({ handMode: 'leftOnly' });
  const out2 = e.tick(trAt(1.02, true));
  assert.deepEqual(out2, [0x80, 64, 0]);
  assert.deepEqual(e.getActiveDemoVoices().map(v => v.targetId), ['LH/l/L1/0']);
  // 切回双手模式：不追补 R1（已越过），L1 继续按住不被重触发
  e.setSettings({ handMode: 'both' });
  const out3 = e.tick(trAt(1.03, true));
  assert.deepEqual(out3, []);
  // 关示范释放 L1
  e.setSettings({ demoOn: false });
  const out4 = e.tick(trAt(1.04, true));
  assert.deepEqual(out4, [0x80, 60, 0]);
  assert.equal(e.getActiveDemoVoices().length, 0);
});

test('循环折返：释放上一轮示范并重新触发；判定命中状态随新一轮重置', () => {
  const sn = snapshot([track('LH', 'left', [clip('c', 0, 4, [note(60, 0, 0.5, { note_id: 'A' })])])]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn);
  playStart(e, null, 0);
  assert.equal(e.stats.hits, 0);
  // 第一轮命中
  const live1 = e.handleLiveBytes([0x90, 60, 100]);
  assert.deepEqual(live1, [0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
  assert.equal(e.stats.hits, 1);
  e.handleLiveBytes([0x80, 60, 0]);
  // 正常前进到循环右边界附近（示范 0.5 已结束）
  e.tick(trAt(0.6, true));
  e.tick(trAt(3.99, true));
  // 循环折返 [0,4) 到 0.02：墙面时钟只前进 5ms（从 3.99 拍对应墙钟之后）
  const wallBeforeWrap = 100 + 3.99 * 500;
  const wrapWall = wallBeforeWrap + 20;
  const outWrap = e.tick({ beat: 0.02, bpm: 120, playing: true, wallMs: wrapWall, loop: true, loopStart: 0, loopEnd: 4 });
  assert.deepEqual(outWrap, [0x90, 60, 90]);
  assert.equal(e.lastJudgment.kind, 'none'); // 折返重置
  // 新一轮同音按下：同一目标 id 可再次命中
  e.tick({ beat: 0.03, bpm: 120, playing: true, wallMs: wrapWall + 5, loop: true, loopStart: 0, loopEnd: 4 });
  const live2 = e.handleLiveBytes([0x90, 60, 100]);
  assert.deepEqual(live2, [0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
  assert.equal(e.stats.hits, 2);
});

test('校准与阈值立即生效；反馈关闭后不判定但实按层/转发照常', () => {
  const sn = snapshot([track('LH', 'left', [clip('c', 0, 8, [
    note(60, 2, 1, { note_id: 'N' }), note(60, 2.5, 1, { note_id: 'N2' }),
  ])])]);
  const e = new PracticeEngine({ settings: { calibrationMs: 30, hitMs: 40, earlyLateMs: 150 } });
  e.setArrangementSnapshot(sn);
  playStart(e, null, 0);
  e.tick(trAt(2.12, true)); // 2.12 - 2.0 = 0.12 拍 = 60ms（120 BPM）
  const on = e.handleLiveBytes([0x90, 60, 100]);
  assert.deepEqual(on, [0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit'); // 60 - 30 = 30ms
  assert.ok(Math.abs(e.lastJudgment.deltaMs - 30) < 1e-6);
  e.handleLiveBytes([0x80, 60, 0]);
  // 调整校准使判定变为 late
  e.setSettings({ calibrationMs: 0 });
  e.tick(trAt(2.63, true)); // 距 N2 2.5 为 0.13 拍=65ms -> late
  e.handleLiveBytes([0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'late');
  assert.equal(e.lastJudgment.targetId, 'LH/c/N2/0');
  e.handleLiveBytes([0x80, 60, 0]);
  // 关闭反馈：不再判定但继续转发/实按层
  e.setSettings({ feedbackOn: false });
  const before = e.stats.hits + e.stats.early + e.stats.late;
  e.tick(trAt(2.14, true));
  const out = e.handleLiveBytes([0x90, 61, 100]);
  assert.deepEqual(out, [0x90, 61, 100]);
  assert.equal(e.lastJudgment.kind, 'none');
  assert.equal(e.stats.hits + e.stats.early + e.stats.late, before);
  assert.deepEqual(e.getLivePitches(), [61]);
  // 暂停期间不判定
  e.setSettings({ feedbackOn: true });
  e.handleLiveBytes([0x80, 61, 0]);
  e.tick(trAt(2.2, false));
  e.tick(trAt(2.2, true));
  const out2 = e.handleLiveBytes([0x90, 60, 100]);
  assert.deepEqual(out2, [0x90, 60, 100]);
  // 2.2 与目标 2.0 差 0.2 拍=100ms → 实际会判 late；但若停在 2.0 与目标重合则应 hit
  e.handleLiveBytes([0x80, 60, 0]);
  e.tick(trAt(2.0, false));
  e.tick(trAt(2.0, true));
  e.handleLiveBytes([0x90, 60, 100]);
  assert.equal(e.lastJudgment.kind, 'hit');
});

test('panic：清空示范与实按层，只对含示范的键发 Note Off；之后重新弹奏正常', () => {
  const sn = snapshot([track('LH', 'left', [clip('c', 0, 8, [note(60, 0, 8, { note_id: 'A' })])])]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn);
  playStart(e, null, 0);
  // 另按一个无示范的同音高? 现场按 67（无示范）与 60（有示范）
  e.handleLiveBytes([0x90, 60, 100]);
  e.handleLiveBytes([0x90, 67, 100]);
  assert.deepEqual(e.getLivePitches(), [60, 67]);
  const panicOut = e.panic();
  assert.deepEqual(panicOut, [0x80, 60, 0]);
  assert.deepEqual(e.getLivePitches(), []);
  assert.equal(e.getActiveDemoVoices().length, 0);
  // 旧现场松键按孤立事件透传（不会挂设备内部状态）
  assert.deepEqual(e.handleLiveBytes([0x80, 67, 0]), [0x80, 67, 0]);
  // 新按 67 正常通过并可亮键
  assert.deepEqual(e.handleLiveBytes([0x90, 67, 110]), [0x90, 67, 110]);
  assert.deepEqual(e.getLivePitches(), [67]);
  // 已越过的示范 60 不因 panic 后轮询而补触发
  assert.deepEqual(e.tick(trAt(0.1, true)), []);
});

test('状态提示：未配置 / 无目标 / 弹奏轨误设 / 隐藏未分手 / 未收到输入 / 正常', () => {
  const e = new PracticeEngine();
  assert.equal(e.getStatus().code, 'no_tracks');
  e.setArrangementSnapshot(snapshot([track('LH', 'left', [])]));
  assert.equal(e.getStatus().code, 'no_targets');
  e.setArrangementSnapshot(snapshot([
    track('PLAY', 'left', [clip('c', 0, 1, [note(60, 0, 1)])], { isPlayingTrack: true }),
  ]));
  assert.equal(e.getStatus().code, 'playing_track_role');
  e.setSettings({ handMode: 'leftOnly' });
  e.setArrangementSnapshot(snapshot([track('RH', 'right', [clip('c', 0, 1, [note(60, 0, 1)])])]));
  assert.equal(e.getStatus().code, 'missing_left'); // PRD2 §3.2：只练左手但缺左手谱
  e.setArrangementSnapshot(snapshot([track('UN', 'unsplit', [clip('c', 0, 1, [note(60, 0, 1)])])]));
  let st = e.getStatus();
  assert.equal(st.code, 'missing_left'); // 只练左手且没有左手目标：中央提示缺左手谱
  assert.equal(e.hiddenUnsplit, 1); // 被隐藏的未分手数量进入设置页，不做常态横幅
  e.setSettings({ handMode: 'both' });
  e.setArrangementSnapshot(snapshot([track('UN', 'unsplit', [clip('c', 0, 1, [note(60, 0, 1)])])]));
  assert.equal(e.getStatus().code, 'no_input');
  e.handleLiveBytes([0x90, 60, 100]);
  assert.equal(e.getStatus().code, 'ok');
});

test('谱面变化同步：删除活动目标后下一次轮询释放，不保留幽灵音', () => {
  const sn1 = snapshot([track('LH', 'left', [clip('c', 0, 8, [note(60, 0, 8, { note_id: 'A' })])])]);
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(sn1);
  playStart(e, null, 0);
  assert.equal(e.getActiveDemoVoices().length, 1);
  const sn2 = snapshot([track('LH', 'left', [clip('c', 0, 8, [note(60, 0, 8, { note_id: 'A' }), note(64, 1, 8, { note_id: 'B' })])])]);
  e.setArrangementSnapshot(sn2);
  e.tick(trAt(0.2, true));
  // 已有 A 保持不变；B 起音 1 尚未到
  assert.deepEqual(e.getActiveDemoVoices().map(v => v.targetId), ['LH/c/A/0']);
  e.tick(trAt(1.01, true));
  assert.deepEqual(e.getActiveDemoVoices().map(v => v.targetId), ['LH/c/A/0', 'LH/c/B/0']);
  // 删除 A（模拟用户在 Live 卷帘里删音符）
  e.setArrangementSnapshot(snapshot([track('LH', 'left', [clip('c', 0, 8, [note(64, 1, 8, { note_id: 'B' })])])]));
  const out = e.tick(trAt(1.02, true));
  assert.deepEqual(out, [0x80, 60, 0]);
  assert.deepEqual(e.getActiveDemoVoices().map(v => v.targetId), ['LH/c/B/0']);
});

test('P0-04 轨道插入/重排后角色过滤按稳定 trackKey 匹配，不误杀未变声部', () => {
  const baseTracks = [
    track('Piano', 'none', []),
    track('201', 'left', [clip('c', 0, 8, [note(48, 0.7, 2, { note_id: 'L1' })])]),
    track('202', 'right', [clip('r', 0, 8, [note(64, 0.3, 2, { note_id: 'R1' })])]),
  ];
  const e = new PracticeEngine({ settings: { demoOn: true } });
  e.setArrangementSnapshot(snapshot(baseTracks));
  playStart(e, null, 0);
  e.tick(trAt(0.6, true)); // RH 64 起音
  e.tick(trAt(0.71, true)); // LH 48 起音
  assert.deepEqual(Array.from(e.getActiveDemoVoices(), (v) => v.pitch).sort(), [48, 64]);

  // 轨道插入空轨后快照顺序/下标改变，但 trackKey 仍是 201/202。
  const reordered = [
    track('Piano', 'none', []),
    track('203', 'none', []),
    track('201', 'left', [clip('c', 0, 8, [note(48, 0.7, 2, { note_id: 'L1' })])]),
    track('202', 'right', [clip('r', 0, 8, [note(64, 0.3, 2, { note_id: 'R1' })])]),
  ];
  e.setArrangementSnapshot(snapshot(reordered));
  assert.deepEqual(Array.from(e.getActiveDemoVoices(), (v) => v.trackKey).sort(), ['201', '202'],
    '重排后活动 voice 仍按稳定 trackKey 标识');

  // 新轨 203 的角色变化不应匹配到旧下标 1 的 LH 长音。
  assert.deepEqual(e.setRoleChangeTrackFilter(['203']), []);
  assert.deepEqual(Array.from(e.getActiveDemoVoices(), (v) => v.pitch).sort(), [48, 64]);
  // 真正变化的是 LH 时，即使它已移到下标 2，也只在命令时释放 48。
  assert.deepEqual(e.setRoleChangeTrackFilter(['201']), [0x80, 48, 0]);
  assert.deepEqual(Array.from(e.getActiveDemoVoices(), (v) => v.pitch), [64]);
});
