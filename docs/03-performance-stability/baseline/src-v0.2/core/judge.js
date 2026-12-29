'use strict';

/*
 * 命中 / 早晚判定（PRD2 §05）。
 *
 * 输入候选由调用方的窗口索引提供（已经限定练习手、音高、循环轮次）；
 * 本类不扫描全曲。偏差：
 *   adjusted = (liveBeat − target.onsetBeat) × 60000 / BPM − calibrationMs
 *
 * 口径：
 *   |d| ≤ hitMs            → hit（消耗该次目标出现）
 *   d 在早晚窗内           → early / late（accent=true；不消耗）
 *   −max(400,早晚窗) ≤ d < −早晚窗 → early（accent=false；只有双折角，不消耗）
 *   超过早晚窗、正偏差       → 只有 liveBeat 正处在同音高长音内时给 soft late 双折角
 *   其余                    → none
 *
 * 命中身份由 occurrenceKey 区分（循环不同轮次、同一目标的基础 id 不互相遮蔽）；
 * 目标覆盖 quantity/late 与 hit 的区分。时间必须在起音到达时估算，禁止用绘制时间。
 */

var JUDGE_EPS = 1e-9;
var JUDGE_EARLY_FLOOR_MS = 400;

function jNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function Judge() {
  this.hitIds = new Set();
  this.lastKey = null;
}

function occurrenceKeyOf(t) {
  if (!t) return '';
  if (t.occurrenceKey !== undefined && t.occurrenceKey !== null) return String(t.occurrenceKey);
  if (t.key !== undefined && t.key !== null) return String(t.key);
  return String(t.id);
}

function targetOrderOf(t, fallback) {
  if (t && typeof t.order === 'number' && isFinite(t.order)) return t.order;
  if (t && typeof t._order === 'number' && isFinite(t._order)) return t._order;
  return fallback;
}

Judge.prototype.reset = function () {
  this.hitIds.clear();
  this.lastKey = null;
};

Judge.prototype.hasHit = function (key) {
  return this.hitIds.has(String(key));
};

/*
 * 保持命中记录有界：只保留 validKeys 中仍存在的 occurrence。
 * 调用方在谱面/手部/循环范围改变时显式 reset；平时可在记录较多时调用。
 */
Judge.prototype.retain = function (validKeys) {
  if (!this.hitIds.size) return;
  var keep = validKeys instanceof Set ? validKeys : new Set(validKeys || []);
  var next = new Set();
  this.hitIds.forEach(function (k) { if (keep.has(k)) next.add(k); });
  this.hitIds = next;
  if (this.lastKey !== null && !next.has(this.lastKey)) this.lastKey = null;
};

/*
 * 循环轮次消费记录的有界清理：只保留绝对轮次 >= minCycle 的键与非轮次键。
 * 折返后旧轮次键不再可能匹配；提前命中的下一轮键（更大轮次）继续保留。
 */
Judge.prototype.dropCyclesBefore = function (minCycle) {
  if (!this.hitIds.size) return;
  var next = new Set();
  this.hitIds.forEach(function (k) {
    var at = k.lastIndexOf('@');
    if (at < 0) { next.add(k); return; }
    var c = Number(k.slice(at + 1));
    if (!isFinite(c) || c >= minCycle) next.add(k);
  });
  this.hitIds = next;
  if (this.lastKey !== null && !next.has(this.lastKey)) this.lastKey = null;
};

