'use strict';

// PRD2 v0.2 宿主安全与体验的离线集成回归（假 Live/Max 环境，不是真机数据）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env.js');

function baseTracks(extra) {
  return {
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: '左手旋律', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  };
}
function setupRoles(env, role, key) {
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: key || '220', role: role || 'left' }]));
  for (let i = 0; i < 12; i++) env.run(120, 20);
}
function uiTick(env, ms) {
  const dt = ms || 5;
  env.clock.now += dt;
  if (env.values.is_playing) env.values.current_song_time += dt * env.values.tempo / 60000;
  env.context.bang();
  env.uiAck();
}
function advanceToBeat(env, beat, maxSteps) {
  let n = 0;
  while (env.values.current_song_time < beat && n++ < (maxSteps || 1000)) uiTick(env, 5);
}

test('P02/E1：停播且窗口关闭，不重建/传谱/推帧；10 秒传输读取≤1200、单片段音符核对≤5', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  assert.equal(env.context.engine.index.counts.targets, 2);
  assert.equal(env.messages('ylsnap').length, 0, '未打开窗口不发帧');
  // 已经是停播稳态：未 ACK 的窗口租约不存在。
  env.context.uiLeaseUntil = 0;
  env.run(200, 20);
  const notes0 = env.noteReads();
  const version0 = env.context.engine.scoreVersion;
  const transportReads0 = env.context.transportReads;
  const frames0 = env.messages('ylsnap').length;
  const publishes0 = env.context.scoreSync.counters.publishes;
  const notesReads0 = env.context.scoreSync.counters.notesReads;
  env.run(10000, 5);
  assert.ok(env.noteReads() - notes0 <= 5, '单片段 10 秒核对 ≤5 次，实际 ' + (env.noteReads() - notes0));
  assert.equal(env.context.engine.scoreVersion - version0, 0);
  assert.equal(env.context.scoreSync.counters.publishes - publishes0, 0);
  assert.ok(env.context.scoreSync.counters.notesReads - notesReads0 <= 5);
  assert.ok(env.context.transportReads - transportReads0 <= 1200,
    '停播 10s 传输读取 ' + (env.context.transportReads - transportReads0));
  assert.equal(env.messages('ylsnap').length - frames0, 0, '无周期 UI 帧');
  assert.equal(env.context.engine.stats.demoOn, 0);
});

test('E2 核心：5 秒长间隔不补发 32 个过期短音；下一个有效起音只触发一次', () => {
  const notes = [];
  for (let i = 0; i < 32; i++) {
    notes.push({ note_id: 's' + i, pitch: 60 + (i % 12), start_time: 0.25 + i * 0.25, duration: 0.05, velocity: 90 });
  }
  notes.push({ note_id: 'future', pitch: 72, start_time: 10.25, duration: 0.2, velocity: 90 });
  const env = makeEnv({ tracks: [
    { id: 101, name: 'Piano', own: true },
    { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 12, notes }] },
  ], values: { is_playing: 0, current_song_time: 0 } });
  setupRoles(env);
  assert.equal(env.context.engine.index.counts.targets, 33);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(30, 5); // 检测起播并保持正常前进，尚未到第一个起音
  env.clearBytes();
  // 5 秒无调度样本：宿主位置从约 0.06 直接跳到 10；旧短音全部已过期。
  env.clock.now += 5000;
  env.values.current_song_time = 10.0;
  env.context.bang();
  assert.equal(env.context.engine.stats.demoOn, 0, '过期起音必须为 0');
  assert.ok(!env.bytes().some((b, i) => b === 0x90), '不得出现过期 Note On 字节');
  // 推进到 10.30：只有未来目标 10.25 触发一次，前面的 32 个过期音不再补发。
  env.run(360, 5);
  const ons = [];
  const bytes = env.bytes();
  for (let i = 0; i + 2 < bytes.length; i += 3) {
    if (bytes[i] === 0x90 && bytes[i + 2] > 0) ons.push(bytes[i + 1]);
  }
  assert.deepEqual(ons, [72]);
  assert.equal(env.context.engine.stats.demoOn, 1);
});

