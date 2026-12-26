'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MidiArbiter } = require('../src/core/engine.js');
const { DemoScheduler } = require('../src/core/scheduler.js');

function mk(arbiter) {
  // 旧语义回归使用稀疏样本，只隔离 PRD2 长间隔保护；gap 专项用默认 100ms 在文件末尾验证。
  return new DemoScheduler(arbiter || new MidiArbiter(), { gapMs: 1e9 });
}
function T(id, role, pitch, onsetBeat, endBeat, velocity) {
  return { id, role, pitch, onsetBeat, endBeat, velocity: velocity || 80 };
}
function tr(beat, wallMs, playing, bpm) {
  return { beat, wallMs, playing: playing !== false, bpm: bpm || 120 };
}
// 120 BPM 下 beat 与 wallMs 同步推进（500 ms/拍），基准 100ms
function trAt(beat, playing, bpm) {
  return tr(beat, 100 + beat * 60000 / (bpm || 120), playing, bpm);
}

test('基本起止：到起音拍发 Note On，到结束拍发 Note Off', () => {
  const arb = new MidiArbiter();
  const sch = mk(arb);
  const targets = [T('a', 'left', 60, 1, 2)];
  let u = sch.update(trAt(0, false), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = sch.update(trAt(0.9, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = sch.update(trAt(1.02, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  assert.deepEqual(sch.getActiveVoices().map(v => v.targetId), ['a']);
  u = sch.update(trAt(1.5, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  u = sch.update(trAt(2.01, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  assert.equal(sch.getActiveVoices().length, 0);
});

test('首次播放样本已有起点：恰好位于当前位置的起音触发；已在长音中段不补触发', () => {
  const s1 = mk();
  let u = s1.update(trAt(0, false), [T('a', 'left', 60, 0, 4)], ['left']);
  u = s1.update(trAt(0, true), [T('a', 'left', 60, 0, 4)], ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);

  const s2 = mk();
  u = s2.update(trAt(2, false), [T('a', 'left', 60, 0, 4)], ['left']);
  u = s2.update(trAt(3, true), [T('a', 'left', 60, 0, 4)], ['left']);
  assert.deepEqual(u.bytes, []); // 定位到长音中间不重触发

  const s3 = mk();
  u = s3.update(trAt(0, true), [T('a', 'left', 60, 0, 4)], ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]); // 首次样本就在 0，起音包含
});

test('同拍和弦按音高顺序触发；同一时刻结束的音先释放再触发新音', () => {
  const sch = mk();
  const targets = [
    T('a1', 'left', 60, 0, 1),
    T('a2', 'left', 64, 0, 1),
    T('b', 'left', 67, 1, 2),
  ];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  // 和弦按索引顺序（调用方按 onset、pitch 排序）触发
  assert.deepEqual(u.bytes, [0x90, 60, 80, 0x90, 64, 80]);
  u = sch.update(trAt(1, true), targets, ['left']);
  // 1.0 处 a1/a2 结束、b 起音：先 off（音高排序），再 on
  assert.deepEqual(u.bytes, [0x80, 60, 0, 0x80, 64, 0, 0x90, 67, 80]);
});

test('角色过滤与策略切换：失去角色的活动音立即释放，其它活动音保留', () => {
  const arb = new MidiArbiter();
  const sch = mk(arb);
  const targets = [T('l', 'left', 60, 1, 4), T('r', 'right', 67, 1, 4)];
  let u = sch.update(trAt(0, false), targets, ['left', 'right']);
  u = sch.update(trAt(0.9, true), targets, ['left', 'right']);
  u = sch.update(trAt(1.01, true), targets, ['left', 'right']);
  assert.deepEqual(u.bytes, [0x90, 60, 80, 0x90, 67, 80]);
  // 切到只练左手（只允许 left）：right 应释放，left 保留
  u = sch.update(trAt(1.02, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 67, 0]);
  assert.deepEqual(sch.getActiveVoices().map(v => v.targetId), ['l']);
  // 新建的右手目标（起音在未来）随后应触发；已越过的右手不补
  const targets2 = targets.concat([T('r2', 'right', 72, 2, 3)]);
  u = sch.update(trAt(1.5, true), targets2, ['left']);
  assert.deepEqual(u.bytes, []);
  u = sch.update(trAt(2.01, true), targets2, ['left']);
  assert.deepEqual(u.bytes, []); // right 不允许
  u = sch.update(trAt(2.02, true), targets2, ['left', 'right']);
  assert.deepEqual(u.bytes, []); // 已越过 2.0，不追补
  // 关闭全部自动演奏：left 立即释放
  u = sch.update(trAt(2.03, true), targets2, []);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  assert.equal(sch.getActiveVoices().length, 0);
});

test('暂停/恢复/停止：释放全部示范音；恢复后不补触发已越过的起音', () => {
  const arb = new MidiArbiter();
  const sch = mk(arb);
  const targets = [T('a', 'left', 60, 0, 8), T('b', 'left', 64, 0.5, 1)];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  u = sch.update(trAt(0.6, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
  // 暂停在 1.0
  u = sch.update(trAt(1.0, false), targets, ['left']);
  assert.equal(u.bytes.length, 6);
  assert.equal(u.bytes[0], 0x80);
  assert.equal(sch.getActiveVoices().length, 0);
  // 停止期间现场输入不受影响
  arb.liveNoteOn(0, 60, 100, [0x90, 60, 100]);
  assert.deepEqual(arb.getLivePitches(), [60]);
  // 恢复在 1.1：不应重触发 60（长音已越过）
  u = sch.update(trAt(1.1, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  // 新起音 1.5 正常
  const targets2 = targets.concat([T('c', 'left', 67, 1.5, 2)]);
  u = sch.update(trAt(1.51, true), targets2, ['left']);
  assert.deepEqual(u.bytes, [0x90, 67, 80]);
});

test('循环折返：先释放上一轮全部示范音，再开始新一轮，循环首音不重复', () => {
  const sch = mk();
  const targets = [
    T('first', 'left', 60, 0, 0.5),
    T('long', 'left', 64, 2, 4.3),
    T('last', 'left', 67, 3.5, 4.3),
  ];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  u = sch.update(trAt(0.6, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  u = sch.update(trAt(2.01, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
  u = sch.update(trAt(3.51, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 67, 80]);
  // 采样到接近循环右边界，再折返到 0.02（Live loop [0,4)）
  u = sch.update(trAt(3.99, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  const wallBefore = 100 + 3.99 * 500;
  const wallAfter = wallBefore + 5;
  u = sch.update({ beat: 0.02, wallMs: wallAfter, playing: true, bpm: 120, loop: true, loopStart: 0, loopEnd: 4 }, targets, ['left']);
  assert.equal(u.jumpKind, 'wrap');
  assert.deepEqual(u.bytes, [0x80, 64, 0, 0x80, 67, 0, 0x90, 60, 80]);
  assert.deepEqual(sch.getActiveVoices().map(v => v.targetId), ['first']);
  // 之后同一轮内不再重复触发 60
  u = sch.update({ beat: 0.2, wallMs: wallAfter + (0.2 - 0.02) * 500, playing: true, bpm: 120, loop: true, loopStart: 0, loopEnd: 4 }, targets, ['left']);
  assert.deepEqual(u.bytes, []);
});

test('停止/暂停后定位：从新位置后下一个起音开始；恰好定位到起音位置会触发', () => {
  const sch = mk();
  const targets = [T('a', 'left', 60, 0, 8), T('b', 'left', 64, 4, 5)];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  // 停止（定位前）
  u = sch.update(trAt(4, false), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  // 重播到 4.01：b 的起音 4 应触发（从停止位置 4 包含），a 不重触发
  u = sch.update(trAt(4.01, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
  // 播放中定位到 4.5（b 长音中间）：释放 b，不重触发
  const wall = 100 + 4.01 * 500;
  u = sch.update({ beat: 4.5, wallMs: wall + 20, playing: true, bpm: 120 }, targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 64, 0]);
  assert.equal(sch.getActiveVoices().length, 0);
  // 新起音在 4.8 正常触发
  const targets2 = targets.concat([T('c', 'left', 67, 4.8, 5.5)]);
  u = sch.update(trAt(4.81, true), targets2, ['left']);
  assert.deepEqual(u.bytes, [0x90, 67, 80]);
});

test('播放中向前定位：释放活动音、不追补跳过的起音', () => {
  const sch = mk();
  const targets = [
    T('a', 'left', 60, 0, 2),
    T('skipped', 'left', 62, 1.0, 1.2),
    T('b', 'left', 64, 8.0, 9),
  ];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  u = sch.update(trAt(0.5, true), targets, ['left']);
  // 定位到 8.0 起音位置；前一个样本 0.5 wall=350ms，新样本 8.0 墙钟 +20ms
  const wall0 = 100 + 0.5 * 500;
  u = sch.update({ beat: 8.0, wallMs: wall0 + 20, playing: true, bpm: 120 }, targets, ['left']);
  // 先释放 a(60)；跳过的 skipped 不触发；b(64) 恰好位于定位落点（含）触发一次
  assert.deepEqual(u.bytes, [0x80, 60, 0, 0x90, 64, 80]);
  assert.deepEqual(sch.getActiveVoices().map(v => v.targetId), ['b']);
});

test('谱面同步：删除/改音高/改起音立即释放活动音；改时值更新结束拍；新 id 不追补', () => {
  const sch = mk();
  let targets = [T('a', 'left', 60, 0, 4), T('b', 'left', 64, 0, 4)];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80, 0x90, 64, 80]);
  // a 时值缩短到 1.5；b 被删除并出现新 id b2 起音 0.5（已越过/当前之后？这里当前 0.2）
  targets = [T('a', 'left', 60, 0, 1.5)];
  u = sch.update(trAt(0.2, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 64, 0]); // b 被删除立即释放
  assert.deepEqual(sch.getActiveVoices().map(v => v.targetId), ['a']);
  // 到 1.51 释放 a（结束拍已更新为 1.5，而不是原 4）
  u = sch.update(trAt(1.51, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  // 改音高（同 id）：先触发一个目标再改
  targets = [T('x', 'left', 67, 2, 5)];
  u = sch.update(trAt(2.01, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 67, 80]);
  targets = [T('x', 'left', 69, 2, 5)]; // 音高改了
  u = sch.update(trAt(2.2, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 67, 0]);
  assert.equal(sch.getActiveVoices().length, 0);
});

test('同音示范重叠（左右手同音高）：两个来源都释放才发一次 Note Off（方案 B）', () => {
  const arb = new MidiArbiter();
  const sch = mk(arb);
  const targets = [T('l', 'left', 60, 0, 1), T('r', 'right', 60, 0, 2)];
  let u = sch.update(trAt(0, false), targets, ['left', 'right']);
  u = sch.update(trAt(0, true), targets, ['left', 'right']);
  assert.deepEqual(u.bytes, [0x90, 60, 80, 0x90, 60, 80]);
  u = sch.update(trAt(1.01, true), targets, ['left', 'right']);
  assert.deepEqual(u.bytes, []); // 左示范释放但右示范仍按住 → 不发 Off
  u = sch.update(trAt(2.01, true), targets, ['left', 'right']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
});

test('现场按住同音时循环折返释放示范不截断现场；现场松手才发声 Off', () => {
  const arb = new MidiArbiter();
  const sch = mk(arb);
  const targets = [T('a', 'left', 60, 0, 4.1)];
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  // 现场按下同音 60（经 core 的 arbiter.liveNoteOn）
  const liveOn = arb.liveNoteOn(0, 60, 100, [0x90, 60, 100]);
  assert.deepEqual(liveOn, [0x90, 60, 100]);
  // 正常播放到循环右边界附近（目标持续到循环边界后，折返时释放）
  u = sch.update(trAt(3.99, true), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  // 循环折返释放旧示范：现场仍按住，不应发 Off
  const wallAt399 = 100 + 3.99 * 500;
  const wrapWall = wallAt399 + 5;
  u = sch.update({ beat: 0.02, wallMs: wrapWall, playing: true, bpm: 120, loop: true, loopStart: 0, loopEnd: 4 }, targets, ['left']);
  assert.equal(u.jumpKind, 'wrap');
  assert.deepEqual(u.bytes, [0x90, 60, 80]); // 新一轮示范触发，没有 Off
  // 现场松手：示范还按住 → 暂缓
  assert.deepEqual(arb.liveNoteRelease(0, 60, [0x80, 60, 0]), []);
  // 关闭循环并推进过结束拍：最后来源已松开，才发 Off
  u = sch.update({ beat: 4.11, wallMs: wrapWall + (4.11 - 0.02) * 500, playing: true, bpm: 120 }, targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  assert.deepEqual(arb.getLivePitches(), []);
});

test('90 BPM 与调度延迟（墙钟波动）下正常前进不误判为定位', () => {
  const sch = mk();
  const targets = [T('a', 'left', 60, 1, 2), T('b', 'left', 64, 2.5, 3)];
  let u = sch.update(tr(0, 0, false, 90), targets, ['left']);
  // 90 BPM: 1 拍 = 666.67 ms
  u = sch.update(tr(0, 100, true, 90), targets, ['left']);
  // 100ms 墙钟 → expected 0.15 拍；推进 0.1 拍（非完美同步但低于阈值）
  u = sch.update(tr(0.1, 200, true, 90), targets, ['left']);
  assert.deepEqual(u.bytes, []);
  // 到 1.01：从 0.1→1.01 = 0.91 拍，墙钟 606ms? 用 trAt90 构造同步墙钟
  const wallAt = (beat) => 100 + beat * 60000 / 90;
  u = sch.update(tr(1.01, wallAt(1.01), true, 90), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  // 插入一次 200ms 轮询延迟：拍位前进 0.3 拍（在 90BPM 200ms 内合理），不应判为定位
  u = sch.update(tr(2.0, wallAt(2.0) + 200, true, 90), targets, ['left']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  u = sch.update(tr(2.51, wallAt(2.51) + 200, true, 90), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 64, 80]);
  assert.equal(sch.stats.locates, 0);
});


test('PRD2 §7.3 / E2：播放调度长间隔丢失连续性，不补发越过的短音，只放旧自动音', () => {
  const arb = new MidiArbiter();
  const sch = new DemoScheduler(arb); // 默认 100ms 保护阈值
  const targets = [];
  for (let i = 0; i < 32; i++) {
    targets.push(T('n' + i, 'left', 60 + i % 12, 0.25 + i * 0.25, 0.30 + i * 0.25));
  }
  let u = sch.update(trAt(0, false), targets, ['left']);
  u = sch.update(trAt(0.25, true), targets, ['left']);
  assert.equal(sch.getActiveVoices().length, 1); // 第一个短音在正常 tick 内完成
  // 5 秒没有任何播放调度样本；宿主已到第 10 拍。
  u = sch.update({ beat: 10, wallMs: 100 + 0.25 * 500 + 5000, playing: true, bpm: 120 }, targets, ['left']);
  assert.equal(u.jumpKind, 'gap');
  // 只允许安全释放跨越长间隔前仍活动的旧音（此处 n0 尚未到 0.30 结束）；不得有任何过期起音。
  assert.equal(u.events.filter(e => e.type === 'on').length, 0);
  assert.deepEqual(u.events.filter(e => e.type === 'off').map(e => e.targetId), ['n0']);
  assert.deepEqual(u.bytes, [0x80, 60, 0]);
  assert.equal(sch.getActiveVoices().length, 0);
  assert.equal(sch.stats.triggered, 1);
  assert.ok(sch.stats.gaps >= 1);
  // 恢复后位于 10.0 没有恰好起音；12.0 是有效短音 n? 4.0 起音等已越过，不补。
  u = sch.update({ beat: 10.1, wallMs: 100 + 0.25 * 500 + 5000 + 50, playing: true, bpm: 120 }, targets, ['left']);
  assert.deepEqual(u.bytes, []);
  // 下一个未来的正常起音只触发一次。
  let nextOn = null;
  for (const t of targets) if (t.onsetBeat > 10.1 && (!nextOn || t.onsetBeat < nextOn.onsetBeat)) nextOn = t;
  if (nextOn) {
    const w = 100 + 0.25 * 500 + 5000 + 50 + (nextOn.onsetBeat - 10.1) * 500;
    u = sch.update({ beat: nextOn.onsetBeat + 0.005, wallMs: w + 2.5, playing: true, bpm: 120 }, targets, ['left']);
    assert.deepEqual(u.events.filter(e => e.type === 'on').map(e => e.targetId), [nextOn.id]);
    u = sch.update({ beat: nextOn.onsetBeat + 0.01, wallMs: w + 5, playing: true, bpm: 120 }, targets, ['left']);
    assert.deepEqual(u.events.filter(e => e.type === 'on'), []);
  }
});

test('PRD2 §7.3：阈值边界 100ms 内正常前进仍触发；超过 100ms 即使拍位前进量相符也按 gap 重同步', () => {
  const targets = [T('short', 'left', 60, 0.1, 0.15)];
  const s1 = new DemoScheduler(new MidiArbiter());
  s1.update(trAt(0, false), targets, ['left']);
  s1.update(trAt(0, true), targets, ['left']);
  let u = s1.update({ beat: 0.2, wallMs: 100 + 0.0 * 500 + 100, playing: true, bpm: 120 }, targets, ['left']);
  assert.equal(u.jumpKind, null);
  assert.deepEqual(u.events.filter(e => e.type === 'on').map(e => e.targetId), ['short']);
  assert.deepEqual(u.bytes, [0x90, 60, 80, 0x80, 60, 0]); // 在墙钟 100ms 间隔内，短音仍正常处理
  const s2 = new DemoScheduler(new MidiArbiter());
  s2.update(trAt(0, false), targets, ['left']);
  s2.update(trAt(0, true), targets, ['left']);
  u = s2.update({ beat: 0.2, wallMs: 100 + 101, playing: true, bpm: 120 }, targets, ['left']);
  assert.equal(u.jumpKind, 'gap');
  assert.deepEqual(u.bytes, []);
});

test('PRD2 §7.3：长间隔期间仍在按住的长音自动音安全释放，但不影响现场按住来源', () => {
  const arb = new MidiArbiter();
  const sch = new DemoScheduler(arb);
  const targets = [T('long', 'left', 60, 0, 8), T('future', 'left', 64, 2, 3)];
  sch.update(trAt(0, false), targets, ['left']);
  let u = sch.update(trAt(0, true), targets, ['left']);
  assert.deepEqual(u.bytes, [0x90, 60, 80]);
  arb.liveNoteOn(0, 60, 100, [0x90, 60, 100]);
  u = sch.update({ beat: 3, wallMs: 100 + 1500, playing: true, bpm: 120 }, targets, ['left']);
  assert.equal(u.jumpKind, 'gap');
  // 示范来源释放，但同键现场仍按住：最终 Note Off 暂缓，future 未补发
  assert.deepEqual(u.bytes, []);
  assert.equal(sch.getActiveVoices().length, 0);
  assert.equal(arb.getCounts(0, 60).demo, 0);
  assert.equal(arb.getCounts(0, 60).live, 1);
  assert.deepEqual(arb.liveNoteRelease(0, 60, [0x80, 60, 0]), [0x80, 60, 0]);
});
