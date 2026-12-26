'use strict';

// PRD2 §05 演奏反馈与 §07 自动演奏闸门/循环判定的纯引擎回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const { PracticeEngine } = require('../src/core/practice-engine.js');
const { Judge } = require('../src/core/judge.js');

function note(pitch, start, dur, id) {
  return { pitch, start_time: start, duration: dur, velocity: 90, mute: 0, note_id: id || (pitch + '-' + start) };
}
function snap(notes) {
  return { tracks: [{ key: 'LH', index: 0, name: 'LH', role: 'left', isPlayingTrack: false,
    clips: [{ key: 'c', is_midi_clip: 1, muted: 0, start_time: 0, end_time: 8,
      start_marker: 0, end_marker: 8, looping: 0, loop_start: 0, loop_end: 8, notes }] }] };
}
function tr(beat, wall, extra) {
  return Object.assign({ beat, wallMs: wall, bpm: 120, playing: true }, extra || {});
}
function engineWith(notes, settings) {
  const e = new PracticeEngine({ settings: settings || {} });
  e.setArrangementSnapshot(snap(notes));
  return e;
}

test('E3：三键在同一 UI 更新前按下并松开，仍保留三个独立起音事件，实按列表为空', () => {
  const e = engineWith([note(60, 1, 1), note(64, 1, 1), note(67, 1, 1)]);
  e.tick(tr(1, 100, { playing: false }));
  e.tick(tr(1, 105));
  // 同一到达拍位 1.0：三个键逐键命中；没有绘制调用参与判定。
  e.handleLiveBytes([0x90, 60, 100], 105);
  e.handleLiveBytes([0x90, 64, 100], 105);
  e.handleLiveBytes([0x90, 67, 100], 105);
  e.handleLiveBytes([0x80, 60, 0], 106);
  e.handleLiveBytes([0x80, 64, 0], 106);
  e.handleLiveBytes([0x80, 67, 0], 106);
  assert.equal(e.stats.hits, 3);
  assert.deepEqual(Array.from(e.getLivePitches()), []);
  const view = e.getFeedbackView(108);
  assert.equal(view.onsets.length, 3);
  assert.deepEqual(Array.from(view.onsets, o => o.pitch), [60, 64, 67]);
  assert.ok(view.onsets.every(o => o.kind === 'hit' && o.accent === 1));
  assert.equal(new Set(view.onsets.map(o => o.seq)).size, 3);
  // 同一目标已消费：同键再起音不得重复命中；它应替换掉该键旧符号，其它两键事件保留。
  e.handleLiveBytes([0x90, 60, 100], 108);
  assert.equal(e.lastJudgment.kind, 'none');
  const view2 = e.getFeedbackView(109);
  assert.deepEqual(Array.from(view2.onsets, o => o.pitch), [64, 67]);
  e.handleLiveBytes([0x80, 60, 0], 109);
  assert.deepEqual(Array.from(e.getLivePitches()), []);
  // 窗口隐藏后再打开可能跨过整个淡出期：过期事件不得重放。
  assert.equal(e.getFeedbackView(1200).onsets.length, 0);
});