test('E3 核心：三键同帧按下并全部松开，仍分别保留起音反馈；实按列表为空', () => {
  const env = makeEnv({ tracks: [
    { id: 101, name: 'Piano', own: true },
    { id: 220, name: 'Chord', clips: [{ id: 501, start_time: 0, end_time: 4, notes: [
      { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
      { note_id: 2, pitch: 64, start_time: 1, duration: 1, velocity: 90 },
      { note_id: 3, pitch: 67, start_time: 1, duration: 1, velocity: 90 },
    ] }] },
  ], values: { is_playing: 0, current_song_time: 0 } });
  setupRoles(env);
  env.uiHello();
  env.play(0);
  uiTick(env, 25);
  advanceToBeat(env, 1.0);
  const beforeSeq = env.snap().seq;
  // 三次按下与三次松键均发生在相邻两次 UI 更新之间。
  env.sendMidi([0x90, 60, 100, 0x80, 60, 0, 0x90, 64, 100, 0x80, 64, 0, 0x90, 67, 100, 0x80, 67, 0]);
  uiTick(env, 20); // 下一帧画面在约 16ms 后；期间不额外调用 UI
  const s = env.snap();
  assert.ok(s.seq > beforeSeq);
  assert.deepEqual(Array.from(s.livePitches), []);
  assert.equal(s.onsets.length, 3, '三个键各有独立起音反馈');
  assert.deepEqual(s.onsets.map(o => o.pitch).sort((a, b) => a - b), [60, 64, 67]);
  assert.ok(s.onsets.every(o => o.kind === 'hit' && o.accent === 1));
  assert.equal(new Set(s.onsets.map(o => o.seq)).size, 3);
  assert.equal(env.context.engine.stats.hits, 3);
});

test('保存/恢复：设置与唯一指纹角色自动恢复；改名/重排仍能识别；自动演奏等下次起播', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  // 保存一组非默认设置
  for (const [k, v] of [['handMode', 'leftOnly'], ['accompanyOn', 1], ['demoOn', 1], ['previewBeats', 16],
    ['displayMode', 'notes'], ['hitMs', 30], ['earlyLateMs', 120], ['calibrationMs', 25]]) {
    env.context.cmd('set', k, v);
  }
  env.run(20, 20);
  const state = env.persisted();
  assert.ok(state.startsWith('YL1.'));
  // 新 Set 副本：改为已播放；两条轨重排/改名/换对象 ID，但结构内容保持一致。
  const restoredTracks = [
    { id: 900, name: 'Piano renamed', own: true },
    { id: 777, name: '无关轨', clips: [{ id: 801, start_time: 0, end_time: 1, notes: [{ note_id: 1, pitch: 48, start_time: 0.5, duration: 0.25 }] }] },
    { id: 888, name: '改过名的左手', clips: [{ id: 802, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
      { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
    ] }] },
  ];
  const env2 = makeEnv({ tracks: restoredTracks, values: { is_playing: 1, current_song_time: 0.25, tempo: 120 } });
  env2.context.ylState(state);
  env2.context.init();
  env2.run(500, 20);
  env2.run(500, 5);
  const e = env2.context.engine;
  assert.equal(e.settings.handMode, 'leftOnly');
  assert.equal(e.settings.accompanyOn, true);
  assert.equal(e.settings.demoOn, true);
  assert.equal(e.settings.previewBeats, 16);
  assert.equal(e.settings.displayMode, 'notes');
  assert.equal(e.settings.hitMs, 30);
  assert.equal(e.settings.earlyLateMs, 120);
  assert.equal(e.settings.calibrationMs, 25);
  assert.equal(env2.context.roleView.applied['888'], 'left');
  assert.equal(env2.context.roleView.pending.length, 0);
  assert.equal(e.index.counts.targets, 2);
  assert.equal(e.autoGate, 'waitStart');
  assert.equal(env2.bytes().filter((b, i) => i % 3 === 0 && b === 0x90).length, 0, '打开正在播放的 Set 不得自动发旧音');
  // 停播后重新起播才放行自动演奏（leftOnly：可见目标左手，右手伴弹无谱面）
  env2.stop(); env2.run(250, 20); env2.play(0.25); env2.run(1600, 5);
  assert.equal(e.autoGate, 'open');
  assert.ok(env2.bytes().some((b, i) => b === 0x90 && env2.bytes()[i + 1] === 60), '重新起播后左/伴弹目标按策略起音');
});

