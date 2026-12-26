'use strict';

// 旧 CR/边界场景迁移到 PRD2 胶水层：严格 Song、LiveAPI 恢复、传输/读谱失败安全。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env.js');

function longNoteEnv(extra) {
  return makeEnv(Object.assign({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: 'LH', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 0, duration: 8, velocity: 90 },
        { note_id: 2, pitch: 64, start_time: 2, duration: 1, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  }, extra || {}));
}
function setupLeft(env) {
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'left' }]));
  for (let i = 0; i < 8; i++) env.run(120, 20);
}
function startDemoUntilActive(env) {
  env.context.cmd('set', 'demoOn', 1);
  env.play(0);
  env.run(25, 5);
  let guard = 0;
  while (env.context.engine.getActiveDemoVoices().length === 0 && guard++ < 300) env.run(5, 5);
  assert.ok(guard < 300, 'demo should become active');
}

test('CR-01：Song 只读 loop_start + loop_length 计算右边界；无 loop_end 属性假设', () => {
  const env = makeEnv({
    tracks: [{ id: 101, name: 'Piano', own: true }],
    values: { is_playing: 0, loop: 1, loop_start: 4, loop_length: 8, current_song_time: 5 },
  });
  env.context.init();
  env.tick(5);
  assert.equal(env.context.transport.loop, true);
  assert.equal(env.context.transport.loopStart, 4);
  assert.equal(env.context.transport.loopEnd, 12);
  assert.equal(env.context.transport.beat, 5);
  assert.equal(env.context.transport.valid, true);
});

test('CR-02：LiveAPI 缺失时 MIDI 仍直通保留键事实；恢复后不重复起音', () => {
  const env = makeEnv({ tracks: [{ id: 101, name: 'Piano', own: true }], values: { is_playing: 0 } });
  const savedApi = env.context.LiveAPI;
  env.context.LiveAPI = undefined;
  env.context.init();
  assert.equal(env.context.runtimeState, 'unavailable');
  assert.deepEqual(env.timer(), []);
  env.sendMidi([0x90, 60, 100]);
  assert.deepEqual(env.bytes(), [0x90, 60, 100]);
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), [60]);
  env.context.LiveAPI = savedApi;
  env.context.init();
  assert.equal(env.context.runtimeState, 'active');
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), [60]);
  assert.equal(env.bytes().length, 3, '恢复初始化不得自动补发旧音');
  assert.deepEqual(env.timer().slice(-2), ['interval 20', 'start']);
});

test('CR-03：当前拍位读取失败立即释放设备自动音，保留同音现场按住；恢复后不补发', () => {
  const env = longNoteEnv();
  setupLeft(env);
  startDemoUntilActive(env);
  env.sendMidi([0x90, 60, 100]); // 现场与示范同音，最后来源尚未松开
  env.clearBytes();
  env.failProps['live_set:current_song_time'] = 1;
  env.run(5, 5);
  assert.equal(env.context.transport.valid, false);
  assert.equal(env.context.engine.getActiveDemoVoices().length, 0);
  assert.deepEqual(env.bytes(), [], '现场仍按住 60，示范释放暂缓最终 Note Off');
  assert.deepEqual(Array.from(env.context.engine.getLivePitches()), [60]);
  // 读取恢复：只从当前位置之后开始；已越过/中途的长音不补发
  env.run(5, 5);
  let guard = 0;
  while (env.values.current_song_time < 1.9 && guard++ < 400) env.run(5, 5);
  assert.equal(env.context.transport.valid, true);
  assert.ok(!env.bytes().some((b, i) => i % 3 === 0 && b === 0x90), '恢复后不得出现补发 Note On');
  assert.equal(env.context.engine.getActiveDemoVoices().length, 0);
  // 现场最后松开才发最终 Note Off
  env.clearBytes();
  env.sendMidi([0x80, 60, 0]);
  assert.deepEqual(env.bytes(), [0x80, 60, 0]);
});

test('CR-09：改谱读失败保留最后有效版本；持续 1s 暂停自动并释放，恢复后从当前位置继续', () => {
  const env = longNoteEnv();
  setupLeft(env);
  startDemoUntilActive(env);
  const oldVersion = env.context.engine.scoreVersion;
  // 改音高但不改数量；元数据不变，必须靠 notes 轮询核对发现。
  env.clip(220, 0).notes[0].pitch = 62;
  env.clip(220, 0).notes[1].pitch = 66;
  env.failNotes[501] = 99;
  env.clearBytes();
  // 播放中按 5ms tick 推进 1.4s：轮询失败保持旧版本，持续 ≥1s 后挂起并释放自动音。
  env.run(1400, 5);
  assert.equal(env.context.engine.autoSuspended, true, '读谱持续失败 1 秒应暂停自动演奏');
  assert.equal(env.context.engine.scoreVersion, oldVersion, '失败不得发布半成品/新版本');
  assert.deepEqual(Array.from(env.context.engine.index.targets.map(t => t.pitch)).sort((a, b) => a - b), [60, 64]);
  assert.ok(env.bytes().some((b, i) => b === 0x80 && env.bytes()[i + 1] === 60), '应释放活动示范 60');
  // 恢复读取：提示消失，发布新版本；已在途的长音不会补触发
  env.failNotes[501] = 0;
  env.clearBytes();
  env.run(1100, 5);
  assert.equal(env.context.engine.autoSuspended, false);
  assert.ok(env.context.engine.scoreVersion > oldVersion);
  assert.deepEqual(Array.from(env.context.engine.index.targets.map(t => t.pitch)).sort((a, b) => a - b), [62, 66]);
  assert.ok(!env.bytes().some((b, i) => b === 0x90), '恢复后不得补发已进入中段的目标');
});

test('CR-09：轨道计数读取失败记入错误并保留旧版本；恢复后继续正常同步', () => {
  const env = longNoteEnv();
  setupLeft(env);
  const before = env.context.engine.scoreVersion;
  env.failCounts['live_set/tracks'] = 1;
  const res = env.context.publishScoreNow(env.clock.now, true);
  assert.equal(res.complete, false);
  assert.ok(res.readErrors.length >= 1);
  assert.equal(env.context.engine.scoreVersion, before);
  env.failCounts['live_set/tracks'] = 0;
  const res2 = env.context.publishScoreNow(env.clock.now + 350, true);
  assert.ok(res2.readErrors.length === 0);
  assert.equal(env.context.roleView.applied['220'], 'left');
  assert.equal(env.context.engine.index.counts.targets, 2);
});