test('PRD2 §5.2 判定边界：±40/±41/±150/±151/−400/−401 ms 与校准、反馈关闭', () => {
  const shortT = { id: 's', key: 's', pitch: 60, onsetBeat: 2, endBeat: 2.1, role: 'left' };
  const longT = { id: 'l', key: 'l', pitch: 60, onsetBeat: 2, endBeat: 4, role: 'left' };
  const base = { pitch: 60, bpm: 120, hitMs: 40, earlyLateMs: 150, calibrationMs: 0, playing: true };
  // +40：命中；+41：晚但 accent（≤150）；+150：晚 accent；+151 且短音已结束：none。
  let j = new Judge();
  let r = j.evaluate(Object.assign({}, base, { liveBeat: 2.08, targets: [shortT] }));
  assert.equal(r.kind, 'hit');
  r = j.evaluate(Object.assign({}, base, { liveBeat: 2.08, targets: [shortT] }));
  assert.equal(r.kind, 'none'); // 同一目标只可命中一次（软晚提示也没有，因为 2.08 在窗内未命中过？已消耗且仍活跃 → 下方 long 另测）
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.082, targets: [shortT] }));
  assert.equal(r.kind, 'late'); assert.equal(r.accent, true); assert.equal(r.hit, false);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 1.918, targets: [shortT] }));
  assert.equal(r.kind, 'early'); assert.equal(r.accent, true); assert.equal(r.hit, false);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.3, targets: [shortT] }));
  assert.equal(r.kind, 'late'); assert.equal(r.accent, true);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.302, targets: [shortT] }));
  assert.equal(r.kind, 'none'); // +151ms 且短音已结束：无起音奖励/无折角
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.3, targets: [longT] }));
  assert.equal(r.kind, 'late'); assert.equal(r.accent, true);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.302, targets: [longT] }));
  assert.equal(r.kind, 'late'); assert.equal(r.accent, false); assert.equal(r.overlapLate, true);
  // -150 early accent；-151 只有折角无闪光；-400 仍 early；-401 none。
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 1.7, targets: [shortT] }));
  assert.equal(r.kind, 'early'); assert.equal(r.accent, true);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 1.698, targets: [shortT] }));
  assert.equal(r.kind, 'early'); assert.equal(r.accent, false);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 1.2, targets: [shortT] }));
  assert.equal(r.kind, 'early'); assert.equal(r.accent, false);
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 1.198, targets: [shortT] }));
  assert.equal(r.kind, 'none');
  // 提前/延后提示不消耗目标；随后准确命中仍算一次。
  j = new Judge();
  r = j.evaluate(Object.assign({}, base, { liveBeat: 1.8, targets: [shortT] }));
  assert.equal(r.kind, 'early');
  r = j.evaluate(Object.assign({}, base, { liveBeat: 2.0, targets: [shortT] }));
  assert.equal(r.kind, 'hit');
  r = j.evaluate(Object.assign({}, base, { liveBeat: 2.0, targets: [shortT] }));
  assert.equal(r.kind, 'none');
  // 校准：实测 +60ms，校准 +30ms => 调整后 +30ms => hit；即校准正值抵消“听起来偏晚”。
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.12, targets: [shortT], calibrationMs: 30 }));
  assert.equal(r.kind, 'hit'); assert.ok(Math.abs(r.deltaMs - 30) < 1e-6);
  // 校准过大反向进入提前提示：+60 - 220 = -160ms → 只有向上折角。
  r = new Judge().evaluate(Object.assign({}, base, { liveBeat: 2.12, targets: [shortT], calibrationMs: 220 }));
  assert.equal(r.kind, 'early'); assert.equal(r.accent, false);
  // 阈值随 BPM：60 BPM 下 +0.06 拍=+60ms；hitMs=80 命中；hitMs>earlyLate 由策略归一收紧。
  r = new Judge().evaluate(Object.assign({}, base, { bpm: 60, hitMs: 80, earlyLateMs: 200, liveBeat: 2.06, targets: [shortT] }));
  assert.equal(r.kind, 'hit');
  // 反馈关闭：不评估但实按与透传正常。
  const e = engineWith([note(60, 1, 1)], { feedbackOn: true });
  e.tick(tr(1, 100, { playing: false })); e.tick(tr(1, 105));
  e.setSettings({ feedbackOn: false });
  assert.equal(e.handleLiveBytes([0x90, 60, 100], 105)[0], 0x90);
  assert.equal(e.lastJudgment.kind, 'none');
  assert.equal(e.getFeedbackView(106).onsets.length, 0);
  assert.equal(e.getFeedbackView(106).sustains.length, 0);
  assert.deepEqual(Array.from(e.getLivePitches()), [60]);
});

test('持续重合：松手或目标结束先到者结束；按住时跨目标不串余光标识', () => {
  const e = engineWith([note(60, 2, 1, 'a'), note(60, 3.2, 0.5, 'b')]);
  e.tick(tr(2, 100, { playing: false }));
  e.tick(tr(2, 105));
  e.handleLiveBytes([0x90, 60, 100], 105);
  let view = e.getFeedbackView(300); // 估计拍位 2 + (300-105)*120/60000 = 2.39，a 正在线内
  assert.equal(view.sustains.length, 1);
  assert.equal(view.sustains[0].targetId, 'LH/c/a/0');
  assert.equal(view.sustains[0].key, 'LH/c/a/0');
  // 先松手（目标仍持续）：持续态结束，余光由 UI 按目标 key 做 520ms；核心不再列 sustain。
  e.handleLiveBytes([0x80, 60, 0], 300);
  view = e.getFeedbackView(305);
  assert.equal(view.sustains.length, 0);
  // 重新按住，目标 a 尚未结束（305ms 对应 2.40 拍）→ 再次重合；目标 a 结束边界后消失。
  e.handleLiveBytes([0x90, 60, 100], 320);
  view = e.getFeedbackView(640); // 2 + (640-105)*0.002 = 3.07 > a.end 3
  assert.ok(view.sustains.some(s => s.targetId === 'LH/c/a/0' && s.endBeat <= 3.07) === false);
  // 到 b（3.2）线内仍按住：只出现 b 的新 key，旧 a 不复活。
  e.tick(tr(3.45, 3000));
  view = e.getFeedbackView(3000);
  assert.deepEqual(Array.from(view.sustains, s => s.key), ['LH/c/b/0']);
  // 目标结束先到、按键仍按住：b 在 3.7 结束，之后无 sustain。
  e.tick(tr(3.75, 3150));
  view = e.getFeedbackView(3150);
  assert.equal(view.sustains.length, 0);
  assert.deepEqual(Array.from(e.getLivePitches()), [60]); // 实按层不因目标结束熄灭
});