test('身份歧义/缺失：同内容双轨不猜测并暂停参与；用户整组选择后恢复', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  const state = env.persisted();
  const clip = { start_time: 0, end_time: 8, notes: [
    { note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 90 },
    { note_id: 2, pitch: 64, start_time: 2, duration: 2, velocity: 90 },
  ] };
  const env2 = makeEnv({ tracks: [
    { id: 101, name: 'Piano', own: true },
    { id: 311, name: '副本A', clips: [Object.assign({ id: 701 }, clip)] },
    { id: 312, name: '副本B', clips: [Object.assign({ id: 702 }, clip)] },
  ], values: { is_playing: 0 } });
  env2.context.ylState(state);
  env2.context.init();
  env2.ctx = null;
  env2.run(800, 20);
  assert.equal(env2.context.restorePhase, 'idle');
  assert.deepEqual(Object.keys(env2.context.roleView.applied), []);
  assert.equal(env2.context.roleView.pending.length, 1);
  assert.equal(env2.context.roleView.pending[0].reason, 'ambiguous');
  assert.equal(env2.context.engine.index.counts.targets, 0);
  env2.uiHello(); env2.run(20, 5); env2.uiAck();
  let snap = env2.snap();
  assert.equal(snap.status.code, 'track_issue');
  assert.equal(snap.status.text, '确认谱面轨');
  assert.equal(snap.pendingRoles, 1);
  // 用户明确指定副本 B 为左手；整组应用后解除歧义。
  env2.context.cmd('applyRoles', JSON.stringify([{ key: '312', role: 'left' }]));
  env2.run(500, 20);
  assert.equal(env2.context.roleView.pending.length, 0);
  assert.equal(env2.context.roleView.applied['312'], 'left');
  assert.equal(env2.context.engine.index.counts.targets, 2);
  // 原轨缺失：记录保留为未决但不得绑定到任何其它轨
  const env3 = makeEnv({ tracks: [
    { id: 101, name: 'Piano', own: true },
    { id: 411, name: '另一轨', clips: [{ id: 703, start_time: 0, end_time: 4, notes: [{ note_id: 9, pitch: 55, start_time: 0, duration: 1 }] }] },
  ], values: { is_playing: 0 } });
  env3.context.ylState(state); env3.context.init(); env3.run(500, 20);
  assert.equal(env3.context.roleView.pending.length, 1);
  assert.equal(env3.context.roleView.pending[0].status, 'missing');
  assert.equal(env3.context.engine.index.counts.targets, 0);
  assert.deepEqual(Object.keys(env3.context.roleView.applied), []);
});

