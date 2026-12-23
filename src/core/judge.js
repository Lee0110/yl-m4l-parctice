'use strict';

/*
 * 命中 / 早晚判定（纯逻辑，PRD 5.4）。
 *
 * 规则：
 *  - 只在 Live 播放中由调用方评估；暂停/停止不调用或传 playing:false
 *  - 候选只包含当前手部模式显示的目标（filterVisibleTargets 之后）
 *  - 同音高取时间上最近的目标起音；比较前应用延迟校准：
 *        偏差(ms) = (现场起音拍位 − 目标起音拍位) × 60000 / BPM − 校准值
 *    校准值正值 = 现场起音听起来比目标偏晚
 *  - |偏差| ≤ hitMs：命中；hitMs < |偏差| ≤ earlyLateMs：偏早/偏晚；
 *    |偏差| > earlyLateMs 或无对应目标：none（不判错、不扣分）
 *  - 每个目标出现最多命中一次；early/late 不消耗目标
 */

var JUDGE_EPS = 1e-9;

function jNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function Judge() {
  this.hitIds = new Set();
}

Judge.prototype.reset = function () {
  this.hitIds.clear();
};

Judge.prototype.evaluate = function (input) {
  if (!input || input.playing === false) return { kind: 'none' };
  var pitch = jNum(input.pitch, NaN);
  var liveBeat = jNum(input.liveBeat, NaN);
  if (!isFinite(pitch) || !isFinite(liveBeat)) return { kind: 'none' };
  var bpm = jNum(input.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var hitMs = Math.max(0, jNum(input.hitMs, 40));
  var earlyLateMs = Math.max(0, jNum(input.earlyLateMs, 150));
  var calibrationMs = jNum(input.calibrationMs, 0);
  var targets = input.targets || [];

  var best = null;
  var bestAbs = Infinity;
  var bestDelta = 0;
  var bestMeasured = 0;
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (!t || t.pitch !== pitch) continue;
    if (this.hitIds.has(t.id)) continue;
    var measured = (liveBeat - t.onsetBeat) * 60000 / bpm;
    var adjusted = measured - calibrationMs;
    var abs = Math.abs(adjusted);
    if (abs < bestAbs - 1e-12 || (Math.abs(abs - bestAbs) <= 1e-12 && best && t.id < best.id)) {
      best = t;
      bestAbs = abs;
      bestDelta = adjusted;
      bestMeasured = measured;
    }
  }

  if (!best) return { kind: 'none' };
  if (bestAbs <= hitMs + JUDGE_EPS) {
    this.hitIds.add(best.id);
    return {
      kind: 'hit',
      targetId: best.id,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
  }
  if (bestAbs <= earlyLateMs + JUDGE_EPS) {
    return {
      kind: bestDelta < 0 ? 'early' : 'late',
      targetId: best.id,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
  }
  return { kind: 'none' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Judge: Judge };
}
