'use strict';

/*
 * 示范/伴弹调度器（纯逻辑，无 Max 依赖）。
 *
 * 时间坐标只用 Live Arrangement 拍位；由调用方每次轮询传入 Transport 拍位快照。
 * 负责：
 *  - 正常前进时按目标 onset 触发、到 endBeat 释放
 *  - 策略/角色切换、谱面同步时释放不再允许或已变化的活动示范音
 *  - 播放开始/暂停/停止/Arrangement loop 折返/定位时的释放与“不追补、不重触发长音”
 *  - 所有生成/释放都经 MidiArbiter，遵守方案 B 来源计数
 *
 * 性能：目标数组按引用缓存排序索引；每 tick 用二分定位起音区间，不再全量建 Map/扫描。
 */

var SCHED_EPS = 1e-9;
var SCHED_GAP_MS = 100;

function schedNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function schedBool(v) {
  return v === true || v === 1 || v === '1';
}

function schedIsArrangementLoop(transport) {
  if (!transport || !schedBool(transport.loop)) return null;
  var start = schedNum(transport.loopStart, NaN);
  var end = schedNum(transport.loopEnd, NaN);
  if (!isFinite(start) || !isFinite(end) || !(end - start > SCHED_EPS)) return null;
  return { start: start, end: end };
}

function DemoScheduler(arbiter, options) {
  options = options || {};
  this.arbiter = arbiter;
  this.channel = (options.channel !== undefined) ? (options.channel & 0x0F) : 0;
  this.active = new Map(); // targetId -> voice
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this._roleReadyBeats = null;
  this.hasSample = false;
  this.gapMs = Number(options.gapMs) > 0 ? Number(options.gapMs) : SCHED_GAP_MS;

  // 目标缓存（按 targets 数组引用失效）
  this._targetsRef = null;
  this._sorted = [];
  this._targetIndex = null; // id -> target，仅活动声部非空时按需构建

  this.stats = {
    triggered: 0,
    released: 0,
    skippedShort: 0,
    discontinuities: 0,
    wraps: 0,
    locates: 0,
  };
}

DemoScheduler.prototype._prepareTargets = function (targets) {
  if (this._targetsRef === targets) return;
  this._targetsRef = targets;
  this._targetIndex = null;
  // buildArrangementTargets 已经按 onset→pitch→id 排序；每次发布先 O(n) 验证，
  // 已有序则直接共享该数组，不再复制和重排全曲。旧手工构造/未排序输入才回退排序。
  var sorted = true;
  for (var i = 1; i < targets.length; i++) {
    if (schedCompareTargets(targets[i - 1], targets[i]) > 0) { sorted = false; break; }
  }
  this._sorted = sorted ? targets : targets.slice().sort(schedCompareTargets);
};

function schedCompareTargets(a, b) {
  if (!a || !b) return 0;
  if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  var ai = String(a.id), bi = String(b.id);
  return ai < bi ? -1 : (ai > bi ? 1 : 0);
}

DemoScheduler.prototype._getTargetIndex = function () {
  if (this._targetIndex) return this._targetIndex;
  var map = new Map();
  for (var i = 0; i < this._sorted.length; i++) {
    var t = this._sorted[i];
    if (t) map.set(t.id, t);
  }
  this._targetIndex = map;
  return map;
};

DemoScheduler.prototype._lowerBound = function (onsetBeat) {
  var a = this._sorted;
  var lo = 0, hi = a.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (a[mid].onsetBeat < onsetBeat - 1e-12) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

DemoScheduler.prototype._releaseVoice = function (voice, out, events, reason) {
  if (!this.active.has(voice.targetId)) return;
  this.active.delete(voice.targetId);
  var bytes = this.arbiter.demoNoteOff(this.channel, voice.pitch);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  events.push({
    type: 'off',
    reason: reason || 'end',
    targetId: voice.targetId,
    pitch: voice.pitch,
    role: voice.role,
    beat: voice.endBeat,
  });
  this.stats.released++;
};

DemoScheduler.prototype._releaseAll = function (out, events, reason) {
  var voices = Array.from(this.active.values());
  voices.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);
  });
  for (var i = 0; i < voices.length; i++) this._releaseVoice(voices[i], out, events, reason);
};

// 同一心跳前可能连续修改多个角色，分别保留各轨最近一次就绪位置。
DemoScheduler.prototype.markTracksReady = function (keys, beat) {
  if (!this._roleReadyBeats) this._roleReadyBeats = new Map();
  for (var i = 0; i < keys.length; i++) this._roleReadyBeats.set(keys[i], beat);
};