test('PRD2 §06：同 Set 的重复设备只直通并提示；原设备退出后不自动接管，显式重试才启动', () => {
  const dicts = new Map();
  const tracks = baseTracks().tracks;
  const envA = makeEnv({ tracks, dicts, setId: 7, values: { is_playing: 0, current_song_time: 0 } });
  const envB = makeEnv({ tracks, dicts, setId: 7, values: { is_playing: 0, current_song_time: 0 } });
  const envC = makeEnv({ tracks, dicts, setId: 8, values: { is_playing: 0, current_song_time: 0 } });
  envA.context.init();
  envB.context.init();
  assert.equal(envA.context.runtimeState, 'active');
  assert.equal(envB.context.runtimeState, 'duplicate');
  assert.equal(envB.context.gateway, null);
  assert.equal(envB.context.scoreSync, null);
  assert.deepEqual(envB.timer(), []);
  assert.ok(envB.device().some(s => s.indexOf('练琴已在其他设备运行') >= 0));
  // 副本 MIDI 直通不增不减
  envB.sendMidi([0x90, 55, 111, 0x80, 55, 0]);
  assert.deepEqual(envB.bytes(), [0x90, 55, 111, 0x80, 55, 0]);
  assert.deepEqual(Array.from(envB.context.engine.getLivePitches()), []);
  // 不同 Set 不受进程内旧占用影响
  envC.context.init();
  assert.equal(envC.context.runtimeState, 'active');
  // 删除/停用原设备（A）；B 仍保持重复直通，不会自动启动
  envA.context.hostActive(0);
  assert.equal(envA.context.runtimeState, 'passive');
  envB.run(2000, 20);
  assert.equal(envB.context.runtimeState, 'duplicate');
  assert.deepEqual(envB.timer(), []);
  // 用户重新启用/点击副本打开：只检查一次并接管；原设备保持 passive
  envB.context.openRequest();
  assert.equal(envB.context.runtimeState, 'active');
  assert.ok(envB.context.gateway);
  assert.equal(envA.context.runtimeState, 'passive');
  assert.ok(envB.device().some(s => s === 'ylRoute set '));
});

test('UI 流控：hello 才发首帧；一帧未 ACK 不排队；失租约不推帧；重开拉最新窗口', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(30, 5);
  assert.equal(env.messages('ylsnap').length, 0);
  env.uiHello();
  assert.equal(env.messages('ylsnap').length, 1);
  assert.equal(env.messages('ylwin').length, 1);
  // 不 ACK：继续播放 500ms 也不得堆积/发送新帧或快照
  const seq1 = env.snap().seq;
  env.run(500, 5);
  assert.equal(env.messages('ylsnap').length, 1);
  assert.equal(env.context.uiPendingSeq, seq1);
  // 停止旧窗口（不 ACK 直到租约过期）后再变化也不推帧
  env.context.uiLeaseUntil = 0;
  env.context.cmd('set', 'feedbackOn', 0);
  env.run(300, 5);
  assert.equal(env.messages('ylsnap').length, 1);
  // 重新打开（hello）：清 pending，发最新窗口+状态；接下来每帧 ACK 可持续推送。
  env.uiHello();
  assert.equal(env.messages('ylsnap').length, 2);
  assert.equal(env.snap().feedbackOn, 0);
  const countBefore = env.messages('ylsnap').length;
  for (let i = 0; i < 40; i++) uiTick(env, 5);
  assert.ok(env.messages('ylsnap').length > countBefore + 5);
  const win = env.win();
  assert.equal(win.version, env.snap().scoreVersion);
  assert.ok(win.occurrences.length >= 1);
  assert.equal(win.occurrences[0].length, 11);
});

