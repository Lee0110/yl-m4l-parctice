'use strict';

// PRD2 v0.2 核心集成：角色应用 → 增量读谱 → 示范 → 现场逐键反馈 → UI 窗口。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env.js');

function twoTrackEnv(extra) {
  return makeEnv(Object.assign({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  }, extra || {}));
}

function applyLeft(env) {
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'left' }]));
  for (let i = 0; i < 8; i++) env.run(120, 20);
}

test('max-core 集成：配谱→示范触发→现场命中→UI 窗口/反馈字段，排序/流控不重传全谱', () => {
  const env = twoTrackEnv();
  applyLeft(env);
  assert.equal(env.context.engine.index.counts.targets, 1);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  // 等 is_playing 20ms 轮询醒来到开始播放，再推进到目标起音 1.0 拍。
  env.run(25, 5);
  let guard = 0;
  while (env.values.current_song_time < 1.0 && guard++ < 200) env.run(5, 5);
  assert.ok(env.context.engine.getActiveDemoVoices().length >= 1, '示范 60 应在 1.0 拍起音');
  const before = env.bytes().length;
  env.sendMidi([0x90, 60, 100]);
  assert.deepEqual(env.bytes().slice(before), [0x90, 60, 100]);
  assert.equal(env.context.engine.lastJudgment.kind, 'hit');
  assert.equal(env.context.engine.stats.hits, 1);

  // 打开窗口：核心先发 ylwin（仅可见窗口）再发 ylsnap；painter ack 后续推。
  env.uiHello();
  env.run(20, 5);
  env.uiAck();
  env.run(20, 5);
  const snap = env.snap();
  assert.equal(snap.route.state, 'active');
  assert.equal(snap.chart.total, 1);
  assert.equal(snap.chart.visible, 1);
  assert.equal(snap.playing, 1);
  assert.ok(snap.beat >= 1.0 && snap.beat < 2.2);
  assert.equal(snap.handMode, 'both');
  assert.equal(snap.demoOn, 1);
  assert.deepEqual(Array.from(snap.livePitches), [60]);
  assert.ok(snap.onsets.some(e => e.pitch === 60 && e.kind === 'hit' && e.accent === 1 && e.seq > 0));
  assert.ok(snap.sustains.some(s => s.pitch === 60 && s.role === 'left'));
  const win = env.win();
  assert.equal(win.version, snap.scoreVersion);
  assert.ok(Array.isArray(win.occurrences));
  assert.ok(win.occurrences.length >= 1);
  assert.equal(win.occurrences[0][0], '220/501/1/0');
  assert.equal(win.occurrences[0][5], 'left');
  // 后续 ylsnap 不携带完整谱面数组
  const raw = env.out[1].filter(m => m[0] === 'ylsnap').map(m => m[1]);
  assert.ok(raw.every(s => s.indexOf('"occurrences"') < 0 && s.indexOf('"targetList"') < 0));
});

test('max-core 集成：播放中改角色移除谱面轨，立即释放设备活动音并保留现场输入', () => {
  const env = twoTrackEnv();
  applyLeft(env);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(25, 5);
  let guard = 0;
  while (env.context.engine.getActiveDemoVoices().length === 0 && guard++ < 200) env.run(5, 5);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 1);
  env.sendMidi([0x90, 64, 100]);
  assert.deepEqual(env.context.engine.getLivePitches ? Array.from(env.context.engine.getLivePitches()) : [], [64]);
  env.clearBytes();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'none' }]));
  env.run(20, 5);
  assert.ok(env.bytes().includes(0x80), '移除活动示范目标后应发出 Note Off');
  assert.equal(env.context.engine.getActiveDemoVoices().length, 0);
  assert.equal(env.context.engine.index.counts.targets, 0);
  // 现场键 64 未被设备自动释放（是独立来源，不随目标移除）
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), [64]);
});