test('循环跨边界：提前命中下一轮首音保留消费记录；折返后同 occurrence 不再命中', () => {
  const e = engineWith([note(60, 0.01, 0.2)], { feedbackOn: true });
  const loop = { loop: true, loopStart: 0, loopEnd: 4 };
  e.tick(tr(3.99, 100, { playing: false, loop: true, loopStart: 0, loopEnd: 4 }));
  e.tick(tr(3.99, 105, loop));
  // 3.995 拍相对下一轮 4.01 提前 7.5ms → hit，occurrenceKey 标为下一轮（循环周期 0 + r=1）
  e.handleLiveBytes([0x90, 60, 100], 107.5);
  assert.equal(e.lastJudgment.kind, 'hit');
  assert.equal(e.lastJudgment.roundIndex, 1);
  assert.equal(e.lastJudgment.occurrenceKey, 'LH/c/60-0.01/0@1');
  e.handleLiveBytes([0x80, 60, 0], 108);
  // 折返到 0.01：上一轮的提前命中就是这一轮首音；同一出现不得再次命中。
  e.tick(tr(0.01, 110, loop));
  assert.equal(e.stats.resyncs >= 2, true);
  const before = e.stats.hits;
  e.handleLiveBytes([0x90, 60, 100], 110);
  assert.notEqual(e.lastJudgment.kind, 'hit');
  assert.equal(e.stats.hits, before);
  e.handleLiveBytes([0x80, 60, 0], 112);
});

test('保存的自动演奏偏好等下次起播：打开已播放 Set 不自动发旧音，停播后再起播才放行', () => {
  const e = engineWith([note(60, 1, 1)], { demoOn: true, accompanyOn: false });
  e.setSettings({ demoOn: true }, 'restore');
  assert.equal(e.autoGate, 'waitStart');
  // 加载时已在播放：首样本与后续前进都不自动起音，即使 autoRoles 非空。
  const first = e.tick(tr(0, 100));
  assert.deepEqual(first, []);
  const next = e.tick(tr(0.10, 105));
  assert.deepEqual(next, []);
  // 第一下一拍（1.0）也不得因旧偏好自动响。
  e.tick(tr(0.5, 110));
  e.tick(tr(1.0, 115));
  assert.equal(e.stats.demoOn, 0);
  assert.equal(e.getActiveDemoVoices().length, 0);
  // 用户停播后重新起播：从新的当前拍位起音（1.0 目标）正常加入。
  e.tick(tr(1.0, 120, { playing: false }));
  assert.equal(e.autoGate, 'waitStart'); // 仅看到停播还未放行自动起音
  const resumed = e.tick(tr(1.0, 125));
  assert.equal(e.autoGate, 'open');
  assert.deepEqual(Array.from(resumed), [0x90, 60, 90]);
});

test('用户显式打开示范立即解除武装；切换手部/反馈立即清掉旧提示，实按保留', () => {
  const e = engineWith([note(60, 2, 1)], { demoOn: true });
  e.setSettings({ demoOn: true }, 'restore');
  e.tick(tr(2, 100));
  assert.equal(e.autoGate, 'waitStart');
  e.setSettings({ demoOn: false, handMode: 'leftOnly' });
  e.setSettings({ demoOn: true }); // 用户主动开
  assert.equal(e.autoGate, 'open');
  envLive: {
    e.handleLiveBytes([0x90, 60, 110], 101);
  }
  assert.equal(e.lastJudgment.kind, 'hit');
  const ep = e.feedbackEpoch;
  e.setSettings({ feedbackOn: false });
  assert.ok(e.feedbackEpoch > ep);
  assert.equal(e.getFeedbackView(102).onsets.length, 0);
  assert.deepEqual(Array.from(e.getLivePitches()), [60]);
});

test('PRD2 §5.2 过晚补按：长音持续期间 500ms/1s 后的再次起音仍给向下折角（soft late）', () => {
  // 120 BPM、1 拍=500ms；长音从 0 到 8 拍（4 秒）。
  for (const beat of [1.0, 2.0]) {
    const e = engineWith([note(60, 0, 8, 'long')]);
    e.tick(tr(beat, 100));
    assert.equal(e.lastJudgment.kind, 'none');
    e.handleLiveBytes([0x90, 60, 100], 100);
    assert.equal(e.lastJudgment.kind, 'late', 'at ' + beat + ' beat');
    assert.equal(e.lastJudgment.accent, false);
    assert.equal(e.lastJudgment.overlapLate, true);
    assert.equal(e.lastJudgment.hit, false);
    assert.equal(e.stats.hits, 0);
    assert.equal(e.lastJudgment.deltaMs, beat * 500);
    // 同目标仍未命中；soft late 不消耗，松手后再按仍可提示
    e.handleLiveBytes([0x80, 60, 0], 100);
    e.handleLiveBytes([0x90, 60, 100], 100);
    assert.equal(e.lastJudgment.kind, 'late');
    assert.equal(e.stats.hits, 0);
  }
  // 长音结束后不再给折角
  const e = engineWith([note(60, 0, 1, 'short')]);
  e.tick(tr(1.5, 100)); // 750ms 后，目标已结束
  e.handleLiveBytes([0x90, 60, 100], 100);
  assert.equal(e.lastJudgment.kind, 'none');
});