test('停播松手后核心继续推少量帧直到余光到期；无动画后停帧', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  env.uiHello();
  uiTick(env, 20); // 建立一次已 ACK 快照
  env.sendMidi([0x90, 60, 100]);
  uiTick(env, 5);
  assert.deepEqual(Array.from(env.snap().livePitches), [60]);
  const countAfterPress = env.messages('ylsnap').length;
  env.sendMidi([0x80, 60, 0]);
  for (let i = 0; i < 260; i++) uiTick(env, 5); // 1300ms：覆盖 1100ms 尾帧并继续 ACK
  assert.deepEqual(Array.from(env.snap().livePitches), []);
  const countAfterRelease = env.messages('ylsnap').length;
  assert.ok(countAfterRelease > countAfterPress + 5, '淡出期间应持续推帧');
  // 尾帧窗口结束且无变化，ACK 仍在延长租约也停止周期帧。
  const stableCount = env.messages('ylsnap').length;
  env.run(600, 5);
  assert.equal(env.messages('ylsnap').length, stableCount);
  env.uiHello();
  const stable2 = env.messages('ylsnap').length;
  for (let i = 0; i < 100; i++) uiTick(env, 5);
  assert.equal(env.messages('ylsnap').length, stable2, '无 MIDI、无播放、无改动时停播不周期推帧');
  assert.equal(env.snap().onsets.length, 0);
});

test('经过区窗口：ylwin 包含刚过线的短音，UI 可画出线下渐隐；循环边界前一轮副本一并纳入', () => {
  const env = makeEnv({ tracks: [
    { id: 101, name: 'Piano', own: true },
    { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
      { note_id: 1, pitch: 60, start_time: 0.5, duration: 0.1, velocity: 90 },
    ] }] },
  ], values: { is_playing: 0, current_song_time: 1.0 } });
  setupRoles(env);
  env.tick(5);
  env.uiHello();
  let win = env.win();
  assert.ok(win.occurrences.some(o => o[0] === '220/501/1/0'), '已过线 0.4 拍的短音仍应在经过区窗口');
  // 循环 [0,4) 内当前 0.05 拍：上一轮 3.99 起的短音是过去副本（@r-1），不得混入当前轮实按/sustain。
  env.stop();
  env.set({ loop: 1, loop_start: 0, loop_length: 4 });
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'none' }]));
  env.run(120, 20);
  env.clip(220, 0).notes = [{ note_id: 2, pitch: 64, start_time: 3.99, duration: 0.05, velocity: 90 }];
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'left' }]));
  env.run(500, 20);
  env.seek(0.05);
  env.run(20, 20);
  env.uiHello();
  win = env.win();
  const past = win.occurrences.find(o => o[0] === '220/501/2/0' && o[8] === -1);
  assert.ok(past, '循环折返后的经过区应含上一轮视觉副本');
  assert.equal(past[1].endsWith('@r-1'), true);
});

test('P07 离线代理：播放中同数量改音高/静音由 notes 轮询发现，≤2s 内发布新版本且无旧音残留', () => {
  const env = makeEnv(baseTracks());
  setupRoles(env);
  const v0 = env.context.engine.scoreVersion;
  env.play(0);
  env.run(30, 5);
  env.clip(220, 0).notes[0].pitch = 62; // 元数据与数量不变
  let elapsed = 0;
  for (let i = 0; i < 400 && env.context.engine.scoreVersion === v0; i++) {
    env.run(5, 5); elapsed += 5;
  }
  assert.ok(env.context.engine.scoreVersion > v0, '音符改动应被轮询发现');
  assert.ok(elapsed <= 2000, '离线代理生效耗时 ' + elapsed + 'ms 应 ≤2s');
  assert.ok(Array.from(env.context.engine.index.targets).some(t => t.pitch === 62));
  assert.ok(!Array.from(env.context.engine.index.targets).some(t => t.pitch === 60));
  // 已被替换的活动示范音：若此前正在响，版本发布后应释放（音高已变时下一个 tick 释放）。
  env.clip(220, 0).notes[0].mute = 1;
  let elapsed2 = 0;
  const v1 = env.context.engine.scoreVersion;
  for (let i = 0; i < 500 && env.context.engine.scoreVersion === v1; i++) {
    env.run(5, 5); elapsed2 += 5;
  }
  assert.ok(env.context.engine.scoreVersion > v1);
  assert.ok(elapsed2 <= 2000);
  assert.ok(!Array.from(env.context.engine.index.targets).some(t => t.pitch === 62), '静音音符应从目标消失');
});
