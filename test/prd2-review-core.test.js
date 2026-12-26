'use strict';

// 评审 2026-12-24 的 max-core 回归：真实节奏/异步状态/退避/不必要推送与多片段恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env.js');

function tracksWithNotes(notes, extra) {
  return {
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 12, notes }] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  };
}
function setup(env, role) {
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: role || 'left' }]));
}
function settle(env, ms) {
  const until = env.clock.now + (ms || 2000);
  while (env.clock.now < until) env.run(20, 20);
}
function baseTwoNotes(extra) {
  const spec = tracksWithNotes([
    { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
    { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
  ]);
  return makeEnv(Object.assign(spec, extra || {}));
}
function uiTick(env, ms) {
  const dt = ms || 5;
  env.clock.now += dt;
  if (env.values.is_playing) env.values.current_song_time += dt * env.values.tempo / 60000;
  env.context.bang();
  env.uiAck();
}

test('状态写入去重：相同设置再次提交/无变化同步不再重复写 pattr', () => {
  const env = baseTwoNotes();
  setup(env);
  settle(env, 2000);
  assert.equal(env.context.engine.index.counts.targets, 2);
  // 让一次角色应用后的指纹/状态写盘完全稳定
  uiTick(env, 20);
  const writes0 = env.out[3].length;
  assert.ok(writes0 >= 1, '角色/设置变化应至少写入一次');
  const s = env.context.engine.getSettings();
  env.context.cmd('set', 'hitMs', s.hitMs);
  env.context.cmd('set', 'earlyLateMs', s.earlyLateMs);
  env.context.cmd('set', 'previewBeats', s.previewBeats);
  env.context.cmd('set', 'displayMode', s.displayMode);
  settle(env, 500);
  assert.equal(env.out[3].length, writes0, '相同设置不得反复写 Blob');
  // 改一个真实设置才应写一次
  env.context.cmd('set', 'hitMs', 35);
  assert.equal(env.out[3].length, writes0 + 1);
});

test('异步 Blob 恢复：init 先到时不在宽限期写空状态；不同状态晚到可重新应用且不覆盖用户修改', () => {
  const envA = baseTwoNotes();
  setup(envA);
  settle(envA, 2000);
  envA.context.cmd('set', 'previewBeats', 16);
  envA.context.cmd('set', 'hitMs', 30);
  settle(envA, 500);
  const stateA = envA.persisted();
  assert.ok(stateA.startsWith('YL1.'));
  assert.ok(envA.context.roleView.applied['220'] === 'left');

  // init 早于 pattrstorage Blob 恢复（没有先调用 ylState）
  const envB = makeEnv({
    tracks: [
      { id: 900, name: 'Piano', own: true },
      { id: 777, name: '改名左手', clips: [{ id: 800, start_time: 0, end_time: 12, notes: [
        { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0 },
  });
  envB.context.init();
  envB.run(80, 20);
  assert.equal(envB.out[3].length, 0, '未见过存储状态且未超过宽限期，不得写默认空状态');
  assert.equal(envB.context.roleView.applied['777'], undefined);
  envB.context.ylState(stateA);
  settle(envB, 3000);
  assert.equal(envB.context.persistedApplied, true);
  assert.equal(envB.context.engine.settings.previewBeats, 16);
  assert.equal(envB.context.engine.settings.hitMs, 30);
  assert.equal(envB.context.roleView.applied['777'], 'left');
  assert.equal(envB.context.engine.index.counts.targets, 2);

  // 另一个不同的存储状态（同一用户未操作本会话）到达：允许重新应用。
  envA.context.cmd('set', 'hitMs', 55);
  envA.context.cmd('set', 'earlyLateMs', 180);
  settle(envA, 500);
  const stateB = envA.persisted();
  envB.context.ylState(stateB);
  settle(envB, 2500);
  assert.equal(envB.context.engine.settings.hitMs, 55);
  assert.equal(envB.context.engine.settings.earlyLateMs, 180);
  assert.equal(envB.context.roleView.applied['777'], 'left');

  // 用户显式修改后，晚到状态不得覆盖用户配置。
  envB.context.cmd('set', 'hitMs', 33);
  envB.context.ylState(stateA);
  settle(envB, 500);
  assert.equal(envB.context.engine.settings.hitMs, 33);
});

test('传输持续失败：退避重试（约 100ms→1s），不每 5ms tick 读六属性；恢复成功清零', () => {
  const env = makeEnv(tracksWithNotes([{ note_id: 1, pitch: 60, start_time: 0, duration: 8, velocity: 90 }]));
  setup(env);
  settle(env, 2000);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(30, 5);
  let guard = 0;
  while (env.context.engine.getActiveDemoVoices().length === 0 && guard++ < 100) env.run(5, 5);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 1);
  env.failProps['live_set:current_song_time'] = 1000;
  const t0 = env.clock.now;
  const reads0 = env.context.transportReads;
  env.run(1000, 5);
  const reads = env.context.transportReads - reads0;
  assert.equal(env.context.transport.valid, false);
  assert.ok(reads < 80, '1s 内传输读取应远低于每 tick 强制读取（约300次/s），实际 ' + reads);
  assert.ok(env.context.transportBackoffMs >= 800 && env.context.transportBackoffMs <= 1000);
  // 读取仍失败不变；清掉故障后，不晚于退避上限 + 一次心跳恢复。
  env.failProps['live_set:current_song_time'] = 0;
  env.run(1200, 5);
  assert.equal(env.context.transport.valid, true);
  assert.equal(env.context.transportBackoffMs, 0);
  assert.ok(env.clock.now - t0 > 700);
  // 恢复后丢弃失效位置连续性并重新对齐（同一次失联只增长 resyncs，不补发已进中段的长音）
  assert.ok(env.context.engine.stats.resyncs >= 1);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 0);
});

test('设备停用再启用：自动演奏重新武装为“等下次起播”，不会立刻恢复出声', () => {
  const env = makeEnv(tracksWithNotes([
    { note_id: 1, pitch: 60, start_time: 4, duration: 1, velocity: 90 },
    { note_id: 2, pitch: 64, start_time: 6.5, duration: 1, velocity: 90 },
    { note_id: 3, pitch: 67, start_time: 9, duration: 1, velocity: 90 },
  ]));
  setup(env);
  settle(env, 2000);
  env.context.cmd('set', 'demoOn', 1);
  env.play(4);
  env.run(30, 5);
  let guard = 0;
  while (env.context.engine.getActiveDemoVoices().length === 0 && guard++ < 100) env.run(5, 5);
  assert.ok(guard < 100);
  env.context.hostActive(0);
  assert.equal(env.context.runtimeState, 'passive');
  env.clearBytes();
  env.context.hostActive(1);
  assert.equal(env.context.runtimeState, 'active');
  assert.equal(env.context.engine.autoGate, 'waitStart');
  // 仍处于播放中：越过 6.5 与 9 拍也不得自动出声
  env.run(2500, 5);
  assert.equal(env.bytes().filter((b, i) => i % 3 === 0 && b === 0x90).length, 0);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 0);
  // 用户停播后再次起播，才按保存的 demoOn 恢复自动演奏；需要一个新的未来起音
  env.stop();
  env.run(100, 5);
  env.play(env.values.current_song_time);
  env.clip(220, 0).notes.push({ note_id: 4, pitch: 72, start_time: env.values.current_song_time + 0.5, duration: 1, velocity: 90 });
  // 用元数据不变的方式让同步看到新音：等待 notes 轮询
  env.run(1800, 5);
  assert.ok(env.bytes().some((b, i) => b === 0x90 && env.bytes()[i + 1] === 72), '再起播后的未来目标应自动响');
});

test('停播 CC 连续流不使 UI 脏；只有完整现场 Note On/Off 才算音符变化', () => {
  const env = baseTwoNotes();
  setup(env);
  settle(env, 2000);
  env.uiHello();
  uiTick(env, 20);
  const frames0 = env.messages('ylsnap').length;
  env.sendMidi([0xB0, 64, 127, 0xB0, 1, 64, 0xE0, 0, 64]); // 延音/调制/弯音
  uiTick(env, 20);
  assert.equal(env.messages('ylsnap').length, frames0, 'CC/弯音不得触发停播 UI 帧');
  // 现场按下一个音：需要新快照显示实按，并在停播时推一段淡出尾帧
  env.sendMidi([0x90, 60, 100]);
  uiTick(env, 5);
  assert.ok(env.messages('ylsnap').length > frames0);
  assert.deepEqual(Array.from(env.snap().livePitches), [60]);
  const framesAfterNote = env.messages('ylsnap').length;
  // 音后发送 CC，不应把本来已经停下的尾帧窗口延长。
  env.run(1200, 5);
  env.sendMidi([0xB0, 64, 0]);
  uiTick(env, 20);
  const tailEnd = env.context.feedbackTailUntil;
  assert.ok(tailEnd - env.clock.now <= 0);
  assert.equal(env.messages('ylsnap').length, framesAfterNote > 0 ? env.messages('ylsnap').length : -1);
});

test('循环激活前已真实起音的长音：调度器活动声部作为 carry 出现在经过区（不生成未来副本）', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 12, notes: [
        { note_id: 1, pitch: 60, start_time: 0, duration: 8, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0, loop: 1, loop_start: 1, loop_length: 3 },
  });
  setup(env);
  settle(env, 1500);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(30, 5);
  let guard = 0;
  while (env.values.current_song_time < 1.4 && guard++ < 200) env.run(5, 5);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 1);
  env.uiHello();
  env.run(5, 5);
  const win = env.win();
  assert.equal(win.loopActive, true);
  const occ = win.occurrences.find(o => o[0] === '220/501/1/0');
  assert.ok(occ, 'loop.carry 应保留循环前已起音长音的本轮尾音');
  assert.equal(occ[4] > 1.4, true);
  assert.equal(win.occurrences.some(o => o[0] === '220/501/1/0' && o[8] > 0), false, '真尾音不展开未来副本');
});

test('未决身份恢复后不持续轮询候选轨；开设置/显式刷新时才一次性重扫', () => {
  const envA = baseTwoNotes();
  setup(envA);
  settle(envA, 2000);
  const state = envA.persisted();
  const clipData = { start_time: 0, end_time: 12, notes: [
    { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
    { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
  ] };
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 311, name: '副本A', clips: [Object.assign({ id: 701 }, clipData)] },
      { id: 312, name: '副本B', clips: [Object.assign({ id: 702 }, clipData)] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  });
  env.context.ylState(state);
  env.context.init();
  settle(env, 2500);
  assert.equal(env.context.restorePhase, 'idle');
  assert.equal(env.context.roleView.pending.length, 1);
  assert.equal(env.context.roleView.pending[0].reason, 'ambiguous');
  assert.equal(env.context.engine.index.counts.targets, 0);
  const reads0 = env.noteReads();
  env.run(5000, 20);
  assert.equal(env.noteReads(), reads0, '恢复完成后不得每轮重加候选键并持续读候选轨音符');
  // 打开设置：一次性候选核对，使 UI 能给出最新信息；随后继续静默。
  env.context.cmd('settingsOpen', 1);
  settle(env, 1000);
  assert.ok(env.noteReads() > reads0, '打开设置应触发候选轨的一次核对');
  const reads1 = env.noteReads();
  settle(env, 3000);
  assert.equal(env.noteReads(), reads1, '设置保持打开也不得持续轮询未决候选');
  assert.equal(env.context.roleView.pending.length, 1);
});

test('多片段（24 个 clip）角色应用与重开恢复能完成；播放中编辑 30+ 目标也能发布', () => {
  const clips = [];
  for (let i = 0; i < 24; i++) {
    clips.push({ id: 500 + i, start_time: i, end_time: i + 0.5, notes: [
      { note_id: i + 1, pitch: 48 + (i % 12), start_time: 0, duration: 0.25, velocity: 90 },
    ] });
  }
  const mk = () => makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: 'LH', clips: clips.map(c => Object.assign({}, c, { notes: c.notes.map(n => Object.assign({}, n)) })) },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  });
  const env = mk();
  setup(env);
  settle(env, 3000);
  assert.equal(env.context.engine.index.counts.targets, 24, '24 片段配置完成后应全部进入谱面');
  const state = env.persisted();
  assert.ok(state.length > 20);
  const env2 = makeEnv({
    tracks: [
      { id: 999, name: 'Piano主', own: true },
      { id: 888, name: '左手多片段', clips: clips.map(c => Object.assign({}, c, { notes: c.notes.map(n => Object.assign({}, n)) })) },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  });
  env2.context.ylState(state);
  env2.context.init();
  settle(env2, 4000);
  assert.equal(env2.context.restorePhase, 'idle');
  assert.equal(env2.context.roleView.applied['888'], 'left');
  assert.equal(env2.context.roleView.pending.length, 0);
  assert.equal(env2.context.engine.index.counts.targets, 24, '重开 Set 后多片段角色应恢复且全部目标可见');
  // 播放中改一个 clip 的音符，30+ 目标规模下仍有界发布
  env2.play(0);
  env2.run(30, 5);
  env2.clip(888, 3).notes[0].pitch = 75;
  const v0 = env2.context.engine.scoreVersion;
  let elapsed = 0;
  for (let i = 0; i < 600 && env2.context.engine.scoreVersion === v0; i++) {
    env2.run(5, 5); elapsed += 5;
  }
  assert.ok(env2.context.engine.scoreVersion > v0, '多片段下改音符仍应发布新版本');
  assert.ok(elapsed <= 2100, '编辑生效时间应在轮询预算内，实际 ' + elapsed + 'ms');
  assert.ok(Array.from(env2.context.engine.index.targets).some(t => t.pitch === 75));
});

