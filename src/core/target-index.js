'use strict';

/*
 * 练琴只读目标索引与窗口查询（PRD2 §4.3 / §5.2 / §7.2「窗口查询」）。
 *
 * 输入是 score.buildArrangementTargets 产出的普通目标对象数组（由上层只读采集），
 * 本模块不接触 Live/Max/Node，不修改传入数组或目标对象。它是纯查询结构：
 * 只返回目标引用或显示用出现（occurrence）快照，不产生、不调度任何 MIDI 事件。
 *
 * 目标字段（至少使用）：id、pitch、role、velocity、onsetBeat、endBeat。
 * 约定：Arrangement 循环按左闭右开 [loopStart, loopEnd) 处理，跨右边界的目标
 * 在循环右边界裁断；循环预览产生的未来轮次只是视觉副本（isPreviewCopy=true），
 * 调用方不得把它们当作真实起音去发声或判定。经过区跨越循环左边界时补出的
 * 上一轮副本（roundIndex<0）同样只是视觉副本，isPreviewCopy=true。
 *
 * 查询结构：
 *  - targets：按 onsetBeat、pitch、id 稳定排序后的目标引用数组（不改写对象）；
 *  - 起音前缀 + 静态线段树保存每个区间的最大结束拍，区间重叠查询沿
 *    「最大结束拍 > 窗口起点」剪枝，复杂度 O(log n + k) 量级，不遍历全曲；
 *  - 每个音高另有按起音排序的桶，queryPitchRange 只二分目标音高桶（含端点）；
 *  - 单次查询的访问计数记录在 stats 中，供性能回归核对（不承诺绝对耗时）。
 *
 * 边界口径（与旧 view-model 的循环预览一致）：
 *  - 循环启用且 currentBeat ∈ [loopStart, loopEnd)（容差 1e-9）才展开未来轮次；
 *    循环起音在 [loopStart, loopEnd) 内（容差 1e-9），右边界开区间；
 *  - 循环内目标的结束拍先裁到 loopEnd，再按轮次平移；
 *  - 起音在循环右边界的目标不属于该循环内容；起音在循环之前、仍在持续的长音
 *    不凭空展开（折返后不再出现）。若调用方持有调度器确认仍真实发声的循环前
 *    目标，可通过 loop.carry（目标 id 数组，或 {id:true} 映射）传入；只有这些
 *    目标会在本轮保留裁到 loopEnd 的真实尾音，且不产生未来副本。
 */

var TI_EPS = 1e-9;
var TI_DEFAULT_MAX_ROUNDS = 256;
var TI_PITCH_KEYS = [];
for (var TI_PK = 0; TI_PK < 128; TI_PK++) TI_PITCH_KEYS[TI_PK] = 'p' + TI_PK;

function tiTruthy(v) {
  return v === true || v === 1 || v === '1';
}

function tiPickNumber(a, b) {
  if (a !== undefined && a !== null) {
    var na = Number(a);
    if (isFinite(na)) return na;
  }
  if (b !== undefined && b !== null) {
    var nb = Number(b);
    if (isFinite(nb)) return nb;
  }
  return NaN;
}