DemoScheduler.prototype._trigger = function (target, out, events, nowBeat, skipEnded, readyBeats) {
  if (this.active.has(target.id)) return false;
  if (readyBeats && readyBeats.has(target.trackKey)) {
    var ready = readyBeats.get(target.trackKey);
    // 读拍失败时从当前拍加入；已循环折返时不沿用上一圈的下界。
    if (ready === null) ready = nowBeat;
    if (ready <= nowBeat + SCHED_EPS && target.onsetBeat < ready - SCHED_EPS) return false;
  }
  if (skipEnded && target.endBeat <= nowBeat + SCHED_EPS) {
    this.stats.skippedShort++;
    return false;
  }
  var bytes = this.arbiter.demoNoteOn(this.channel, target.pitch, target.velocity);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  var voice = {
    targetId: target.id,
    trackKey: target.trackKey,
    role: target.role,
    pitch: target.pitch,
    onsetBeat: target.onsetBeat,
    endBeat: target.endBeat,
    velocity: target.velocity,
  };
  this.active.set(target.id, voice);
  events.push({
    type: 'on',
    targetId: target.id,
    pitch: target.pitch,
    role: target.role,
    beat: target.onsetBeat,
    endBeat: target.endBeat,
  });
  this.stats.triggered++;
  return true;
};

/*
 * 与最新谱面索引/策略同步活动示范：
 *  - 目标消失、角色不再允许、音高或起音被改动 → 立即释放该活动音（不保留幽灵音）
 *  - 仅时值变化且 id/音高/起音一致 → 更新结束拍；若已过新结束拍则释放
 *  - 新目标不追补已经越过的起音（不在这里触发）
 */
DemoScheduler.prototype._syncActive = function (allowedRoleSet, beat, out, events) {
  if (this.active.size === 0) return;
  var targetsById = this._getTargetIndex();
  var voices = Array.from(this.active.values());
  for (var i = 0; i < voices.length; i++) {
    var v = voices[i];
    var t = targetsById.get(v.targetId);
    if (!t || !allowedRoleSet[t.role] || t.pitch !== v.pitch
        || Math.abs(t.onsetBeat - v.onsetBeat) > 1e-6) {
      this._releaseVoice(v, out, events, 'sync');
      continue;
    }
    v.role = t.role;
    v.velocity = t.velocity;
    v.endBeat = t.endBeat;
    if (v.endBeat <= beat + SCHED_EPS) {
      this._releaseVoice(v, out, events, 'end');
    }
  }
};

/*
 * 处理一次轮询。
 * transport: { beat, bpm, playing, wallMs, loop, loopStart, loopEnd }
 * targets:   当前只读目标索引（数组）
 * allowedRoles: 允许设备自动演奏的角色数组（策略的 autoRoles；空数组=停止自动演奏）
 * 返回 { bytes: [midi bytes...], events: [...], discontinuity, jumpKind }
 */
