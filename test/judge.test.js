'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Judge } = require('../src/core/judge.js');

function tg(id, pitch, onsetBeat, role) {
  return { id, pitch, onsetBeat, endBeat: onsetBeat + 1, role: role || 'left' };
}
function input(pitch, liveBeat, opts) {
  return Object.assign({
    pitch, liveBeat, bpm: 120, hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
    playing: true, targets: [],
  }, opts || {});
}

test('命中窗口 ±40 ms：含边界；40–150 ms 只给偏早/偏晚；超过 150 ms 或无目标不提示', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  // 120 BPM: 1 拍 = 500 ms → 40ms = 0.08 拍
  assert.equal(j.evaluate(input(60, 2.08, { targets: [t] })).kind, 'hit'); // +40ms 边界
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t] })).kind, 'none'); // 已消耗
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t] })).kind, 'none'); // 已消耗后不再命中
  const j3 = new Judge();
  assert.equal(j3.evaluate(input(60, 1.92, { targets: [t] })).kind, 'hit'); // -40ms 边界
});

test('40–150 ms 给早晚方向；边界 150ms 仍提示，超出不提示', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  // +50ms → 0.1 拍 → late
  let r = j.evaluate(input(60, 2.1, { targets: [t] }));
  assert.equal(r.kind, 'late');
  assert.equal(r.targetId, 'a');
  assert.ok(Math.abs(r.deltaMs - 50) < 1e-6);
  // early 不消耗目标：-100ms → 0.2 拍后仍可再次评估
  r = j.evaluate(input(60, 1.8, { targets: [t] }));
  assert.equal(r.kind, 'early');
  assert.ok(Math.abs(r.deltaMs + 100) < 1e-6);
  assert.ok(Math.abs(r.measuredMs + 100) < 1e-6);
  // 边界 -150ms → 0.3 拍 early（accent）
  r = j.evaluate(input(60, 1.7, { targets: [t] }));
  assert.equal(r.kind, 'early');
  assert.equal(r.accent, true);
  // 超出 -150ms 但在 -400ms 内：只给向上双折角，不记命中、不算 accent
  r = j.evaluate(input(60, 1.6999, { targets: [t] }));
  assert.equal(r.kind, 'early');
  assert.equal(r.accent, false);
  assert.equal(j.hitIds.size, 0);
  // -400ms 下界仍是 early；更早为 none
  r = j.evaluate(input(60, 1.2, { targets: [t] }));
  assert.equal(r.kind, 'early');
  assert.equal(r.accent, false);
  r = j.evaluate(input(60, 1.1999, { targets: [t] }));
  assert.equal(r.kind, 'none');
  // +150ms 边界 late（accent）
  r = j.evaluate(input(60, 2.3, { targets: [t] }));
  assert.equal(r.kind, 'late');
  assert.equal(r.accent, true);
  // 过晚但长音仍在持续：只给 soft late 向下折角，不命中
  r = j.evaluate(input(60, 2.3001, { targets: [t] }));
  assert.equal(r.kind, 'late');
  assert.equal(r.accent, false);
  assert.equal(r.overlapLate, true);
  // 长音结束后再超出窗口：无提示
  r = j.evaluate(input(60, 3.3001, { targets: [t] }));
  assert.equal(r.kind, 'none');
});

test('命中后同一目标不再命中；reset 后可再次参与（供循环新一轮使用）', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t] })).kind, 'hit');
  // 同目标再按一次变 none（无其它目标）
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t] })).kind, 'none');
  j.reset();
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t] })).kind, 'hit');
});

test('同音高取最近的目标起音；不同音高不匹配；其它已命中目标跳过', () => {
  const j = new Judge();
  const t1 = tg('a', 60, 2.0);
  const t2 = tg('b', 60, 3.0);
  const t3 = tg('c', 64, 2.0);
  let r = j.evaluate(input(60, 3.06, { targets: [t3, t2, t1] }));
  assert.equal(r.targetId, 'b'); // 距 t2 +0.06 拍(+30ms) hit，距 t1 1.06 拍
  assert.equal(r.kind, 'hit');
  // b 已消耗；下一次按 60 在 2.5 拍，距 a 0.5 拍(250ms)>150ms 且 a 仍在持续：
  // PRD2 只给无闪光的向下折角（soft late），不算命中也不消耗目标
  r = j.evaluate(input(60, 2.5, { targets: [t1, t2] }));
  assert.equal(r.kind, 'late');
  assert.equal(r.accent, false);
  assert.equal(r.overlapLate, true);
  // 回到 2.0 命中 a
  r = j.evaluate(input(60, 2.0, { targets: [t1, t2] }));
  assert.equal(r.targetId, 'a');
  // 音高 64 只匹配 t3
  r = j.evaluate(input(64, 2.05, { targets: [t1, t2, t3] }));
  assert.equal(r.targetId, 'c');
  assert.equal(r.kind, 'hit');
});