function tiLowerBound(list, value) {
  var lo = 0;
  var hi = list.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (list[mid].onsetBeat < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function tiUpperBound(list, value) {
  var lo = 0;
  var hi = list.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (list[mid].onsetBeat <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/*
 * 归一化循环参数，兼容两种调用形态：
 *   { enabled, start, end }  旧 view-model 形状
 *   { loop, loopStart, loopEnd }  transport 形状
 * 另支持 loop.carry / loop.carryIds 表示真实仍在持续的循环前目标 id。
 */
function tiNormalizeLoop(loop) {
  var out = { enabled: false, start: 0, end: 0, len: 0, carry: null };
  if (!loop || typeof loop !== 'object') return out;
  var enabled = tiTruthy(loop.enabled) || tiTruthy(loop.loop) || tiTruthy(loop.isLooping);
  if (!enabled) return out;
  var start = tiPickNumber(loop.start, loop.loopStart);
  var end = tiPickNumber(loop.end, loop.loopEnd);
  if (!isFinite(start) || !isFinite(end)) return out;
  var len = end - start;
  if (!(len > TI_EPS)) return out;
  out.enabled = true;
  out.start = start;
  out.end = end;
  out.len = len;
  if (loop.carry !== undefined) out.carry = loop.carry;
  else if (loop.carryIds !== undefined) out.carry = loop.carryIds;
  return out;
}

function tiNewStats() {
  return {
    overlapQueries: 0,
    pitchQueries: 0,
    displayQueries: 0,
    lowerBoundCalls: 0,
    treeNodesVisited: 0,
    targetsScanned: 0,
    occurrencesReturned: 0,
  };
}

function tiOccurrence(target, roundIndex, onsetBeat, endBeat, baseEndBeat) {
  var copy = roundIndex !== 0;
  return {
    id: target.id,
    visualId: copy ? String(target.id) + '@r' + roundIndex : target.id,
    pitch: target.pitch,
    role: target.role,
    velocity: target.velocity,
    onsetBeat: onsetBeat,
    endBeat: endBeat,
    isPreviewCopy: copy,
    roundIndex: roundIndex,
    baseOnsetBeat: target.onsetBeat,
    baseEndBeat: baseEndBeat,
  };
}

function tiCompareEntry(a, b) {
  if (a.onset !== b.onset) return a.onset - b.onset;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  if (a.idVal !== b.idVal) return a.idVal < b.idVal ? -1 : 1;
  if (a.round !== b.round) return a.round - b.round;
  return a.seq - b.seq;
}

/*
 * 构造函数（可带或不带 new）。targets 缺省/非法时得到空索引。
 * options.maxRounds：单次循环查询最多展开的轮次数（含当前轮），默认 256；
 * 极小循环的预览展开受此上限约束，触发时结果 truncated=true。
 */
function TargetIndex(targets, options) {
  if (!(this instanceof TargetIndex)) return new TargetIndex(targets, options);
  options = options || {};
  var maxRounds = Number(options.maxRounds);
  if (!isFinite(maxRounds) || maxRounds < 1) maxRounds = TI_DEFAULT_MAX_ROUNDS;
  this.maxRounds = Math.floor(maxRounds);
  this.stats = tiNewStats();
  this._size = 1;
  this._maxEnd = [-Infinity, -Infinity];
  this._pitchLists = Object.create(null);
  this._byId = Object.create(null);
  this.targets = [];
  this.count = 0;
  this.skipped = 0;
  this._build(targets);
}

TargetIndex.prototype._build = function (targets) {
  var list = (targets && typeof targets.length === 'number') ? targets : [];
  var num = Number;
  var isf = isFinite;
  var str = String;
  var sorted = new Array(list.length);
  var endVals = new Array(list.length);
  var pitchVals = new Array(list.length);
  var kept = 0;
  var skipped = 0;
  // 快路径：上游 buildArrangementTargets 与 visibleTargets 过滤都保持
  // (onsetBeat, pitch, id) 升序。已有序时无需为每个目标建行对象再排序；
  // 乱序/非法输入仍走原排序路径，语义一致。
  var ordered = true;
  var prevOnset = 0;
  var prevPitch = 0;
  var prevId = null;
  var havePrev = false;
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (!t || typeof t !== 'object') { skipped++; continue; }
    var onset = num(t.onsetBeat);
    var end = num(t.endBeat);
    var pitch = num(t.pitch);
    if (!isf(onset) || !isf(end) || !isf(pitch)) { skipped++; continue; }
    if (ordered && havePrev) {
      if (onset < prevOnset) ordered = false;
      else if (onset === prevOnset) {
        if (pitch < prevPitch) ordered = false;
        else if (pitch === prevPitch) {
          var idVal = t.id;
          if (idVal !== prevId && !(idVal > prevId)) ordered = false;
        }
      }
    }
    sorted[kept] = t;
    endVals[kept] = end;
    pitchVals[kept] = pitch;
    kept++;
    havePrev = true;
    prevOnset = onset;
    prevPitch = pitch;
    prevId = t.id;
  }
  sorted.length = kept;
  endVals.length = kept;
  pitchVals.length = kept;
  if (!ordered) {
    var rows = [];
    for (var ri = 0; ri < list.length; ri++) {
      var rt = list[ri];
      if (!rt || typeof rt !== 'object') continue;
      var ro = num(rt.onsetBeat);
      var re = num(rt.endBeat);
      var rp = num(rt.pitch);
      if (!isf(ro) || !isf(re) || !isf(rp)) continue;
      rows.push({ t: rt, order: ri, onset: ro, end: re, pitch: rp, idVal: rt.id });
    }
    rows.sort(function (a, b) {
      if (a.onset !== b.onset) return a.onset - b.onset;
      if (a.pitch !== b.pitch) return a.pitch - b.pitch;
      if (a.idVal !== b.idVal) return a.idVal < b.idVal ? -1 : 1;
      return a.order - b.order;
    });
    sorted = new Array(rows.length);
    endVals = new Array(rows.length);
    pitchVals = new Array(rows.length);
    for (var rj = 0; rj < rows.length; rj++) {
      sorted[rj] = rows[rj].t;
      endVals[rj] = rows[rj].end;
      pitchVals[rj] = rows[rj].pitch;
    }
  }
  var n = sorted.length;
  var size = 1;
  while (size < n) size <<= 1;
  var maxEnd = new Array(size * 2);
  maxEnd.fill(-Infinity);
  for (var j = 0; j < n; j++) {
    maxEnd[size + j] = endVals[j];
  }
  for (var node = size - 1; node >= 1; node--) {
    var left = maxEnd[node * 2];
    var right = maxEnd[node * 2 + 1];
    maxEnd[node] = left > right ? left : right;
  }

  var pitchLists = Object.create(null);
  var byId = Object.create(null);
  // 音高键预先建表，避免对每个目标反复拼字符串。
  var pitchKeys = TI_PITCH_KEYS;
  for (var q = 0; q < n; q++) {
    var item = sorted[q];
    var pv = pitchVals[q];
    var pkey = (pv >= 0 && pv <= 127 && (pv | 0) === pv)
      ? pitchKeys[pv] : ('p' + str(pv));
    var bucket = pitchLists[pkey];
    if (!bucket) { bucket = []; pitchLists[pkey] = bucket; }
    bucket[bucket.length] = item;
    var idKey = item.id;
    if (byId[idKey] === undefined) byId[idKey] = item;
  }

  this.targets = sorted;
  this.count = n;
  this.skipped = skipped;
  this._size = size;
  this._maxEnd = maxEnd;
  this._pitchLists = pitchLists;
  this._byId = byId;
};

TargetIndex.prototype.resetStats = function () {
  var s = this.stats;
  s.overlapQueries = 0;
  s.pitchQueries = 0;
  s.displayQueries = 0;
  s.lowerBoundCalls = 0;
  s.treeNodesVisited = 0;
  s.targetsScanned = 0;
  s.occurrencesReturned = 0;
  return s;
};

/*
 * 第一个 onsetBeat >= onset 的目标下标（即 lower_bound）；不存在返回 count。
 * NaN 按 0 处理；±Infinity 分别得到 0 / count。
 */
TargetIndex.prototype.lowerBound = function (onset) {
  this.stats.lowerBoundCalls++;
  var v = Number(onset);
  if (isNaN(v)) return 0;
  return tiLowerBound(this.targets, v);
};

/*
 * 按稳定顺序（onsetBeat、pitch、id，再按输入顺序）取目标引用。
 * 未命中返回 null。
 */
TargetIndex.prototype.getById = function (id) {
  var t = this._byId[String(id)];
  return t === undefined ? null : t;
};

/*
 * 区间重叠查询：返回满足 onsetBeat < endBeat && endBeat > startBeat 的目标引用，
 * 按 onsetBeat、pitch、id 稳定排序（与 targets 顺序一致）。不返回副本。
 */
TargetIndex.prototype.queryOverlaps = function (startBeat, endBeat) {
  this.stats.overlapQueries++;
  var out = [];
  var start = Number(startBeat);
  var end = Number(endBeat);
  if (!isFinite(start) || !isFinite(end) || !(end > start)) return out;
  // 按起音排序：onset >= end 的目标不可能满足 onset < end，直接二分上界。
  var qr = tiLowerBound(this.targets, end);
  this._collectOverlaps(0, qr, start, end, out);
  return out;
};

/*
 * 线段树剪枝的区间报告。索引范围 [ql, qr) 已按起音排序，onsetBeat < endBeat
 * 由调用方保证其范围上界；这里仍逐个用完整条件复核。结果按索引升序写入 out。
 */
TargetIndex.prototype._collectOverlaps = function (ql, qr, startBeat, endBeat, out) {
  var targets = this.targets;
  var maxEnd = this._maxEnd;
  var size = this._size;
  var stats = this.stats;
  if (ql < 0) ql = 0;
  if (qr > targets.length) qr = targets.length;
  if (!(ql < qr)) return;
  function report(node, lo, hi) {
    if (hi <= ql || qr <= lo) return;
    if (!(maxEnd[node] > startBeat)) return;
    if (hi - lo === 1) {
      stats.targetsScanned++;
      var t = targets[lo];
      if (t && t.onsetBeat < endBeat && t.endBeat > startBeat) out.push(t);
      return;
    }
    stats.treeNodesVisited++;
    var mid = (lo + hi) >> 1;
    report(node * 2, lo, mid);
    report(node * 2 + 1, mid, hi);
  }
  report(1, 0, size);
};

/*
 * 音高 + 起音范围查询（两端均包含）：onsetMin <= onsetBeat <= onsetMax。
 * 返回按 onsetBeat、pitch、id 稳定排序的目标引用；仅二分目标音高桶。
 */
TargetIndex.prototype.queryPitchRange = function (pitch, onsetMin, onsetMax) {
  this.stats.pitchQueries++;
  var out = [];
  var p = Number(pitch);
  if (!isFinite(p)) return out;
  var min = Number(onsetMin);
  var max = Number(onsetMax);
  if (isNaN(min) || isNaN(max) || min > max) return out;
  var list = this._pitchLists['p' + String(p)];
  if (!list) return out;
  var left = tiLowerBound(list, min);
  var right = tiUpperBound(list, max);
  for (var i = left; i < right; i++) {
    this.stats.targetsScanned++;
    out.push(list[i]);
  }
  return out;
};

/*
 * 可见窗口查询（显示用，不产生任何 MIDI 事件）。
 *
 * queryDisplay(currentBeat, previewBeats, loop, options) →
 *   { occurrences, loopActive, loopInfo, loopMarkers, truncated }
 *
 * - options.pastBeats：可选的经过区拍数（默认 0）。窗口左界变为
 *   windowStart = currentBeat - pastBeats；所有轮次都要求与 [windowStart, previewEnd) 相交。
 * - 非循环/preview 窗口为 [windowStart, previewEnd)：
 *   返回 window 内有交叠的目标出现（跨入窗口的长音保留原始 onsetBeat，由 UI 裁剪）。
 * - 循环启用且 currentBeat ∈ [loopStart, loopEnd)：
 *   · 当前轮（roundIndex=0, isPreviewCopy=false）：循环内起音且尚未结束的目标，
 *     跨右边界时 endBeat 裁到 loopEnd（baseEndBeat=裁断后的值）；
 *   · 后续轮（roundIndex=r≥1, isPreviewCopy=true）：同一内容平移 r × 循环长度，
 *     仍在 [windowStart, previewEnd) 内可见的每个出现；起音恰在 previewEnd
 *     或跨右边界被裁断的轮次不显示；
 *     visualId：当前轮为目标 id，副本为 id + '@r' + roundIndex；
 *   · 上一轮视觉副本（roundIndex=-k<0, isPreviewCopy=true）：仅当
 *     windowStart < loopStart - 1e-9 时可能需要，轮数 k 由跨界宽度
 *     (loopStart - windowStart)/循环长度 决定；每个负轮用窗口平移 + 最大结束拍树
 *     只查与窗口相交的基准目标，不线性扫描整个循环区；
 *   · loop.carry 给出的循环前目标只保留当前仍持续的尾音（裁到 loopEnd），
 *     不产生未来副本；不传 carry 时循环前起音的长音不显示，避免折返后凭空续上；
 *   · loopMarkers：落在 [currentBeat, previewEnd] 内的折返线
 *     { beat: loopEnd + k×len, round: k, nextBeat: loopStart + k×len }；
 *   · loopInfo：{ start, end, length }。
 * - occurrences 按有效 onsetBeat、pitch、id、roundIndex 稳定排序。
 * - previewBeats 非正/非法按 8 处理（与旧 view-model 一致）；currentBeat 非法返回空。
 * - truncated=true 表示极小循环触发 maxRounds 上限，后续轮次/折返线被截断。
 * - stats.targetsScanned 包含当前轮、未来轮和上一轮副本查询的所有叶检查；
 *   stats.treeNodesVisited 包含这些查询访问的线段树内部节点。
 */
TargetIndex.prototype.queryDisplay = function (currentBeat, previewBeats, loop, options) {
  this.stats.displayQueries++;
  var cb = Number(currentBeat);
  var pb = Number(previewBeats);
  var empty = {
    occurrences: [],
    loopActive: false,
    loopInfo: null,
    loopMarkers: [],
    truncated: false,
  };
  if (!isFinite(cb)) return empty;
  if (!isFinite(pb) || pb <= 0) pb = 8;
  var pastBeats = options && isFinite(Number(options.pastBeats)) && Number(options.pastBeats) > 0
    ? Number(options.pastBeats) : 0;
  var windowStart = cb - pastBeats;
  var previewEnd = cb + pb;
  var lp = tiNormalizeLoop(loop);
  var loopActive = lp.enabled && cb >= lp.start - TI_EPS && cb < lp.end - TI_EPS;
  var targets = this.targets;

  if (!loopActive) {
    var picked = [];
    var upper = tiLowerBound(targets, previewEnd);
    this._collectOverlaps(0, upper, windowStart, previewEnd, picked);
    var plain = new Array(picked.length);
    for (var i = 0; i < picked.length; i++) {
      var pt = picked[i];
      plain[i] = tiOccurrence(pt, 0, pt.onsetBeat, pt.endBeat, pt.endBeat);
    }
    this.stats.occurrencesReturned += plain.length;
    return {
      occurrences: plain,
      loopActive: false,
      loopInfo: null,
      loopMarkers: [],
      truncated: false,
    };
  }

  var loopStart = lp.start;
  var loopEnd = lp.end;
  var len = lp.len;
  var entries = [];
  var seq = 0;
  var truncated = false;
  var ctx = this;

  function add(target, round, onset, end, baseEnd) {
    entries.push({
      onset: onset,
      pitch: Number(target.pitch),
      idVal: target.id,
      round: round,
      seq: seq++,
      occ: tiOccurrence(target, round, onset, end, baseEnd),
    });
  }

  // 当前轮（及经过区下界以后）：循环内起音、与 [windowStart, previewEnd) 交叠的目标。
  // windowStart = cb - pastBeats；UI 用经过区呈现线下渐隐的过去音。没有 pastBeats 时与原行为一致。
  var upper0 = loopEnd - TI_EPS;
  if (previewEnd < upper0) upper0 = previewEnd;
  var first = tiLowerBound(targets, loopStart - TI_EPS);
  var after = tiLowerBound(targets, upper0);
  if (after > first) {
    var currentTargets = [];
    ctx._collectOverlaps(first, after, windowStart, upper0, currentTargets);
    for (var a = 0; a < currentTargets.length; a++) {
      var ct = currentTargets[a];
      var cBaseEnd = ct.endBeat < loopEnd ? ct.endBeat : loopEnd;
      if (!(cBaseEnd > ct.onsetBeat + TI_EPS)) continue;
      if (!(cBaseEnd > windowStart + TI_EPS)) continue;
      if (!(ct.onsetBeat < previewEnd - TI_EPS)) continue;
      add(ct, 0, ct.onsetBeat, cBaseEnd, cBaseEnd);
    }
  }

  // 未来轮：previewEnd 必须越过 loopEnd，且 baseOnset + len < previewEnd。
  if (previewEnd > loopEnd + TI_EPS) {
    var futureLimit = previewEnd - len - TI_EPS;
    if (futureLimit > loopEnd - TI_EPS) futureLimit = loopEnd - TI_EPS;
    if (futureLimit > loopStart - TI_EPS) {
      var f0 = tiLowerBound(targets, loopStart - TI_EPS);
      var f1 = tiLowerBound(targets, futureLimit);
      for (var fi = f0; fi < f1; fi++) {
        var ft = targets[fi];
        ctx.stats.targetsScanned++;
        var fBaseEnd = ft.endBeat < loopEnd ? ft.endBeat : loopEnd;
        if (!(fBaseEnd > ft.onsetBeat + TI_EPS)) continue;
        for (var r = 1; ; r++) {
          var vOnset = ft.onsetBeat + r * len;
          if (vOnset >= previewEnd - TI_EPS) break;
          if (r >= ctx.maxRounds) { truncated = true; break; }
          var vEnd = fBaseEnd + r * len;
          if (!(vEnd > windowStart + TI_EPS)) continue;
          add(ft, r, vOnset, vEnd, fBaseEnd);
        }
      }
    }
  }

  // 经过区跨越循环左边界时，补上上一轮视觉副本（r<0）。
  // 只在窗口确实伸到 loopStart 之前（cross > EPS）才可能需要；轮数由跨界宽度/len 决定。
  // 对每个负轮把窗口平移回基准时间，只在 [loopStart, loopEnd) 内用最大结束拍树查
  // 真正与窗口相交的基准目标，避免对整个循环区做线性扫描。
  if (pastBeats > 0) {
    var cross = loopStart - windowStart;
    if (cross > TI_EPS) {
      var pastRounds = Math.ceil((cross - TI_EPS) / len);
      if (pastRounds > this.maxRounds) pastRounds = this.maxRounds;
      if (pastRounds > 0) {
        var pFirst = tiLowerBound(targets, loopStart - TI_EPS);
        for (var pk = 1; pk <= pastRounds; pk++) {
          var pkLen = pk * len;
          var baseWinStart = windowStart + pkLen;
          var baseWinEnd = previewEnd + pkLen;
          // 结束拍被裁到 loopEnd 后仍须 > baseWinStart + EPS；若基准窗口起点已到
          // loopEnd 之后，本轮不可能有交集。
          if (!(baseWinStart < loopEnd - TI_EPS)) continue;
          var pUpper = loopEnd - TI_EPS;
          if (baseWinEnd - TI_EPS < pUpper) pUpper = baseWinEnd - TI_EPS;
          var pQr = tiLowerBound(targets, pUpper);
          if (pQr <= pFirst) continue;
          var pastTargets = [];
          ctx._collectOverlaps(pFirst, pQr, baseWinStart, baseWinEnd, pastTargets);
          for (var pi = 0; pi < pastTargets.length; pi++) {
            var pt = pastTargets[pi];
            var pBaseEnd = pt.endBeat < loopEnd ? pt.endBeat : loopEnd;
            if (!(pBaseEnd > pt.onsetBeat + TI_EPS)) continue;
            var pvEnd = pBaseEnd - pkLen;
            if (!(pvEnd > windowStart + TI_EPS)) continue;
            var pvOnset = pt.onsetBeat - pkLen;
            if (!(pvOnset < previewEnd - TI_EPS)) continue;
            add(pt, -pk, pvOnset, pvEnd, pBaseEnd);
          }
        }
      }
    }
  }

  // 可选：调用方确认仍真实持续的循环前长音，只保留本轮尾音，不生成副本。
  if (lp.carry) {
    var carry = lp.carry;
    var ids = null;
    if (typeof carry === 'object' && typeof carry.length === 'number') {
      ids = carry;
    } else if (typeof carry === 'object') {
      ids = [];
      for (var ck in carry) {
        if (Object.prototype.hasOwnProperty.call(carry, ck) && carry[ck]) ids.push(ck);
      }
    }
    if (ids) {
      var seen = Object.create(null);
      for (var ci = 0; ci < ids.length; ci++) {
        if (ids[ci] === undefined || ids[ci] === null) continue;
        var key = String(ids[ci]);
        if (seen[key]) continue;
        seen[key] = true;
        var carried = ctx._byId[key];
        if (!carried) continue;
        if (carried.onsetBeat >= loopStart - TI_EPS) continue; // 循环内目标由上面处理
        if (carried.onsetBeat >= loopEnd - TI_EPS) continue;
        var carriedEnd = carried.endBeat < loopEnd ? carried.endBeat : loopEnd;
        if (!(carriedEnd > carried.onsetBeat + TI_EPS)) continue;
        if (!(carriedEnd > cb + TI_EPS)) continue; // 只在真实持续时保留尾部
        if (!(carried.onsetBeat < previewEnd - TI_EPS)) continue;
        ctx.stats.targetsScanned++;
        add(carried, 0, carried.onsetBeat, carriedEnd, carriedEnd);
      }
    }
  }

  entries.sort(tiCompareEntry);
  var occurrences = new Array(entries.length);
  for (var e = 0; e < entries.length; e++) occurrences[e] = entries[e].occ;

  // 折返线：每轮渲染 r=0..maxRounds-1，对应 loopEnd + r×len 处的边界。
  var markers = [];
  for (var k = 0; k < this.maxRounds; k++) {
    var boundary = loopEnd + k * len;
    if (boundary > previewEnd + TI_EPS) break;
    if (boundary >= cb - TI_EPS) {
      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });
    }
  }
  // 最后一轮之后仍有落入预览窗的折返边界 → 后续轮次被上限截断。
  if (loopEnd + this.maxRounds * len <= previewEnd + TI_EPS) truncated = true;

  this.stats.occurrencesReturned += occurrences.length;
  return {
    occurrences: occurrences,
    loopActive: true,
    loopInfo: { start: loopStart, end: loopEnd, length: len },
    loopMarkers: markers,
    truncated: truncated,
  };
};

/*
 * 工厂便捷函数（等价于 new TargetIndex(targets, options)）。
 */
function buildTargetIndex(targets, options) {
  return new TargetIndex(targets, options);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TargetIndex: TargetIndex,
    buildTargetIndex: buildTargetIndex,
    TI_EPS: TI_EPS,
    TI_DEFAULT_MAX_ROUNDS: TI_DEFAULT_MAX_ROUNDS,
  };
}