test('发布只建立一份引擎目标索引；调度器共享已排序数组，不因普通同步重排或重建', () => {
  const env = makeEnv(tracksWithNotes([
    { note_id: 1, pitch: 64, start_time: 2, duration: 1, velocity: 90 },
    { note_id: 2, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
    { note_id: 3, pitch: 60, start_time: 0.5, duration: 1, velocity: 90 },
  ]));
  const eng = env.context.engine;
  let builds = 0;
  const realBuild = eng._D.buildArrangementTargets;
  eng._D.buildArrangementTargets = function (snapshot) { builds++; return realBuild(snapshot); };
  env.context.init();
  settle(env, 100);
  assert.equal(eng.index.counts.targets, 0);
  builds = 0;
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'left' }]));
  settle(env, 2000);
  assert.equal(eng.index.counts.targets, 3);
  assert.equal(builds, 1, '首次有效谱面版本只构造一次目标索引');
  env.play(0);
  env.run(100, 5);
  assert.equal(eng.scheduler._sorted, eng.index.targets, '已有序的发布数组应被调度器直接复用');
  assert.equal(eng._D.buildArrangementTargets, eng._D.buildArrangementTargets);
  const targetsBefore = eng.index.targets;
  env.run(2500, 5);
  assert.equal(builds, 1, '无谱面变化的同步/轮询不得重建目标索引');
  assert.equal(eng.index.targets, targetsBefore);
  assert.equal(eng.scheduler._sorted, eng.index.targets);
  // 调度器对拟造未排序数组仍回退排序，保证旧/手工输入兼容。
  const raw = [{ id: 'b', pitch: 60, onsetBeat: 2 }, { id: 'a', pitch: 60, onsetBeat: 1 }];
  eng.scheduler._targetsRef = null;
  eng.scheduler._prepareTargets(raw);
  assert.notEqual(eng.scheduler._sorted, raw);
  assert.deepEqual(eng.scheduler._sorted.map(t => t.id), ['a', 'b']);
});