Judge.prototype.evaluate = function (input) {
  if (!input || input.playing === false) return { kind: 'none' };
  var pitch = jNum(input.pitch, NaN);
  var liveBeat = jNum(input.liveBeat, NaN);
  if (!isFinite(pitch) || !isFinite(liveBeat)) return { kind: 'none' };
  var bpm = jNum(input.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var hitMs = Math.max(0, jNum(input.hitMs, 40));
  var earlyLateMs = Math.max(hitMs, jNum(input.earlyLateMs, 150));
  var calibrationMs = jNum(input.calibrationMs, 0);
  var earlyMaxMs = Math.max(JUDGE_EARLY_FLOOR_MS, earlyLateMs);
  var targets = input.targets || [];

  var best = null;
  var bestAbs = Infinity;
  var bestDelta = 0;
  var bestMeasured = 0;
  var bestOrder = Infinity;
  var bestIndex = -1;

  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (!t || t.pitch !== pitch) continue;
    var key = occurrenceKeyOf(t);
    if (this.hitIds.has(key)) continue;
    var measured = (liveBeat - t.onsetBeat) * 60000 / bpm;
    var adjusted = measured - calibrationMs;
    var abs = Math.abs(adjusted);
    // 只让能参与起音提示的候选进入最近匹配；过远的候选不会挡掉合法目标。
    if (adjusted >= 0 && adjusted > earlyLateMs + JUDGE_EPS) continue;
    if (adjusted < 0 && -adjusted > earlyMaxMs + JUDGE_EPS) continue;
    var order = targetOrderOf(t, i);
    var better = abs < bestAbs - 1e-12;
    if (!better && Math.abs(abs - bestAbs) <= 1e-12 && best) {
      var earlierOnset = t.onsetBeat < best.onsetBeat - 1e-12;
      var sameOnset = Math.abs(t.onsetBeat - best.onsetBeat) <= 1e-12;
      if (earlierOnset || (sameOnset && order < bestOrder - 1e-12)) better = true;
      if (sameOnset && Math.abs(order - bestOrder) <= 1e-12 && i < bestIndex) better = true;
    }
    if (better) {
      best = t;
      bestAbs = abs;
      bestDelta = adjusted;
      bestMeasured = measured;
      bestOrder = order;
      bestIndex = i;
      var bestKey = key;
      void bestKey;
    }
  }

  if (best) {
    var bestOccKey = occurrenceKeyOf(best);
    var base = {
      targetId: best.id,
      occurrenceKey: bestOccKey,
      roundIndex: best.roundIndex,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
    if (bestAbs <= hitMs + JUDGE_EPS) {
      this.hitIds.add(bestOccKey);
      this.lastKey = bestOccKey;
      return Object.assign({ kind: 'hit', accent: true, hit: true }, base);
    }
    if (bestDelta < 0) {
      return Object.assign({
        kind: 'early',
        accent: -bestDelta <= earlyLateMs + JUDGE_EPS,
        hit: false,
      }, base);
    }
    if (bestDelta <= earlyLateMs + JUDGE_EPS) {
      return Object.assign({ kind: 'late', accent: true, hit: false }, base);
    }
  }

  // 过晚补按：同音高长音此刻正穿过判定线，只给向下折角，不算命中也不消耗。
  // 即使该 occurrence 已经命中过，仍允许此持续音提示（再次起音不是命中奖励）。
  var overlaps = input.lateOverlapTargets !== undefined ? input.lateOverlapTargets : targets;
  var soft = null;
  var softDist = Infinity;
  var softOrder = Infinity;
  for (var s = 0; s < overlaps.length; s++) {
    var ot = overlaps[s];
    if (!ot || ot.pitch !== pitch) continue;
    var overKey = occurrenceKeyOf(ot);
    if (overKey === this.lastKey && this.hitIds.has(overKey)) {
      // 已命中的同一持续音不再显示新的"补按"向下折角；保持持续重合即可。
      // 若用户在同一长音内再次起音，PRD 只要求"可给"向下折角，故不阻止。
    }
    var oMeasured = (liveBeat - ot.onsetBeat) * 60000 / bpm;
    var oAdjusted = oMeasured - calibrationMs;
    if (oAdjusted <= earlyLateMs + JUDGE_EPS) continue;
    // 仅当实际起音点落在长音 [onset,end) 内（不是按调整后的偏差判断）。
    if (!(liveBeat >= ot.onsetBeat - JUDGE_EPS && liveBeat < ot.endBeat - JUDGE_EPS)) continue;
    var dist = oAdjusted;
    var oOrder = targetOrderOf(ot, s);
    if (dist < softDist - 1e-12 || (Math.abs(dist - softDist) <= 1e-12 && (ot.onsetBeat < (soft && soft.onsetBeat || Infinity) || (soft && Math.abs(ot.onsetBeat - soft.onsetBeat) <= 1e-12 && oOrder < softOrder)))) {
      soft = ot;
      softDist = dist;
      softOrder = oOrder;
    }
  }
  if (soft) {
    var softKey = occurrenceKeyOf(soft);
    return {
      kind: 'late',
      accent: false,
      hit: false,
      overlapLate: true,
      targetId: soft.id,
      occurrenceKey: softKey,
      roundIndex: soft.roundIndex,
      target: soft,
      pitch: pitch,
      deltaMs: (liveBeat - soft.onsetBeat) * 60000 / bpm - calibrationMs,
      measuredMs: (liveBeat - soft.onsetBeat) * 60000 / bpm,
      calibrationMs: calibrationMs,
    };
  }

  return { kind: 'none' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Judge: Judge, occurrenceKeyOf: occurrenceKeyOf, JUDGE_EARLY_FLOOR_MS: JUDGE_EARLY_FLOOR_MS };
}
