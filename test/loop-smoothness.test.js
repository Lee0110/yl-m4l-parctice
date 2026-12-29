'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeLoopEnv } = require('./helpers/loop-env');

test('循环四圈复用可见窗口，逐帧与无缓冲路径对照音块和 MIDI', () => {
  function replay(buffers) {
    const { e, c, ui, store, paint } = makeLoopEnv({ buffers, demo: true });
    const frames = [];
    for (let i = 0; i < 1600; i++) {
      e.seek(i % 400 / 100);
      e.tick(5);
      if (i % 100 === 5) e.sendMidi([145, 61, 88]);
      if (i % 100 === 40) e.sendMidi([129, 61, 0]);
      if (!e.out[1].length) continue;
      paint();
      assert.equal(ui.winData.id, ui.snap.winId);
      assert.equal(c.uiAckedSeq, c.uiSeq);
      frames.push(JSON.stringify(ui.uiLastView.blocks));
    }
    assert.ok(frames.length > 500);
    assert.equal(store.size, buffers ? 1 : 0);
    assert.equal(c.engine.visibleIndex.stats.displayQueries, buffers ? 4 : 16);
    assert.equal(c.loopWindowHits, buffers ? 12 : 0);
    assert.equal(c.engine.scheduler.stats.wraps, 3);
    return { frames, bytes: e.bytes() };
  }
  const buffered = replay(true);
  const legacy = replay(false);
  assert.deepEqual(buffered.bytes, legacy.bytes);
  assert.equal(buffered.frames.length, legacy.frames.length);
  for (let i = 0; i < buffered.frames.length; i++) {
    assert.ok(buffered.frames[i] === legacy.frames[i], 'frame ' + i);
  }
});

test('循环 notes 通知合并到下一次心跳，改谱使旧窗口失效，停播释放监听', () => {
  const { e, c, ui, observers, paint } = makeLoopEnv();
  e.run(600, 5, { after: paint });
  const before = e.noteCalls;
  const version = c.engine.scoreVersion;
  assert.equal(ui.uiLoopWindows.size, 2);
  assert.equal(observers.size, 1);
  const [watch] = observers;
  e.clip(201).notes[0].pitch = 90;
  for (let i = 0; i < 8; i++) watch._callback(['notes', 'bang']);
  assert.equal(e.noteCalls, before);
  e.tick(5);
  assert.equal(e.noteCalls, before + 1);
  paint();
  e.run(25, 5, { after: paint });
  assert.ok(c.engine.scoreVersion > version);
  assert.equal(ui.uiLoopWindows.size, 1);
  assert.equal(ui.winData.version, c.engine.scoreVersion);
  assert.ok(ui.winData.occurrences.some(o => o.pitch === 90));
  e.stop();
  e.run(40, 5, { after: paint });
  assert.equal(observers.size, 0);
  watch._callback(['notes', 'bang']);
  assert.equal(c.gateway.notesChanged, false);
});

test('循环通知遗漏时 1200ms 核对，订阅失败或缺失时维持 300ms 轮询', () => {
  for (const watch of [true, false, 'error']) {
    const { e, c, paint } = makeLoopEnv({ watch });
    const version = c.engine.scoreVersion;
    const before = e.noteCalls;
    e.clip(201).notes[0].pitch = 90;
    e.run(watch === true ? 1195 : 295, 5, { after: paint });
    assert.equal(e.noteCalls, before);
    e.tick(5);
    assert.equal(e.noteCalls, before + 1);
    assert.ok(c.engine.scoreVersion > version);
  }
});

test('接收端不支持 MaxString 时自动补发完整窗口，恢复逐帧确认', () => {
  const { e, c, ui, paint } = makeLoopEnv({ noReader: true });
  e.run(100, 5, { after: paint });
  assert.equal(c.bufferUnavailable, true);
  assert.equal(ui.winData.id, ui.snap.winId);
  assert.equal(c.uiAckedSeq, c.uiSeq);
  assert.ok(c.uiSeq > 4);
});

test('接收端遗失循环窗口后重发，旧帧无法覆盖最新帧', () => {
  const { e, c, ui, paint } = makeLoopEnv();
  e.run(1700, 5, { after: paint });
  ui.uiLoopWindows.clear();
  e.seek(0);
  e.run(50, 5, { after: paint });
  assert.ok(c.loopWindowHits > 0);
  assert.equal(c.bufferUnavailable, false);
  assert.equal(ui.uiLoopWindows.size, 1);
  assert.ok(ui.winData.id > 4);
  assert.ok(ui.winData.occurrences.some(o => o.pitch === 48));
  assert.equal(ui.winData.id, ui.snap.winId);
  assert.equal(c.uiAckedSeq, c.uiSeq);
  const seq = ui.snap.seq;
  ui.ylframe(c.frameBuffer.name, seq - 1);
  assert.equal(ui.snap.seq, seq);
});

test('长循环两端缓存有上限，重建后序号仍一致', () => {
  const { e, c, ui, paint } = makeLoopEnv({ beats: 48, notes: 512 });
  for (let beat = 1; beat < 48; beat++) {
    e.seek(beat);
    e.tick(20);
    paint();
    assert.ok(ui.uiLoopWindows.size <= 32 && ui.uiLoopSize <= 8192);
    assert.equal(c.loopWindowIds.size, ui.uiLoopWindows.size);
    assert.equal(ui.winData.id, ui.snap.winId);
    assert.equal(c.uiAckedSeq, c.uiSeq);
  }
  assert.ok(c.loopWindowIds.size > 1);
});

test('循环折返线只提交一次，清除虚线样式，兼容无 set_dash 画布', () => {
  const { ui, count } = makeLoopEnv();
  const calls = [];
  ui.mgraphics.set_dash = (...args) => calls.push(args);
  const start = count.fills;
  ui.uiLoopDashes(0, 20, 1120, [1, 1, 1, 1]);
  assert.deepEqual(calls, [[6, 5], []]);
  assert.equal(count.fills - start, 1);
  delete ui.mgraphics.set_dash;
  ui.uiLoopDashes(0, 20, 1120, [1, 1, 1, 1]);
  assert.equal(count.fills - start, 2);
});

test('播放诊断区分帧间隔与心跳延迟，排除停播时间', () => {
  const { e, c, ui, paint } = makeLoopEnv();
  e.run(60, 5, { after: paint });
  e.tick(35);
  paint();
  assert.equal(ui.uiPerf.over25, 1);
  assert.equal(ui.uiPerf.slowIntervals, 0);
  assert.equal(c.diagStats.playingTicksOver25, 1);
  e.stop();
  e.run(100, 5, { after: paint });
  e.play(0);
  e.tick(120);
  paint();
  c.cmd('diag', 1);
  const diag = e.diag();
  assert.equal(diag.playingTicksOver25, 1);
  assert.equal(diag.longestPlayingGap, 35);
  assert.equal(diag.metaMaxMs, 0);
  assert.equal(diag.hostNoteMaxMs, 0);
  paint();
  assert.match(ui.uiDiagLines().join(' '), /播放心跳 >25 ms 1 .*最长 35 ms/);
});