test('延迟校准：正值 = 现场听起来偏晚，判定时从实测偏差中减去；随参数立即生效', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  // 实测 +60ms（相当于 0.12 拍）
  let r = j.evaluate(input(60, 2.12, { targets: [t], hitMs: 40, calibrationMs: 0 }));
  assert.equal(r.kind, 'late');
  assert.ok(Math.abs(r.measuredMs - 60) < 1e-6);
  // 校准 +30ms → 调整后 +30ms → 命中
  r = j.evaluate(input(60, 2.12, { targets: [t], hitMs: 40, calibrationMs: 30 }));
  assert.equal(r.kind, 'hit');
  assert.ok(Math.abs(r.deltaMs - 30) < 1e-6);
  assert.ok(Math.abs(r.measuredMs - 60) < 1e-6);
  // 校准过大反向超出早晚窗：+60 - 220 = -160ms，PRD2 进入 -400ms 提前提示区（无 accent、不命中）
  const j2 = new Judge();
  r = j2.evaluate(input(60, 2.12, { targets: [t], calibrationMs: 220 }));
  assert.equal(r.kind, 'early');
  assert.equal(r.accent, false);
  assert.equal(j2.hitIds.size, 0);
  // 校准负值：让现场显得更晚；实测 -20ms，校准 -30 → 调整后 +10 → late? +10 ≤ 40 → hit
  const j3 = new Judge();
  r = j3.evaluate(input(60, 1.96, { targets: [t], calibrationMs: -30 }));
  assert.equal(r.kind, 'hit');
  assert.ok(Math.abs(r.deltaMs - 10) < 1e-6);
});

test('阈值随设置变化并按当前 BPM 换算', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  // 60 BPM：1 拍=1000ms；+0.06 拍=+60ms。命中阈值改为 80 → hit
  let r = j.evaluate(input(60, 2.06, { targets: [t], bpm: 60, hitMs: 80, earlyLateMs: 200 }));
  assert.equal(r.kind, 'hit');
  // 同拍位在 120 BPM 下 = +30ms，hitMs 20 → late（阈值 20<hit? earlyLate 200）
  const j2 = new Judge();
  r = j2.evaluate(input(60, 2.06, { targets: [t], bpm: 120, hitMs: 20, earlyLateMs: 200 }));
  assert.equal(r.kind, 'late');
  // 阈值 0：完全对齐才命中，1ms 偏晚就给 late
  const j3 = new Judge();
  r = j3.evaluate(input(60, 2.0, { targets: [t], hitMs: 0 }));
  assert.equal(r.kind, 'hit');
  const j4 = new Judge();
  r = j4.evaluate(input(60, 2.001, { targets: [t], hitMs: 0, earlyLateMs: 150 }));
  assert.equal(r.kind, 'late');
});

test('暂停/停止不判定；关闭反馈由调用方不调用，判定函数无副作用', () => {
  const j = new Judge();
  const t = tg('a', 60, 2.0);
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t], playing: false })).kind, 'none');
  // 停止时未消耗目标：播放后仍可命中
  assert.equal(j.evaluate(input(60, 2.0, { targets: [t], playing: true })).kind, 'hit');
});

test('PRD2 循环消费记录有界：折返只清理更早绝对轮次，保留当前/下一轮提前命中键', () => {
  const j = new Judge();
  j.hitIds.add('LH/c/a/0@0');
  j.hitIds.add('LH/c/a/0@1');
  j.hitIds.add('LH/c/b/0@2');
  j.hitIds.add('non-loop-target');
  j.dropCyclesBefore(1);
  assert.equal(j.hitIds.has('LH/c/a/0@0'), false);
  assert.equal(j.hitIds.has('LH/c/a/0@1'), true);
  assert.equal(j.hitIds.has('LH/c/b/0@2'), true);
  assert.equal(j.hitIds.has('non-loop-target'), true);
});