DemoScheduler.prototype.update = function (transport, targets, allowedRoles) {
  var out = [];
  var events = [];
  var beat = schedNum(transport && transport.beat, 0);
  var bpm = schedNum(transport && transport.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var wallMs = schedNum(transport && transport.wallMs, 0);
  var playing = schedBool(transport && transport.playing);
  var readyBeats = this._roleReadyBeats;
  this._roleReadyBeats = null;
  targets = targets || [];
  allowedRoles = allowedRoles || [];

  // 停止/暂停：释放全部示范活动音，现场输入由 core 继续转发；不触碰目标索引
  if (!playing) {
    if (this.wasPlaying || this.active.size > 0) {
      this._releaseAll(out, events, 'stop');
    }
    this.prevBeat = beat;
    this.prevWallMs = wallMs;
    this.wasPlaying = false;
    this.hasSample = true;
    return { bytes: out, events: events, discontinuity: false, jumpKind: null };
  }

  this._prepareTargets(targets);

  var allowedRoleSet = {};
  for (var r = 0; r < allowedRoles.length; r++) allowedRoleSet[allowedRoles[r]] = true;

  // 先按最新策略/谱面释放不再允许或已变化的示范音
  this._syncActive(allowedRoleSet, beat, out, events);

  var loop = schedIsArrangementLoop(transport);
  var discontinuity = false;
  var jumpKind = null;
  var lowerBound = beat;
  var upperBound = beat;
  var expectedAdvance = 0;

  if (!this.hasSample) {
    // 设备首次看到播放：只允许恰好位于当前位置的起音
    discontinuity = true;
    jumpKind = 'start';
    lowerBound = beat;
    if (this.active.size > 0) this._releaseAll(out, events, 'start');
  } else if (!this.wasPlaying) {
    // 从停止/暂停恢复：区分原位恢复与换位置起播
    expectedAdvance = Math.max(0, wallMs - (this.prevWallMs === null ? wallMs : this.prevWallMs)) * bpm / 60000;
    discontinuity = true;
    jumpKind = 'resume';
    var resumeWallDelta = this.prevWallMs === null ? 0 : Math.max(0, wallMs - this.prevWallMs);
    // 拍位轮询自身可延迟约一个保护窗口的一半（核心停播 20ms 查 is_playing）。
    // 只有从上一停播位置继续向前不超过这段检测余量时才按“原位恢复”处理。
    var resumeSlackBeats = Math.min(0.25, Math.max(0.02, (this.gapMs * bpm / 60000) * 0.5));
    if (this.prevBeat !== null && resumeWallDelta <= this.gapMs
        && beat >= this.prevBeat - 1e-9
        && beat - this.prevBeat <= expectedAdvance + resumeSlackBeats) {
      // 位置基本未变：原位恢复，含恰好等于暂停位置的起音
      lowerBound = this.prevBeat;
      upperBound = beat;
    } else {
      // 停止期间被定位/换位置：只回溯本次起播采样已经走过的极小墙钟窗口
      // （最多 gapMs），让“停在 8 后从 0 起播、第一帧在 0.002”仍触发首音；
      // 不会追补跨越中途的长音。恢复前已有长间隔或失联重同步则只认当前拍位。
      lowerBound = (this.prevBeat !== null && resumeWallDelta <= this.gapMs)
        ? beat - expectedAdvance - resumeSlackBeats - 1e-6
        : beat;
      upperBound = beat;
      this.relocated = true;
    }
    if (this.active.size > 0) this._releaseAll(out, events, 'resume');
  } else {
    expectedAdvance = Math.max(0, wallMs - this.prevWallMs) * bpm / 60000;
    var playWallDelta = Math.max(0, wallMs - this.prevWallMs);
    var delta = beat - this.prevBeat;
    var wrapTolerance = Math.max(expectedAdvance * 1.5 + 0.06, 0.06);
    var isWrap = delta < -1e-9 && loop !== null
      && this.prevBeat >= loop.start - SCHED_EPS && this.prevBeat <= loop.end + 0.001
      && this.prevBeat >= loop.end - wrapTolerance
      && beat >= loop.start - 1e-6 && beat <= loop.start + wrapTolerance;

    if (playWallDelta > this.gapMs) {
      // PRD2 §7.3：相邻播放调度样本超阈值，视为失去连续性。先丢弃积压和旧自动音，
      // 只允许恰好在当前位置的新起音；不能把长间隔当正常前进，也不能按跨越距离补发。
      discontinuity = true;
      jumpKind = 'gap';
      lowerBound = beat;
      upperBound = beat;
      this.stats.gaps = (this.stats.gaps || 0) + 1;
      this.stats.skippedGap = (this.stats.skippedGap || 0) + 1;
      this._releaseAll(out, events, 'gap');
    } else if (isWrap) {
      // 真实 Arrangement loop 折返：释放上一轮全部示范音，再从循环左边界处理到当前拍位
      discontinuity = true;
      jumpKind = 'wrap';
      this.stats.wraps++;
      lowerBound = loop.start;
      upperBound = beat;
      this._releaseAll(out, events, 'wrap');
    } else if (delta < -1e-9) {
      // 非折返的后退（关闭循环时向后定位/跳转）：释放全部，不追补
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      upperBound = beat;
      this._releaseAll(out, events, 'locate');
    } else if (delta > expectedAdvance * 1.5 + 0.05) {
      // 播放中向前定位/跳转：释放全部活动音，不追补已越过的起音
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      upperBound = beat;
      this._releaseAll(out, events, 'locate');
    }
  }

  if (discontinuity) {
    this.stats.discontinuities++;
    // 区间 [lowerBound, upperBound] 内、且尚未结束的起音触发（按排序索引）
    var startI = this._lowerBound(lowerBound - 1e-6);
    for (var k = startI; k < this._sorted.length; k++) {
      var tg = this._sorted[k];
      if (!tg) continue;
      if (tg.onsetBeat > upperBound + 1e-6) break;
      if (!allowedRoleSet[tg.role]) continue;
      if (tg.onsetBeat < lowerBound - 1e-6) continue;
      // 循环有效区为 [loopStart, loopEnd)；折返时不处理循环右边界及之外的起音
      if (jumpKind === 'wrap' && loop && tg.onsetBeat >= loop.end - SCHED_EPS) continue;
      if (tg.endBeat <= beat + SCHED_EPS) {
        this.stats.skippedShort++;
        continue;
      }
      this._trigger(tg, out, events, beat, true, readyBeats);
    }
  } else {
    // 正常前进：合并按拍排序的“到达结束拍释放”和“区间内起音触发”
    var due = [];
    this.active.forEach(function (v) {
      if (v.endBeat <= beat + SCHED_EPS) {
        due.push({ kind: 'release', beat: v.endBeat, voice: v, order: 0 });
      }
    });
    var startN = this._lowerBound(this.prevBeat);
    for (var k2 = startN; k2 < this._sorted.length; k2++) {
      var tgt = this._sorted[k2];
      if (!tgt) continue;
      if (tgt.onsetBeat > beat + SCHED_EPS) break;
      if (tgt.onsetBeat <= this.prevBeat + SCHED_EPS) continue;
      if (!allowedRoleSet[tgt.role]) continue;
      if (loop && tgt.onsetBeat >= loop.end - SCHED_EPS) continue; // 循环右边界开区间
      due.push({ kind: 'onset', beat: tgt.onsetBeat, target: tgt, order: 1 });
    }
    due.sort(function (a, b) {
      if (a.beat !== b.beat) return a.beat - b.beat;
      if (a.order !== b.order) return a.order - b.order;
      if (a.kind === 'onset' && b.kind === 'onset') {
        if (a.target.pitch !== b.target.pitch) return a.target.pitch - b.target.pitch;
        return a.target.id < b.target.id ? -1 : (a.target.id > b.target.id ? 1 : 0);
      }
      if (a.kind === 'release' && b.kind === 'release') {
        if (a.voice.pitch !== b.voice.pitch) return a.voice.pitch - b.voice.pitch;
        return a.voice.targetId < b.voice.targetId ? -1 : (a.voice.targetId > b.voice.targetId ? 1 : 0);
      }
      return 0;
    });
    for (var d = 0; d < due.length; d++) {
      var ev = due[d];
      if (ev.kind === 'release') {
        // 可能已在 sync/前面事件中被移除；_releaseVoice 自带存在性检查
        this._releaseVoice(ev.voice, out, events, 'end');
      } else {
        this._trigger(ev.target, out, events, beat, false, readyBeats);
      }
    }
    // 若某个起音后的目标在同一次轮询内已经结束（极短音或大 tick 间隔），立即释放
    if (this.active.size > 0) {
      var ended = [];
      this.active.forEach(function (v2) {
        if (v2.endBeat <= beat + SCHED_EPS) ended.push(v2);
      });
      for (var e = 0; e < ended.length; e++) this._releaseVoice(ended[e], out, events, 'end');
    }
  }

  this.prevBeat = beat;
  this.prevWallMs = wallMs;
  this.wasPlaying = true;
  this.hasSample = true;
  var relocated = !!this.relocated;
  this.relocated = false;
  return {
    bytes: out,
    events: events,
    discontinuity: discontinuity,
    jumpKind: discontinuity ? jumpKind : null,
    relocated: relocated,
  };
};

// 释放全部示范活动音（用于 panic/策略停止；不改变 transport 跟踪状态）
DemoScheduler.prototype.releaseAllNow = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'manual');
  return { bytes: out, events: events };
};

// Transport 失效：释放全部示范音并丢弃播放位置连续性；恢复后从当前位置起音，不追补失联期间事件
DemoScheduler.prototype.transportLost = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'transport_lost');
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this._roleReadyBeats = null;
  this.hasSample = true;
  return { bytes: out, events: events };
};

DemoScheduler.prototype.getActiveVoices = function () {
  return Array.from(this.active.values());
};

// 仅释放指定轨道上的活动自动音：角色重配未完成时保留未变声部的长音。
DemoScheduler.prototype.releaseTracksNow = function (blockedTrackKeys, reason) {
  var out = [];
  var events = [];
  if (!blockedTrackKeys || blockedTrackKeys.size === 0 || this.active.size === 0) {
    return { bytes: out, events: events };
  }
  var voices = [];
  this.active.forEach(function (v) {
    if (blockedTrackKeys.has(String(v.trackKey))) voices.push(v);
  });
  voices.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);
  });
  for (var i = 0; i < voices.length; i++) {
    this._releaseVoice(voices[i], out, events, reason || 'role_change');
  }
  return { bytes: out, events: events };
};

// 仅在外部已完成统一清理（如 panic）时丢弃活动表，不额外发 Note Off
DemoScheduler.prototype.clearActive = function () {
  this.active.clear();
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DemoScheduler: DemoScheduler };
}
